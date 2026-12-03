// Zero-copy PDF merger. Output is a list of parts: Uint8Array chunks (new dictionaries)
// and {src, start, end} references into the input files (stream payloads, never copied).
import { ser, latin1, pdfString, NAME, NUM, REF, KW } from './lexer.js';
import { PdfDoc } from './pdfdoc.js';

const FAN = 128;

export class Out {
  constructor(opts = {}) {
    this.parts = [];
    // blobify(parts) -> one opaque part. Lets the browser take ownership of packed bytes
    // (it pages big Blobs to disk) so JS memory stays flat even for huge outputs.
    this.blobify = opts.blobify || null;
    this.pending = 0;
    this.buf = new Uint8Array(1 << 20);
    this.bl = 0;
    this.pos = 0;
    this.offs = new Float64Array(4096);
    this.next = 1;
  }
  alloc() {
    return this.next++;
  }
  str(s) {
    if (this.bl + s.length > this.buf.length) {
      this.flush();
      if (s.length > this.buf.length) {
        this.parts.push(latin1(s));
        this.pos += s.length;
        return;
      }
    }
    const b = this.buf;
    let j = this.bl;
    for (let i = 0; i < s.length; i++) b[j++] = s.charCodeAt(i);
    this.bl = j;
    this.pos += s.length;
  }
  bytes(u8) {
    this.flush();
    this.parts.push(u8);
    this.pos += u8.length;
  }
  slice(src, start, end) {
    if (end <= start) return;
    this.flush();
    const last = this.parts[this.parts.length - 1];
    if (last && last.src === src && last.end === start) last.end = end;
    else this.parts.push({ src, start, end });
    this.pos += end - start;
  }
  // Copy small payloads inline: thousands of tiny file references make Blobs very slow
  copy(u8) {
    if (this.bl + u8.length > this.buf.length) this.flush();
    if (u8.length > this.buf.length) {
      this.parts.push(u8);
      this.pending += u8.length;
    } else {
      this.buf.set(u8, this.bl);
      this.bl += u8.length;
    }
    this.pos += u8.length;
    this.maybeBlobify();
  }
  flush() {
    if (this.bl) {
      this.parts.push(this.buf.slice(0, this.bl));
      this.pending += this.bl;
      this.bl = 0;
    }
  }
  maybeBlobify(force) {
    if (this.blobify && this.parts.length > 1 && (force || this.pending > 48 << 20 || this.parts.length > 4000)) {
      this.flush();
      this.parts = [this.blobify(this.parts)];
      this.pending = 0;
    }
  }
  begin(n) {
    if (n >= this.offs.length) {
      const o = new Float64Array(Math.max(n + 1, this.offs.length * 2));
      o.set(this.offs);
      this.offs = o;
    }
    this.offs[n] = this.pos;
    this.str(n + ' 0 obj\n');
  }
}

const RND = () => {
  let s = '';
  for (let i = 0; i < 16; i++) s += ((Math.random() * 256) | 0).toString(16).padStart(2, '0');
  return s;
};

export class Merger {
  constructor(opts = {}) {
    this.o = new Out(opts);
    this.copyMax = opts.copyMax ?? 65536;
    this.opts = opts;
    this.o.str('%PDF-1.7\n%\xE2\xE3\xCF\xD3\n');
    this.pageNums = [];
    this.leaves = [];
    this.outline = [];
    this.lastBox = null;
  }

  parentFor(i) {
    const L = (i / FAN) | 0;
    if (!this.leaves[L]) this.leaves[L] = this.o.alloc();
    return this.leaves[L];
  }

  // src: an opaque handle stored in output parts; read(start,end)->Uint8Array; size
  addPdf(src, read, size, { pages: sel = null, rotate = 0, title = null, onPage } = {}) {
    const doc = new PdfDoc(read, size);
    if (doc.encrypted) {
      const err = new Error('encrypted');
      err.code = 'ENCRYPTED';
      throw err;
    }
    const { pages, nodes } = doc.pages();
    if (!pages.length) throw new Error('No pages found');
    const pick = sel ? sel.filter((i) => i >= 0 && i < pages.length) : pages.map((_, i) => i);
    const o = this.o;
    const map = new Int32Array(doc.e.size + 1);
    const chosen = new Set();
    // pre-allocate selected pages so cross-page links survive
    const newNums = pick.map((i) => {
      const n = pages[i].num;
      if (!map[n]) {
        map[n] = o.alloc();
        chosen.add(n);
      }
      return map[n];
    });
    for (const n of nodes) if (!chosen.has(n) && n < map.length) map[n] = -1;
    const queue = [];
    const mapRef = (r) => {
      const n = r.n;
      if (n <= 0 || n >= map.length) return 0;
      let m = map[n];
      if (m === -1) return 0;
      if (!m) {
        if (!doc.e.kind[n] || doc.e.kind[n] === 3) return 0;
        m = map[n] = o.alloc();
        queue.push(n);
      }
      return m;
    };
    const written = new Set();
    let firstNum = 0;
    pick.forEach((pi, k) => {
      const pg = pages[pi];
      const m = newNums[k];
      if (written.has(m)) return;
      written.add(m);
      const d0 = doc.get({ t: REF, n: pg.num, g: 0 });
      const d = new Map();
      if (d0 instanceof Map) for (const [key, v] of d0) if (key !== '/Parent') d.set(key, v);
      for (const [key, v] of pg.inh) if (!d.has(key)) d.set(key, v);
      d.set('/Type', { t: NAME, v: '/Page' });
      if (!d.has('/MediaBox')) d.set('/MediaBox', [0, 0, 612, 792].map((x) => ({ t: NUM, v: '' + x })));
      if (!d.has('/Resources')) d.set('/Resources', new Map());
      if (rotate) {
        const r0 = doc.get(d.get('/Rotate'));
        const cur = r0 && r0.t === NUM ? parseInt(r0.v) : 0;
        d.set('/Rotate', { t: NUM, v: '' + ((((cur + rotate) % 360) + 360) % 360) });
      }
      const idx = this.pageNums.length;
      d.set('/Parent', { t: REF, n: -1, g: 0 });
      const parent = this.parentFor(idx);
      this.pageNums.push(m);
      if (!firstNum) firstNum = m;
      o.begin(m);
      o.str(ser(d, (r) => (r.n === -1 ? parent : mapRef(r))));
      o.str('\nendobj\n');
      this.lastBox = d.get('/MediaBox');
      this.lastBoxDoc = doc;
      this.drain(doc, queue, map, mapRef, src);
      onPage && onPage();
    });
    if (title != null && firstNum) this.outline.push({ title, page: firstNum });
    return { pages: pick.length, repaired: doc.repaired };
  }

  drain(doc, queue, map, mapRef, src) {
    const o = this.o;
    let head = 0;
    while (head < queue.length) {
      const n = queue[head++];
      const m = map[n];
      let obj = null;
      try {
        obj = doc.obj(n);
      } catch (e) {}
      o.begin(m);
      if (!obj) {
        o.str('null\nendobj\n');
        continue;
      }
      let v = obj.value;
      if (obj.stream) {
        const d = new Map(v);
        d.set('/Length', { t: NUM, v: '' + obj.stream.len });
        o.str(ser(d, mapRef));
        o.str('\nstream\n');
        if (obj.stream.len <= this.copyMax) o.copy(doc.src.copy(obj.stream.start, obj.stream.start + obj.stream.len));
        else o.slice(src, obj.stream.start, obj.stream.start + obj.stream.len);
        o.str('\nendstream\nendobj\n');
      } else {
        o.str(ser(v, mapRef));
        o.str('\nendobj\n');
      }
    }
    queue.length = 0;
  }

  // Blank page (for duplex padding)
  addBlank() {
    const m = this.o.alloc();
    const idx = this.pageNums.length;
    const parent = this.parentFor(idx);
    this.pageNums.push(m);
    let box = '[0 0 612 792]';
    if (Array.isArray(this.lastBox)) {
      try {
        const vals = this.lastBox.map((x) => this.lastBoxDoc.get(x)).map((x) => x.v);
        if (vals.length === 4) box = '[' + vals.join(' ') + ']';
      } catch (e) {}
    }
    this.o.begin(m);
    this.o.str(`<</Type/Page/Parent ${parent} 0 R/MediaBox ${box}/Resources<<>>>>\nendobj\n`);
  }

  get pageCount() {
    return this.pageNums.length;
  }

  finish() {
    const o = this.o;
    if (!this.pageNums.length) throw new Error('Nothing to merge');
    // leaves
    let level = this.leaves.map((num, L) => ({
      num,
      kids: this.pageNums.slice(L * FAN, (L + 1) * FAN),
      count: Math.min(FAN, this.pageNums.length - L * FAN),
    }));
    let isLeaf = true;
    let root;
    for (;;) {
      if (level.length === 1) {
        root = level[0];
        this.writeNode(root, 0, isLeaf);
        break;
      }
      const up = [];
      for (let i = 0; i < level.length; i += FAN) {
        const group = level.slice(i, i + FAN);
        up.push({ num: o.alloc(), kids: group.map((g) => g.num), count: group.reduce((a, g) => a + g.count, 0), group });
      }
      for (const u of up) for (const g of u.group) this.writeNode(g, u.num, isLeaf);
      isLeaf = false;
      level = up;
    }
    // outlines
    let outlines = 0;
    if (this.outline.length) {
      outlines = o.alloc();
      const nums = this.outline.map(() => o.alloc());
      this.outline.forEach((it, i) => {
        o.begin(nums[i]);
        let s = `<</Title ${pdfString(it.title)}/Parent ${outlines} 0 R/Dest[${it.page} 0 R/XYZ null null null]`;
        if (i > 0) s += `/Prev ${nums[i - 1]} 0 R`;
        if (i < nums.length - 1) s += `/Next ${nums[i + 1]} 0 R`;
        o.str(s + '>>\nendobj\n');
      });
      o.begin(outlines);
      o.str(`<</Type/Outlines/First ${nums[0]} 0 R/Last ${nums[nums.length - 1]} 0 R/Count ${nums.length}>>\nendobj\n`);
    }
    const cat = o.alloc();
    o.begin(cat);
    o.str(`<</Type/Catalog/Pages ${root.num} 0 R` + (outlines ? `/Outlines ${outlines} 0 R/PageMode/UseOutlines` : '') + '>>\nendobj\n');
    const info = o.alloc();
    o.begin(info);
    const d = new Date();
    const pad = (x) => String(x).padStart(2, '0');
    const date = `D:${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
    let inf = `<</Producer (Fuse PDF Merger)/CreationDate (${date})/ModDate (${date})`;
    if (this.opts.title) inf += `/Title ${pdfString(this.opts.title)}`;
    if (this.opts.author) inf += `/Author ${pdfString(this.opts.author)}`;
    o.str(inf + '>>\nendobj\n');
    // xref stream
    const xn = o.alloc();
    const xoff = o.pos;
    o.offs[xn] = xoff;
    const size = o.next;
    let ow = 4;
    while (2 ** (8 * ow) <= xoff) ow++;
    const rec = 1 + ow + 2;
    const data = new Uint8Array(size * rec);
    for (let n = 0; n < size; n++) {
      let p = n * rec;
      if (n === 0) {
        data[p] = 0;
        data[p + rec - 2] = 255;
        data[p + rec - 1] = 255;
        continue;
      }
      data[p++] = 1;
      let v = o.offs[n];
      for (let i = ow - 1; i >= 0; i--) {
        data[p + i] = v % 256;
        v = Math.floor(v / 256);
      }
    }
    const id = RND();
    o.str(`${xn} 0 obj\n<</Type/XRef/Size ${size}/W[1 ${ow} 2]/Root ${cat} 0 R/Info ${info} 0 R/ID[<${id}><${id}>]/Length ${data.length}>>\nstream\n`);
    o.bytes(data);
    o.str(`\nendstream\nendobj\nstartxref\n${xoff}\n%%EOF\n`);
    o.flush();
    o.maybeBlobify(true);
    return { parts: o.parts, size: o.pos, pages: this.pageNums.length };
  }

  writeNode(node, parent, isLeaf) {
    const o = this.o;
    o.begin(node.num);
    let s = `<</Type/Pages/Count ${node.count}`;
    if (parent) s += `/Parent ${parent} 0 R`;
    s += '/Kids[';
    for (let i = 0; i < node.kids.length; i++) s += (i ? ' ' : '') + node.kids[i] + ' 0 R';
    o.str(s + ']>>\nendobj\n');
  }
}

export function inspectPdf(read, size) {
  const doc = new PdfDoc(read, size);
  return { pages: doc.encrypted ? 0 : doc.pageCountFast(), encrypted: !!doc.encrypted, repaired: doc.repaired };
}

// Parse "1-3, 5, 8-" into zero-based indices
export function parseRange(str, total) {
  if (!str || !str.trim()) return null;
  const out = [];
  for (const part of str.split(/[,;\s]+/)) {
    if (!part) continue;
    const m = /^(\d*)\s*-\s*(\d*)$/.exec(part);
    if (m) {
      let a = m[1] ? +m[1] : 1, b = m[2] ? +m[2] : total;
      if (a <= b) for (let i = a; i <= b; i++) out.push(i - 1);
      else for (let i = a; i >= b; i--) out.push(i - 1);
    } else if (/^\d+$/.test(part)) out.push(+part - 1);
  }
  return out.filter((i) => i >= 0 && i < total);
}
