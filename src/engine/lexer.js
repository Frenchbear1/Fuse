// Minimal, allocation-light PDF lexer working over any byte source with at(i) -> byte | -1.
// Tokens keep their raw latin1 text so objects round-trip byte-exact.

export const NAME = 1, STR = 2, NUM = 3, REF = 4, KW = 5;

const WS = new Uint8Array(256);
[0, 9, 10, 12, 13, 32].forEach((c) => (WS[c] = 1));
const DL = new Uint8Array(256);
[40, 41, 60, 62, 91, 93, 123, 125, 47, 37].forEach((c) => (DL[c] = 1));
export { WS, DL };

export class Lexer {
  constructor(src, pos = 0) {
    this.s = src;
    this.p = pos;
    this.depth = 0;
  }
  ws() {
    const s = this.s;
    for (;;) {
      const c = s.at(this.p);
      if (c < 0) return;
      if (WS[c]) this.p++;
      else if (c === 37) {
        for (;;) {
          const d = s.at(++this.p);
          if (d < 0 || d === 10 || d === 13) break;
        }
      } else return;
    }
  }
  peek() {
    this.ws();
    return this.s.at(this.p);
  }
  regular() {
    const s = this.s;
    let out = '';
    for (;;) {
      const c = s.at(this.p);
      if (c < 0 || WS[c] || DL[c]) break;
      out += String.fromCharCode(c);
      this.p++;
      if (out.length > 4096) break;
    }
    return out;
  }
  value() {
    const s = this.s;
    const c = this.peek();
    if (c < 0) throw new Error('Unexpected end of data');
    if (++this.depth > 400) throw new Error('Object nesting too deep');
    try {
      if (c === 47) {
        this.p++;
        return { t: NAME, v: '/' + this.regular() };
      }
      if (c === 40) return { t: STR, v: this.literal() };
      if (c === 60) {
        if (s.at(this.p + 1) === 60) {
          this.p += 2;
          const m = new Map();
          for (;;) {
            const d = this.peek();
            if (d < 0) throw new Error('Unterminated dictionary');
            if (d === 62 && s.at(this.p + 1) === 62) {
              this.p += 2;
              break;
            }
            const k = this.value();
            if (k.t !== NAME) {
              // Junk inside dict: skip it.
              if (k.t === KW && (k.v === 'endobj' || k.v === 'stream')) throw new Error('Broken dictionary');
              continue;
            }
            const d2 = this.peek();
            if (d2 === 62 && s.at(this.p + 1) === 62) {
              m.set(k.v, { t: KW, v: 'null' });
              continue;
            }
            m.set(k.v, this.value());
          }
          return m;
        }
        // hex string
        let raw = '<';
        this.p++;
        for (;;) {
          const d = s.at(this.p++);
          if (d < 0) throw new Error('Unterminated hex string');
          raw += String.fromCharCode(d);
          if (d === 62) break;
        }
        return { t: STR, v: raw };
      }
      if (c === 91) {
        this.p++;
        const a = [];
        for (;;) {
          const d = this.peek();
          if (d < 0) throw new Error('Unterminated array');
          if (d === 93) {
            this.p++;
            break;
          }
          const v = this.value();
          if (v.t === KW && (v.v === 'endobj' || v.v === 'stream')) throw new Error('Broken array');
          a.push(v);
        }
        return a;
      }
      if ((c >= 48 && c <= 57) || c === 43 || c === 45 || c === 46) {
        const raw = this.regular();
        if (/^\d+$/.test(raw)) {
          const save = this.p;
          this.ws();
          const d = s.at(this.p);
          if (d >= 48 && d <= 57) {
            const g = this.regular();
            if (/^\d+$/.test(g)) {
              this.ws();
              if (s.at(this.p) === 82) {
                const e = s.at(this.p + 1);
                if (e < 0 || WS[e] || DL[e]) {
                  this.p++;
                  return { t: REF, n: +raw, g: +g };
                }
              }
            }
          }
          this.p = save;
        }
        return { t: NUM, v: raw || '0' };
      }
      if (DL[c]) {
        this.p++;
        return { t: KW, v: String.fromCharCode(c) };
      }
      return { t: KW, v: this.regular() };
    } finally {
      this.depth--;
    }
  }
  literal() {
    const s = this.s;
    let raw = '(';
    let depth = 1;
    this.p++;
    for (;;) {
      const d = s.at(this.p++);
      if (d < 0) throw new Error('Unterminated string');
      raw += String.fromCharCode(d);
      if (d === 92) {
        const e = s.at(this.p++);
        if (e < 0) throw new Error('Unterminated string');
        raw += String.fromCharCode(e);
      } else if (d === 40) depth++;
      else if (d === 41 && --depth === 0) break;
    }
    return raw;
  }
}

// Serialize an object tree. mapRef(ref) -> new object number, or 0/null for "null".
export function ser(v, mapRef) {
  if (Array.isArray(v)) {
    let s = '[';
    for (let i = 0; i < v.length; i++) s += (i ? ' ' : '') + ser(v[i], mapRef);
    return s + ']';
  }
  if (v instanceof Map) {
    let s = '<<';
    for (const [k, x] of v) s += k + ' ' + ser(x, mapRef) + '\n';
    return s + '>>';
  }
  if (v.t === REF) {
    const n = mapRef ? mapRef(v) : v.n;
    return n > 0 ? n + ' 0 R' : 'null';
  }
  return v.v;
}

export function latin1(s) {
  const a = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) a[i] = s.charCodeAt(i);
  return a;
}

export function num(v) {
  return v && v.t === NUM ? parseFloat(v.v) : NaN;
}

export function pdfString(text) {
  if (/^[\x20-\x7e]*$/.test(text)) return '(' + text.replace(/([\\()])/g, '\\$1') + ')';
  let h = '<FEFF';
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp > 0xffff) {
      const v = cp - 0x10000;
      h += (0xd800 + (v >> 10)).toString(16).padStart(4, '0') + (0xdc00 + (v & 0x3ff)).toString(16).padStart(4, '0');
    } else h += cp.toString(16).padStart(4, '0');
  }
  return h.toUpperCase() + '>';
}

export class ArraySrc {
  constructor(u8) {
    this.a = u8;
    this.size = u8.length;
  }
  at(i) {
    return i < this.a.length && i >= 0 ? this.a[i] : -1;
  }
  bytes(s, e) {
    return this.a.subarray(s, Math.min(e, this.a.length));
  }
}
