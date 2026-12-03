// Store-only ZIP writer (with ZIP64). Entry data is referenced, not copied.
const T = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  T[n] = c;
}
export function crc32(u8, crc = 0) {
  let c = ~crc;
  for (let i = 0; i < u8.length; i++) c = T[(c ^ u8[i]) & 255] ^ (c >>> 8);
  return ~c >>> 0;
}

const enc = new TextEncoder();
function dosTime(d) {
  d = d ? new Date(d) : new Date();
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: (Math.max(0, d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}
const u64 = (dv, o, v) => { dv.setUint32(o, v % 4294967296, true); dv.setUint32(o + 4, Math.floor(v / 4294967296), true); };

// entries: [{name, data: Blob|Uint8Array, size, crc, date}] -> array of Blob parts
export function zipParts(entries) {
  const parts = [];
  const central = [];
  let off = 0;
  const M = 0xffffffff;
  for (const e of entries) {
    const name = enc.encode(e.name);
    const big = e.size >= M || off >= M;
    const { time, date } = dosTime(e.date);
    const lh = new Uint8Array(30 + name.length + (big ? 20 : 0));
    const dv = new DataView(lh.buffer);
    dv.setUint32(0, 0x04034b50, true);
    dv.setUint16(4, big ? 45 : 20, true);
    dv.setUint16(6, 0x0800, true);
    dv.setUint16(8, 0, true);
    dv.setUint16(10, time, true);
    dv.setUint16(12, date, true);
    dv.setUint32(14, e.crc, true);
    dv.setUint32(18, big ? M : e.size, true);
    dv.setUint32(22, big ? M : e.size, true);
    dv.setUint16(26, name.length, true);
    dv.setUint16(28, big ? 20 : 0, true);
    lh.set(name, 30);
    if (big) {
      dv.setUint16(30 + name.length, 1, true);
      dv.setUint16(32 + name.length, 16, true);
      u64(dv, 34 + name.length, e.size);
      u64(dv, 42 + name.length, e.size);
    }
    parts.push(lh, e.data);
    central.push({ name, e, off, big: big || off >= M, time, date });
    off += lh.length + e.size;
  }
  const cdStart = off;
  let cdSize = 0;
  for (const c of central) {
    const ex = c.big ? 28 : 0;
    const h = new Uint8Array(46 + c.name.length + ex);
    const dv = new DataView(h.buffer);
    dv.setUint32(0, 0x02014b50, true);
    dv.setUint16(4, 45, true);
    dv.setUint16(6, c.big ? 45 : 20, true);
    dv.setUint16(8, 0x0800, true);
    dv.setUint16(12, c.time, true);
    dv.setUint16(14, c.date, true);
    dv.setUint32(16, c.e.crc, true);
    dv.setUint32(20, c.big ? M : c.e.size, true);
    dv.setUint32(24, c.big ? M : c.e.size, true);
    dv.setUint16(28, c.name.length, true);
    dv.setUint16(30, ex, true);
    dv.setUint32(42, c.big ? M : c.off, true);
    h.set(c.name, 46);
    if (c.big) {
      const p = 46 + c.name.length;
      dv.setUint16(p, 1, true);
      dv.setUint16(p + 2, 24, true);
      u64(dv, p + 4, c.e.size);
      u64(dv, p + 12, c.e.size);
      u64(dv, p + 20, c.off);
    }
    parts.push(h);
    cdSize += h.length;
  }
  const n = central.length;
  const z64 = cdStart + cdSize >= M || n >= 0xffff || central.some((c) => c.big);
  if (z64) {
    const r = new Uint8Array(56 + 20);
    const dv = new DataView(r.buffer);
    dv.setUint32(0, 0x06064b50, true);
    u64(dv, 4, 44);
    dv.setUint16(12, 45, true);
    dv.setUint16(14, 45, true);
    u64(dv, 24, n);
    u64(dv, 32, n);
    u64(dv, 40, cdSize);
    u64(dv, 48, cdStart);
    dv.setUint32(56, 0x07064b50, true);
    u64(dv, 64, cdStart + cdSize);
    dv.setUint32(72, 1, true);
    parts.push(r);
  }
  const end = new Uint8Array(22);
  const dv = new DataView(end.buffer);
  dv.setUint32(0, 0x06054b50, true);
  dv.setUint16(8, z64 ? 0xffff : n, true);
  dv.setUint16(10, z64 ? 0xffff : n, true);
  dv.setUint32(12, z64 ? M : cdSize, true);
  dv.setUint32(16, z64 ? M : cdStart, true);
  parts.push(end);
  return parts;
}
