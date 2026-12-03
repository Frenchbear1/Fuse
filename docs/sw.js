const V = 'fuse-mx7x0p4r';
const PRECACHE = ["./","index.html","manifest.webmanifest","icons/icon-192.png","icons/icon-512.png","assets/bricolage-grotesque-vietnamese-wght-normal-BUzh504Q.woff2","assets/bricolage-grotesque-latin-ext-wght-normal-CcLUaPy7.woff2","assets/bricolage-grotesque-latin-wght-normal-DLoelf7F.woff2","assets/index-B9xiNwbJ.css","assets/index-D2BZRWPq.js","assets/browser-uTzdDGpH.js","assets/jszip.min-scPS31ww.js","assets/_commonjs-dynamic-modules-TDtrdbi3.js","assets/pdf.min-B03YC7_n.js","assets/es-CXpBWmXE.js","assets/_commonjsHelpers-Cpj98o6Y.js","assets/worker-Pml7ARPi.js"];
const LAZY = ["assets/pdf.worker.min-rsCePomN.mjs","assets/xlsx-DmfUrazE.js","assets/mammoth.browser-DNs1j4n2.js","assets/pdf.worker.min-7WEkucD6.js"]; // big optional chunks: cached on install in the background
self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const c = await caches.open(V);
    await c.addAll(PRECACHE);
    c.addAll(LAZY).catch(() => {});
    self.skipWaiting();
  })());
});
self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== V && k.startsWith('fuse-')) await caches.delete(k);
    await self.clients.claim();
  })());
});
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || !req.url.startsWith(self.location.origin)) return;
  e.respondWith((async () => {
    const c = await caches.open(V);
    const hit = await c.match(req, { ignoreSearch: true });
    if (hit) return hit;
    if (req.mode === 'navigate') { const idx = await c.match('index.html'); if (idx) return idx; }
    try {
      const res = await fetch(req);
      if (res.ok && (req.url.includes('/pdfjs/') || req.url.includes('/assets/'))) c.put(req, res.clone());
      return res;
    } catch (err) {
      return hit || Response.error();
    }
  })());
});
