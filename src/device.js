// Device-aware tuning. iOS Safari kills tabs that use too much memory and caps canvas size,
// so everything that rasterizes or buffers is sized from this profile.
const ua = navigator.userAgent;
export const isIOS = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
export const isAndroid = /Android/.test(ua);
export const isMobile = isIOS || isAndroid || matchMedia('(pointer: coarse)').matches;
const mem = navigator.deviceMemory || (isIOS ? 3 : 4);
const cores = navigator.hardwareConcurrency || 4;

const lean = isIOS || mem <= 2;
export const profile = {
  tier: lean ? 'lean' : mem >= 8 ? 'max' : 'balanced',
  memGB: mem,
  // concurrent conversions (each may hold a decoded image / parsed doc)
  convConcurrency: lean ? 1 : Math.max(2, Math.min(6, Math.floor(cores / 2))),
  // canvas pixel ceilings (iOS hard limit is 16.7 MP per canvas, ~ 256-384 MB total)
  maxCanvasPx: lean ? 12e6 : 40e6,
  maxDocImagePx: lean ? 4e6 : 12e6,
  rasterScale: lean ? 1.6 : 2.2,
  renderDpi: lean ? 110 : 150,
  // pages per in-memory PDF segment for generated documents
  segmentPages: lean ? 60 : 250,
  // zip-in-memory ceiling for archives / office files
  maxZipBytes: lean ? 300e6 : 1.5e9,
  canPickSave: typeof window.showSaveFilePicker === 'function' && !isMobile,
  canShareFiles: !!navigator.canShare && (() => { try { return navigator.canShare({ files: [new File([''], 'a.pdf', { type: 'application/pdf' })] }); } catch (e) { return false; } })(),
  standalone: matchMedia('(display-mode: standalone)').matches || navigator.standalone === true,
};
