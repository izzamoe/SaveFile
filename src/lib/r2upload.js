const SIGN = import.meta.env.VITE_SIGN_URL;
const MIB = 1024 * 1024;
const SINGLE_MAX = 90 * MIB;
const PART = 5 * MIB;
const PARALLEL = 2;
const ATTEMPTS = 3;
const sessions = new WeakMap();
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const retryable = (error) => error instanceof TypeError || error.name === "TimeoutError" || error.retryable === true;
const responseError = (message, status) => Object.assign(new Error(message), {
  retryable: [408, 429, 500, 502, 503, 504].includes(status),
});

const sign = async (path, body) => {
  const response = await fetch(SIGN + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw responseError(`sign ${path} gagal (${response.status})`, response.status);
  return response.json();
};

const putXhr = (url, blob, onBytes) => new Promise((resolve, reject) => {
  const x = new XMLHttpRequest();
  x.open("PUT", url, true);
  x.timeout = 60_000;
  if (onBytes) x.upload.onprogress = (e) => e.lengthComputable && onBytes(e.loaded);
  x.onload = () => x.status >= 200 && x.status < 300
    ? resolve(x.getResponseHeader("ETag"))
    : reject(responseError(`upload gagal (${x.status})`, x.status));
  x.onerror = () => reject(Object.assign(new Error("network error"), { retryable: true }));
  x.ontimeout = () => reject(Object.assign(new Error("upload timeout"), { retryable: true }));
  x.onabort = () => reject(new Error("upload dibatalkan"));
  x.send(blob);
});

export async function uploadFile(file, onProgress) {
  if (file.size <= SINGLE_MAX) {
    const signed = await sign("/single", { name: file.name });
    await putXhr(signed.uploadUrl, file, (n) => onProgress(Math.round(n / file.size * 100)));
    return { url: signed.url, size: file.size };
  }

  const total = Math.ceil(file.size / PART);
  if (total > 10_000) throw new Error("File melebihi batas 10.000 part");
  let session = sessions.get(file);
  if (!session) {
    const { key, uploadId } = await sign("/multipart/create", { name: file.name });
    session = { key, uploadId, parts: new Array(total), bytes: 0, completing: false };
    sessions.set(file, session);
  }
  if (session.completing) throw new Error("Penyimpanan belum terkonfirmasi. Jangan kirim ulang sebelum status diperiksa.");
  const { key, uploadId, parts } = session;
  const report = () => onProgress(Math.floor(session.bytes / file.size * 100));
  report();
  let next = 0, failure;

  const worker = async () => {
    while (next < total && !failure) {
      const i = next++;
      if (parts[i]) continue;
      const blob = file.slice(i * PART, Math.min((i + 1) * PART, file.size));
      for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
        try {
          const { uploadUrl } = await sign("/multipart/part", { key, uploadId, partNumber: i + 1 });
          const etag = await putXhr(uploadUrl, blob);
          if (!etag) throw new Error("ETag tidak terbaca (cek CORS ExposeHeaders)");
          parts[i] = { PartNumber: i + 1, ETag: etag };
          session.bytes += blob.size;
          report();
          break;
        } catch (error) {
          if (!retryable(error) || attempt + 1 === ATTEMPTS) {
            failure ||= error;
            break;
          }
          await wait(500 * 2 ** attempt + Math.floor(Math.random() * 250));
          if (failure) break;
        }
      }
    }
  };

  // Wait for all in-flight parts before handing control back to the user.
  await Promise.all(Array.from({ length: Math.min(PARALLEL, total) }, worker));
  if (failure) {
    if (retryable(failure)) {
      throw Object.assign(new Error(`Tertunda: ${failure.message}. Klik Upload lagi di tab ini untuk melanjutkan.`), { resumable: true });
    }
    sessions.delete(file);
    await sign("/multipart/abort", { key, uploadId }).catch(() => {});
    throw failure;
  }
  session.completing = true;
  try {
    const done = await sign("/multipart/complete", { key, uploadId, parts });
    sessions.delete(file);
    return { url: done.url, size: file.size };
  } catch {
    throw new Error("Penyimpanan belum terkonfirmasi. Jangan kirim ulang sebelum status diperiksa.");
  }
}
