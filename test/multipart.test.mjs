import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
const MiB=1024**2;
const source=(await readFile(new URL('../src/lib/r2upload.js',import.meta.url),'utf8')).replace('import.meta.env.VITE_SIGN_URL',JSON.stringify('https://sign.example'));
const {uploadFile}=await import('data:text/javascript;base64,'+Buffer.from(source).toString('base64'));

test('99 MiB sends 20 parts at most two at once, retrying only the failed part',async t=>{
 let active=0,maxActive=0,created=0,complete=null;
 const sizes=new Map(), tries=new Map(),progress=[];
 t.mock.method(globalThis,'fetch',async(url,{body})=>{
  const v=JSON.parse(body);
  const answer=(d)=>({ok:true,json:async()=>d});
  if(url.endsWith('/multipart/create')){created++;return answer({key:'test',uploadId:'same'});}
  assert.equal(v.uploadId,'same');
  if(url.endsWith('/multipart/part'))return answer({uploadUrl:`https://put.example/${v.partNumber}`});
  if(url.endsWith('/multipart/complete')){complete=v.parts;return answer({url:'https://download.example/file'});}
  assert.fail(url);
 });
 globalThis.XMLHttpRequest=class{
  upload={};
  open(_method,url){this.part=+url.split('/').at(-1);}
  getResponseHeader(){return `"etag-${this.part}"`;}
  send(blob){
   const n=this.part, attempt=(tries.get(n)||0)+1;
   tries.set(n,attempt);sizes.set(n,blob.size);active++;maxActive=Math.max(maxActive,active);
   setTimeout(()=>{active--;this.upload.onprogress?.({lengthComputable:true,loaded:blob.size});if(n===2&&attempt===1)this.onerror();else{this.status=200;this.onload();}},1);
  }
 };
 t.after(()=>delete globalThis.XMLHttpRequest);
 const f=new File([new Uint8Array(99*MiB)],'synthetic.bin');
 const result=await uploadFile(f,v=>progress.push(v));
 assert.equal(sizes.size,20);
 assert.equal(sizes.get(1),5*MiB);
 assert.equal(sizes.get(20),4*MiB);
 assert.ok(maxActive<=2);
 assert.equal(created,1);
 assert.equal(tries.get(2),2);
 assert.equal([...tries.values()].reduce((a,b)=>a+b,0),21);
 assert.deepEqual(complete.map(p=>p.PartNumber),Array.from({length:20},(_,i)=>i+1));
 assert.ok(progress.every((x,i)=>i===0||x>=progress[i-1]));
 assert.equal(progress.at(-1),100);
 assert.equal(result.url,'https://download.example/file');
});

test('same-tab resume skips already acknowledged parts without creating a new session',async t=>{
 let paused=true,created=0,completed=0; const accepted=new Map();
 t.mock.method(globalThis,'fetch',async(url,{body})=>{
  const v=JSON.parse(body),answer=d=>({ok:true,json:async()=>d});
  if(url.endsWith('/multipart/create')){created++;return answer({key:'test',uploadId:'retained'});}
  assert.equal(v.uploadId,'retained');
  if(url.endsWith('/multipart/part'))return answer({uploadUrl:`https://put.example/${v.partNumber}`});
  if(url.endsWith('/multipart/complete')){completed++;return answer({url:'https://download.example/file'});}
  assert.fail(url);
 });
 globalThis.XMLHttpRequest=class{
  upload={}; open(_method,url){this.part=+url.split('/').at(-1);}
  getResponseHeader(){return `"etag-${this.part}"`;}
  send(){queueMicrotask(()=>{
   if(paused&&this.part===2){this.ontimeout();return;}
   accepted.set(this.part,(accepted.get(this.part)||0)+1); this.status=200;this.onload();
  });}
 };
 t.after(()=>delete globalThis.XMLHttpRequest);
 const file={name:'synthetic.bin',size:99*MiB,slice:(a,b)=>({size:b-a})};
 await assert.rejects(uploadFile(file,()=>{}),{resumable:true});
 assert.ok(accepted.has(1));
 paused=false;
 await uploadFile(file,()=>{});
 assert.equal(created,1); assert.equal(completed,1); assert.equal(accepted.size,20);
 assert.ok([...accepted.values()].every(n=>n===1));
});
