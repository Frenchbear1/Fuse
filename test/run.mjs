import fs from 'fs';
import { Merger, inspectPdf } from '../src/engine/merge.js';
const files = process.argv.slice(3);
const outPath = process.argv[2];
const m = new Merger({ title: 'Test' });
const srcs = [];
const t0 = Date.now();
for (const f of files) {
  const fd = fs.openSync(f, 'r');
  const size = fs.fstatSync(fd).size;
  const read = (s, e) => { const b = Buffer.allocUnsafe(e - s); fs.readSync(fd, b, 0, e - s, s); return new Uint8Array(b.buffer, b.byteOffset, e - s); };
  try {
    console.log(f, inspectPdf(read, size));
    const r = m.addPdf(fd, read, size, { title: f.split('/').pop() });
    console.log(' added', r);
  } catch (e) { console.log(' FAIL', f, e.code || e.message); }
}
const res = m.finish();
const out = fs.openSync(outPath, 'w');
for (const p of res.parts) {
  if (p instanceof Uint8Array) fs.writeSync(out, p);
  else { let s = p.start; const CH = 8 << 20; while (s < p.end) { const n = Math.min(CH, p.end - s); const b = Buffer.allocUnsafe(n); fs.readSync(p.src, b, 0, n, s); fs.writeSync(out, b); s += n; } }
}
fs.closeSync(out);
console.log('pages', res.pages, 'bytes', res.size, 'parts', res.parts.length, 'ms', Date.now() - t0);
