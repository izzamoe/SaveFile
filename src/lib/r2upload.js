const SIGN = import.meta.env.VITE_SIGN_URL;
const SINGLE_MAX = 90 * 1024 * 1024; // di atas ini pakai multipart
const PART = 64 * 1024 * 1024;
const PARALLEL = 4;
const RETRY = 3;

const sign = async (path, body) => {
  const r = await fetch(SIGN + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`sign ${path} gagal (${r.status})`);
  return r.json();
};

// PUT blob ke presigned URL, lapor byte terkirim lewat onBytes(loaded)
const putXhr = (url, blob, onBytes) =>
  new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open("PUT", url, true);
    x.upload.onprogress = (e) => e.lengthComputable && onBytes(e.loaded);
    x.onload = () =>
      x.status >= 200 && x.status < 300
        ? resolve(x.getResponseHeader("ETag"))
        : reject(new Error(`upload gagal (${x.status})`));
    x.onerror = () => reject(new Error("network error"));
    x.send(blob);
  });

export async function uploadFile(file, onProgress) {
  if (file.size <= SINGLE_MAX) {
    const s = await sign("/single", { name: file.name });
    await putXhr(s.uploadUrl, file, (l) => onProgress(Math.round((l / file.size) * 100)));
    return { url: s.url, size: file.size };
  }

  const { key, uploadId } = await sign("/multipart/create", { name: file.name });
  const total = Math.ceil(file.size / PART);
  const sent = new Array(total).fill(0);
  const parts = new Array(total);
  const report = () => onProgress(Math.round((sent.reduce((a, b) => a + b, 0) / file.size) * 100));
  let next = 0;

  const worker = async () => {
    while (next < total) {
      const i = next++;
      const blob = file.slice(i * PART, Math.min((i + 1) * PART, file.size));
      let lastErr;
      for (let t = 0; t < RETRY; t++) {
        try {
          const { uploadUrl } = await sign("/multipart/part", { key, uploadId, partNumber: i + 1 });
          const etag = await putXhr(uploadUrl, blob, (l) => { sent[i] = l; report(); });
          if (!etag) throw new Error("ETag tidak terbaca (cek CORS ExposeHeaders)");
          sent[i] = blob.size;
          parts[i] = { PartNumber: i + 1, ETag: etag };
          lastErr = null;
          break;
        } catch (e) {
          lastErr = e;
          sent[i] = 0;
        }
      }
      if (lastErr) throw lastErr;
    }
  };

  try {
    await Promise.all(Array.from({ length: Math.min(PARALLEL, total) }, worker));
    const done = await sign("/multipart/complete", { key, uploadId, parts });
    return { url: done.url, size: file.size };
  } catch (e) {
    sign("/multipart/abort", { key, uploadId }).catch(() => {});
    throw e;
  }
}
