// Random-access PDF reader. Never loads the file: it pulls small blocks on demand
// through a synchronous read(start, end) -> Uint8Array function.
import { Lexer, ArraySrc, NAME, NUM, REF, KW } from './lexer.js';
import { decodeStream, intOf } from './decode.js';

const BLOCK = 65536;

export class BlockSrc {
  constructor(read, size) {
    this.read = read;
    this.size = size;
    this.cache = new Map();
    this.lastB = -1;
    this.last = null;
    this.reads = 0;
  }
  block(b) {
    let blk = this.cache.get(b);
    if (!blk) {
      const s = b * BLOCK;
      blk = this.read(s, Math.min(this.size, s + BLOCK));
      this.reads++;
      if (this.cache.size > 64) this.cache.delete(this.cache.keys().next().value);
      this.cache.set(b, blk);
    }
    return blk;
  }
  at(i) {
    if (i < 0 || i >= this.size) return -1;
    const b = (i / BLOCK) | 0;
    if (b !== this.lastB) {
      this.last = this.block(b);
      this.lastB = b;
    }
    return this.last[i - b * BLOCK];
  }
  bytes(s, e) {
    e = Math.min(e, this.size);
    return e > s ? this.read(s, e) : new Uint8Array(0);
  }
  // Copy a small range using cached blocks (usually zero extra reads)
  copy(s, e) {
    e = Math.min(e, this.size);
    const out = new Uint8Array(Math.max(0, e - s));
    let p = s;
    while (p < e) {
      const b = (p / BLOCK) | 0;
      const blk = this.block(b);
      const off = p - b * BLOCK;
      const n = Math.min(blk.length - off, e - p);
      out.set(blk.subarray(off, off + n), p - s);
      p += n;
    }
    return out;
  }
}

class Entries {
  constructor(n) {
    this.kind = new Uint8Array(n); // 0 unset, 1 offset, 2 in objstm, 3 free
    this.off = new Float64Array(n);
    this.idx = new Uint32Array(n);
  }
  grow(n) {
    if (n < this.kind.length) return;
    let c = this.kind.length || 16;
    while (c <= n) c *= 2;
    const k = new Uint8Array(c); k.set(this.kind); this.kind = k;
    const o = new Float64Array(c); o.set(this.off); this.off = o;
    const x = new Uint32Array(c); x.set(this.idx); this.idx = x;
  }
  set(n, kind, off, idx = 0, force = false) {
    if (n < 0 || n > 50_000_000) return;
    this.grow(n);
    if (this.kind[n] && !force) return;
    this.kind[n] = kind;
    this.off[n] = off;
    this.idx[n] = idx;
  }
  get size() {
    return this.kind.length;
  }
}

const enc = (s) => {
  const a = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) a[i] = s.charCodeAt(i);
  return a;
};
const decLatin = new TextDecoder('latin1');

export class PdfDoc {
  constructor(read, size) {
    this.src = new BlockSrc(read, size);
    this.size = size;
    this.e = new Entries(1024);
    this.stmCache = new Map();
    this.trailer = null;
    this.repaired = false;
    this.open();
  }

  open() {
    try {
      const sx = this.findStartXref();
      this.trailer = this.parseXref(sx);
      if (!this.trailer || !this.trailer.get('/Root')) throw new Error('No root');
      // sanity check the catalog
      const root = this.get(this.trailer.get('/Root'));
      if (!(root instanceof Map)) throw new Error('Bad root');
    } catch (err) {
      this.reconstruct();
    }
    if (this.trailer.get('/Encrypt')) this.encrypted = true;
  }

  findStartXref() {
    let tail = 2048;
    while (tail <= 1 << 20) {
      const start = Math.max(0, this.size - tail);
      const txt = decLatin.decode(this.src.bytes(start, this.size));
      const i = txt.lastIndexOf('startxref');
      if (i >= 0) {
        const m = /startxref\s+(\d+)/.exec(txt.slice(i));
        if (m) return +m[1];
      }
      if (start === 0) break;
      tail *= 4;
    }
    throw new Error('startxref not found');
  }

  parseXref(off) {
    const seen = new Set();
    let first = null;
    while (off != null && off >= 0 && off < this.size && !seen.has(off)) {
      seen.add(off);
      const trailer = this.parseXrefSection(off);
      if (!first) first = trailer;
      const xs = trailer.get('/XRefStm');
      if (xs && xs.t === NUM) {
        try {
          this.parseXrefSection(+xs.v);
        } catch (e) {}
      }
      const prev = trailer.get('/Prev');
      off = prev && prev.t === NUM ? +prev.v : null;
    }
    return first;
  }

  parseXrefSection(off) {
    const L = new Lexer(this.src, off);
    L.ws();
    const save = L.p;
    const tok = L.regular();
    if (tok === 'xref') {
      for (;;) {
        L.ws();
        const p = L.p;
        const t = L.regular();
        if (t === 'trailer') break;
        if (!/^\d+$/.test(t)) throw new Error('Bad xref table');
        L.ws();
        const count = +L.regular();
        let start = +t;
        for (let i = 0; i < count; i++) {
          L.ws();
          const o = L.regular();
          L.ws();
          L.regular();
          L.ws();
          const f = L.regular();
          if (i === 0 && start === 1 && o === '0000000000' && f === 'f') start = 0; // common off-by-one bug
          const n = start + i;
          if (f === 'n') this.e.set(n, 1, +o);
          else this.e.set(n, 3, 0);
        }
        if (L.p === p) throw new Error('xref stuck');
      }
      const trailer = L.value();
      if (!(trailer instanceof Map)) throw new Error('Bad trailer');
      return trailer;
    }
    L.p = save;
    // xref stream
    const obj = this.readAt(off);
    if (!obj || !obj.stream) throw new Error('Bad xref stream');
    const d = obj.value;
    const data = decodeStream(d, this.src.bytes(obj.stream.start, obj.stream.start + obj.stream.len));
    const W = d.get('/W').map((x) => intOf(x));
    const size = intOf(d.get('/Size'));
    const index = d.get('/Index') ? d.get('/Index').map((x) => intOf(x)) : [0, size];
    const rec = W[0] + W[1] + W[2];
    let p = 0;
    const field = (w, def) => {
      if (!w) return def;
      let v = 0;
      for (let i = 0; i < w; i++) v = v * 256 + data[p++];
      return v;
    };
    for (let k = 0; k < index.length; k += 2) {
      const start = index[k], cnt = index[k + 1];
      for (let i = 0; i < cnt && p + rec <= data.length; i++) {
        const type = field(W[0], 1);
        const a = field(W[1], 0);
        const b = field(W[2], 0);
        if (type === 1) this.e.set(start + i, 1, a);
        else if (type === 2) this.e.set(start + i, 2, a, b);
        else if (type === 0) this.e.set(start + i, 3, 0);
      }
    }
    return d;
  }

  // Full scan of the file: used only when the xref is missing or broken.
  reconstruct() {
    this.repaired = true;
    this.e = new Entries(1024);
    this.stmCache.clear();
    const CH = 4 << 20, OV = 256;
    const re = /(\d{1,10})[ \t\r\n\f\0]+(\d{1,5})[ \t\r\n\f\0]+obj\b/g;
    let trailer = null;
    const stms = [];
    let catalog = 0;
    for (let s = 0; s < this.size; s += CH) {
      const e = Math.min(this.size, s + CH + OV);
      const txt = decLatin.decode(this.src.bytes(s, e));
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(txt))) {
        const at = s + m.index;
        if (m.index >= CH) break;
        if (m.index > 0) {
          const c = txt.charCodeAt(m.index - 1);
          if (c >= 48 && c <= 57) continue;
        }
        const n = +m[1];
        this.e.set(n, 1, at, 0, true);
        const look = txt.slice(m.index, m.index + 400);
        if (/\/Type\s*\/ObjStm/.test(look)) stms.push(n);
        if (/\/Type\s*\/Catalog/.test(look)) catalog = n;
      }
      let t = txt.indexOf('trailer');
      while (t >= 0 && t < CH) {
        try {
          const L = new Lexer(this.src, s + t + 7);
          const d = L.value();
          if (d instanceof Map && d.get('/Root')) trailer = d;
        } catch (err) {}
        t = txt.indexOf('trailer', t + 7);
      }
    }
    for (const n of stms) {
      try {
        const st = this.objStm(n);
        st.nums.forEach((num, i) => {
          if (!this.e.kind[num] || this.e.kind[num] === 3) this.e.set(num, 2, n, i, true);
        });
      } catch (err) {}
    }
    if (!trailer || !(this.get(trailer.get('/Root')) instanceof Map)) {
      if (!catalog) throw new Error('This PDF is too damaged to read (no catalog).');
      trailer = new Map([['/Root', { t: REF, n: catalog, g: 0 }]]);
    }
    this.trailer = trailer;
  }

  // Read "n g obj <value> [stream]" at a byte offset.
  readAt(off) {
    const L = new Lexer(this.src, off);
    const n = L.value();
    L.value();
    const kw = L.value();
    if (n.t !== NUM || kw.t !== KW || kw.v !== 'obj') return null;
    const value = L.value();
    let stream = null;
    if (value instanceof Map) {
      const save = L.p;
      L.ws();
      if (L.regular() === 'stream') {
        let p = L.p;
        if (this.src.at(p) === 13) p++;
        if (this.src.at(p) === 10) p++;
        let len = this.length(value.get('/Length'));
        if (!(len >= 0) || !this.endsAt(p + len)) len = this.searchEnd(p);
        stream = { start: p, len };
      } else L.p = save;
    }
    return { num: +n.v, value, stream };
  }

  length(v) {
    if (!v) return NaN;
    if (v.t === REF) {
      try {
        v = this.get(v);
      } catch (e) {
        return NaN;
      }
    }
    return v && v.t === NUM ? parseInt(v.v) : NaN;
  }

  endsAt(p) {
    if (p > this.size) return false;
    const src = this.src;
    let i = p, c;
    while ((c = src.at(i)) === 10 || c === 13 || c === 32 || c === 9 || c === 0 || c === 12) if (++i - p > 16) return false;
    const w = 'endstream';
    for (let k = 0; k < w.length; k++) if (src.at(i + k) !== w.charCodeAt(k)) return false;
    return true;
  }

  searchEnd(p) {
    const CH = 1 << 20;
    for (let s = p; s < this.size; s += CH - 16) {
      const t = decLatin.decode(this.src.bytes(s, Math.min(this.size, s + CH)));
      const i = t.indexOf('endstream');
      if (i >= 0) {
        let e = s + i;
        const b1 = this.src.at(e - 1), b2 = this.src.at(e - 2);
        if (b1 === 10) e -= b2 === 13 ? 2 : 1;
        else if (b1 === 13) e -= 1;
        return Math.max(0, e - p);
      }
    }
    return Math.max(0, this.size - p);
  }

  objStm(n) {
    let st = this.stmCache.get(n);
    if (st) return st;
    const kind = this.e.kind[n];
    if (kind !== 1) throw new Error('Object stream missing');
    const o = this.readAt(this.e.off[n]);
    const data = decodeStream(o.value, this.src.bytes(o.stream.start, o.stream.start + o.stream.len));
    const N = intOf(o.value.get('/N'));
    const first = intOf(o.value.get('/First'));
    const asrc = new ArraySrc(data);
    const L = new Lexer(asrc, 0);
    const nums = [], offs = [];
    for (let i = 0; i < N; i++) {
      nums.push(intOf(L.value()));
      offs.push(intOf(L.value()) + first);
    }
    st = { asrc, nums, offs };
    if (this.stmCache.size > 6) this.stmCache.delete(this.stmCache.keys().next().value);
    this.stmCache.set(n, st);
    return st;
  }

  // Resolve object number -> {value, stream}
  obj(n) {
    if (n <= 0 || n >= this.e.size) return null;
    const k = this.e.kind[n];
    if (k === 1) {
      let o = null;
      try {
        o = this.readAt(this.e.off[n]);
      } catch (e) {}
      if (!o || o.num !== n) {
        if (!this.repaired) {
          this.reconstruct();
          return this.obj(n);
        }
        return null;
      }
      return o;
    }
    if (k === 2) {
      const st = this.objStm(this.e.off[n]);
      let i = this.e.idx[n];
      if (st.nums[i] !== n) i = st.nums.indexOf(n);
      if (i < 0) return null;
      const L = new Lexer(st.asrc, st.offs[i]);
      return { num: n, value: L.value(), stream: null };
    }
    return null;
  }

  get(v) {
    let guard = 0;
    while (v && v.t === REF && guard++ < 32) {
      const o = this.obj(v.n);
      v = o ? o.value : null;
    }
    return v;
  }

  // Walk the page tree. Returns [{num, inh: Map}] plus the set of page-tree node numbers.
  pages() {
    const root = this.get(this.trailer.get('/Root'));
    const nodes = new Set();
    const out = [];
    const INH = ['/Resources', '/MediaBox', '/CropBox', '/Rotate'];
    const stack = [{ ref: root.get('/Pages'), inh: new Map() }];
    while (stack.length) {
      const { ref, inh } = stack.pop();
      if (!ref || ref.t !== REF || nodes.has(ref.n)) continue;
      const node = this.get(ref);
      if (!(node instanceof Map)) continue;
      const type = node.get('/Type');
      const kids = this.get(node.get('/Kids'));
      if (Array.isArray(kids) && !(type && type.v === '/Page')) {
        nodes.add(ref.n);
        const inh2 = new Map(inh);
        for (const k of INH) if (node.has(k)) inh2.set(k, node.get(k));
        for (let i = kids.length - 1; i >= 0; i--) stack.push({ ref: kids[i], inh: inh2 });
      } else {
        nodes.add(ref.n);
        out.push({ num: ref.n, inh });
      }
      if (nodes.size > 20_000_000) break;
    }
    return { pages: out, nodes };
  }

  pageCountFast() {
    try {
      const root = this.get(this.trailer.get('/Root'));
      const p = this.get(root.get('/Pages'));
      const c = this.get(p.get('/Count'));
      if (c && c.t === NUM) return parseInt(c.v);
    } catch (e) {}
    return this.pages().pages.length;
  }
}

export { enc };
