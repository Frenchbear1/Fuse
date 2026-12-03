// pdf.js bridge: opens PDFs of any size through range requests on the Blob (never loads it whole).
import { profile } from './device.js';
import { MiniPdf } from './convert/minipdf.js';

let lib;
export async function pdfjs() {
  if (!lib) {
    lib = await import('pdfjs-dist/legacy/build/pdf.min.mjs');
    lib.GlobalWorkerOptions.workerSrc = (await import('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url')).default;
  }
  return lib;
}

const BASE = import.meta.env.BASE_URL || './';

export async function openPdf(blob, password) {
  const L = await pdfjs();
  const first = new Uint8Array(await blob.slice(0, Math.min(blob.size, 1 << 16)).arrayBuffer());
  const tr = new L.PDFDataRangeTransport(blob.size, first);
  tr.requestDataRange = (b, e) => blob.slice(b, e).arrayBuffer().then((buf) => tr.onDataRange(b, new Uint8Array(buf)));
  return L.getDocument({
    range: tr,
    length: blob.size,
    rangeChunkSize: 1 << 18,
    disableAutoFetch: true,
    disableStream: true,
    password,
    isEvalSupported: false,
    cMapUrl: BASE + 'pdfjs/cmaps/',
    cMapPacked: true,
    standardFontDataUrl: BASE + 'pdfjs/standard_fonts/',
    maxImageSize: profile.maxCanvasPx,
  }).promise;
}

export async function openWithPassword(blob, ask) {
  let pw;
  for (let tries = 0; tries < 4; tries++) {
    try {
      return await openPdf(blob, pw);
    } catch (e) {
      if (e && e.name === 'PasswordException') {
        pw = await ask(tries > 0);
        if (pw == null) throw new Error('Password required');
      } else throw e;
    }
  }
  throw new Error('Wrong password');
}

export async function renderPage(page, dpi, maxPx = profile.maxCanvasPx) {
  let vp = page.getViewport({ scale: dpi / 72 });
  const px = vp.width * vp.height;
  if (px > maxPx) vp = page.getViewport({ scale: (dpi / 72) * Math.sqrt(maxPx / px) });
  const cv = document.createElement('canvas');
  cv.width = Math.max(1, Math.floor(vp.width));
  cv.height = Math.max(1, Math.floor(vp.height));
  const ctx = cv.getContext('2d', { alpha: false });
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, cv.width, cv.height);
  await page.render({ canvasContext: ctx, viewport: vp }).promise;
  return cv;
}

export const canvasBlob = (cv, type = 'image/jpeg', q = 0.9) => new Promise((r) => cv.toBlob(r, type, q));

// Fallback for encrypted / badly broken PDFs: rasterize pages into a fresh PDF.
export async function rasterizePdf(blob, { ask, onProgress } = {}) {
  const doc = await openWithPassword(blob, ask);
  const blobs = [];
  let mini = new MiniPdf();
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const vp = page.getViewport({ scale: 1 });
    const cv = await renderPage(page, profile.renderDpi);
    const jpg = await canvasBlob(cv, 'image/jpeg', 0.88);
    const im = mini.image({ w: cv.width, h: cv.height, cs: '/DeviceRGB', filter: 'DCTDecode', data: jpg });
    mini.page({ w: vp.width, h: vp.height, draws: [{ img: im, x: 0, y: 0, w: vp.width, h: vp.height }] });
    cv.width = cv.height = 1;
    page.cleanup();
    if (mini.pageCount >= profile.segmentPages) { blobs.push(mini.toBlob()); mini = new MiniPdf(); }
    onProgress && onProgress(i / doc.numPages);
  }
  if (mini.pageCount) blobs.push(mini.toBlob());
  await doc.destroy();
  return blobs;
}

const thumbQueue = [];
let thumbActive = 0;
export function thumbnail(blob, width = 180) {
  return new Promise((res, rej) => {
    thumbQueue.push({ blob, width, res, rej });
    pump();
  });
}
async function pump() {
  if (thumbActive >= (profile.tier === 'lean' ? 1 : 3) || !thumbQueue.length) return;
  thumbActive++;
  const { blob, width, res, rej } = thumbQueue.shift();
  try {
    const doc = await openPdf(blob);
    const page = await doc.getPage(1);
    const vp = page.getViewport({ scale: 1 });
    const cv = await renderPage(page, (72 * width * 2) / vp.width, 1e6);
    const url = URL.createObjectURL(await canvasBlob(cv, 'image/jpeg', 0.8));
    cv.width = cv.height = 1;
    await doc.destroy();
    res(url);
  } catch (e) {
    rej(e);
  } finally {
    thumbActive--;
    pump();
  }
}
