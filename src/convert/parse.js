// HTML / Markdown / RTF -> layout blocks
const BLOCK = new Set(['p', 'div', 'section', 'article', 'main', 'header', 'footer', 'aside', 'nav', 'figure', 'figcaption', 'body', 'center', 'form', 'fieldset', 'address', 'dl', 'dd', 'dt', 'details', 'summary']);
const SKIP = new Set(['script', 'style', 'noscript', 'template', 'head', 'svg', 'canvas', 'iframe', 'button', 'input', 'select', 'textarea', 'object', 'video', 'audio']);

function dataUrlBlob(src) {
  const m = /^data:([^;,]*)(;base64)?,(.*)$/s.exec(src);
  if (!m) return null;
  let bytes;
  if (m[2]) {
    const bin = atob(m[3]);
    bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  } else bytes = new TextEncoder().encode(decodeURIComponent(m[3]));
  return new Blob([bytes], { type: m[1] || 'application/octet-stream' });
}

export async function htmlToBlocks(html, resolveImg) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const blocks = [];
  let runs = [];
  const flush = (type = 'p', extra = {}) => {
    if (runs.some((r) => r.text.trim())) {
      // collapse whitespace like a browser
      const out = runs.map((r) => ({ ...r, text: r.pre ? r.text : r.text.replace(/\s+/g, ' ') }));
      blocks.push({ type, runs: out, ...extra });
    }
    runs = [];
  };
  const imgs = [];
  const inline = (node, st) => {
    if (node.nodeType === 3) { runs.push({ text: node.nodeValue, ...st }); return; }
    if (node.nodeType !== 1) return;
    const t = node.localName;
    if (SKIP.has(t)) return;
    if (t === 'br') { runs.push({ text: '\n', pre: true }); return; }
    if (t === 'img') { flush(); imgs.push(blocks.length); blocks.push({ type: 'img', src: node.getAttribute('src') || '' }); return; }
    const s = { ...st };
    if (t === 'b' || t === 'strong' || t === 'th' || /^h\d$/.test(t)) s.b = true;
    if (t === 'i' || t === 'em' || t === 'cite') s.i = true;
    if (t === 'code' || t === 'kbd' || t === 'samp' || t === 'tt') s.mono = true;
    if (t === 'a' && node.getAttribute('href')) s.link = true;
    const fw = node.style && node.style.fontWeight;
    if (fw && (fw === 'bold' || +fw >= 600)) s.b = true;
    for (const c of node.childNodes) walk(c, s);
  };
  const listDepth = { d: -1 };
  const walk = (node, st = {}) => {
    if (node.nodeType !== 1) return inline(node, st);
    const t = node.localName;
    if (SKIP.has(t)) return;
    if (/^h[1-6]$/.test(t)) { flush(); for (const c of node.childNodes) inline(c, { b: true }); flush('h', { level: +t[1] }); return; }
    if (t === 'pre') { flush(); blocks.push({ type: 'pre', text: node.textContent.replace(/\n$/, '') }); return; }
    if (t === 'blockquote') { flush(); for (const c of node.childNodes) inline(c, st); flush('quote'); return; }
    if (t === 'hr') { flush(); blocks.push({ type: 'hr' }); return; }
    if (t === 'ul' || t === 'ol') {
      flush();
      listDepth.d++;
      const items = [];
      let start = +(node.getAttribute('start') || 1);
      for (const li of node.children) {
        if (li.localName !== 'li') continue;
        const saveRuns = runs; runs = [];
        const nested = [];
        for (const c of li.childNodes) {
          if (c.nodeType === 1 && (c.localName === 'ul' || c.localName === 'ol')) nested.push(c);
          else inline(c, st);
        }
        items.push({ runs: runs.map((r) => ({ ...r, text: r.text.replace(/\s+/g, ' ') })), depth: listDepth.d });
        runs = saveRuns;
        if (nested.length) {
          blocks.push({ type: 'list', ordered: t === 'ol', items: items.splice(0), start });
          start += 0;
          for (const n of nested) walk(n, st);
        }
      }
      if (items.length) blocks.push({ type: 'list', ordered: t === 'ol', items, start });
      listDepth.d--;
      return;
    }
    if (t === 'table') {
      flush();
      const rows = [];
      for (const tr of node.querySelectorAll('tr')) rows.push([...tr.children].map((td) => td.textContent.replace(/\s+/g, ' ').trim()));
      const hasHead = !!node.querySelector('th');
      if (rows.length) blocks.push({ type: 'table', rows, header: hasHead });
      return;
    }
    if (t === 'li') { flush(); for (const c of node.childNodes) inline(c, st); flush('list', {}); const b = blocks[blocks.length - 1]; if (b && b.type === 'list' && b.runs) { b.items = [{ runs: b.runs }]; delete b.runs; } return; }
    if (BLOCK.has(t) || node.style?.display === 'block') { flush(); for (const c of node.childNodes) walk(c, st); flush(); return; }
    inline(node, st);
  };
  walk(doc.body || doc.documentElement);
  flush();
  // resolve images
  for (const i of imgs) {
    const b = blocks[i];
    let blob = null;
    try {
      if (b.src.startsWith('data:')) blob = dataUrlBlob(b.src);
      else if (resolveImg) blob = await resolveImg(b.src);
    } catch (e) {}
    if (blob) blocks[i] = { type: 'img', blob };
    else blocks[i] = { type: 'p', runs: [] };
  }
  return blocks.filter((b) => !(b.type === 'p' && !b.runs.length));
}

function mdInline(s) {
  const runs = [];
  const re = /(\*\*|__)(.+?)\1|(\*|_)(?!\s)(.+?)\3|`([^`]+)`|!\[([^\]]*)\]\([^)]*\)|\[([^\]]+)\]\([^)]*\)/g;
  let last = 0, m;
  while ((m = re.exec(s))) {
    if (m.index > last) runs.push({ text: s.slice(last, m.index) });
    if (m[2]) runs.push({ text: m[2], b: true });
    else if (m[4]) runs.push({ text: m[4], i: true });
    else if (m[5]) runs.push({ text: m[5], mono: true });
    else if (m[6] != null) runs.push({ text: m[6] ? `[${m[6]}]` : '' , i: true });
    else if (m[7]) runs.push({ text: m[7], link: true });
    last = re.lastIndex;
  }
  if (last < s.length) runs.push({ text: s.slice(last) });
  return runs;
}

export function mdToBlocks(md) {
  const lines = md.replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  let para = [];
  const flush = () => { if (para.length) { blocks.push({ type: 'p', runs: mdInline(para.join(' ')) }); para = []; } };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    let m;
    if ((m = /^\s*(```|~~~)/.exec(l))) {
      flush();
      const code = [];
      while (++i < lines.length && !lines[i].trim().startsWith(m[1])) code.push(lines[i]);
      blocks.push({ type: 'pre', text: code.join('\n') });
    } else if ((m = /^(#{1,6})\s+(.*?)\s*#*$/.exec(l))) { flush(); blocks.push({ type: 'h', level: m[1].length, runs: mdInline(m[2]) }); }
    else if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(l)) { flush(); blocks.push({ type: 'hr' }); }
    else if (/^\s*>/.test(l)) { flush(); const q = []; while (i < lines.length && /^\s*>/.test(lines[i])) q.push(lines[i++].replace(/^\s*>\s?/, '')); i--; blocks.push({ type: 'quote', runs: mdInline(q.join(' ')) }); }
    else if (/^\s*([-*+]|\d+[.)])\s+/.test(l)) {
      flush();
      const ordered = /^\s*\d/.test(l);
      const items = [];
      while (i < lines.length && /^\s*([-*+]|\d+[.)])\s+/.test(lines[i])) {
        const ind = lines[i].match(/^\s*/)[0].length;
        items.push({ depth: Math.min(4, Math.floor(ind / 2)), runs: mdInline(lines[i].replace(/^\s*([-*+]|\d+[.)])\s+(\[[ xX]\]\s*)?/, '')) });
        i++;
      }
      i--;
      blocks.push({ type: 'list', ordered, items });
    } else if (/^\s*\|.*\|\s*$/.test(l)) {
      flush();
      const rows = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) {
        if (!/^\s*\|[\s:|-]+\|\s*$/.test(lines[i])) rows.push(lines[i].trim().slice(1, -1).split('|').map((c) => c.trim().replace(/\*\*|`/g, '')));
        i++;
      }
      i--;
      blocks.push({ type: 'table', rows });
    } else if (!l.trim()) flush();
    else para.push(l.trim());
  }
  flush();
  return blocks;
}

export function rtfToText(rtf) {
  let s = rtf;
  // drop destination groups we don't want
  s = s.replace(/\{\\\*[^{}]*(\{[^{}]*\}[^{}]*)*\}/g, '');
  for (const g of ['fonttbl', 'colortbl', 'stylesheet', 'info', 'pict', 'header', 'footer', 'listtable', 'listoverridetable', 'rsidtbl', 'generator', 'xmlnstbl', 'themedata', 'colorschememapping', 'latentstyles', 'datastore']) {
    let i;
    while ((i = s.indexOf('{\\' + g)) >= 0) {
      let d = 0, j = i;
      for (; j < s.length; j++) { if (s[j] === '\\') { j++; continue; } if (s[j] === '{') d++; else if (s[j] === '}' && --d === 0) break; }
      s = s.slice(0, i) + s.slice(j + 1);
    }
  }
  const cp = new TextDecoder('windows-1252');
  s = s
    .replace(/\\par[d]?\b ?/g, '\n')
    .replace(/\\line\b ?/g, '\n')
    .replace(/\\tab\b ?/g, '\t')
    .replace(/\\'([0-9a-fA-F]{2})/g, (_, h) => cp.decode(new Uint8Array([parseInt(h, 16)])))
    .replace(/\\u(-?\d+)\??/g, (_, n) => String.fromCharCode((+n + 65536) % 65536))
    .replace(/\\[a-zA-Z]+-?\d* ?/g, '')
    .replace(/\\([{}\\])/g, '$1')
    .replace(/[{}]/g, '');
  return s.replace(/\n{3,}/g, '\n\n').trim();
}
