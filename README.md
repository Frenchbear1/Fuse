# Fuse

Merge anything into one PDF, on your device. Web app, installable PWA (iPhone, iPad, Android, desktop) and a Windows app.

## Why it's fast

PDFs are never loaded into memory. Fuse reads only the small parts of each file it needs (the object index and page dictionaries), renumbers objects, and builds the output from references to the original bytes. Images, fonts and page content get copied straight from disk to the saved file and are never decoded.

- 2.76 GB / 60,700 pages merged in about 8 s in Chrome, using about 10 MB of JS memory
- Output over 4 GB uses PDF 1.5 cross-reference streams (no 10 GB xref limit)
- JPEGs and most PNGs are embedded byte-for-byte (no re-encoding)
- Damaged PDFs are repaired automatically; locked ones are unlocked (password prompt) and rendered

## Supported inputs

PDF, JPG, PNG, WebP, GIF, HEIC (Safari), AVIF, BMP, TIFF (Safari), SVG, ICO · DOCX · XLSX, XLS, ODS, CSV, TSV · PPTX · ODT, ODP · RTF · EPUB · Markdown · HTML · Jupyter notebooks · TXT and 80+ code/text formats (any size, streamed) · ZIP (unpacked and merged) · Pages/Keynote/Numbers (embedded preview) · DOC/PPT (text recovered) · video (poster frame) · audio · anything else (info page with the original embedded as a PDF attachment).

Text in non-Latin scripts and emoji is rendered through the browser's own fonts.

## Outputs

PDF, images (PNG/JPEG/WebP in a ZIP, 72-300 dpi), plain text, or a ZIP of the originals numbered in your order.

## Device-aware memory

`src/device.js` picks a profile: iPhone/iPad and low-memory devices run "lean" (one conversion at a time, smaller canvases, smaller in-memory segments). Big desktops convert in parallel. On Chromium desktop and the Windows app, "Choose where to save" streams the result straight to disk.

## Develop

```
npm install
npm run dev        # http://localhost:5173
npm run build      # static site in dist/
node test/run.mjs out.pdf a.pdf b.pdf   # engine test in Node
```

## Publish

- **Web / PWA**: GitHub Pages serves the `docs/` folder on `main` (Settings > Pages > Deploy from a branch > main / docs). After changing code, run `npm run build:pages` and commit `docs/`. On iPhone: open the site in Safari > Share > Add to Home Screen.
- **Windows app**: push a tag like `v1.0.0` (or run the "Windows app" workflow manually). It builds with Tauri and attaches a setup exe and `Fuse-portable.exe` to the GitHub Release.

## Layout

```
src/engine/   streaming PDF reader + zero-copy merger, ZIP writer
src/convert/  converters (images, layout engine for documents, parsers)
src/worker.js merge/zip worker (synchronous slice reads)
src/pdfjs.js  thumbnails, image/text output, locked-PDF fallback
src/main.js   UI
src-tauri/    Windows wrapper
```
