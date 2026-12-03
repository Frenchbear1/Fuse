import { unzlibSync, inflateSync } from 'fflate';
import { NAME, NUM } from './lexer.js';

function inflate(data) {
  try {
    return unzlibSync(data);
  } catch (e) {
    try {
      return inflateSync(data.subarray(2));
    } catch (e2) {
      return inflateSync(data);
    }
  }
}

function unpredict(data, parms) {
  if (!(parms instanceof Map)) return data;
  const pred = parseInt(parms.get('/Predictor')?.v || '1');
  if (pred < 2) return data;
  const colors = parseInt(parms.get('/Colors')?.v || '1');
  const bpc = parseInt(parms.get('/BitsPerComponent')?.v || '8');
  const cols = parseInt(parms.get('/Columns')?.v || '1');
  const bpp = Math.max(1, Math.ceil((colors * bpc) / 8));
  const rowLen = Math.ceil((colors * bpc * cols) / 8);
  if (pred === 2) {
    const out = data.slice();
    for (let r = 0; r < out.length; r += rowLen)
      for (let i = bpp; i < rowLen && r + i < out.length; i++) out[r + i] = (out[r + i] + out[r + i - bpp]) & 255;
    return out;
  }
  const rows = Math.floor(data.length / (rowLen + 1));
  const out = new Uint8Array(rows * rowLen);
  let prev = new Uint8Array(rowLen);
  for (let r = 0; r < rows; r++) {
    const f = data[r * (rowLen + 1)];
    const src = data.subarray(r * (rowLen + 1) + 1, (r + 1) * (rowLen + 1));
    const cur = out.subarray(r * rowLen, (r + 1) * rowLen);
    for (let i = 0; i < rowLen; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      let v = src[i];
      if (f === 1) v += a;
      else if (f === 2) v += b;
      else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      cur[i] = v & 255;
    }
    prev = cur;
  }
  return out;
}

// Decode a (small) stream: used for object streams and xref streams only.
export function decodeStream(dict, data) {
  let filters = dict.get('/Filter');
  let parms = dict.get('/DecodeParms');
  if (!filters) return data;
  if (!Array.isArray(filters)) filters = [filters];
  if (!Array.isArray(parms)) parms = [parms];
  let out = data;
  filters.forEach((f, i) => {
    if (f.t !== NAME) return;
    if (f.v === '/FlateDecode' || f.v === '/Fl') out = unpredict(inflate(out), parms[i]);
    else throw new Error('Unsupported filter ' + f.v);
  });
  return out;
}

export function intOf(v, d = 0) {
  return v && v.t === NUM ? parseInt(v.v) : d;
}
