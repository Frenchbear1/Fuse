// Flow-layout engine: turns a list of blocks (headings, paragraphs, lists, code, tables, images)
// into PDF pages. Two painters: vector text via pdf-lib (Latin text, selectable), or canvas
// raster for any script/emoji. Output is split into segments so memory stays bounded.
import { MiniPdf, jpegInfo, winAnsiSafe } from './minipdf.js';
import { profile } from '../device.js';

const EXTRA = '€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ';
const NON_WIN = new RegExp(`[^\\t\\n\\r\\x20-\\x7e\\xa0-\\xff${EXTRA}]`, 'gu');

export function needsUnicode(text) {
  const m = text.match(NON_WIN);
  if (!m) return false;
  const letters = m.filter((c) => /\p{L}/u.test(c)).length;
  return letters > 0 || m.length > 40;
}
const SYM = { '✓': 'v', '✔': 'v', '→': '->', '←': '<-', '≤': '<=', '≥': '>=', '≠': '!=', '●': '•', '▪': '•', '◦': '-', ' ': ' ', '−': '-', '•': '•' };
const sanitize = (t) => t.replace(NON_WIN, (c) => SYM[c] ?? (c.codePointAt(0) > 0xffff ? '' : '?'));
const tick = () => new Promise((r) => setTimeout(r, 0));

export const PAGE_SIZES = { letter: [612, 792], a4: [595.28, 841.89], legal: [612, 1008] };

class PdfLibPainter {
  async init(w, h, seg) {
    this.lib = await import('pdf-lib');
    this.W = w; this.H = h; this.seg = seg;
    this.blobs = [];
    this.pages = 0;
    await this.newDoc();
  }
  async newDoc() {
    const { PDFDocument, StandardFonts } = this.lib;
    this.doc = await PDFDocument.create();
    const F = StandardFonts;
    const e = (n) => this.doc.embedFont(n);
    this.f = { r: await e(F.Helvetica), b: await e(F.HelveticaBold), i: await e(F.HelveticaOblique), bi: await e(F.HelveticaBoldOblique), m: await e(F.Courier), mb: await e(F.CourierBold) };
    this.inDoc = 0;
  }
  clean(t) { return sanitize(t); }
  measure(t, f, s) { return this.f[f].widthOfTextAtSize(t, s); }
  async newPage() {
    if (this.inDoc >= this.seg) await this.flushDoc();
    this.page = this.doc.addPage([this.W, this.H]);
    this.inDoc++; this.pages++;
  }
  color(c) { const { rgb } = this.lib; return rgb(c[0], c[1], c[2]); }
  text(t, x, y, f, s, c = [0.08, 0.08, 0.1]) {
    if (t) this.page.drawText(t, { x, y: this.H - y, size: s, font: this.f[f], color: this.color(c) });
  }
  rect(x, y, w, h, c) { this.page.drawRectangle({ x, y: this.H - y - h, width: w, height: h, color: this.color(c) }); }
  line(x1, y1, x2, y2, c = [0.8, 0.8, 0.82], t = 0.6) { this.page.drawLine({ start: { x: x1, y: this.H - y1 }, end: { x: x2, y: this.H - y2 }, thickness: t, color: this.color(c) }); }
  async image(img, x, y, w, h) {
    const em = img.type === 'jpg' ? await this.doc.embedJpg(img.bytes) : await this.doc.embedPng(img.bytes);
    this.page.drawImage(em, { x, y: this.H - y - h, width: w, height: h });
  }
  async flushDoc() {
    if (!this.inDoc) return;
    const bytes = await this.doc.save({ useObjectStreams: false });
    this.blobs.push(new Blob([bytes], { type: 'application/pdf' }));
    await this.newDoc();
  }
  async finish() { await this.flushDoc(); return this.blobs; }
}

class CanvasPainter {
  async init(w, h, seg) {
    this.W = w; this.H = h; this.seg = seg;
    this.s = profile.rasterScale;
    this.cv = document.createElement('canvas');
    this.cv.width = Math.round(w * this.s);
    this.cv.height = Math.round(h * this.s);
    this.ctx = this.cv.getContext('2d');
    this.blobs = [];
    this.mini = new MiniPdf();
    this.dirty = false;
    this.pages = 0;
  }
  font(f, s) {
    const fam = f[0] === 'm' ? 'ui-monospace, "SF Mono", Menlo, Consolas, monospace' : 'system-ui, -apple-system, "Segoe UI", Roboto, "Noto Sans", sans-serif';
    return `${f.includes('i') ? 'italic ' : ''}${f.includes('b') ? '700' : '400'} ${s}px ${fam}`;
  }
  clean(t) { return t; }
  measure(t, f, s) { this.ctx.font = this.font(f, s); return this.ctx.measureText(t).width; }
  async newPage() {
    await this.flushPage();
    const c = this.ctx;
    c.setTransform(this.s, 0, 0, this.s, 0, 0);
    c.fillStyle = '#fff';
    c.fillRect(0, 0, this.W, this.H);
    this.dirty = true;
    this.pages++;
  }
  css(c) { return `rgb(${c.map((v) => Math.round(v * 255)).join(',')})`; }
  text(t, x, y, f, s, c = [0.08, 0.08, 0.1]) { const k = this.ctx; k.font = this.font(f, s); k.fillStyle = this.css(c); k.fillText(t, x, y); }
  rect(x, y, w, h, c) { this.ctx.fillStyle = this.css(c); this.ctx.fillRect(x, y, w, h); }
  line(x1, y1, x2, y2, c = [0.8, 0.8, 0.82], t = 0.6) { const k = this.ctx; k.strokeStyle = this.css(c); k.lineWidth = t; k.beginPath(); k.moveTo(x1, y1); k.lineTo(x2, y2); k.stroke(); }
  async image(img, x, y, w, h) {
    const bmp = await createImageBitmap(new Blob([img.bytes]));
    this.ctx.drawImage(bmp, x, y, w, h);
    bmp.close && bmp.close();
  }
  async flushPage() {
    if (!this.dirty) return;
    const blob = await new Promise((r) => this.cv.toBlob(r, 'image/jpeg', 0.9));
    const im = this.mini.image({ w: this.cv.width, h: this.cv.height, cs: '/DeviceRGB', filter: 'DCTDecode', data: blob });
    this.mini.page({ w: this.W, h: this.H, draws: [{ img: im, x: 0, y: 0, w: this.W, h: this.H }] });
    this.dirty = false;
    if (this.mini.pageCount >= this.seg) { this.blobs.push(this.mini.toBlob()); this.mini = new MiniPdf(); }
  }
  async finish() {
    await this.flushPage();
    if (this.mini.pageCount) this.blobs.push(this.mini.toBlob());
    this.cv.width = this.cv.height = 1;
    return this.blobs;
  }
}

export async function makePainter(sampleText, size) {
  const [w, h] = PAGE_SIZES[size] || PAGE_SIZES.letter;
  const p = needsUnicode(sampleText) ? new CanvasPainter() : new PdfLibPainter();
  await p.init(w, h, profile.segmentPages);
  return p;
}

// Normalize any image bytes into jpg/png bytes + natural size (for embedding in docs)
export async function normImage(blob) {
  const type = blob.type || '';
  const head = new Uint8Array(await blob.slice(0, 8).arrayBuffer());
  if (head[0] === 0xff && head[1] === 0xd8) {
    const j = await jpegInfo(blob);
    if (j && j.comps !== 4) return { type: 'jpg', bytes: new Uint8Array(await blob.arrayBuffer()), w: j.w, h: j.h };
  }
  const bmp = await createImageBitmap(blob);
  const max = profile.maxDocImagePx;
  let w = bmp.width, h = bmp.height;
  const k = Math.min(1, Math.sqrt(max / (w * h)));
  w = Math.max(1, Math.round(w * k)); h = Math.max(1, Math.round(h * k));
  const cv = document.createElement('canvas');
  cv.width = w; cv.height = h;
  cv.getContext('2d').drawImage(bmp, 0, 0, w, h);
  bmp.close && bmp.close();
  const isPng = head[0] === 0x89 || /png|gif|svg|webp/.test(type);
  const out = await new Promise((r) => cv.toBlob(r, isPng ? 'image/png' : 'image/jpeg', 0.9));
  cv.width = cv.height = 1;
  return { type: isPng ? 'png' : 'jpg', bytes: new Uint8Array(await out.arrayBuffer()), w, h };
}

const STY = {
  h1: { s: 22, f: 'b', a: 18, b: 8 }, h2: { s: 17, f: 'b', a: 16, b: 6 }, h3: { s: 14, f: 'b', a: 12, b: 4 },
  h4: { s: 12, f: 'b', a: 10, b: 3 }, p: { s: 10.5, f: 'r', a: 0, b: 7 }, li: { s: 10.5, f: 'r', a: 0, b: 3 },
};

export class Layout {
  constructor(p, opts = {}) {
    this.p = p;
    this.M = opts.margin ?? 54;
    this.x0 = this.M; this.cw = p.W - 2 * this.M;
    this.y = Infinity; this.n = 0;
    this.onPage = opts.onPage;
  }
  get bottom() { return this.p.H - this.M; }
  async ensure(h) {
    if (this.y + h > this.bottom) {
      await this.p.newPage();
      this.y = this.M;
      this.onPage && this.onPage(this.p.pages);
      if (++this.n % 8 === 0) await tick();
    }
  }
  async pageBreak() { if (this.y !== this.M) { this.y = Infinity; await this.ensure(0); } }

  wrapRuns(runs, width, size) {
    const p = this.p;
    const lines = [];
    let line = [], lw = 0;
    const push = () => { lines.push(line); line = []; lw = 0; };
    for (const r of runs) {
      const f = r.mono ? (r.b ? 'mb' : 'm') : (r.b && r.i ? 'bi' : r.b ? 'b' : r.i ? 'i' : 'r');
      const txt = p.clean(String(r.text).replace(/\t/g, '    ').replace(/[\x00-\x08\x0b-\x1f]/g, ''));
      const parts = txt.split(/(\n|\s+)/);
      for (let w of parts) {
        if (!w) continue;
        if (w === '\n') { push(); continue; }
        if (/^\s+$/.test(w)) { if (!line.length) continue; w = ' '; }
        let ww = p.measure(w, f, size);
        if (lw + ww > width && line.length) { push(); if (w === ' ') continue; }
        while (ww > width && w.length > 1) {
          // hard-break very long words
          let k = Math.max(1, Math.floor((w.length * (width - lw)) / ww));
          while (k > 1 && p.measure(w.slice(0, k), f, size) > width - lw) k--;
          line.push({ t: w.slice(0, k), f, w: p.measure(w.slice(0, k), f, size), link: r.link });
          push();
          w = w.slice(k);
          ww = p.measure(w, f, size);
        }
        line.push({ t: w, f, w: ww, link: r.link });
        lw += ww;
      }
    }
    if (line.length) push();
    return lines;
  }

  async runs(runs, size, x0, width, lh, color) {
    const lines = this.wrapRuns(runs, width, size);
    for (const ln of lines) {
      await this.ensure(lh);
      let x = x0;
      for (const seg of ln) {
        this.p.text(seg.t, x, this.y + size, seg.f, size, seg.link ? [0.1, 0.35, 0.85] : color);
        x += seg.w;
      }
      this.y += lh;
    }
  }

  async block(b) {
    const p = this.p;
    switch (b.type) {
      case 'h': {
        const st = STY['h' + Math.min(4, b.level || 1)];
        if (this.y !== this.M) this.y += st.a;
        await this.ensure(st.s * 2.6);
        await this.runs(b.runs.map((r) => ({ ...r, b: true })), st.s, this.x0, this.cw, st.s * 1.25);
        this.y += st.b;
        if (b.level === 1) { p.line(this.x0, this.y - 3, this.x0 + this.cw, this.y - 3, [0.85, 0.85, 0.88], 0.8); this.y += 4; }
        break;
      }
      case 'p':
        await this.runs(b.runs, STY.p.s, this.x0 + (b.indent || 0), this.cw - (b.indent || 0), STY.p.s * 1.42);
        this.y += STY.p.b;
        break;
      case 'quote': {
        const y0 = this.y;
        await this.runs(b.runs.map((r) => ({ ...r, i: true })), STY.p.s, this.x0 + 14, this.cw - 14, STY.p.s * 1.42, [0.3, 0.3, 0.35]);
        if (this.y > y0) p.rect(this.x0 + 2, Math.max(this.M, y0), 2.5, this.y - Math.max(this.M, y0), [0.75, 0.75, 0.8]);
        this.y += STY.p.b;
        break;
      }
      case 'list': {
        let i = b.start || 1;
        for (const it of b.items) {
          const ind = 18 + (it.depth || 0) * 16;
          await this.ensure(STY.li.s * 1.42);
          const mark = b.ordered ? `${i++}.` : (it.depth ? '◦' : '•');
          p.text(p.clean(mark) || '-', this.x0 + ind - 13, this.y + STY.li.s, 'r', STY.li.s);
          await this.runs(it.runs, STY.li.s, this.x0 + ind, this.cw - ind, STY.li.s * 1.42);
          this.y += STY.li.b;
        }
        this.y += 5;
        break;
      }
      case 'pre': {
        const s = b.size || 8.6, lh = s * 1.32;
        const cwid = p.measure('M', 'm', s);
        const max = Math.max(8, Math.floor((this.cw - 12) / cwid));
        const lines = String(b.text).replace(/\t/g, '    ').split(/\r?\n/);
        if (b.box !== false) this.y += 2;
        for (let raw of lines) {
          raw = p.clean(raw.replace(/[\x00-\x08\x0b-\x1f]/g, ''));
          do {
            await this.ensure(lh);
            if (b.box !== false) p.rect(this.x0, this.y, this.cw, lh, [0.955, 0.958, 0.965]);
            p.text(raw.slice(0, max), this.x0 + 6, this.y + s, 'm', s, [0.15, 0.15, 0.2]);
            raw = raw.slice(max);
            this.y += lh;
          } while (raw.length);
        }
        this.y += 8;
        break;
      }
      case 'hr':
        await this.ensure(14);
        p.line(this.x0, this.y + 6, this.x0 + this.cw, this.y + 6);
        this.y += 14;
        break;
      case 'break':
        await this.pageBreak();
        break;
      case 'img': {
        let img;
        try { img = await normImage(b.blob); } catch (e) { break; }
        let w = Math.min(this.cw, img.w * 0.75), h = (w * img.h) / img.w;
        const maxH = this.bottom - this.M;
        if (h > maxH) { h = maxH; w = (h * img.w) / img.h; }
        await this.ensure(h + 6);
        await p.image(img, this.x0 + (this.cw - w) / 2, this.y, w, h);
        this.y += h + 8;
        break;
      }
      case 'table':
        await this.table(b.rows, b.header !== false);
        break;
    }
  }

  async table(rows, header) {
    if (!rows.length) return;
    const p = this.p;
    const ncol = Math.min(60, Math.max(...rows.slice(0, 500).map((r) => r.length)));
    let s = ncol > 10 ? 6.8 : 8.4;
    const pad = 3;
    const sample = rows.slice(0, 300);
    let wid = [];
    for (let c = 0; c < ncol; c++) {
      let m = 12;
      for (const r of sample) m = Math.max(m, p.measure(p.clean(String(r[c] ?? '').slice(0, 80)), 'r', s));
      wid.push(Math.min(m + pad * 2 + 6, this.cw * 0.45));
    }
    const sum = wid.reduce((a, b) => a + b, 0);
    if (sum > this.cw) wid = wid.map((w) => Math.max(14, (w * this.cw) / sum));
    else wid = wid.map((w) => w * Math.min(this.cw / sum, 1.8));
    const tot = wid.reduce((a, b) => a + b, 0);
    const k = tot > this.cw ? this.cw / tot : 1;
    wid = wid.map((w) => w * k);
    const lh = s * 1.3;
    const drawRow = async (r, isHead) => {
      const cells = [];
      for (let c = 0; c < ncol; c++) cells.push(this.wrapRuns([{ text: String(r[c] ?? ''), b: isHead }], wid[c] - pad * 2, s).slice(0, 12));
      const rh = Math.max(1, ...cells.map((l) => l.length)) * lh + pad * 2;
      const before = this.y;
      await this.ensure(rh);
      if (this.y < before && header && !isHead && rows[0]) { await drawRow(rows[0], true); }
      if (isHead) p.rect(this.x0, this.y, tot * k, rh, [0.93, 0.94, 0.96]);
      let x = this.x0;
      cells.forEach((lines, c) => {
        lines.forEach((ln, li) => { let xx = x + pad; for (const sg of ln) { p.text(sg.t, xx, this.y + pad + li * lh + s, sg.f, s); xx += sg.w; } });
        x += wid[c];
      });
      p.line(this.x0, this.y + rh, this.x0 + tot * k, this.y + rh, [0.86, 0.86, 0.88], 0.4);
      this.y += rh;
    };
    for (let i = 0; i < rows.length; i++) {
      await drawRow(rows[i], header && i === 0);
      if (i % 200 === 0) await tick();
    }
    this.y += 10;
  }

  async all(blocks) { for (const b of blocks) await this.block(b); }
}

export async function blocksToPdf(blocks, opts = {}) {
  let sample = '';
  const walk = (b) => {
    if (sample.length > 200000) return;
    if (b.runs) sample += b.runs.map((r) => r.text).join('');
    if (b.text) sample += String(b.text).slice(0, 50000);
    if (b.items) b.items.forEach(walk);
    if (b.rows) sample += b.rows.slice(0, 200).flat().join(' ');
  };
  blocks.forEach(walk);
  const p = await makePainter(sample, opts.pageSize);
  const L = new Layout(p, opts);
  await L.ensure(0);
  await L.all(blocks);
  return p.finish();
}

// Stream a plain-text file of any size into pages, reading 2 MB at a time.
export async function textFileToPdf(file, opts = {}) {
  const head = new Uint8Array(await file.slice(0, 4).arrayBuffer());
  let label = 'utf-8';
  if (head[0] === 0xff && head[1] === 0xfe) label = 'utf-16le';
  else if (head[0] === 0xfe && head[1] === 0xff) label = 'utf-16be';
  else {
    try { new TextDecoder('utf-8', { fatal: true }).decode(await file.slice(0, 1 << 16).arrayBuffer(), { stream: true }); } catch (e) { label = 'windows-1252'; }
  }
  const dec = new TextDecoder(label);
  const sample = dec.decode(await file.slice(0, 1 << 16).arrayBuffer());
  const p = await makePainter(sample, opts.pageSize);
  const L = new Layout(p, opts);
  await L.ensure(0);
  const d2 = new TextDecoder(label);
  const CH = 2 << 20;
  let rest = '';
  for (let s = 0; s < file.size; s += CH) {
    const txt = rest + d2.decode(await file.slice(s, s + CH).arrayBuffer(), { stream: s + CH < file.size });
    const cut = s + CH < file.size ? txt.lastIndexOf('\n') : txt.length;
    rest = txt.slice(cut + 1);
    await L.block({ type: 'pre', text: txt.slice(0, Math.max(0, cut)), box: false, size: 8.8 });
    L.y -= 8;
    opts.onProgress && opts.onProgress(Math.min(1, (s + CH) / file.size));
  }
  if (rest) await L.block({ type: 'pre', text: rest, box: false, size: 8.8 });
  return p.finish();
}

export { sanitize, winAnsiSafe };
