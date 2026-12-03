import { defineConfig } from 'vite';
import fs from 'fs';
import path from 'path';

// Emits sw.js with a precache list of every built asset, so the app works fully offline.
function serviceWorker() {
  return {
    name: 'fuse-sw',
    apply: 'build',
    writeBundle(opts, bundle) {
      const files = Object.keys(bundle).filter((f) => !f.endsWith('.map') && !f.includes('pdf.worker') && !f.includes('xlsx') && !f.includes('mammoth'));
      const lazy = Object.keys(bundle).filter((f) => !files.includes(f) && !f.endsWith('.map'));
      const extra = ['./', 'index.html', 'manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png'];
      const version = Date.now().toString(36);
      const src = fs.readFileSync(path.resolve('sw-template.js'), 'utf8')
        .replace('__VERSION__', version)
        .replace('__PRECACHE__', JSON.stringify([...new Set([...extra, ...files])]))
        .replace('__LAZY__', JSON.stringify(lazy));
      fs.writeFileSync(path.join(opts.dir, 'sw.js'), src);
    },
  };
}

export default defineConfig({
  base: './',
  build: { target: 'es2020', chunkSizeWarningLimit: 3000, sourcemap: false },
  worker: { format: 'es' },
  plugins: [serviceWorker()],
  server: { host: true },
});
