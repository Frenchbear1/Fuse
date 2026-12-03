// Merge worker: synchronous slice reads (FileReaderSync) keep the parser simple and fast,
// and the UI thread never blocks.
import { Merger, inspectPdf, parseRange } from './engine/merge.js';
import { crc32, zipParts } from './engine/zip.js';

const frs = new FileReaderSync();
const reader = (blob) => (s, e) => new Uint8Array(frs.readAsArrayBuffer(blob.slice(s, e)));

self.onmessage = (ev) => {
  const msg = ev.data;
  const { id } = msg;
  try {
    if (msg.type === 'inspect') {
      const r = inspectPdf(reader(msg.blob), msg.blob.size);
      self.postMessage({ id, ok: true, ...r });
    } else if (msg.type === 'merge') merge(msg);
    else if (msg.type === 'zip') zip(msg);
  } catch (err) {
    self.postMessage({ id, ok: false, error: err.message || String(err), code: err.code });
  }
};

const toBlobParts = (parts) => parts.map((p) => (p instanceof Uint8Array || p instanceof Blob ? p : p.src.slice(p.start, p.end)));

function merge({ id, items, opts }) {
  const m = new Merger({
    title: opts.title,
    author: opts.author,
    copyMax: opts.copyMax,
    blobify: (parts) => new Blob(toBlobParts(parts)),
  });
  let last = 0;
  const repaired = [];
  const tell = (i) => {
    const now = Date.now();
    if (now - last > 60) {
      last = now;
      self.postMessage({ id, type: 'progress', pages: m.pageCount, item: i });
    }
  };
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (!it.blobs.length) continue;
    const before = m.pageCount;
    try {
      // page selection across all segments of this item
      let sels = it.blobs.map(() => null);
      if (it.range) {
        const counts = it.blobs.map((b) => inspectPdf(reader(b), b.size).pages);
        const total = counts.reduce((a, b) => a + b, 0);
        const want = parseRange(it.range, total) || [];
        sels = counts.map(() => []);
        for (const g of want) {
          let k = 0, acc = 0;
          while (k < counts.length && g >= acc + counts[k]) acc += counts[k++];
          if (k < counts.length) sels[k].push(g - acc);
        }
      }
      let titled = false;
      it.blobs.forEach((b, k) => {
        if (sels[k] && !sels[k].length) return;
        const r = m.addPdf(b, reader(b), b.size, {
          pages: sels[k],
          rotate: it.rotate || 0,
          title: opts.bookmarks && !titled ? it.title : null,
          onPage: () => tell(i),
        });
        if (r.pages) titled = true;
        if (r.repaired) repaired.push(i);
      });
    } catch (err) {
      self.postMessage({ id, ok: false, error: err.message, code: err.code || 'PARSE', item: i });
      return;
    }
    if (opts.duplex && (m.pageCount - before) % 2 === 1 && i < items.length - 1) m.addBlank();
    tell(i);
  }
  self.postMessage({ id, type: 'progress', pages: m.pageCount, item: items.length - 1, phase: 'finish' });
  const res = m.finish();
  const blob = new Blob(toBlobParts(res.parts), { type: 'application/pdf' });
  self.postMessage({ id, ok: true, blob, pages: res.pages, size: res.size, repaired });
}

function zip({ id, entries }) {
  const total = entries.reduce((a, e) => a + e.blob.size, 0);
  let done = 0, last = 0;
  const list = entries.map((e) => {
    let crc = 0;
    const CH = 8 << 20;
    for (let s = 0; s < e.blob.size; s += CH) {
      crc = crc32(new Uint8Array(frs.readAsArrayBuffer(e.blob.slice(s, Math.min(e.blob.size, s + CH)))), crc);
      done += Math.min(CH, e.blob.size - s);
      if (Date.now() - last > 80) { last = Date.now(); self.postMessage({ id, type: 'progress', frac: done / total }); }
    }
    return { name: e.name, data: e.blob, size: e.blob.size, crc, date: e.date };
  });
  self.postMessage({ id, ok: true, blob: new Blob(zipParts(list), { type: 'application/zip' }) });
}
