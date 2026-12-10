// Reading files: kind, size, and the date/brand already stored in them.

const MEDIABUNNY_URL = 'https://cdn.jsdelivr.net/npm/mediabunny@1.66.4/dist/bundles/mediabunny.min.mjs';
let mbPromise = null;

// Mediabunny (video reading/writing) is large, so it loads only when a video needs it.
export function mb() {
  if (!mbPromise) mbPromise = import(MEDIABUNNY_URL);
  return mbPromise;
}

export function kindOf(file) {
  const n = file.name.toLowerCase();
  if (/\.(jpe?g)$/.test(n)) return 'jpg';
  if (/\.png$/.test(n)) return 'png';
  if (/\.(mp4|mov|m4v)$/.test(n)) return 'video';
  return null;
}

export function once(el, ok, ms = 15000) {
  return new Promise((resolve, reject) => {
    const done = (fn, v) => { clearTimeout(timer); el.removeEventListener(ok, onOk); el.removeEventListener('error', onErr); fn(v); };
    const onOk = (e) => done(resolve, e);
    const onErr = () => done(reject, new Error('media error'));
    const timer = setTimeout(() => done(reject, new Error('timeout')), ms);
    el.addEventListener(ok, onOk);
    el.addEventListener('error', onErr);
  });
}

export function u8ToBin(u8) {
  let s = '';
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  return s;
}

export function binToU8(s) {
  const u8 = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) u8[i] = s.charCodeAt(i) & 255;
  return u8;
}

// EXIF lives in the first 64 KB segment of a JPEG; 256 KB covers it with room to spare.
async function readHead(file) {
  const buf = await file.slice(0, 262144).arrayBuffer();
  return u8ToBin(new Uint8Array(buf));
}

function exifInfo(head) {
  const out = { dt: '', make: '' };
  try {
    const o = window.piexif.load(head);
    const dto = (o.Exif && o.Exif[window.piexif.ExifIFD.DateTimeOriginal])
      || (o['0th'] && o['0th'][window.piexif.ImageIFD.DateTime]) || '';
    const make = (o['0th'] && o['0th'][window.piexif.ImageIFD.Make]) || '';
    const m = String(dto).match(/^(\d{4}):(\d{2}):(\d{2}) (\d{2}:\d{2}:\d{2})/);
    if (m) out.dt = `${m[1]}/${m[2]}/${m[3]} ${m[4]}`;
    out.make = String(make).replace(/\0/g, '').trim();
  } catch { /* no EXIF */ }
  return out;
}

export async function probeImage(file, kind) {
  const bmp = await createImageBitmap(file);
  const w = bmp.width;
  const h = bmp.height;
  bmp.close();
  let head = null;
  let info = { dt: '', make: '' };
  if (kind === 'jpg') {
    head = await readHead(file);
    if (window.piexif) info = exifInfo(head);
  }
  return { w, h, head, dt: info.dt, make: info.make };
}

function fmtLocal(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export async function probeVideo(file) {
  const url = URL.createObjectURL(file);
  const v = document.createElement('video');
  v.muted = true;
  v.preload = 'auto';
  v.playsInline = true;
  try {
    v.src = url;
    await once(v, 'loadedmetadata');
    const w = v.videoWidth;
    const h = v.videoHeight;
    const dur = v.duration;
    if (!w || !h) throw new Error('no video');
    let dt = '';
    try {
      const M = await mb();
      const input = new M.Input({ source: new M.BlobSource(file), formats: M.ALL_FORMATS });
      const tags = await input.getMetadataTags();
      const d = tags.creationTime;
      // MP4 stores this in UTC; a JS Date shows it in local time. Zeroed headers decode as 1904.
      if (d instanceof Date && d.getFullYear() > 1990) dt = fmtLocal(d);
      if (input.dispose) input.dispose();
    } catch { /* no usable time */ }
    return { w, h, dur, dt, make: '' };
  } finally {
    v.removeAttribute('src');
    v.load();
    URL.revokeObjectURL(url);
  }
}
