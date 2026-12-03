// Tiny PDF writer that assembles a Blob from parts. Image/attachment payloads are
// Blob slices of the original files, so nothing big is ever copied into memory.
import { pdfString } from '../engine/lexer.js';

export const winAnsiSafe = (s) =>
  s.replace(/[^\x20-\x7e\xa0-\xff]/g, (c) => ({ '‘': "'", '’': "'", '“': '"', '”': '"', '–': '-', '—': '-', '…': '...' })[c] || '?');

const esc = (s) => '(' + winAnsiSafe(s).replace(/([\\()])/g, '\\$1') + ')';

export class MiniPdf {
  constructor() {
    this.parts = ['%PDF-1.7\n%\xE2\xE3\xCF\xD3\n'];
    this.pos = this.parts[0].length;
    this.offs = [];
    this.n = 3; // 1 catalog, 2 pages
    this.kids = [];
    this.font = 0;
  }
  alloc() {
    return this.n++;
  }
  push(p) {
    this.parts.push(p);
    this.pos += typeof p === 'string' ? p.length : p.size ?? p.length;
  }
  obj(num, dict, stream) {
    this.offs[num] = this.pos;
    if (stream == null) return this.push(`${num} 0 obj\n${dict}\nendobj\n`);
    const len = typeof stream === 'string' ? stream.length : stream.size ?? stream.length;
    this.push(`${num} 0 obj\n${dict.replace(/>>$/, `/Length ${len}>>`)}\nstream\n`);
    this.push(stream);
    this.push('\nendstream\nendobj\n');
  }
  helv() {
    if (!this.font) {
      this.font = this.alloc();
      this.obj(this.font, '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>');
      this.fontB = this.alloc();
      this.obj(this.fontB, '<</Type/Font/Subtype/Type1/BaseFont/Helvetica-Bold/Encoding/WinAnsiEncoding>>');
    }
  }
  // img: {w,h, filter, cs, bpc, parms, data (Blob|Uint8Array|string), smask?}
  image(img) {
    let smask = '';
    if (img.smask) {
      const s = this.image(img.smask);
      smask = `/SMask ${s} 0 R`;
    }
    const n = this.alloc();
    let d = `<</Type/XObject/Subtype/Image/Width ${img.w}/Height ${img.h}/ColorSpace ${img.cs}/BitsPerComponent ${img.bpc || 8}`;
    if (img.filter) d += `/Filter/${img.filter}`;
    if (img.parms) d += `/DecodeParms${img.parms}`;
    if (img.decode) d += `/Decode${img.decode}`;
    this.obj(n, d + smask + '>>', img.data);
    return n;
  }
  // page: {w,h, draws: [{img (obj num), x,y,w,h}], texts:[{x,y,size,bold,text}], attach: {blob,name,mime}}
  page({ w, h, draws = [], texts = [], ops = '', attach = null, rects = [] }) {
    let content = ops;
    const xo = [];
    draws.forEach((d, i) => {
      const m = d.m || [d.w, 0, 0, d.h, d.x, d.y];
      content += `q ${m.map((v) => +v.toFixed(3)).join(' ')} cm /I${i} Do Q\n`;
      xo.push(`/I${i} ${d.img} 0 R`);
    });
    for (const r of rects) content += `q ${r.color} rg ${r.x} ${r.y} ${r.w} ${r.h} re f Q\n`;
    if (texts.length) {
      this.helv();
      for (const t of texts)
        content += `BT ${t.color || '0.1 0.1 0.12'} rg /${t.bold ? 'FB' : 'F'} ${t.size} Tf ${t.x} ${t.y} Td ${esc(t.text)} Tj ET\n`;
    }
    const c = this.alloc();
    this.obj(c, '<<>>', content);
    let annots = '';
    if (attach) {
      const ef = this.alloc();
      const mime = attach.mime ? `/Subtype/${attach.mime.replace(/[^a-zA-Z0-9.+-]/g, (ch) => '#' + ch.charCodeAt(0).toString(16).padStart(2, '0'))}` : '';
      this.obj(ef, `<</Type/EmbeddedFile${mime}/Params<</Size ${attach.blob.size}>>>>`, attach.blob);
      const an = this.alloc();
      const nm = pdfString(attach.name);
      const r = attach.rect || [w - 80, h - 80, w - 56, h - 56];
      this.obj(an, `<</Type/Annot/Subtype/FileAttachment/Rect[${r.join(' ')}]/Name/Paperclip/Contents ${nm}/T ${nm}/FS<</Type/Filespec/F ${nm}/UF ${nm}/EF<</F ${ef} 0 R/UF ${ef} 0 R>>>>/F 4>>`);
      annots = `/Annots[${an} 0 R]`;
    }
    const p = this.alloc();
    const fonts = texts.length ? `/Font<</F ${this.font} 0 R/FB ${this.fontB} 0 R>>` : '';
    this.obj(p, `<</Type/Page/Parent 2 0 R/MediaBox[0 0 ${+w.toFixed(2)} ${+h.toFixed(2)}]/Contents ${c} 0 R/Resources<<${fonts}/XObject<<${xo.join('')}>>>>${annots}>>`);
    this.kids.push(p);
    return p;
  }
  get pageCount() {
    return this.kids.length;
  }
  toBlob() {
    this.obj(2, `<</Type/Pages/Count ${this.kids.length}/Kids[${this.kids.map((k) => k + ' 0 R').join(' ')}]>>`);
    this.obj(1, '<</Type/Catalog/Pages 2 0 R>>');
    const x = this.pos;
    let t = `xref\n0 ${this.n}\n0000000000 65535 f \n`;
    for (let i = 1; i < this.n; i++) t += String(this.offs[i] || 0).padStart(10, '0') + ' 00000 n \n';
    t += `trailer\n<</Size ${this.n}/Root 1 0 R>>\nstartxref\n${x}\n%%EOF\n`;
    this.push(t);
    const parts = this.parts.map((p) => (typeof p === 'string' ? latin1(p) : p));
    return new Blob(parts, { type: 'application/pdf' });
  }
}

function latin1(s) {
  const a = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) a[i] = s.charCodeAt(i) & 255;
  return a;
}

// --- JPEG: parse header only, embed bytes untouched (DCTDecode) ---
export async function jpegInfo(blob) {
  const head = new Uint8Array(await blob.slice(0, Math.min(blob.size, 1 << 18)).arrayBuffer());
  if (head[0] !== 0xff || head[1] !== 0xd8) return null;
  let p = 2, orient = 1, adobe = false;
  while (p + 9 < head.length) {
    if (head[p] !== 0xff) { p++; continue; }
    const m = head[p + 1];
    const len = (head[p + 2] << 8) | head[p + 3];
    if (m === 0xe1 && head[p + 4] === 0x45 && head[p + 5] === 0x78) orient = exifOrientation(head, p + 10) || 1;
    if (m === 0xee) adobe = true;
    if ((m >= 0xc0 && m <= 0xcf) && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      return { h: (head[p + 5] << 8) | head[p + 6], w: (head[p + 7] << 8) | head[p + 8], comps: head[p + 9], orient, adobe, progressive: m === 0xc2 };
    }
    p += 2 + len;
  }
  return null;
}

function exifOrientation(b, t) {
  try {
    const le = b[t] === 0x49;
    const r16 = (o) => (le ? b[o] | (b[o + 1] << 8) : (b[o] << 8) | b[o + 1]);
    const r32 = (o) => (le ? (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16)) + b[o + 3] * 16777216 : b[o] * 16777216 + ((b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]));
    const ifd = t + r32(t + 4);
    const n = r16(ifd);
    for (let i = 0; i < n; i++) {
      const e = ifd + 2 + i * 12;
      if (r16(e) === 0x112) return r16(e + 8);
    }
  } catch (e) {}
  return 1;
}

// --- PNG: embed IDAT zlib data untouched when the format allows it ---
export async function pngInfo(blob) {
  if (blob.size > 2 ** 31) return null;
  const sig = new Uint8Array(await blob.slice(0, 33).arrayBuffer());
  if (sig[0] !== 0x89 || sig[1] !== 0x50) return null;
  const dv = new DataView(sig.buffer);
  const w = dv.getUint32(16), h = dv.getUint32(20), bd = sig[24], ct = sig[25], il = sig[28];
  if (il !== 0 || ct === 4 || ct === 6 || bd === 16) return { w, h, direct: false };
  // walk chunks via small header reads
  let p = 8;
  const idat = [];
  let plte = null, trns = false;
  while (p + 12 <= blob.size) {
    const hd = new DataView(await blob.slice(p, p + 8).arrayBuffer());
    const len = hd.getUint32(0);
    const type = String.fromCharCode(hd.getUint8(4), hd.getUint8(5), hd.getUint8(6), hd.getUint8(7));
    if (type === 'IDAT') idat.push(blob.slice(p + 8, p + 8 + len));
    else if (type === 'PLTE') plte = new Uint8Array(await blob.slice(p + 8, p + 8 + len).arrayBuffer());
    else if (type === 'tRNS') trns = true;
    else if (type === 'IEND') break;
    p += 12 + len;
  }
  if (trns || !idat.length) return { w, h, direct: false };
  const colors = ct === 2 ? 3 : 1;
  let cs = ct === 2 ? '/DeviceRGB' : '/DeviceGray';
  if (ct === 3) {
    if (!plte) return { w, h, direct: false };
    let hex = '';
    for (const b of plte) hex += b.toString(16).padStart(2, '0');
    cs = `[/Indexed/DeviceRGB ${plte.length / 3 - 1}<${hex}>]`;
  }
  return {
    w, h, direct: true,
    img: { w, h, cs, bpc: bd, filter: 'FlateDecode', parms: `<</Predictor 15/Colors ${colors}/BitsPerComponent ${bd}/Columns ${w}>>`, data: new Blob(idat) },
  };
}

// Placement matrix that honours EXIF orientation for a box (x,y,dw,dh) in display space
export function orientMatrix(o, x, y, dw, dh) {
  if (o === 3 || o === 4) return [-dw, 0, 0, -dh, x + dw, y + dh];
  if (o === 6 || o === 5) return [0, -dh, dw, 0, x, y + dh];
  if (o === 8 || o === 7) return [0, dh, -dw, 0, x + dw, y];
  return [dw, 0, 0, dh, x, y];
}
