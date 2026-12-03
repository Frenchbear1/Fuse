import './styles.css';
import { profile, isIOS } from './device.js';
import { detect, convert, KIND_LABEL, fmtSize, ext } from './convert/index.js';
import { thumbnail, rasterizePdf, openPdf, renderPage, canvasBlob } from './pdfjs.js';
import { crc32, zipParts } from './engine/zip.js';
import { I } from './icons.js';
import MergeWorker from './worker.js?worker';

// ---------------- workers ----------------
const pools = {};
let seq = 0;
const pending = new Map();
function W(name) {
  if (!pools[name]) {
    const w = new MergeWorker();
    w.onmessage = (e) => {
      const m = e.data;
      const p = pending.get(m.id);
      if (!p) return;
      if (m.type === 'progress') return p.onProgress && p.onProgress(m);
      pending.delete(m.id);
      m.ok ? p.res(m) : p.rej(Object.assign(new Error(m.error), { code: m.code, item: m.item }));
    };
    w.onerror = (e) => {
      for (const [id, p] of pending) if (p.pool === name) { p.rej(new Error(e.message || 'Worker crashed (out of memory?)')); pending.delete(id); }
      pools[name] = null;
    };
    pools[name] = w;
  }
  return pools[name];
}
function call(name, msg, onProgress) {
  return new Promise((res, rej) => {
    const id = ++seq;
    pending.set(id, { res, rej, onProgress, pool: name });
    W(name).postMessage({ ...msg, id });
  });
}
function kill(name) {
  if (pools[name]) pools[name].terminate();
  pools[name] = null;
  for (const [id, p] of pending) if (p.pool === name) { p.rej(Object.assign(new Error('Cancelled'), { cancelled: true })); pending.delete(id); }
}

// ---------------- state ----------------
const DEF = { format: 'pdf', imgFmt: 'png', dpi: 150, name: 'Merged', bookmarks: true, duplex: false, pageSize: 'letter', imageFit: 'image', unsupported: 'embed', title: '', askSave: true, sortKey: 'custom', sortDir: 1, theme: 'auto' };
let S = { ...DEF };
try { S = { ...DEF, ...JSON.parse(localStorage.getItem('fuse.settings') || '{}') }; } catch (e) {}
const save = () => { try { localStorage.setItem('fuse.settings', JSON.stringify(S)); } catch (e) {} };
let items = [];
let uid = 0;
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const $ = (sel, el = document) => el.querySelector(sel);
const h = (html) => { const t = document.createElement('template'); t.innerHTML = html.trim(); return t.content.firstElementChild; };
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const tick = () => new Promise((r) => requestAnimationFrame(() => r()));
const applyTheme = () => { if (S.theme === 'auto') delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = S.theme; };
applyTheme();

// ---------------- skeleton ----------------
const app = $('#app');
app.innerHTML = `
  <header class="top">
    <div class="brand"><i></i>Fuse</div>
    <button class="btn ghost wide" data-act="clear" hidden>${I.broom}Clear</button>
    <button class="btn ghost" data-act="dir" title="Add a folder">${I.folder}<span class="wide">Folder</span></button>
    <button class="btn" data-act="add" title="Add files (Ctrl+O)">${I.plus}Add files</button>
  </header>
  <section class="main">
    <div class="bar" hidden>
      <span class="count"></span><span class="hide-s sizes"></span>
      <span class="spacer"></span>
      <button class="chip" data-act="sort">${I.sort}<span class="sortlbl"></span></button>
    </div>
    <div class="scroll" hidden><div class="grid" role="list"></div></div>
    <div class="empty">
      <div>
        <div class="stack"><span></span><span></span><span></span></div>
        <h1>Drop files to merge</h1>
        <p>PDFs, photos, Word, Excel, PowerPoint, text, ebooks, folders, anything. It all stays on this device.</p>
        <div class="row"><button class="btn big hl" data-act="add">${I.plus}Choose files</button><button class="btn big" data-act="dir">${I.folder}Folder</button></div>
      </div>
    </div>
  </section>
  <aside class="side"><div class="side-in settings"></div><div class="side-foot"><button class="merge" data-act="merge" disabled>${I.merge}<span class="mlbl">Merge</span></button></div></aside>
  <nav class="dock">
    <button class="icon-btn" data-act="add" aria-label="Add files">${I.plus}</button>
    <button class="icon-btn" data-act="settings" aria-label="Output options">${I.sliders}</button>
    <button class="merge" data-act="merge" disabled>${I.merge}<span class="mlbl">Merge</span></button>
  </nav>`;
document.body.append(h('<div class="dropzone">Drop to add</div>'));
if (isIOS) document.querySelectorAll('[data-act=dir]').forEach((b) => (b.hidden = true));
const grid = $('.grid'), scroller = $('.scroll');
const pick = $('#pick'), pickDir = $('#pickDir');

app.addEventListener('click', (e) => {
  const b = e.target.closest('[data-act]');
  if (!b) return;
  const a = b.dataset.act;
  if (a === 'add') pick.click();
  else if (a === 'dir') pickDir.click();
  else if (a === 'merge') runMerge();
  else if (a === 'settings') openSettingsSheet();
  else if (a === 'sort') openSortSheet();
  else if (a === 'clear') { flip(() => { items = []; }); render(); }
});
pick.onchange = () => { addFiles([...pick.files]); pick.value = ''; };
pickDir.onchange = () => { addFiles([...pickDir.files].sort((a, b) => collator.compare(a.webkitRelativePath, b.webkitRelativePath))); pickDir.value = ''; };

// ---------------- drag & drop / paste / file handlers ----------------
let dragDepth = 0;
const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
addEventListener('dragenter', (e) => { if (!hasFiles(e)) return; e.preventDefault(); dragDepth++; document.body.classList.add('over'); });
addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('over'); } });
addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
addEventListener('drop', async (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  document.body.classList.remove('over');
  const entries = [...e.dataTransfer.items].map((i) => i.webkitGetAsEntry && i.webkitGetAsEntry()).filter(Boolean);
  if (!entries.length || !entries.some((x) => x.isDirectory)) return addFiles([...e.dataTransfer.files]);
  const out = [];
  const walk = async (en, path) => {
    if (en.isFile) { const f = await new Promise((r, j) => en.file(r, j)); out.push({ f, p: path + en.name }); return; }
    const rd = en.createReader();
    for (;;) {
      const batch = await new Promise((r, j) => rd.readEntries(r, j));
      if (!batch.length) break;
      for (const c of batch) await walk(c, path + en.name + '/');
    }
  };
  for (const en of entries) await walk(en, '');
  out.sort((a, b) => collator.compare(a.p, b.p));
  addFiles(out.map((o) => o.f));
});
addEventListener('paste', (e) => { const f = [...(e.clipboardData?.files || [])]; if (f.length) addFiles(f); });
if ('launchQueue' in window) launchQueue.setConsumer(async (p) => { const f = []; for (const fh of p.files || []) f.push(await fh.getFile()); if (f.length) addFiles(f); });
addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'o') { e.preventDefault(); pick.click(); }
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') runMerge();
  if ((e.key === 'Delete' || e.key === 'Backspace') && document.activeElement?.classList.contains('card')) removeItem(document.activeElement.dataset.id);
});

// ---------------- items ----------------
const IGNORE = /^(\.DS_Store|Thumbs\.db|desktop\.ini|\._.*)$/i;
async function addFiles(files) {
  files = files.filter((f) => f && !IGNORE.test(f.name));
  if (!files.length) return;
  const fresh = files.map((f) => ({ id: 'i' + ++uid, file: f, name: f.name, size: f.size, mtime: f.lastModified || 0, kind: null, pages: null, rotate: 0, range: '', added: uid }));
  items.push(...fresh);
  if (S.sortKey !== 'custom') sortItems();
  render(new Set(fresh.map((i) => i.id)));
  scroller.scrollTo({ top: scroller.scrollHeight, behavior: 'smooth' });
  // classify + inspect in the background
  for (const it of fresh) {
    it.kind = await detect(it.file);
    if (it.kind === 'pdf') {
      try {
        const r = await call('inspect', { type: 'inspect', blob: it.file });
        it.encrypted = r.encrypted;
        it.pages = r.encrypted ? null : r.pages;
      } catch (e) { it.pages = null; it.broken = true; }
    } else if (/jpeg|png|image/.test(it.kind)) it.pages = 1;
    if (S.sortKey === 'type' || S.sortKey === 'pages') { sortItems(); flip(() => {}); }
    updateCard(it);
    updateBar();
  }
}
function removeItem(id) {
  const el = els.get(id);
  const go = () => { flip(() => { items = items.filter((i) => i.id !== id); render(); }); };
  if (el) el.animate([{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'scale(.85) rotate(-4deg)' }], { duration: 180, easing: 'ease-in' }).onfinish = go;
  else go();
}
function move(id, to) {
  const i = items.findIndex((x) => x.id === id);
  if (i < 0) return;
  const [it] = items.splice(i, 1);
  items.splice(Math.max(0, Math.min(items.length, to)), 0, it);
}

const SORTS = { custom: 'Custom order', name: 'Name', mtime: 'Date modified', size: 'Size', type: 'Type', pages: 'Pages', added: 'Date added' };
function sortItems() {
  const k = S.sortKey, d = S.sortDir;
  if (k === 'custom') return;
  const v = (it) => (k === 'type' ? ext(it.name) : k === 'pages' ? it.pages ?? 1e12 : it[k]);
  items.sort((a, b) => {
    const x = v(a), y = v(b);
    const c = typeof x === 'string' ? collator.compare(x, y) : x - y;
    return (c || collator.compare(a.name, b.name)) * d;
  });
}

// ---------------- rendering ----------------
const els = new Map();
const io = new IntersectionObserver((ents) => {
  for (const e of ents) if (e.isIntersecting) { const it = items.find((x) => x.id === e.target.dataset.id); if (it) loadThumb(it); io.unobserve(e.target); }
}, { root: scroller, rootMargin: '300px' });

function cardHTML() {
  return `<div class="card" role="listitem" tabindex="0">
    <div class="ord"></div>
    <div class="sheet"><div class="glyph"><b></b></div><div class="lines"><span></span><span></span><span></span><span></span><span></span><span></span></div>
      <div class="tools"><button data-t="rotL" aria-label="Rotate left">${I.rotL}</button><button data-t="rotR" aria-label="Rotate right">${I.rotR}</button><button class="del" data-t="del" aria-label="Remove">${I.x}</button></div>
      <span class="rot-badge" hidden></span><span class="rng-badge" hidden></span>
    </div>
    <div class="meta"><div class="nm"></div><div class="sub"></div></div>
    <div class="grip" aria-label="Drag to reorder">${I.grip}</div>
  </div>`;
}
function createCard(it) {
  const el = h(cardHTML());
  el.dataset.id = it.id;
  els.set(it.id, el);
  io.observe(el);
  wireCard(el, it.id);
  return el;
}
function subline(it) {
  if (it.error) return it.error;
  const parts = [];
  if (it.pages != null) parts.push(it.pages + (it.pages === 1 ? ' page' : ' pages'));
  else if (it.encrypted) parts.push('Password protected');
  parts.push(fmtSize(it.size));
  return parts.join(', ');
}
function updateCard(it, i) {
  const el = els.get(it.id);
  if (!el) return;
  if (i != null) $('.ord', el).textContent = i + 1;
  $('.nm', el).textContent = it.name;
  $('.nm', el).title = it.name;
  $('.sub', el).textContent = subline(it);
  $('.glyph b', el).textContent = KIND_LABEL[it.kind] || ext(it.name).slice(0, 5).toUpperCase() || '...';
  const sheet = $('.sheet', el);
  $('.lines', el).style.display = it.thumb ? 'none' : '';
  $('.glyph', el).style.display = it.thumb ? 'none' : '';
  let img = $('img', sheet);
  if (it.thumb && !img) {
    img = document.createElement('img');
    img.decoding = 'async';
    img.draggable = false;
    img.alt = '';
    img.onload = () => img.classList.add('on');
    img.src = it.thumb;
    sheet.prepend(img);
  }
  if (img) img.style.transform = it.rotate ? `rotate(${it.rotate}deg) scale(${it.rotate % 180 ? 0.77 : 1})` : '';
  const rb = $('.rot-badge', el);
  rb.hidden = !it.rotate; rb.textContent = `${it.rotate}°`;
  const gb = $('.rng-badge', el);
  gb.hidden = !it.range; gb.textContent = 'p. ' + it.range;
  el.classList.toggle('err', !!it.error);
  el.classList.toggle('busy', !!it.busy);
}
function render(enter) {
  const ids = new Set(items.map((i) => i.id));
  for (const [id, el] of els) if (!ids.has(id)) { el.remove(); els.delete(id); io.unobserve(el); }
  items.forEach((it, i) => {
    let el = els.get(it.id);
    if (!el) { el = createCard(it); if (enter && enter.has(it.id)) { el.classList.add('enter'); el.style.animationDelay = Math.min(i % 24, 12) * 28 + 'ms'; el.addEventListener('animationend', () => { el.classList.remove('enter'); el.style.animationDelay = ''; }, { once: true }); } }
    if (grid.children[i] !== el) grid.insertBefore(el, grid.children[i] || null);
    updateCard(it, i);
  });
  const has = items.length > 0;
  $('.empty').hidden = has;
  scroller.hidden = !has;
  $('.bar').hidden = !has;
  $('[data-act=clear]').hidden = !has;
  document.body.classList.toggle('has', has);
  updateBar();
}
function updateBar() {
  const n = items.length;
  const pages = items.reduce((a, i) => a + (i.pages || 0), 0);
  const bytes = items.reduce((a, i) => a + i.size, 0);
  $('.count').textContent = `${n} file${n === 1 ? '' : 's'}`;
  $('.sizes').textContent = `${pages ? pages + ' known pages, ' : ''}${fmtSize(bytes)}`;
  $('.sortlbl').textContent = SORTS[S.sortKey];
  $('[data-act=sort]').classList.toggle('flip', S.sortDir < 0 && S.sortKey !== 'custom');
  document.querySelectorAll('.merge[data-act=merge]').forEach((b) => {
    b.disabled = !n;
    $('.mlbl', b).innerHTML = n ? `Merge <span class="n">${n}</span>` : 'Merge';
  });
}
function flip(mutate) {
  const before = new Map();
  for (const el of grid.children) before.set(el, el.getBoundingClientRect());
  mutate();
  render();
  for (const el of grid.children) {
    const a = before.get(el);
    if (!a || el.classList.contains('dragging')) continue;
    const b = el.getBoundingClientRect();
    const dx = a.left - b.left, dy = a.top - b.top;
    if (Math.abs(dx) + Math.abs(dy) > 1) el.animate([{ transform: `translate(${dx}px,${dy}px)` }, { transform: 'none' }], { duration: 340, easing: 'cubic-bezier(.2,.85,.25,1)' });
  }
}

// ---------------- thumbnails ----------------
const WEBIMG = /\.(jpe?g|png|gif|webp|avif|bmp|svg|ico|heic|heif)$/i;
async function loadThumb(it) {
  if (it.thumbTried) return;
  it.thumbTried = true;
  try {
    if (WEBIMG.test(it.name) || /jpeg|png|image/.test(it.kind || '')) {
      let url;
      try {
        const bmp = await createImageBitmap(it.file, { resizeWidth: 320, resizeQuality: 'medium' });
        const cv = document.createElement('canvas');
        cv.width = bmp.width; cv.height = bmp.height;
        const cx = cv.getContext('2d');
        cx.fillStyle = '#fff';
        cx.fillRect(0, 0, cv.width, cv.height);
        cx.drawImage(bmp, 0, 0);
        bmp.close && bmp.close();
        url = URL.createObjectURL(await canvasBlob(cv, 'image/jpeg', 0.8));
      } catch (e) {
        if (it.size < 15e6) url = URL.createObjectURL(it.file);
      }
      if (url) it.thumb = url;
    } else {
      while (!it.kind) await new Promise((r) => setTimeout(r, 60));
      if (it.kind === 'pdf' && !it.encrypted && !it.broken) it.thumb = await thumbnail(it.file);
    }
  } catch (e) {}
  updateCard(it);
}

// ---------------- reorder by dragging ----------------
function wireCard(el, id) {
  let down = null, timer = 0, dragging = null;
  const coarse = matchMedia('(pointer: coarse)').matches;
  el.addEventListener('pointerdown', (e) => {
    if (e.button > 0 || e.target.closest('.tools button')) return;
    const onGrip = !!e.target.closest('.grip');
    if (e.pointerType === 'mouse') { e.preventDefault(); el.focus({ preventScroll: true }); }
    down = { x: e.clientX, y: e.clientY, t: Date.now(), grip: onGrip };
    if (onGrip) { e.preventDefault(); dragging = startDrag(el, id, e); return; }
    if (coarse) timer = setTimeout(() => { if (down) { navigator.vibrate && navigator.vibrate(8); dragging = startDrag(el, id, e); } }, 380);
  });
  el.addEventListener('pointermove', (e) => {
    if (!down || dragging) return;
    const d = Math.hypot(e.clientX - down.x, e.clientY - down.y);
    if (d > 8) {
      clearTimeout(timer);
      if (!coarse) dragging = startDrag(el, id, e);
      else down = null;
    }
  });
  const end = () => { clearTimeout(timer); };
  el.addEventListener('pointerup', (e) => {
    end();
    if (down && !dragging && !down.grip && Math.hypot(e.clientX - down.x, e.clientY - down.y) < 8) openItemSheet(id);
    down = null;
    dragging = null;
  });
  el.addEventListener('pointercancel', () => { end(); down = null; });
  el.addEventListener('contextmenu', (e) => { if (coarse) e.preventDefault(); });
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') openItemSheet(id);
    if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowLeft' || e.key === 'ArrowDown' || e.key === 'ArrowRight')) {
      e.preventDefault();
      const i = items.findIndex((x) => x.id === id);
      setCustom();
      flip(() => move(id, i + (e.key === 'ArrowUp' || e.key === 'ArrowLeft' ? -1 : 1)));
      el.focus();
    }
  });
  el.querySelector('.tools').addEventListener('click', (e) => {
    const t = e.target.closest('button')?.dataset.t;
    const it = items.find((x) => x.id === id);
    if (!t || !it) return;
    e.stopPropagation();
    if (t === 'del') removeItem(id);
    else { it.rotate = (it.rotate + (t === 'rotR' ? 90 : 270)) % 360; updateCard(it); }
  });
}
function setCustom() { if (S.sortKey !== 'custom') { S.sortKey = 'custom'; save(); updateBar(); } }

function startDrag(el, id, e) {
  const r = el.getBoundingClientRect();
  const ghost = el.cloneNode(true);
  ghost.classList.add('ghost-drag');
  ghost.classList.remove('enter');
  Object.assign(ghost.style, { width: r.width + 'px', height: r.height + 'px', left: r.left + 'px', top: r.top + 'px' });
  document.body.append(ghost);
  el.classList.add('dragging');
  try { el.setPointerCapture(e.pointerId); } catch (er) {}
  const ox = e.clientX - r.left, oy = e.clientY - r.top;
  let px = e.clientX, py = e.clientY, vx = 0, raf = 0, alive = true;
  const place = () => {
    const tilt = Math.max(-6, Math.min(6, vx * 0.4));
    ghost.style.transform = `translate(${px - ox - r.left}px, ${py - oy - r.top}px) rotate(${tilt}deg) scale(1.04)`;
  };
  ghost.animate([{ transform: 'none' }, { transform: `translate(${px - ox - r.left}px, ${py - oy - r.top}px) scale(1.04)` }], { duration: 160, easing: 'ease-out' });
  place();
  const loop = () => {
    if (!alive) return;
    const sr = scroller.getBoundingClientRect();
    const edge = 70;
    if (py < sr.top + edge) scroller.scrollTop -= (sr.top + edge - py) / 4;
    else if (py > sr.bottom - edge) scroller.scrollTop += (py - (sr.bottom - edge)) / 4;
    vx *= 0.85;
    place();
    raf = requestAnimationFrame(loop);
  };
  raf = requestAnimationFrame(loop);
  const onMove = (ev) => {
    vx = vx * 0.6 + (ev.clientX - px) * 0.4;
    px = ev.clientX; py = ev.clientY;
    const under = document.elementFromPoint(px, py)?.closest('.card');
    if (under && under !== el && under.parentNode === grid) {
      const to = items.findIndex((x) => x.id === under.dataset.id);
      const from = items.findIndex((x) => x.id === id);
      if (to >= 0 && to !== from) { setCustom(); flip(() => move(id, to)); }
    }
  };
  const onUp = () => {
    alive = false;
    cancelAnimationFrame(raf);
    el.removeEventListener('pointermove', onMove);
    el.removeEventListener('pointerup', onUp);
    el.removeEventListener('pointercancel', onUp);
    const t = el.getBoundingClientRect();
    const a = ghost.animate([{ transform: ghost.style.transform }, { transform: `translate(${t.left - r.left}px, ${t.top - r.top}px)` }], { duration: 260, easing: 'cubic-bezier(.2,.9,.25,1.05)', fill: 'forwards' });
    a.onfinish = () => { ghost.remove(); el.classList.remove('dragging'); };
  };
  el.addEventListener('pointermove', onMove);
  el.addEventListener('pointerup', onUp);
  el.addEventListener('pointercancel', onUp);
  return true;
}

// ---------------- sheets (modal on desktop, swipe-down sheet on phones) ----------------
function sheet({ title, body, onClose }) {
  const scrim = h('<div class="scrim"></div>');
  const m = h(`<div class="modal" role="dialog" aria-modal="true"><div class="handle"></div><div class="mh"><h3></h3><button class="icon-btn" aria-label="Close">${I.x}</button></div><div class="mb"></div></div>`);
  $('h3', m).textContent = title;
  $('.mb', m).append(body);
  document.body.append(scrim, m);
  const prevFocus = document.activeElement;
  requestAnimationFrame(() => { scrim.classList.add('on'); m.classList.add('on'); });
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    scrim.classList.remove('on');
    m.classList.remove('on', 'dragging');
    m.style.transform = '';
    setTimeout(() => { scrim.remove(); m.remove(); }, 420);
    removeEventListener('keydown', key);
    onClose && onClose();
    prevFocus && prevFocus.focus && prevFocus.focus({ preventScroll: true });
  };
  const key = (e) => { if (e.key === 'Escape') close(); };
  addEventListener('keydown', key);
  scrim.onclick = close;
  $('.mh .icon-btn', m).onclick = close;
  // swipe to dismiss: tracks the finger 1:1, content locked while dragging
  const mb = $('.mb', m);
  let sy = null, dy = 0, lastY = 0, lastT = 0, vel = 0, fromBody = false;
  const start = (e, body) => {
    if (innerWidth >= 900) return;
    if (body && (mb.scrollTop > 0 || e.target.closest('input,select,textarea,.seg'))) return;
    sy = e.clientY; dy = 0; lastY = e.clientY; lastT = performance.now(); vel = 0; fromBody = body;
  };
  const moveF = (e) => {
    if (sy == null) return;
    const d = e.clientY - sy;
    if (fromBody && !m.classList.contains('dragging')) {
      if (d < 4) { if (d < -4) sy = null; return; }
      try { m.setPointerCapture(e.pointerId); } catch (er) {}
    }
    if (!m.classList.contains('dragging')) { m.classList.add('dragging', 'locked'); }
    dy = Math.max(0, d) + (d < 0 ? d / 6 : 0);
    const now = performance.now();
    vel = (e.clientY - lastY) / Math.max(1, now - lastT);
    lastY = e.clientY; lastT = now;
    m.style.transform = `translateY(${dy}px)`;
    scrim.style.opacity = String(Math.max(0, 1 - dy / (m.offsetHeight || 1)));
    e.preventDefault();
  };
  const endF = () => {
    if (sy == null) return;
    sy = null;
    const was = m.classList.contains('dragging');
    m.classList.remove('dragging', 'locked');
    scrim.style.opacity = '';
    if (!was) return;
    if (dy > Math.min(140, m.offsetHeight * 0.3) || vel > 0.55) { m.style.transition = 'transform .28s cubic-bezier(.3,.6,.4,1)'; m.style.transform = 'translateY(105%)'; close(); }
    else m.style.transform = '';
  };
  for (const el of [$('.handle', m), $('.mh', m)]) el.addEventListener('pointerdown', (e) => { if (!e.target.closest('button')) { start(e, false); try { m.setPointerCapture(e.pointerId); } catch (er) {} } });
  mb.addEventListener('pointerdown', (e) => start(e, true));
  m.addEventListener('pointermove', moveF);
  m.addEventListener('pointerup', endF);
  m.addEventListener('pointercancel', endF);
  mb.addEventListener('touchmove', (e) => { if (m.classList.contains('dragging')) e.preventDefault(); }, { passive: false });
  return { close, el: m };
}

function openItemSheet(id) {
  const it = items.find((x) => x.id === id);
  if (!it) return;
  const i = items.indexOf(it);
  const body = h(`<div style="display:flex;flex-direction:column;gap:14px">
    <div class="hint" style="margin:0">${esc(subline(it))}${it.kind && it.kind !== 'pdf' ? ', converted to PDF when merged' : ''}</div>
    <div><h2 style="font:650 13.5px var(--display);color:var(--ink-2);margin:0 0 8px">Pages to include</h2>
    <label class="field"><input inputmode="text" placeholder="All pages  (e.g. 1-3, 7, 10-)" value="${esc(it.range)}" /></label></div>
    <div class="acts">
      <button class="act" data-a="rotL">${I.rotL}Rotate left</button>
      <button class="act" data-a="rotR">${I.rotR}Rotate right</button>
      <button class="act" data-a="top" ${i === 0 ? 'disabled' : ''}>${I.up}Move to top</button>
      <button class="act" data-a="bottom" ${i === items.length - 1 ? 'disabled' : ''}>${I.down}Move to bottom</button>
      <button class="act" data-a="open">${I.eye}Open</button>
      <button class="act danger" data-a="del">${I.trash}Remove</button>
    </div></div>`);
  const input = $('input', body);
  input.addEventListener('input', () => { it.range = input.value.trim(); updateCard(it); });
  const sh = sheet({ title: it.name, body });
  body.addEventListener('click', (e) => {
    const a = e.target.closest('[data-a]')?.dataset.a;
    if (!a) return;
    if (a === 'rotL' || a === 'rotR') { it.rotate = (it.rotate + (a === 'rotR' ? 90 : 270)) % 360; updateCard(it); toast(`Rotated ${it.rotate}°`); }
    else if (a === 'top' || a === 'bottom') { sh.close(); setCustom(); setTimeout(() => flip(() => move(id, a === 'top' ? 0 : items.length)), 120); }
    else if (a === 'open') { const u = URL.createObjectURL(it.file); window.open(u, '_blank'); setTimeout(() => URL.revokeObjectURL(u), 60000); }
    else if (a === 'del') { sh.close(); setTimeout(() => removeItem(id), 150); }
  });
}

function openSortSheet() {
  const body = h(`<div style="display:flex;flex-direction:column;gap:12px"><div class="acts sorts"></div>
    <div class="seg dirseg"><span class="pill"></span><button data-d="1">Ascending</button><button data-d="-1">Descending</button></div></div>`);
  const acts = $('.sorts', body);
  for (const [k, lbl] of Object.entries(SORTS)) acts.append(h(`<button class="act" data-k="${k}" style="${S.sortKey === k ? 'background:var(--hl);color:var(--hl-ink)' : ''}">${lbl}</button>`));
  const seg = $('.dirseg', body);
  segment(seg, String(S.sortDir), (v) => { S.sortDir = +v; save(); sortItems(); flip(() => {}); updateBar(); });
  const sh = sheet({ title: 'Order files by', body });
  acts.addEventListener('click', (e) => {
    const k = e.target.closest('[data-k]')?.dataset.k;
    if (!k) return;
    S.sortKey = k; save();
    acts.querySelectorAll('.act').forEach((b) => (b.style.cssText = b.dataset.k === k ? 'background:var(--hl);color:var(--hl-ink)' : ''));
    sortItems(); flip(() => {}); updateBar();
    setTimeout(sh.close, 160);
  });
}

// ---------------- settings ----------------
function segment(el, value, onChange) {
  const pill = $('.pill', el);
  const btns = [...el.querySelectorAll('button')];
  const set = (v, anim) => {
    const i = Math.max(0, btns.findIndex((b) => (b.dataset.v ?? b.dataset.d) === String(v)));
    btns.forEach((b, j) => b.setAttribute('aria-pressed', j === i));
    requestAnimationFrame(() => {
      const w = el.clientWidth - 6;
      pill.style.width = w / btns.length + 'px';
      pill.style.transform = `translateX(${(w / btns.length) * i}px)`;
      if (!anim) { pill.style.transition = 'none'; requestAnimationFrame(() => (pill.style.transition = '')); }
    });
  };
  set(value, false);
  new ResizeObserver(() => set(btns.find((b) => b.getAttribute('aria-pressed') === 'true')?.dataset.v ?? btns.find((b) => b.getAttribute('aria-pressed') === 'true')?.dataset.d ?? value, false)).observe(el);
  el.addEventListener('click', (e) => { const b = e.target.closest('button'); if (!b) return; const v = b.dataset.v ?? b.dataset.d; set(v, true); onChange(v); });
}
const EXT = { pdf: '.pdf', images: '.zip', text: '.txt', zip: '.zip' };
function buildSettings(root) {
  const sel = (k, opts) => `<select data-k="${k}">${opts.map(([v, l]) => `<option value="${v}" ${String(S[k]) === String(v) ? 'selected' : ''}>${l}</option>`).join('')}</select>`;
  const sw = (k) => `<label class="sw"><input type="checkbox" data-k="${k}" ${S[k] ? 'checked' : ''}/><span></span></label>`;
  root.innerHTML = `
    <div><h2>Save as</h2>
      <div class="seg fmt"><span class="pill"></span><button data-v="pdf">PDF</button><button data-v="images">Images</button><button data-v="text">Text</button><button data-v="zip">ZIP</button></div>
      <div class="reveal ${S.format === 'images' ? 'on' : ''}" data-for="images"><div>
        <div class="opt">Image type ${sel('imgFmt', [['png', 'PNG'], ['jpeg', 'JPEG'], ['webp', 'WebP']])}</div>
        <div class="opt">Resolution ${sel('dpi', [[72, '72 dpi'], [110, '110 dpi'], [150, '150 dpi'], [220, '220 dpi'], [300, '300 dpi']])}</div>
      </div></div>
      <div class="reveal ${S.format === 'zip' ? 'on' : ''}" data-for="zip"><div><div class="hint" style="margin:0">Your original files, numbered in this order, in one archive.</div></div></div>
    </div>
    <div><h2>File name</h2><label class="field"><input data-k="name" value="${esc(S.name)}" spellcheck="false" /><span class="ext">${EXT[S.format]}</span></label></div>
    <div class="pdfonly" style="display:flex;flex-direction:column;gap:2px">
      <h2>Merging</h2>
      <div class="opt"><span>Bookmark each file<small>Jump between files in the sidebar</small></span>${sw('bookmarks')}</div>
      <div class="opt"><span>Blank page between odd files<small>Each file starts on a new sheet when printed two-sided</small></span>${sw('duplex')}</div>
      ${profile.canPickSave ? `<div class="opt"><span>Choose where to save<small>Writes straight to disk, best for huge files</small></span>${sw('askSave')}</div>` : ''}
    </div>
    <div style="display:flex;flex-direction:column;gap:2px">
      <h2>Converting other files</h2>
      <div class="opt">Page size ${sel('pageSize', [['letter', 'Letter'], ['a4', 'A4'], ['legal', 'Legal']])}</div>
      <div class="opt">Photos ${sel('imageFit', [['image', 'Page fits photo'], ['page', 'Photo fits page']])}</div>
      <div class="opt"><span>Video, audio, other<small>Files that aren't documents</small></span>${sel('unsupported', [['embed', 'Preview + attach'], ['preview', 'Preview page'], ['skip', 'Leave out']])}</div>
    </div>
    <div><h2>Document title</h2><label class="field"><input data-k="title" value="${esc(S.title)}" placeholder="Optional" /></label></div>
    <div><h2>Appearance</h2><div class="seg theme"><span class="pill"></span><button data-v="auto">Auto</button><button data-v="light">Light</button><button data-v="dark">Dark</button></div></div>
    <div class="device">Tuned for this device: ${profile.tier === 'lean' ? 'lean memory mode' : profile.tier === 'max' ? 'high memory mode' : 'balanced mode'}${isIOS ? ' (iPhone/iPad)' : ''}. Nothing is uploaded.</div>`;
  segment($('.fmt', root), S.format, (v) => { S.format = v; save(); syncSettings(); });
  segment($('.theme', root), S.theme, (v) => { S.theme = v; save(); applyTheme(); });
  root.addEventListener('input', (e) => {
    const k = e.target.dataset.k;
    if (!k) return;
    S[k] = e.target.type === 'checkbox' ? e.target.checked : e.target.tagName === 'SELECT' && /^\d+$/.test(e.target.value) ? +e.target.value : e.target.value;
    save();
    if (e.target.tagName !== 'INPUT' || e.target.type === 'checkbox') syncSettings(root);
  });
  syncSettings();
}
function syncSettings(except) {
  document.querySelectorAll('.settings').forEach((root) => {
    root.querySelectorAll('.reveal').forEach((r) => r.classList.toggle('on', r.dataset.for === S.format));
    const po = $('.pdfonly', root);
    if (po) po.style.opacity = S.format === 'pdf' || S.format === 'images' || S.format === 'text' ? '' : '0.45';
    const ex = $('.ext', root);
    if (ex) ex.textContent = EXT[S.format];
    if (root === except) return;
    root.querySelectorAll('[data-k]').forEach((inp) => { const v = S[inp.dataset.k]; if (inp.type === 'checkbox') inp.checked = !!v; else if (document.activeElement !== inp) inp.value = v; });
  });
}
buildSettings($('.side .settings'));
function openSettingsSheet() {
  const root = h('<div class="settings" style="display:flex;flex-direction:column;gap:22px"></div>');
  sheet({ title: 'Output', body: root });
  buildSettings(root);
}

// ---------------- toast & prompts ----------------
let toastT;
function toast(msg) {
  let t = $('.toast');
  if (!t) { t = h('<div class="toast" role="status"></div>'); document.body.append(t); }
  t.textContent = msg;
  requestAnimationFrame(() => t.classList.add('on'));
  clearTimeout(toastT);
  toastT = setTimeout(() => t.classList.remove('on'), 2200);
}
function askPassword(name, again) {
  return new Promise((res) => {
    const body = h(`<form style="display:flex;flex-direction:column;gap:12px"><div class="hint" style="margin:0">${again ? 'That password did not work. Try again.' : `<b>${esc(name)}</b> is password protected.`}</div>
      <label class="field"><input type="password" autocomplete="off" placeholder="Password" /></label>
      <div style="display:flex;gap:9px"><button type="button" class="btn" data-skip style="flex:1;justify-content:center">Leave it out</button><button class="btn hl" style="flex:1;justify-content:center">Unlock</button></div></form>`);
    let val = null;
    const sh = sheet({ title: 'Unlock PDF', body, onClose: () => res(val) });
    body.onsubmit = (e) => { e.preventDefault(); val = $('input', body).value; sh.close(); };
    $('[data-skip]', body).onclick = () => sh.close();
    setTimeout(() => $('input', body).focus(), 300);
  });
}

// ---------------- merge pipeline ----------------
let busy = false, cancelled = false, lastUrl = null;
const optKey = () => JSON.stringify([S.pageSize, S.imageFit, S.unsupported]);

async function prepareItem(it, onFrac) {
  const key = optKey();
  if (it.conv && it.conv.key === key) return it.conv.blobs;
  let blobs;
  if (it.kind === 'pdf' && (it.encrypted || it.broken)) {
    blobs = await rasterizePdf(it.file, { ask: (again) => askPassword(it.name, again), onProgress: onFrac });
  } else {
    const r = await convert(it.file, { pageSize: S.pageSize, imageFit: S.imageFit, unsupported: S.unsupported, onProgress: onFrac });
    blobs = r.blobs;
  }
  it.conv = { key, blobs };
  if (it.kind !== 'pdf' && blobs.length) {
    // count pages of converted output (cheap)
    let p = 0;
    for (const b of blobs) { try { p += (await call('inspect', { type: 'inspect', blob: b })).pages; } catch (e) {} }
    it.pages = p;
  }
  return blobs;
}

function progressUI() {
  const el = h(`<div class="prog" role="dialog" aria-live="polite"><div class="prog-in">
    <div class="pile"><div class="s" style="transform:rotate(-6deg) translate(-8px,4px)"></div><div class="s" style="transform:rotate(4deg) translate(6px,2px)"></div><div class="s top-s"><span class="pc">0</span></div></div>
    <h3 class="ph">Getting ready</h3><div class="line">&nbsp;</div>
    <div class="track indef"><i></i></div>
    <button class="btn ghost" data-c style="margin:0 auto">Cancel</button></div></div>`);
  document.body.append(el);
  requestAnimationFrame(() => el.classList.add('on'));
  const pile = $('.pile', el), top = $('.top-s', pile);
  let lastFly = 0, flying = 0, shown = 0;
  const api = {
    el,
    phase(t, line = '') { $('.ph', el).textContent = t; $('.line', el).textContent = line || ' '; },
    line(t) { $('.line', el).textContent = t; },
    frac(f) { const tr = $('.track', el); if (f == null) tr.classList.add('indef'); else { tr.classList.remove('indef'); $('i', tr).style.width = Math.min(100, f * 100).toFixed(1) + '%'; } },
    count(n) {
      if (n === shown) return;
      shown = n;
      $('.pc', el).textContent = n > 99999 ? Math.round(n / 1000) + 'k' : n;
      const now = performance.now();
      if (now - lastFly > 110 && flying < 6) {
        lastFly = now; flying++;
        const s = h('<div class="s fly"></div>');
        const ang = Math.random() * Math.PI * 2;
        s.style.setProperty('--fx', Math.cos(ang) * 160 + 'px');
        s.style.setProperty('--fy', Math.sin(ang) * 120 - 40 + 'px');
        s.style.setProperty('--fr', (Math.random() * 40 - 20).toFixed(1) + 'deg');
        pile.insertBefore(s, top);
        s.addEventListener('animationend', () => { s.remove(); flying--; }, { once: true });
        top.animate([{ transform: 'translateY(2px) scale(.98)' }, { transform: 'none' }], { duration: 220, easing: 'ease-out' });
      }
    },
    work(on) { pile.classList.toggle('work', on); },
    close() { el.classList.remove('on'); setTimeout(() => el.remove(), 320); },
  };
  $('[data-c]', el).onclick = () => { cancelled = true; kill('merge'); kill('zip'); api.phase('Cancelling'); };
  return api;
}

const MIME = { pdf: 'application/pdf', images: 'application/zip', text: 'text/plain', zip: 'application/zip' };
async function pickTarget(name) {
  if (!(S.askSave && profile.canPickSave)) return null;
  const e = EXT[S.format];
  try {
    return await window.showSaveFilePicker({ suggestedName: name, types: [{ description: e.slice(1).toUpperCase() + ' file', accept: { [MIME[S.format]]: [e] } }] });
  } catch (err) {
    if (err.name === 'AbortError') throw Object.assign(new Error('Cancelled'), { cancelled: true });
    return null;
  }
}

async function runMerge() {
  if (busy || !items.length) return;
  const base = (S.name || 'Merged').replace(/[\\/:*?"<>|]+/g, '-').trim() || 'Merged';
  const fname = base.toLowerCase().endsWith(EXT[S.format]) ? base : base + EXT[S.format];
  let handle = null;
  try { handle = await pickTarget(fname); } catch (e) { return; }
  busy = true; cancelled = false;
  const t0 = performance.now();
  const ui = progressUI();
  const warn = [];
  const list = items.slice();
  try {
    let out, pages = 0;
    if (S.format === 'zip') {
      ui.phase('Packing files', `${list.length} files`);
      const width = String(list.length).length;
      const used = new Set();
      const entries = list.map((it, i) => {
        let n = `${String(i + 1).padStart(Math.max(2, width), '0')} - ${it.name}`;
        while (used.has(n.toLowerCase())) n = n.replace(/(\.[^.]*)?$/, ' (2)$1');
        used.add(n.toLowerCase());
        return { name: n, blob: it.file, date: it.mtime };
      });
      const r = await call('zip', { type: 'zip', entries }, (m) => ui.frac(m.frac));
      out = r.blob;
    } else {
      // 1. convert non-PDF files (bounded concurrency, device aware)
      const need = list.filter((it) => !(it.kind === 'pdf' && !it.encrypted && !it.broken));
      let done = 0;
      if (need.length) {
        ui.phase('Converting files', `0 of ${need.length}`);
        ui.frac(0);
        let next = 0;
        const workerFn = async () => {
          while (next < need.length && !cancelled) {
            const it = need[next++];
            it.busy = true; updateCard(it);
            try {
              while (!it.kind) await new Promise((r) => setTimeout(r, 30));
              await prepareItem(it, () => {});
              it.error = null;
            } catch (e) {
              it.error = 'Could not convert: ' + (e.message || e);
              warn.push(`${it.name}: ${e.message || e}`);
              it.conv = { key: optKey(), blobs: [] };
            }
            it.busy = false; updateCard(it);
            done++;
            ui.line(`${done} of ${need.length}: ${it.name}`);
            ui.frac(done / need.length);
          }
        };
        await Promise.all(Array.from({ length: Math.min(profile.convConcurrency, need.length) }, workerFn));
      }
      if (cancelled) throw Object.assign(new Error('Cancelled'), { cancelled: true });
      // 2. merge in the worker (zero-copy)
      const expected = list.reduce((a, i) => a + (i.pages || 0), 0);
      const build = () => list.map((it) => ({ blobs: it.kind === 'pdf' && !it.encrypted && !it.broken ? [it.file] : it.conv?.blobs || [], range: it.range, rotate: it.rotate, title: it.name.replace(/\.[^.]+$/, '') }));
      ui.phase('Merging', `${list.length} files`);
      let res;
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          res = await call('merge', { type: 'merge', items: build(), opts: { bookmarks: S.bookmarks, duplex: S.duplex, title: S.title, copyMax: profile.tier === 'lean' ? 16384 : 65536 } }, (m) => {
            ui.count(m.pages);
            if (m.phase === 'finish') { ui.phase('Finishing', `Indexing ${m.pages.toLocaleString()} pages`); ui.frac(null); ui.work(true); return; }
            if (expected) ui.frac(m.pages / expected); else ui.frac(null);
            ui.line(`${m.pages.toLocaleString()} pages, file ${m.item + 1} of ${list.length}`);
          });
          break;
        } catch (e) {
          if (e.cancelled || cancelled) throw e;
          const it = list[e.item];
          if (!it || attempt === 3) throw e;
          // fall back to rendering that file with pdf.js, then retry
          ui.phase('Repairing a file', it.name);
          it.broken = it.kind === 'pdf';
          it.conv = null;
          try { await prepareItem(it, (f) => ui.frac(f)); } catch (er) { it.conv = { key: optKey(), blobs: [] }; it.error = 'Skipped: ' + er.message; warn.push(`${it.name}: ${er.message}`); updateCard(it); }
          ui.phase('Merging', `${list.length} files`);
        }
      }
      pages = res.pages;
      ui.count(pages);
      out = res.blob;
      ui.work(false);
      if (S.format === 'images') out = await toImages(out, ui);
      else if (S.format === 'text') out = await toText(out, ui);
    }
    if (cancelled) throw Object.assign(new Error('Cancelled'), { cancelled: true });
    // 3. save
    let saved = false;
    if (handle) {
      ui.phase('Saving', fname);
      ui.work(false);
      const w = await handle.createWritable();
      // Hand the browser big Blob slices: it copies them natively, far faster than a JS chunk loop
      const CH = 256 << 20;
      const ts = performance.now();
      for (let n = 0; n < out.size; n += CH) {
        await w.write(out.slice(n, Math.min(out.size, n + CH)));
        const done = Math.min(out.size, n + CH);
        const rate = done / Math.max(0.001, (performance.now() - ts) / 1000);
        ui.frac(done / out.size);
        ui.line(`${fmtSize(done)} of ${fmtSize(out.size)}, ${fmtSize(rate)}/s${done < out.size ? `, ${Math.ceil((out.size - done) / rate)}s left` : ''}`);
        if (cancelled) { await w.abort(); throw Object.assign(new Error('Cancelled'), { cancelled: true }); }
      }
      ui.phase('Finishing up', 'Your system is checking the new file');
      ui.frac(null);
      ui.work(true);
      await w.close();
      saved = true;
    }
    const secs = (performance.now() - t0) / 1000;
    doneUI(ui, { blob: out, name: fname, pages, secs, saved, warn });
  } catch (e) {
    ui.close();
    if (!e.cancelled && !cancelled) { console.error(e); toast(e.message || 'Something went wrong'); }
    else toast('Cancelled');
  } finally {
    busy = false;
  }
}

async function toImages(pdf, ui) {
  const doc = await openPdf(pdf);
  const type = 'image/' + S.imgFmt;
  const e = S.imgFmt === 'jpeg' ? 'jpg' : S.imgFmt;
  const entries = [];
  const w = String(doc.numPages).length;
  ui.phase('Rendering pages', '');
  for (let i = 1; i <= doc.numPages; i++) {
    if (cancelled) break;
    const page = await doc.getPage(i);
    const cv = await renderPage(page, S.dpi);
    const blob = await canvasBlob(cv, type, 0.9);
    cv.width = cv.height = 1;
    page.cleanup();
    const crc = crc32(new Uint8Array(await blob.arrayBuffer()));
    entries.push({ name: `${(S.name || 'Merged')}-${String(i).padStart(Math.max(3, w), '0')}.${e}`, data: blob, size: blob.size, crc });
    ui.frac(i / doc.numPages);
    ui.line(`Page ${i} of ${doc.numPages}`);
    if (i % 4 === 0) await tick();
  }
  await doc.destroy();
  return new Blob(zipParts(entries), { type: 'application/zip' });
}

async function toText(pdf, ui) {
  const doc = await openPdf(pdf);
  const parts = [];
  ui.phase('Extracting text', '');
  for (let i = 1; i <= doc.numPages; i++) {
    if (cancelled) break;
    const page = await doc.getPage(i);
    const tc = await page.getTextContent();
    let s = '';
    for (const it of tc.items) s += it.str + (it.hasEOL ? '\n' : '');
    parts.push(s.trim() + '\n\n');
    page.cleanup();
    ui.frac(i / doc.numPages);
    if (i % 10 === 0) await tick();
  }
  await doc.destroy();
  return new Blob(parts, { type: 'text/plain;charset=utf-8' });
}

function doneUI(ui, { blob, name, pages, secs, saved, warn }) {
  if (lastUrl) URL.revokeObjectURL(lastUrl);
  const url = (lastUrl = URL.createObjectURL(blob));
  const file = () => new File([blob], name, { type: blob.type });
  const canShare = profile.canShareFiles && (() => { try { return navigator.canShare({ files: [file()] }); } catch (e) { return false; } })();
  const speed = blob.size / Math.max(secs, 0.001);
  const inner = $('.prog-in', ui.el);
  inner.innerHTML = `
    <div class="check">${I.check}</div>
    <h3>${saved ? 'Saved' : 'Merged'}</h3>
    <div class="line" title="${esc(name)}">${esc(name)}</div>
    <div class="done-stats" style="margin-top:18px">
      ${pages ? `<div>${pages.toLocaleString()}<small>pages</small></div>` : ''}
      <div>${fmtSize(blob.size)}<small>size</small></div>
      <div>${secs < 10 ? secs.toFixed(2) : Math.round(secs)}s<small>${speed > 5e6 ? fmtSize(speed) + '/s' : 'time'}</small></div>
    </div>
    ${warn.length ? `<div class="warnlist"><b>${warn.length} file${warn.length > 1 ? 's' : ''} could not be included</b><br>${warn.map(esc).join('<br>')}</div>` : ''}
    <div class="done-btns">
      ${saved ? '' : canShare && isIOS ? `<button class="merge" data-d="share">${I.share}Save to Files</button>` : `<button class="merge" data-d="dl">${I.download}Download</button>`}
      <div class="row">
        ${!saved && canShare && !isIOS ? `<button class="btn" data-d="share">${I.share}Share</button>` : ''}
        ${!saved && canShare && isIOS ? `<button class="btn" data-d="dl">${I.download}Download</button>` : ''}
        ${blob.type === 'application/pdf' || blob.type.startsWith('text') ? `<button class="btn" data-d="open">${I.open}Open</button>` : ''}
        <button class="btn" data-d="close">Done</button>
      </div>
    </div>`;
  const dl = () => { const a = document.createElement('a'); a.href = url; a.download = name; document.body.append(a); a.click(); a.remove(); };
  inner.onclick = async (e) => {
    const d = e.target.closest('[data-d]')?.dataset.d;
    if (d === 'dl') dl();
    else if (d === 'share') { try { await navigator.share({ files: [file()], title: name }); } catch (er) { if (er.name !== 'AbortError') dl(); } }
    else if (d === 'open') window.open(url, '_blank');
    else if (d === 'close') ui.close();
  };
  // desktop browsers without a picker: start the download right away
  if (!saved && !isIOS && !profile.canShareFiles) dl();
  else if (!saved && !isIOS && !matchMedia('(pointer: coarse)').matches) dl();
}

render();

if ('serviceWorker' in navigator && import.meta.env.PROD && !window.__TAURI_INTERNALS__) {
  addEventListener('load', () => navigator.serviceWorker.register('./sw.js').catch(() => {}));
}
