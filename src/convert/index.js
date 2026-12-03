// Turns any file into one or more PDF Blobs. Native PDFs pass straight through (zero work).
import { MiniPdf, jpegInfo, pngInfo, orientMatrix, winAnsiSafe } from './minipdf.js';
import { blocksToPdf, textFileToPdf, PAGE_SIZES } from './layout.js';
import { htmlToBlocks, mdToBlocks, rtfToText } from './parse.js';
import { profile } from '../device.js';

const set = (s) => new Set(s.split(' '));
const K = {
  pdf: set('pdf ai'),
  jpeg: set('jpg jpeg jpe jfif pjpeg pjp'),
  png: set('png apng'),
  image: set('webp gif bmp dib avif ico cur tif tiff heic heif jxl svg jp2 j2k'),
  md: set('md markdown mdown mkd mdx'),
  html: set('html htm xhtml shtml xht'),
  docx: set('docx docm dotx dotm'),
  sheet: set('xlsx xlsm xls xlsb xltx ods fods numbers-tsv'),
  csv: set('csv tsv'),
  pptx: set('pptx pptm ppsx potx'),
  odf: set('odt ott odp otp'),
  rtf: set('rtf'),
  epub: set('epub'),
  ipynb: set('ipynb'),
  iwork: set('pages key numbers'),
  zip: set('zip cbz'),
  legacy: set('doc dot ppt pps wps wpd wri msg'),
  video: set('mp4 m4v mov webm mkv avi wmv mpg mpeg 3gp ogv flv'),
  audio: set('mp3 wav m4a aac flac ogg oga opus wma aiff aif'),
  text: set('txt text log ini cfg conf env json jsonc json5 xml yaml yml toml csv tsv js mjs cjs ts tsx jsx css scss sass less py rb go rs java kt kts c h cc cpp hpp cs swift m mm php pl sh bash zsh ps1 bat cmd sql r lua dart scala vue svelte astro gradle properties tex bib srt vtt sub ass eml mbox diff patch gitignore dockerfile makefile cmake nfo asc pem lst readme license'),
};

export function ext(name) {
  const m = /\.([^.\/]+)$/.exec(name || '');
  return m ? m[1].toLowerCase() : (name || '').toLowerCase();
}

export async function detect(file) {
  const e = ext(file.name);
  for (const k of ['pdf', 'jpeg', 'png', 'image', 'md', 'html', 'docx', 'sheet', 'pptx', 'odf', 'rtf', 'epub', 'ipynb', 'iwork', 'zip', 'legacy', 'video', 'audio'])
    if (K[k].has(e)) return e === 'csv' || e === 'tsv' ? 'csv' : k;
  if (K.csv.has(e)) return 'csv';
  if (K.text.has(e)) return 'text';
  const t = file.type || '';
  if (t === 'application/pdf') return 'pdf';
  if (t.startsWith('image/')) return t.includes('jpeg') ? 'jpeg' : t.includes('png') ? 'png' : 'image';
  if (t.startsWith('video/')) return 'video';
  if (t.startsWith('audio/')) return 'audio';
  if (t.startsWith('text/') || /json|xml|javascript/.test(t)) return 'text';
  // sniff
  const h = new Uint8Array(await file.slice(0, 1024).arrayBuffer());
  const s = String.fromCharCode(...h.slice(0, 8));
  if (s.startsWith('%PDF')) return 'pdf';
  if (h[0] === 0xff && h[1] === 0xd8) return 'jpeg';
  if (h[0] === 0x89 && s.slice(1, 4) === 'PNG') return 'png';
  if (s.startsWith('GIF8') || s.startsWith('BM') || s.startsWith('RIFF')) return 'image';
  if (s.startsWith('PK')) return 'zip';
  let bin = 0;
  for (const b of h) if (b < 9 || (b > 13 && b < 32)) bin++;
  if (h.length && bin / h.length < 0.02) return 'text';
  return 'other';
}

export const KIND_LABEL = { pdf: 'PDF', jpeg: 'JPG', png: 'PNG', image: 'IMG', md: 'MD', html: 'HTML', docx: 'DOCX', sheet: 'SHEET', csv: 'CSV', pptx: 'PPTX', odf: 'ODF', rtf: 'RTF', epub: 'EPUB', ipynb: 'NB', iwork: 'iWORK', zip: 'ZIP', legacy: 'DOC', video: 'VIDEO', audio: 'AUDIO', text: 'TXT', other: 'FILE' };

const fmtSize = (b) => (b < 1024 ? b + ' B' : b < 1048576 ? (b / 1024).toFixed(1) + ' KB' : b < 1073741824 ? (b / 1048576).toFixed(1) + ' MB' : (b / 1073741824).toFixed(2) + ' GB');

// ---------- images ----------
function pageFor(iw, ih, fit) {
  if (fit === 'image') {
    let w = iw * 0.75, h = ih * 0.75; // 96 dpi
    const k = Math.min(1, 14000 / Math.max(w, h));
    return { pw: w * k, ph: h * k, x: 0, y: 0, dw: w * k, dh: h * k };
  }
  let [pw, ph] = PAGE_SIZES[fit] || PAGE_SIZES.letter;
  if (iw > ih) [pw, ph] = [ph, pw];
  const m = 24;
  const k = Math.min((pw - 2 * m) / iw, (ph - 2 * m) / ih);
  const dw = iw * k, dh = ih * k;
  return { pw, ph, x: (pw - dw) / 2, y: (ph - dh) / 2, dw, dh };
}

export async function imageToPdf(file, opts) {
  const fit = opts.imageFit === 'page' ? opts.pageSize : 'image';
  const mini = new MiniPdf();
  const kind = await detect(file);
  if (kind === 'jpeg') {
    const j = await jpegInfo(file);
    if (j) {
      const rot = j.orient >= 5;
      const L = pageFor(rot ? j.h : j.w, rot ? j.w : j.h, fit);
      const cs = j.comps === 4 ? '/DeviceCMYK' : j.comps === 1 ? '/DeviceGray' : '/DeviceRGB';
      const im = mini.image({ w: j.w, h: j.h, cs, filter: 'DCTDecode', data: file, decode: j.comps === 4 && j.adobe ? '[1 0 1 0 1 0 1 0]' : null });
      mini.page({ w: L.pw, h: L.ph, draws: [{ img: im, m: orientMatrix(j.orient, L.x, L.y, L.dw, L.dh) }] });
      return [mini.toBlob()];
    }
  }
  if (kind === 'png') {
    const p = await pngInfo(file);
    if (p && p.direct) {
      const L = pageFor(p.w, p.h, fit);
      const im = mini.image(p.img);
      mini.page({ w: L.pw, h: L.ph, draws: [{ img: im, x: L.x, y: L.y, w: L.dw, h: L.dh }] });
      return [mini.toBlob()];
    }
  }
  // decode path (webp, gif, heic, svg, png with alpha, ...)
  const { zlibSync } = await import('fflate');
  let bmp;
  try {
    bmp = await createImageBitmap(file);
  } catch (e) {
    if (ext(file.name) === 'svg' || file.type.includes('svg')) bmp = await svgBitmap(file);
    else throw new Error('This browser cannot decode this image format');
  }
  let w = bmp.width || 1024, h = bmp.height || 1024;
  const k = Math.min(1, Math.sqrt(profile.maxCanvasPx / (w * h)));
  w = Math.max(1, Math.round(w * k)); h = Math.max(1, Math.round(h * k));
  const cv = document.createElement('canvas');
  cv.width = w; cv.height = h;
  const ctx = cv.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bmp, 0, 0, w, h);
  bmp.close && bmp.close();
  const lossless = /png|gif|bmp|ico|svg|cur/.test(ext(file.name) + file.type);
  const L = pageFor(w, h, fit);
  let im;
  // check alpha in bands to keep memory low
  let hasAlpha = false;
  const band = Math.max(1, Math.floor(4e6 / w));
  for (let y = 0; y < h && !hasAlpha; y += band) {
    const d = ctx.getImageData(0, y, w, Math.min(band, h - y)).data;
    for (let i = 3; i < d.length; i += 4) if (d[i] < 255) { hasAlpha = true; break; }
  }
  if (!lossless && !hasAlpha) {
    const blob = await new Promise((r) => cv.toBlob(r, 'image/jpeg', 0.92));
    im = mini.image({ w, h, cs: '/DeviceRGB', filter: 'DCTDecode', data: blob });
  } else {
    const rgb = new Uint8Array(w * h * 3);
    const a = hasAlpha ? new Uint8Array(w * h) : null;
    for (let y = 0, o = 0, q = 0; y < h; y += band) {
      const d = ctx.getImageData(0, y, w, Math.min(band, h - y)).data;
      for (let i = 0; i < d.length; i += 4) { rgb[o++] = d[i]; rgb[o++] = d[i + 1]; rgb[o++] = d[i + 2]; if (a) a[q++] = d[i + 3]; }
    }
    const smask = a ? { w, h, cs: '/DeviceGray', filter: 'FlateDecode', data: zlibSync(a, { level: 4 }) } : null;
    im = mini.image({ w, h, cs: '/DeviceRGB', filter: 'FlateDecode', data: zlibSync(rgb, { level: 4 }), smask });
  }
  cv.width = cv.height = 1;
  mini.page({ w: L.pw, h: L.ph, draws: [{ img: im, x: L.x, y: L.y, w: L.dw, h: L.dh }] });
  return [mini.toBlob()];
}

async function svgBitmap(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const w = img.naturalWidth || 1200, h = img.naturalHeight || 1200;
    const s = Math.max(1, 2400 / Math.max(w, h));
    const cv = document.createElement('canvas');
    cv.width = Math.round(w * s); cv.height = Math.round(h * s);
    cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height);
    return await createImageBitmap(cv);
  } finally {
    URL.revokeObjectURL(url);
  }
}

// ---------- info page (video / audio / unknown) with optional embedded original ----------
async function infoPage(file, opts, extra = {}) {
  const [pw, ph] = PAGE_SIZES[opts.pageSize] || PAGE_SIZES.letter;
  const mini = new MiniPdf();
  const texts = [];
  const draws = [];
  const M = 54;
  let y = ph - M - 26;
  const name = file.name || 'file';
  // wrap long names
  const chunks = name.match(/.{1,46}/g) || [name];
  chunks.slice(0, 3).forEach((c) => { texts.push({ x: M, y, size: 22, bold: true, text: c }); y -= 28; });
  y -= 6;
  const meta = [
    ['Type', extra.typeLabel || file.type || ext(name).toUpperCase() || 'Unknown'],
    ['Size', fmtSize(file.size)],
    ['Modified', file.lastModified ? new Date(file.lastModified).toLocaleString() : '-'],
    ...(extra.meta || []),
  ];
  for (const [k, v] of meta) { texts.push({ x: M, y, size: 11, bold: true, text: k }); texts.push({ x: M + 80, y, size: 11, text: String(v) }); y -= 18; }
  if (extra.frame) {
    const { blob, w, h } = extra.frame;
    const im = mini.image({ w, h, cs: '/DeviceRGB', filter: 'DCTDecode', data: blob });
    const maxW = pw - 2 * M, maxH = y - M - 60;
    const k = Math.min(maxW / w, maxH / h);
    draws.push({ img: im, x: M + (maxW - w * k) / 2, y: y - 16 - h * k, w: w * k, h: h * k });
    y -= h * k + 30;
  }
  const embed = opts.unsupported === 'embed';
  if (embed) texts.push({ x: M, y: M + 10, size: 10, text: 'The original file is embedded in this PDF. Open it from the paperclip or the attachments panel.' , color: '0.4 0.4 0.45' });
  if (extra.note) texts.push({ x: M, y: M + 26, size: 10, text: extra.note, color: '0.4 0.4 0.45' });
  mini.page({ w: pw, h: ph, texts, draws, attach: embed ? { blob: file, name: name, mime: file.type, rect: [pw - M - 22, ph - M - 22, pw - M, ph - M] } : null });
  return [mini.toBlob()];
}

async function videoFrame(file) {
  const v = document.createElement('video');
  v.muted = true; v.playsInline = true; v.preload = 'auto';
  const url = URL.createObjectURL(file);
  v.src = url;
  const wait = (ev, ms = 8000) => new Promise((res, rej) => { const t = setTimeout(() => rej(new Error('timeout')), ms); v.addEventListener(ev, () => { clearTimeout(t); res(); }, { once: true }); v.addEventListener('error', () => { clearTimeout(t); rej(new Error('video error')); }, { once: true }); });
  try {
    await wait('loadedmetadata');
    const dur = v.duration;
    v.currentTime = Math.min(isFinite(dur) ? dur * 0.1 : 1, 5);
    await wait('seeked');
    const k = Math.min(1, 1600 / Math.max(v.videoWidth, v.videoHeight));
    const cv = document.createElement('canvas');
    cv.width = Math.max(2, Math.round(v.videoWidth * k)); cv.height = Math.max(2, Math.round(v.videoHeight * k));
    cv.getContext('2d').drawImage(v, 0, 0, cv.width, cv.height);
    const blob = await new Promise((r) => cv.toBlob(r, 'image/jpeg', 0.88));
    return { blob, w: cv.width, h: cv.height, dur };
  } finally {
    v.removeAttribute('src'); v.load();
    URL.revokeObjectURL(url);
  }
}

async function mediaDuration(file) {
  const a = document.createElement('audio');
  const url = URL.createObjectURL(file);
  a.preload = 'metadata'; a.src = url;
  try {
    await new Promise((r, j) => { a.onloadedmetadata = r; a.onerror = j; setTimeout(j, 5000); });
    return a.duration;
  } catch (e) { return NaN; } finally { URL.revokeObjectURL(url); }
}
const fmtDur = (d) => (isFinite(d) ? `${Math.floor(d / 60)}:${String(Math.floor(d % 60)).padStart(2, '0')}` : '-');

// ---------- zip based formats ----------
async function loadZip(file) {
  if (file.size > profile.maxZipBytes) throw new Error('Archive too large to open on this device');
  const JSZip = (await import('jszip')).default;
  return JSZip.loadAsync(file);
}
const natural = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const xml = (s) => new DOMParser().parseFromString(s, 'application/xml');

async function pptxToBlocks(file) {
  const zip = await loadZip(file);
  const slides = Object.keys(zip.files).filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n)).sort(natural.compare);
  const blocks = [];
  for (let i = 0; i < slides.length; i++) {
    const doc = xml(await zip.file(slides[i]).async('string'));
    const relPath = slides[i].replace('slides/', 'slides/_rels/') + '.rels';
    const rels = {};
    if (zip.file(relPath)) for (const r of xml(await zip.file(relPath).async('string')).getElementsByTagName('Relationship')) rels[r.getAttribute('Id')] = r.getAttribute('Target');
    if (i) blocks.push({ type: 'break' });
    let titled = false;
    const headAt = blocks.length;
    for (const sp of doc.getElementsByTagNameNS('*', 'sp')) {
      const ph = sp.getElementsByTagNameNS('*', 'ph')[0];
      const isTitle = ph && /title|ctrTitle/i.test(ph.getAttribute('type') || '');
      for (const p of sp.getElementsByTagNameNS('*', 'p')) {
        const runs = [...p.getElementsByTagNameNS('*', 'r')].map((r) => {
          const pr = r.getElementsByTagNameNS('*', 'rPr')[0];
          return { text: r.getElementsByTagNameNS('*', 't')[0]?.textContent || '', b: pr?.getAttribute('b') === '1', i: pr?.getAttribute('i') === '1' };
        });
        if (!runs.some((r) => r.text.trim())) continue;
        if (isTitle && !titled) { blocks.push({ type: 'h', level: 2, runs: [{ text: `${i + 1}. ` }, ...runs] }); titled = true; }
        else blocks.push({ type: 'list', items: [{ runs, depth: +(p.getElementsByTagNameNS('*', 'pPr')[0]?.getAttribute('lvl') || 0) }] });
      }
    }
    if (!titled) blocks.splice(headAt, 0, { type: 'h', level: 2, runs: [{ text: `Slide ${i + 1}` }] });
    for (const blip of doc.getElementsByTagNameNS('*', 'blip')) {
      const id = blip.getAttribute('r:embed') || blip.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'embed');
      const target = rels[id];
      if (!target) continue;
      const path = 'ppt/' + target.replace(/^\.\.\//, '');
      const f = zip.file(path);
      if (f && /\.(png|jpe?g|gif|bmp|webp)$/i.test(path)) blocks.push({ type: 'img', blob: await f.async('blob') });
    }
  }
  return blocks;
}

async function odfToBlocks(file) {
  const zip = await loadZip(file);
  const doc = xml(await zip.file('content.xml').async('string'));
  const blocks = [];
  const body = doc.getElementsByTagNameNS('*', 'body')[0];
  const walk = async (el, depth = 0) => {
    for (const n of el.children) {
      const t = n.localName;
      if (t === 'h') blocks.push({ type: 'h', level: +(n.getAttribute('text:outline-level') || 2), runs: [{ text: n.textContent }] });
      else if (t === 'p') {
        if (n.textContent.trim()) blocks.push({ type: 'p', runs: [{ text: n.textContent }] });
        for (const img of n.getElementsByTagNameNS('*', 'image')) {
          const href = img.getAttribute('xlink:href');
          const f = href && zip.file(href);
          if (f) blocks.push({ type: 'img', blob: await f.async('blob') });
        }
      } else if (t === 'list') {
        const items = [];
        for (const li of n.getElementsByTagNameNS('*', 'list-item')) items.push({ runs: [{ text: li.textContent }], depth });
        blocks.push({ type: 'list', items });
      } else if (t === 'table') {
        const rows = [...n.getElementsByTagNameNS('*', 'table-row')].map((r) => [...r.getElementsByTagNameNS('*', 'table-cell')].map((c) => c.textContent));
        blocks.push({ type: 'table', rows });
      } else if (t === 'page') { if (blocks.length) blocks.push({ type: 'break' }); await walk(n, depth); }
      else await walk(n, depth);
    }
  };
  await walk(body);
  return blocks;
}

async function epubToBlocks(file) {
  const zip = await loadZip(file);
  const cont = xml(await zip.file('META-INF/container.xml').async('string'));
  const opfPath = cont.getElementsByTagName('rootfile')[0].getAttribute('full-path');
  const base = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : '';
  const opf = xml(await zip.file(opfPath).async('string'));
  const man = {};
  for (const it of opf.getElementsByTagNameNS('*', 'item')) man[it.getAttribute('id')] = it.getAttribute('href');
  const blocks = [];
  for (const ref of opf.getElementsByTagNameNS('*', 'itemref')) {
    const href = man[ref.getAttribute('idref')];
    if (!href) continue;
    const path = base + decodeURIComponent(href);
    const f = zip.file(path);
    if (!f) continue;
    const dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/') + 1) : '';
    const resolve = async (src) => {
      const parts = (dir + src).split('/');
      const out = [];
      for (const p of parts) p === '..' ? out.pop() : p !== '.' && out.push(p);
      const img = zip.file(decodeURIComponent(out.join('/')));
      return img ? img.async('blob') : null;
    };
    if (blocks.length) blocks.push({ type: 'break' });
    blocks.push(...(await htmlToBlocks(await f.async('string'), resolve)));
  }
  return blocks;
}

async function ipynbToBlocks(file) {
  const nb = JSON.parse(await file.text());
  const blocks = [];
  const lang = nb.metadata?.kernelspec?.language || '';
  for (const c of nb.cells || []) {
    const src = Array.isArray(c.source) ? c.source.join('') : c.source || '';
    if (c.cell_type === 'markdown') blocks.push(...mdToBlocks(src));
    else if (c.cell_type === 'code') {
      blocks.push({ type: 'pre', text: src || ' ' });
      for (const o of c.outputs || []) {
        const d = o.data || {};
        if (d['image/png']) {
          const bin = atob(String(d['image/png']).replace(/\s/g, ''));
          const u = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
          blocks.push({ type: 'img', blob: new Blob([u], { type: 'image/png' }) });
        } else {
          const t = o.text || d['text/plain'];
          if (t) blocks.push({ type: 'pre', text: (Array.isArray(t) ? t.join('') : t).slice(0, 20000), box: false });
        }
      }
    } else blocks.push({ type: 'pre', text: src });
  }
  if (lang) blocks.unshift({ type: 'p', runs: [{ text: `Jupyter notebook (${lang})`, i: true }] });
  return blocks;
}

async function sheetToBlocks(file) {
  const XLSX = await import('xlsx');
  const wb = XLSX.read(await file.arrayBuffer(), { type: 'array', dense: true, cellDates: true });
  const blocks = [];
  wb.SheetNames.forEach((name, i) => {
    const rows = XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, raw: false, blankrows: false, defval: '' });
    // trim empty trailing columns
    let maxc = 0;
    for (const r of rows) for (let c = r.length - 1; c >= 0; c--) if (String(r[c]).trim()) { maxc = Math.max(maxc, c + 1); break; }
    if (i) blocks.push({ type: 'break' });
    if (wb.SheetNames.length > 1) blocks.push({ type: 'h', level: 3, runs: [{ text: name }] });
    if (!rows.length) blocks.push({ type: 'p', runs: [{ text: '(empty sheet)', i: true }] });
    else blocks.push({ type: 'table', rows: rows.map((r) => r.slice(0, maxc)) });
  });
  return blocks;
}

async function salvageText(file) {
  const buf = new Uint8Array(await file.slice(0, Math.min(file.size, 60e6)).arrayBuffer());
  const out = [];
  // UTF-16LE runs
  let cur = '';
  for (let i = 0; i + 1 < buf.length; i += 2) {
    const c = buf[i] | (buf[i + 1] << 8);
    if ((c >= 32 && c < 0xd800) || c === 13 || c === 10 || c === 9) cur += String.fromCharCode(c);
    else { if (cur.trim().length > 12) out.push(cur); cur = ''; }
  }
  if (cur.trim().length > 12) out.push(cur);
  let text = out.join('\n');
  if (text.length < 200) {
    // fall back to 8-bit printable runs
    const runs = new TextDecoder('windows-1252').decode(buf).match(/[\x20-\x7e\xa0-\xff\r\n\t]{16,}/g) || [];
    text = runs.join('\n');
  }
  return text.replace(/\r/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

// ---------- main ----------
export async function convert(file, opts, depth = 0) {
  const kind = await detect(file);
  if (opts.unsupported === 'skip' && (kind === 'video' || kind === 'audio' || kind === 'other')) return { blobs: [], skipped: true };
  switch (kind) {
    case 'pdf':
      return { blobs: [file], native: true };
    case 'jpeg': case 'png': case 'image':
      try { return { blobs: await imageToPdf(file, opts) }; } catch (e) { return { blobs: await infoPage(file, opts, { note: 'Image format not decodable in this browser.' }), note: e.message }; }
    case 'text': case 'csv':
      if (kind === 'csv' && file.size < 40e6) return { blobs: await blocksToPdf(await sheetToBlocks(file), opts) };
      return { blobs: await textFileToPdf(file, opts) };
    case 'md':
      return { blobs: await blocksToPdf(mdToBlocks(await file.text()), opts) };
    case 'html':
      return { blobs: await blocksToPdf(await htmlToBlocks(await file.text()), opts) };
    case 'docx': {
      const mammoth = (await import('mammoth/mammoth.browser.js')).default || (await import('mammoth/mammoth.browser.js'));
      const res = await mammoth.convertToHtml({ arrayBuffer: await file.arrayBuffer() });
      return { blobs: await blocksToPdf(await htmlToBlocks(res.value), opts) };
    }
    case 'sheet':
      return { blobs: await blocksToPdf(await sheetToBlocks(file), opts) };
    case 'pptx':
      return { blobs: await blocksToPdf(await pptxToBlocks(file), opts) };
    case 'odf':
      return { blobs: await blocksToPdf(await odfToBlocks(file), opts) };
    case 'epub':
      return { blobs: await blocksToPdf(await epubToBlocks(file), opts) };
    case 'ipynb':
      return { blobs: await blocksToPdf(await ipynbToBlocks(file), opts) };
    case 'rtf':
      return { blobs: await blocksToPdf(rtfToText(await file.text()).split(/\n{2,}/).map((t) => ({ type: 'p', runs: [{ text: t }] })), opts) };
    case 'iwork': {
      const zip = await loadZip(file);
      const pdf = Object.keys(zip.files).find((n) => /(^|\/)preview\.pdf$/i.test(n));
      if (pdf) return { blobs: [await zip.file(pdf).async('blob')] };
      const jpg = Object.keys(zip.files).find((n) => /preview\.jpe?g$|thumbnail\.jpe?g$/i.test(n));
      if (jpg) {
        const img = new File([await zip.file(jpg).async('blob')], 'preview.jpg', { type: 'image/jpeg' });
        const blobs = await imageToPdf(img, { ...opts, imageFit: 'page' });
        if (opts.unsupported === 'embed') blobs.push(...(await infoPage(file, opts, { typeLabel: 'Apple iWork', note: 'iWork only stores a preview of the first page.' })));
        return { blobs };
      }
      return { blobs: await infoPage(file, opts, { typeLabel: 'Apple iWork' }) };
    }
    case 'zip': {
      if (depth > 1 || file.size > profile.maxZipBytes) return { blobs: await infoPage(file, opts, { typeLabel: 'Archive' }) };
      const zip = await loadZip(file);
      const names = Object.keys(zip.files).filter((n) => !zip.files[n].dir && !/(^|\/)(__MACOSX|\.DS_Store|Thumbs\.db)/.test(n)).sort(natural.compare);
      const blobs = [];
      for (const n of names) {
        const inner = new File([await zip.file(n).async('blob')], n.split('/').pop(), { lastModified: zip.files[n].date?.getTime() });
        try { blobs.push(...(await convert(inner, opts, depth + 1)).blobs); } catch (e) { blobs.push(...(await infoPage(inner, opts, { note: 'Could not convert: ' + e.message }))); }
      }
      if (!blobs.length) return { blobs: await infoPage(file, opts, { typeLabel: 'Empty archive' }) };
      return { blobs };
    }
    case 'legacy': {
      const text = await salvageText(file);
      const blocks = [{ type: 'p', runs: [{ text: `Text recovered from ${ext(file.name).toUpperCase()} (legacy binary format, layout not preserved).`, i: true }] }, { type: 'hr' }, ...text.split(/\n{2,}/).map((t) => ({ type: 'p', runs: [{ text: t }] }))];
      const blobs = await blocksToPdf(blocks, opts);
      if (opts.unsupported === 'embed') blobs.push(...(await infoPage(file, opts, { typeLabel: 'Original document' })));
      return { blobs };
    }
    case 'video': {
      let frame = null;
      try { frame = await videoFrame(file); } catch (e) {}
      return { blobs: await infoPage(file, opts, { typeLabel: 'Video', frame, meta: frame ? [['Duration', fmtDur(frame.dur)], ['Resolution', `${frame.w}x${frame.h} (preview)`]] : [] }) };
    }
    case 'audio':
      return { blobs: await infoPage(file, opts, { typeLabel: 'Audio', meta: [['Duration', fmtDur(await mediaDuration(file))]] }) };
    default:
      return { blobs: await infoPage(file, opts) };
  }
}

export { fmtSize, winAnsiSafe };
