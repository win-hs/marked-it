// Marked-it! — one photo or video at a time: cover boxes, the time, text, mosaics that
// can follow an object, and your own logo. Everything stays in this browser.
import { t, setLang, getLang, detectLang } from './i18n.js';
import { idb, local } from './store.js';
import { kindOf, probeImage, probeVideo, once } from './media.js';
import { renderItems, itemRect, drawOrder, mosaicPos, arrowPos, frameAt, isShown, parseDT, fmtDT, timePat, FORMATS, FONTS } from './render.js';
import { processImage, processVideo, outName, download } from './export.js';
import { readFrames, follow, smooth } from './track.js';

const $ = (s) => document.querySelector(s);
const $$ = (s) => Array.from(document.querySelectorAll(s));
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const num = (v) => String(Math.round(Number(v) * 10) / 10);
const MIN = 0.01;

const ICON_TRASH = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/></svg>';
const PATH_PLAY = 'M7 4l13 8-13 8z';
const PATH_PAUSE = 'M6 4h4v16H6zM14 4h4v16h-4z';
const HANDLES = '<i class="h nw" data-c="nw"></i><i class="h ne" data-c="ne"></i><i class="h sw" data-c="sw"></i><i class="h se" data-c="se"></i>';

const S = {
  f: null,         // the open file: { file, name, kind, w, h, dur, head, dt }
  items: [],       // what's drawn on it (see render.js)
  sel: null,       // id of the selected item
  view: 'result',
  logo: null,      // { blob, type, name, base: canvas, tint: { key, canvas } }
  framesP: null,   // small grey frames of the open video (for tracking), once read
  tracking: null,  // id of the mosaic, circle or arrow being tracked
  busy: false,     // saving
  adjust: false,   // the small window for shifting the time is open
  shift: null,     // how far the time is shifted: { base (ms), day, hour, min, sec }
};
let uid = 0;
let openSeq = 0;
let template = null; // last layout (without mosaics), reused for the next file

const byId = (id) => S.items.find((it) => it.id === id) || null;
const selItem = () => byId(S.sel);
const isVideo = () => !!S.f && S.f.kind === 'video';
const newItem = (o) => ({ ...o, id: `i${++uid}` });

const NEW = {
  box: () => ({ type: 'box', x: 0.35, y: 0.4, w: 0.3, h: 0.12, cmode: 'black', custom: '#e53935', opacity: 1 }),
  text: () => ({ type: 'text', x: 0.04, y: 0.05, size: 0.05, cmode: 'white', custom: '#ffd400', text: t('text.default') }),
  arrow: () => ({ type: 'arrow', x: 0.5, y: 0.45, len: 0.22, angle: 0, style: 'solid', cmode: 'white', custom: '#ffd400' }),
  mosaic: () => ({ type: 'mosaic', x: 0.4, y: 0.3, w: 0.2, h: 0.35, block: 0.02, track: null }),
  circle: () => ({ type: 'circle', x: 0.4, y: 0.32, w: 0.2, h: 0.3, style: 'ring', shape: 'oval', thick: 0.01, cmode: 'white', custom: '#ffd400', opacity: 1, track: null }),
  time: () => ({ type: 'time', x: 0.012, y: 0.9106, size: 0.055, cmode: 'white', custom: '#ffd400', fmt: 'slash', clock: '24', value: '' }),
};
// the starting layout: a black strip over the camera's own stamp, the time in it
const START = () => [
  { type: 'box', x: 0, y: 0.89, w: 1, h: 0.11, cmode: 'black', custom: '#e53935', opacity: 1 },
  NEW.time(),
];

// The logo at the right end of the bottom strip.
function newLogo() {
  const it = { type: 'logo', x: 0.88, y: 0.91, h: 0.07, cmode: 'original', custom: '#ffffff', opacity: 1 };
  if (S.f && S.logo) {
    const w = it.h * S.f.h * (S.logo.base.width / S.logo.base.height) / S.f.w;
    it.x = Math.max(0, 0.988 - w);
  }
  return newItem(it);
}

let saveTimer = 0;
function saveTemplate() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    template = S.items.filter((it) => it.type !== 'mosaic').map(({ id, from, to, track, ...rest }) => (rest.type === 'time' ? { ...rest, value: '' } : rest));
    idb.set('template', template);
  }, 300);
}

function itemsForFile() {
  const base = template ? JSON.parse(JSON.stringify(template)) : START();
  let items = base.map(newItem);
  if (!S.logo) items = items.filter((it) => it.type !== 'logo');
  else if (!template) items.push(newLogo());
  const tm = items.find((it) => it.type === 'time');
  if (tm) tm.value = S.f.dt;
  return items;
}

// ---------------------------------------------------------------- logo

async function setLogoBlob(blob, type, name, persist) {
  const url = URL.createObjectURL(blob);
  const img = new Image();
  // onload rather than img.decode(): decode() never settles for some images in some browsers
  const ok = await new Promise((res) => { img.onload = () => res(true); img.onerror = () => res(false); img.src = url; });
  if (!ok) { URL.revokeObjectURL(url); return false; }
  const isSvg = /svg/.test(type);
  let w = img.naturalWidth || 512;
  let h = img.naturalHeight || 512;
  const k = isSvg ? 1024 / Math.max(w, h) : Math.min(1, 1024 / Math.max(w, h));
  w = Math.max(1, Math.round(w * k));
  h = Math.max(1, Math.round(h * k));
  const base = document.createElement('canvas');
  base.width = w;
  base.height = h;
  base.getContext('2d').drawImage(img, 0, 0, w, h);
  URL.revokeObjectURL(url);
  S.logo = { blob, type, name, base, tint: null };
  if (persist) await idb.set('logo', { blob, type, name });
  return true;
}

// The logo in its chosen colour (cached until the colour changes).
function tinted() {
  if (!S.logo) return null;
  const it = S.items.find((x) => x.type === 'logo');
  const mode = it ? it.cmode : 'original';
  const key = mode === 'custom' ? `c${it.custom}` : mode;
  if (S.logo.tint && S.logo.tint.key === key) return S.logo.tint.canvas;
  let c = S.logo.base;
  if (mode !== 'original') {
    c = document.createElement('canvas');
    c.width = S.logo.base.width;
    c.height = S.logo.base.height;
    const g = c.getContext('2d');
    g.drawImage(S.logo.base, 0, 0);
    g.globalCompositeOperation = 'source-in';
    g.fillStyle = mode === 'white' ? '#ffffff' : mode === 'black' ? '#000000' : it.custom;
    g.fillRect(0, 0, c.width, c.height);
  }
  S.logo.tint = { key, canvas: c };
  return c;
}

// ---------------------------------------------------------------- preview

const cv = $('#cv');
const cx = cv.getContext('2d');
const ov = $('#ov');
const video = document.createElement('video');
video.muted = true;
video.playsInline = true;
video.preload = 'auto';
let src = null;
let bmp = null;

const curT = () => (isVideo() ? video.currentTime || 0 : 0);
const env = (tSec) => ({ tSec, logo: tinted() });

async function openFile(file) {
  if (!file || S.busy) return;
  const kind = kindOf(file);
  if (!kind) { toast(t('err.unsupported', { name: file.name })); return; }
  const my = ++openSeq;
  let info;
  try {
    info = kind === 'video' ? await probeVideo(file) : await probeImage(file, kind);
  } catch (err) {
    console.warn(err);
    toast(t('err.read'));
    return;
  }
  let nsrc;
  try {
    if (kind === 'video') {
      if (video.dataset.url) URL.revokeObjectURL(video.dataset.url);
      const url = URL.createObjectURL(file);
      video.dataset.url = url;
      video.src = url;
      await once(video, 'loadeddata');
      nsrc = video;
    } else {
      nsrc = await createImageBitmap(file);
    }
  } catch (err) {
    console.warn(err);
    toast(t('err.read'));
    return;
  }
  if (my !== openSeq) return;
  if (kind !== 'video') video.pause();
  if (bmp) bmp.close();
  bmp = kind === 'video' ? null : nsrc;
  src = nsrc;
  S.f = { file, name: file.name, kind, w: info.w, h: info.h, dur: info.dur || 0, head: info.head || null, dt: info.dt || '' };
  S.framesP = null;
  S.tracking = null;
  S.adjust = false;
  S.shift = null;
  S.items = itemsForFile();
  const tm = S.items.find((it) => it.type === 'time');
  S.sel = tm && !tm.value ? tm.id : null; // no date in the file: point straight at the box to type it
  await ensureFonts(allText());
  renderAll();
}

function fit() {
  const f = S.f;
  if (!f || !src) return;
  const st = $('#stage');
  const aw = Math.max(40, st.clientWidth - 24);
  const ah = Math.max(40, st.clientHeight - 24);
  const sc = Math.min(aw / f.w, ah / f.h);
  const w = Math.max(1, Math.floor(f.w * sc));
  const h = Math.max(1, Math.floor(f.h * sc));
  const fr = $('#frame');
  fr.style.width = `${w}px`;
  fr.style.height = `${h}px`;
  const iw = Math.max(1, Math.min(f.w, Math.round(w * (window.devicePixelRatio || 1))));
  const ih = Math.max(1, Math.round(iw * f.h / f.w));
  if (cv.width !== iw || cv.height !== ih) { cv.width = iw; cv.height = ih; }
}

let rafPending = false;
function requestDraw() {
  if (rafPending) return;
  rafPending = true;
  requestAnimationFrame(() => { rafPending = false; draw(); });
}

function draw() {
  if (!S.f || !src) return;
  const W = cv.width;
  const H = cv.height;
  cx.drawImage(src, 0, 0, W, H);
  if (S.view === 'result') renderItems(cx, W, H, S.items, env(curT()));
  renderOverlay();
  if (isVideo()) updateTime();
}

let lastOverlay = '';
function renderOverlay() {
  let h = '';
  const off = !S.f || !src || S.view !== 'result' || S.busy;
  ov.classList.toggle('off', off);
  if (!off) {
    const W = cv.width;
    const H = cv.height;
    const e = env(curT());
    const p = (v) => `${(v * 100).toFixed(3)}%`;
    // the selected item goes last, so its corners are never hidden under another item
    const list = drawOrder(S.items).sort((a, b) => (a.id === S.sel) - (b.id === S.sel));
    for (const it of list) {
      const sel = it.id === S.sel;
      if (!isShown(it, e.tSec)) continue; // outside its show time: nothing on the picture, selected or not
      const r = itemRect(cx, it, W, H, e);
      if (!r) continue;
      h += `<div class="ob t-${it.type}${sel ? ' sel' : ''}" data-id="${it.id}" `
        + `style="left:${p(r.x / W)};top:${p(r.y / H)};width:${p(r.w / W)};height:${p(r.h / H)}">${sel ? HANDLES : ''}</div>`;
    }
  }
  if (h !== lastOverlay) { ov.innerHTML = h; lastOverlay = h; }
}

function select(id) {
  if (S.sel !== id) S.adjust = false;
  S.sel = id;
  renderPanel();
  requestDraw();
}

// ---- moving and resizing on the preview ----

let drag = null;

function npos(e) {
  const r = ov.getBoundingClientRect();
  return { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height };
}

ov.addEventListener('pointerdown', (e) => {
  if (ov.classList.contains('off') || e.button !== 0) return;
  const el = e.target.closest('.ob');
  if (!el) { if (S.sel) select(null); return; }
  const it = byId(el.dataset.id);
  if (!it) return;
  if (S.tracking === it.id) { if (S.sel !== it.id) select(it.id); return; }
  if (!video.paused) video.pause();
  const W = cv.width;
  const H = cv.height;
  const r = itemRect(cx, it, W, H, env(curT()));
  const r0 = { x: r.x / W, y: r.y / H, w: r.w / W, h: r.h / H };
  // a tracked mosaic or arrow is dragged from where it is now; its track is set aside meanwhile
  let stash = null;
  if (it.track) {
    const p = posNow(it);
    stash = it.track;
    it.track = null;
    it.x = p.x;
    it.y = p.y;
  }
  const hEl = e.target.closest('.h');
  drag = { it, corner: hEl ? hEl.dataset.c : null, start: npos(e), r0, size0: it.size, h0: it.h, len0: it.len, c0: { x: it.x, y: it.y }, stash, moved: false };
  if (S.sel !== it.id) select(it.id);
  ov.setPointerCapture(e.pointerId);
  e.preventDefault();
});

ov.addEventListener('pointermove', (e) => {
  if (!drag) return;
  const p = npos(e);
  const { it, r0, corner: c } = drag;
  const dx = p.x - drag.start.x;
  const dy = p.y - drag.start.y;
  if (!drag.moved && Math.abs(dx) + Math.abs(dy) < 0.003) return;
  drag.moved = true;
  if (it.type === 'arrow') {
    // an arrow moves by its centre; a corner makes it longer or shorter around the centre
    const { c0 } = drag;
    if (!c) {
      it.x = clamp(c0.x + dx, 0, 1);
      it.y = clamp(c0.y + dy, 0, 1);
    } else {
      const W = cv.width;
      const H = cv.height;
      const d0 = Math.hypot((drag.start.x - c0.x) * W, (drag.start.y - c0.y) * H);
      const d1 = Math.hypot((p.x - c0.x) * W, (p.y - c0.y) * H);
      it.len = clamp(drag.len0 * (d1 / Math.max(1, d0)), 0.03, 1.5);
    }
  } else if (it.type === 'box' && it.snap && it.snap !== 'none') {
    // a box snapped to an edge only gets taller or shorter: it reaches to where it is dragged
    if (c) it.h = clamp(it.snap === 'top' ? p.y : 1 - p.y, MIN, 1);
    snapBox(it);
  } else if (!c) {
    it.x = clamp(r0.x + dx, Math.min(0, 1 - r0.w), Math.max(0, 1 - r0.w));
    it.y = clamp(r0.y + dy, Math.min(0, 1 - r0.h), Math.max(0, 1 - r0.h));
  } else if (it.type === 'box' || it.type === 'mosaic' || (it.type === 'circle' && it.shape !== 'round')) {
    const q = { x: clamp(p.x, 0, 1), y: clamp(p.y, 0, 1) };
    let x0 = r0.x; let y0 = r0.y; let x1 = r0.x + r0.w; let y1 = r0.y + r0.h;
    if (c.includes('w')) x0 = Math.min(q.x, x1 - MIN);
    if (c.includes('e')) x1 = Math.max(q.x, x0 + MIN);
    if (c.includes('n')) y0 = Math.min(q.y, y1 - MIN);
    if (c.includes('s')) y1 = Math.max(q.y, y0 + MIN);
    Object.assign(it, { x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
  } else {
    // text, time, logo and round circles keep their shape: the opposite corner stays put
    const ax = c.includes('w') ? r0.x + r0.w : r0.x;
    const ay = c.includes('n') ? r0.y + r0.h : r0.y;
    const ratio = Math.max(Math.abs(p.x - ax) / r0.w, Math.abs(p.y - ay) / r0.h);
    let k;
    if (it.type === 'circle') {
      k = clamp(ratio, MIN / Math.min(r0.w, r0.h), 1 / Math.max(r0.w, r0.h));
      it.w = r0.w * k;
      it.h = r0.h * k;
    } else if (it.type === 'logo') { it.h = clamp(drag.h0 * ratio, 0.01, 0.8); k = it.h / drag.h0; }
    else { it.size = clamp(drag.size0 * ratio, 0.01, 0.3); k = it.size / drag.size0; }
    it.x = c.includes('w') ? ax - r0.w * k : ax;
    it.y = c.includes('n') ? ay - r0.h * k : ay;
  }
  requestDraw();
});

function endDrag() {
  if (!drag) return;
  const { it, stash, moved } = drag;
  drag = null;
  if (stash) {
    // moved a tracked item: keep the path up to here and follow again from this frame;
    // meanwhile it stays where it was dropped
    if (moved && !S.tracking) trackItem(it, stash);
    else it.track = stash;
  }
  if (moved) { saveTemplate(); renderPanel(); }
  requestDraw();
}
ov.addEventListener('pointerup', endDrag);
ov.addEventListener('pointercancel', endDrag);

// the trash button and the Delete key ask first
function askRemove(id) {
  const it = S.items.find((x) => x.id === id);
  if (it && window.confirm(t('remove.confirm', { s: itemName(it) }))) removeItem(id);
}

function removeItem(id) {
  S.items = S.items.filter((it) => it.id !== id);
  if (S.sel === id) S.sel = null;
  saveTemplate();
  renderPanel();
  requestDraw();
}

// a box snapped to the top or bottom: the whole width, against that edge
function snapBox(it) {
  if (it.snap !== 'top' && it.snap !== 'bottom') return;
  it.x = 0;
  it.w = 1;
  it.y = it.snap === 'top' ? 0 : 1 - it.h;
}

// a circle made round: as wide as it is tall (the shorter side), about the same centre
function roundUp(it) {
  const k = S.f.h / S.f.w;
  const side = Math.min(it.w, it.h * k); // as a fraction of the width
  it.x += (it.w - side) / 2;
  it.y += (it.h - side / k) / 2;
  it.w = side;
  it.h = side / k;
}

function nudge(it, key, d) {
  const dx = key === 'ArrowLeft' ? -d : key === 'ArrowRight' ? d : 0;
  const dy = key === 'ArrowUp' ? -d : key === 'ArrowDown' ? d : 0;
  it.x += dx;
  it.y += dy;
  if (it.track) {
    for (let i = 0; i < it.track.cx.length; i++) { it.track.cx[i] += dx; it.track.cy[i] += dy; }
  }
  saveTemplate();
  requestDraw();
}

function addItem(type) {
  if (type === 'logo') {
    if (!S.logo || !S.f) { $('#logoInput').click(); return; }
    const ex = S.items.find((x) => x.type === 'logo');
    if (ex) { select(ex.id); return; }
    const it = newLogo();
    S.items.push(it);
    saveTemplate();
    select(it.id);
    return;
  }
  if (!S.f) return;
  if (type === 'time') {
    const ex = S.items.find((x) => x.type === 'time');
    if (ex) { select(ex.id); return; }
  }
  const it = newItem(NEW[type]());
  if (type === 'time') it.value = S.f.dt;
  // several new ones of a kind step aside a little instead of stacking exactly
  const same = S.items.filter((x) => x.type === type).length;
  it.x = clamp(it.x + same * 0.03, 0, 0.9);
  it.y = clamp(it.y + same * 0.03, 0, 0.9);
  S.items.push(it);
  saveTemplate();
  select(it.id);
  if (type === 'text') {
    ensureFonts(it.text).then(requestDraw);
    const inp = $('#side [data-k="text"]');
    if (inp) { inp.focus(); inp.select(); }
  }
}

// ---- video ----

function mmss(s) {
  s = Math.max(0, Math.floor(s || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function updateTime() {
  const d = video.duration || 0;
  const c = video.currentTime || 0;
  $('#timeText').textContent = `${mmss(c)} / ${mmss(d)}`;
  if (document.activeElement !== $('#seek')) $('#seek').value = d ? (c / d).toFixed(4) : 0;
}

function setPlayIcon(playing) {
  $('#playIcon').innerHTML = `<path d="${playing ? PATH_PAUSE : PATH_PLAY}"/>`;
  const label = t(playing ? 'pause' : 'play');
  $('#playBtn').setAttribute('aria-label', label);
  $('#playBtn').title = label;
}

function togglePlay() {
  if (!isVideo() || S.busy) return;
  if (video.paused) video.play(); else video.pause();
}

function frameLoop() {
  if (video.paused || src !== video) return;
  draw();
  if (video.requestVideoFrameCallback) video.requestVideoFrameCallback(frameLoop);
  else requestAnimationFrame(frameLoop);
}

video.addEventListener('play', () => { setPlayIcon(true); frameLoop(); });
video.addEventListener('pause', () => { setPlayIcon(false); requestDraw(); });
video.addEventListener('ended', () => setPlayIcon(false));
video.addEventListener('seeked', requestDraw);

// ---- tracking (mosaics, circles and arrows) ----

// Where a tracked item is now: a mosaic's or circle's top-left, an arrow's centre.
function posNow(it) { return it.type === 'arrow' ? arrowPos(it, curT()) : mosaicPos(it, curT()); }

// What to follow, with the item at `at`: a mosaic or circle follows what's under it. An arrow follows
// what's just past its tip (a square as big as the arrow is long) and moves with it, keeping
// its angle; dx, dy go from the arrow's centre to that square's centre.
function trackTarget(it, at) {
  if (it.type !== 'arrow') return { rect: { x: at.x, y: at.y, w: it.w, h: it.h }, dx: 0, dy: 0 };
  const a = ((it.angle || 0) * Math.PI) / 180;
  const k = S.f.h / S.f.w; // a length in frame heights, as a fraction of the width
  const dx = it.len * Math.cos(a) * k;
  const dy = it.len * Math.sin(a);
  const w = it.len * k;
  const h = it.len;
  return { rect: { x: at.x + dx - w / 2, y: at.y + dy - h / 2, w, h }, dx, dy };
}

// Follow the object from the current frame. With `prev` (an earlier path), the path
// before this frame stays and only the rest is followed again.
async function trackItem(it, prev) {
  if (!isVideo() || S.tracking) return;
  const f = S.f;
  const at = posNow(it);
  const { rect, dx, dy } = trackTarget(it, at);
  S.tracking = it.id;
  renderPanel();
  const status = (s) => { const el = $('#trackStatus'); if (el) el.textContent = s; };
  try {
    if (!S.framesP) S.framesP = readFrames(f.file, (p) => status(t('mosaic.reading', { p: Math.round(p * 100) })));
    const data = await S.framesP;
    if (S.f !== f) return;
    status(t('mosaic.tracking'));
    await new Promise((r) => setTimeout(r, 30)); // let the label show before the busy work
    const n = data.times.length;
    const i0 = frameAt(data.times, curT());
    // what solid cover boxes hide (like the camera's ticking clock) isn't worth watching
    const ignore = S.items.filter((x) => x.type === 'box' && x.opacity >= 0.5);
    const xs = new Float32Array(n);
    const ys = new Float32Array(n);
    let from = 0;
    if (prev && prev.cx.length === n) {
      xs.set(prev.cx);
      ys.set(prev.cy);
      from = i0;
    } else {
      for (const q of follow(data, i0, rect, -1, ignore)) { xs[q.i] = q.cx - dx; ys[q.i] = q.cy - dy; }
    }
    for (const q of follow(data, i0, rect, 1, ignore)) { xs[q.i] = q.cx - dx; ys[q.i] = q.cy - dy; }
    smooth(xs, from, n - 1);
    smooth(ys, from, n - 1);
    it.track = { t: data.times, cx: xs, cy: ys };
    it.x = at.x;
    it.y = at.y;
  } catch (err) {
    console.error(err);
    S.framesP = null;
    toast(t('mosaic.fail', { msg: errText(err) }));
  } finally {
    S.tracking = null;
    renderPanel();
    requestDraw();
  }
}

// ---------------------------------------------------------------- settings panel

function itemName(it) {
  if (it.type === 'box' || it.type === 'mosaic' || it.type === 'arrow' || it.type === 'circle') {
    return t(`item.${it.type}`, { n: S.items.filter((x) => x.type === it.type).indexOf(it) + 1 });
  }
  if (it.type === 'text') return t('item.text', { s: String(it.text).trim() || '…' });
  return t(`item.${it.type}`);
}

function colorField(it) {
  const modes = it.type === 'logo' ? ['original', 'black', 'white', 'custom'] : ['black', 'white', 'custom'];
  const seg = modes.map((m) => `<button type="button" data-v="${m}" class="${it.cmode === m ? 'on' : ''}">${esc(t(`c.${m}`))}</button>`).join('');
  const pick = it.cmode === 'custom' ? `<input type="color" data-k="custom" value="${esc(it.custom)}" aria-label="${esc(t('c.pick'))}">` : '';
  return `<div class="field"><span class="field-label">${esc(t('f.color'))}</span><div class="color-row"><div class="seg" data-k="cmode">${seg}</div>${pick}</div></div>`;
}

const fontField = (it) => selectField('font', t('f.font'), Object.keys(FONTS).map((k) => [k, t(`font.${k}`)]), FONTS[it.font] ? it.font : 'sans');

function segField(k, label, options, v) {
  const seg = options.map(([val, name]) => `<button type="button" data-v="${val}" class="${v === val ? 'on' : ''}">${esc(name)}</button>`).join('');
  return `<div class="field"><span class="field-label">${esc(label)}</span><div class="seg" data-k="${k}">${seg}</div></div>`;
}

function selectField(k, label, options, v) {
  const opts = options.map(([val, name]) => `<option value="${esc(val)}"${val === v ? ' selected' : ''}>${esc(name)}</option>`).join('');
  return `<label class="field"><span class="field-label">${esc(label)}</span><select class="txt" data-k="${k}">${opts}</select></label>`;
}

function range(k, label, v, min, max, step) {
  return `<label class="field"><span class="field-label">${esc(label)} <b data-out="${k}">${num(v)}%</b></span>`
    + `<input type="range" data-k="${k}" min="${min}" max="${max}" step="${step}" value="${num(v)}"></label>`;
}

// ---- show time (any item in a video), on the row under the play bar ----

const vidDur = () => video.duration || (S.f && S.f.dur) || 0;
function secText(s) {
  s = Math.max(0, s);
  const m = Math.floor(s / 60);
  return `${m}:${(s - m * 60).toFixed(1).padStart(4, '0')}`;
}
const rangeText = (it) => `${secText(it.from || 0)} – ${secText(it.to != null ? it.to : vidDur())}`;

function setRange(it, from, to) {
  const d = vidDur();
  from = Math.max(0, from || 0);
  if (to != null && (to >= d - 0.05 || to <= from)) to = null; // to the end
  if (from < 0.05) from = 0;
  if (from) it.from = from; else delete it.from;
  if (to != null) it.to = to; else delete it.to;
  renderRange();
  requestDraw();
}

// the selected item's show time: a band with ends to drag, lined up under the play bar
const THUMB = 16; // width of the play bar's knob, which the bar's ends are inset by
function renderRange() {
  const it = selItem();
  const d = vidDur();
  const on = !!(isVideo() && d && it);
  $('#rangeOut').textContent = on ? rangeText(it) : '—';
  $$('#vbar [data-act^="range"]').forEach((b) => { b.disabled = !on; });
  $('#vbar').classList.toggle('noitem', !on);
  const band = $('#band');
  band.hidden = !on;
  if (!on) return;
  const wdt = $('#rtrack').clientWidth - THUMB;
  const a = (it.from || 0) / d;
  const b = (it.to != null ? it.to : d) / d;
  band.style.left = `${THUMB / 2 + a * wdt}px`;
  band.style.width = `${Math.max(2, (b - a) * wdt)}px`;
}

// ---- typing the time: a box per number, the separators fixed by the chosen format ----

const PARTS = { YYYY: ['Y', 4], MM: ['M', 2], DD: ['D', 2], hh: ['h', 2], mm: ['m', 2], ss: ['s', 2] };
// the largest first digit a two-digit part can start with; a bigger one gets its 0 and moves on
const FIRST = { M: 1, D: 3, h: 2, m: 5, s: 5 };
const p2 = (n) => String(n).padStart(2, '0');

function dtSegsHtml(it) {
  const pat = timePat(it);
  const twelve = pat.includes('AM/PM');
  const d = parseDT(it.value);
  const v = d ? {
    Y: String(d.getFullYear()), M: p2(d.getMonth() + 1), D: p2(d.getDate()),
    h: p2(twelve ? d.getHours() % 12 || 12 : d.getHours()), m: p2(d.getMinutes()), s: p2(d.getSeconds()),
  } : {};
  return pat.split(/(YYYY|MM|DD|hh|mm|ss|AM\/PM)/).filter(Boolean).map((tok) => {
    if (tok === 'AM/PM') return `<button type="button" class="dt-ampm" data-act="ampm">${d && d.getHours() >= 12 ? 'PM' : 'AM'}</button>`;
    if (!PARTS[tok]) return `<span class="dt-sep">${esc(tok)}</span>`;
    const [k, n] = PARTS[tok];
    return `<input class="dt-seg w${n}" data-part="${k}" data-n="${n}" inputmode="numeric" placeholder="${tok}" value="${v[k] || ''}" aria-label="${tok}" autocomplete="off" spellcheck="false">`;
  }).join('');
}

// show the item's time in the boxes again (after a shift, a new format, or leaving them half typed)
function fillDtSegs(it) {
  const box = $('#side .dt-segs');
  if (box) box.innerHTML = dtSegsHtml(it);
}

// The time the boxes hold: a whole real date and time becomes the item's time, all empty
// clears it, anything in between waits (the picture keeps the last whole time).
function readDtSegs(it) {
  const box = $('#side .dt-segs');
  if (!box) return;
  const get = (k) => { const el = box.querySelector(`[data-part="${k}"]`); return el ? el.value : null; };
  const [Y, M, D, h, m, s] = ['Y', 'M', 'D', 'h', 'm', 's'].map(get);
  const filled = [Y, M, D, h, m, s].filter((x) => x !== null);
  box.classList.remove('bad');
  if (filled.every((x) => x === '')) { setTimeValue(it, ''); return; }
  if (Y.length !== 4 || filled.some((x) => x === '')) return;
  const amp = box.querySelector('.dt-ampm');
  let hour = Number(h);
  if (amp) hour = hour >= 1 && hour <= 12 ? (hour % 12) + (amp.textContent === 'PM' ? 12 : 0) : 99;
  const old = parseDT(it.value);
  const sec = s !== null ? Number(s) : old ? old.getSeconds() : 0; // a format without seconds keeps them
  const d = new Date(Number(Y), Number(M) - 1, Number(D), hour, Number(m), sec);
  const ok = hour <= 23 && Number(m) <= 59 && sec <= 59 && d.getMonth() === Number(M) - 1 && d.getDate() === Number(D);
  if (!ok) { box.classList.add('bad'); return; }
  setTimeValue(it, fmtDT(d));
}

// a number typed into one of the boxes; digits past what it holds carry on into the next ones
function typeDtSeg(it, el) {
  const n = Number(el.dataset.n);
  const k = el.dataset.part;
  const digits = el.value.replace(/\D/g, '');
  let v = digits.slice(0, n);
  let used = v.length;
  if (n === 2 && digits && Number(digits[0]) > FIRST[k]) { v = `0${digits[0]}`; used = 1; }
  const amp = el.parentElement.querySelector('.dt-ampm');
  if (amp && k === 'h' && v.length === 2) {
    // with AM/PM, an hour typed the 24-hour way (21, 00) is turned into 09 PM, 12 AM
    const hr = Number(v);
    if (hr > 12 && hr < 24) { v = p2(hr - 12); amp.textContent = 'PM'; } else if (hr === 0) { v = '12'; amp.textContent = 'AM'; }
  }
  if (v !== el.value) el.value = v;
  const rest = digits.slice(used);
  const segs = [...el.parentElement.querySelectorAll('.dt-seg')];
  const next = segs[segs.indexOf(el) + 1];
  if (rest && next) { next.value = rest; next.focus(); typeDtSeg(it, next); return; }
  readDtSegs(it);
  if (v.length === n) stepDtSeg(el, 1);
}

// move to the next (1) or previous (-1) box
function stepDtSeg(el, dir) {
  const list = [...el.parentElement.querySelectorAll('.dt-seg, .dt-ampm')];
  const next = list[list.indexOf(el) + dir];
  if (!next) return;
  next.focus();
  if (next.select) {
    if (dir > 0) next.select();
    else next.setSelectionRange(next.value.length, next.value.length);
  }
}

function setTimeValue(it, v) {
  if (it.value === v) return;
  it.value = v;
  S.shift = null; // typed a new time: shifts count from this one
  syncAdjust();
  const btn = $('#side [data-act="adjust"]');
  if (btn) btn.disabled = !parseDT(v);
  ensureFonts(v).then(requestDraw);
  saveTemplate();
  requestDraw();
}

// ---- shifting the time when the camera's clock was wrong ----

// unit, seconds, the most it can be moved either way
const UNITS = [['day', 86400, 30], ['hour', 3600, 12], ['min', 60, 60], ['sec', 1, 60]];
const shiftOf = (u) => (S.shift ? S.shift[u] : 0);
function adjustHtml() {
  const rows = UNITS.map(([u, , max]) => {
    const n = shiftOf(u);
    const name = esc(t(`unit.${u}`));
    return `<div class="adj-row"><span>${name}</span>`
      + `<button type="button" class="btn icon" data-adj="${u}" data-d="-1" aria-label="${name} −1"${n <= -max ? ' disabled' : ''}>−</button>`
      + `<input type="number" class="adj-num" data-unit="${u}" min="${-max}" max="${max}" step="1" value="${n}" aria-label="${name}">`
      + `<button type="button" class="btn icon" data-adj="${u}" data-d="1" aria-label="${name} +1"${n >= max ? ' disabled' : ''}>+</button></div>`;
  }).join('');
  return `<div class="adjust" role="dialog" aria-label="${esc(t('time.adjustTitle'))}">`
    + `<div class="adjust-title">${esc(t('time.adjustTitle'))}</div><div class="adj-grid">${rows}</div>`
    + `<button type="button" class="btn" data-act="adjustDone">${esc(t('done'))}</button></div>`;
}

// closes the window without rebuilding the panel, so a click that closes it still lands
function closeAdjust() {
  S.adjust = false;
  const pop = $('#side .adjust');
  if (pop) pop.remove();
  const b = $('#side [data-act="adjust"]');
  if (b) { b.classList.remove('on'); b.setAttribute('aria-expanded', 'false'); }
}

// Set how many days / hours / minutes / seconds the time is moved from where it started
// (the file's time, or what was last typed in the box).
function setShift(it, unit, n) {
  const u = UNITS.find((x) => x[0] === unit);
  if (!u) return;
  if (!S.shift) {
    const d = parseDT(it.value);
    if (!d) return;
    S.shift = { base: d.getTime(), day: 0, hour: 0, min: 0, sec: 0 };
  }
  S.shift[unit] = clamp(Math.round(Number(n) || 0), -u[2], u[2]);
  const total = UNITS.reduce((s, [k, sec]) => s + S.shift[k] * sec, 0);
  it.value = fmtDT(new Date(S.shift.base + total * 1000));
  fillDtSegs(it);
  syncAdjust();
  requestDraw();
}

// the numbers and −/+ buttons in the small window, from S.shift
function syncAdjust() {
  for (const [u, , max] of UNITS) {
    const box = $(`#side .adj-num[data-unit="${u}"]`);
    if (!box) continue;
    const n = shiftOf(u);
    if (document.activeElement !== box) box.value = n;
    const [minus, plus] = box.parentElement.querySelectorAll('button');
    minus.disabled = n <= -max;
    plus.disabled = n >= max;
  }
}

// following an object through the video (mosaics, circles and arrows)
function trackFields(it) {
  if (!isVideo()) return '';
  if (S.tracking === it.id) return `<p class="track-status" id="trackStatus">${esc(t('mosaic.tracking'))}</p>`;
  if (it.track) {
    return `<p class="note">${esc(t(`${it.type}.tracked`))}</p>`
      + `<div class="row"><button type="button" class="btn" data-act="retrack">${esc(t('mosaic.retrack'))}</button></div>`
      + `<div class="row"><button type="button" class="btn" data-act="untrack">${esc(t('mosaic.untrack'))}</button></div>`;
  }
  return `<p class="note">${esc(t(`${it.type}.help`))}</p>`
    + `<button type="button" class="btn primary" data-act="track"${S.tracking ? ' disabled' : ''}>${esc(t('mosaic.track'))}</button>`;
}

function itemPanel(it) {
  const title = it.type === 'text' ? t('tool.text') : itemName(it);
  let h = `<div class="side-head"><h2>${esc(title)}</h2></div>`;
  if (it.type === 'box') {
    const snap = it.snap === 'top' || it.snap === 'bottom' ? it.snap : 'none';
    h += segField('snap', t('f.snap'), [['none', t('snap.none')], ['top', t('snap.top')], ['bottom', t('snap.bottom')]], snap)
      + (snap === 'none' ? '' : `<label class="field"><span class="field-label">${esc(t('f.height'))}</span><span class="px-row">`
        + `<input type="number" class="txt" data-k="hpx" min="1" max="${S.f.h}" step="1" value="${Math.round(it.h * S.f.h)}"> px</span></label>`)
      + colorField(it) + range('opacity', t('f.opacity'), it.opacity * 100, 10, 100, 1);
  } else if (it.type === 'time') {
    if (it.fmt === 'ampm') { it.fmt = 'slash'; it.clock = '12'; } // saved before there was a clock menu
    const notes = [];
    if (!S.f.dt) notes.push(t('time.none'));
    if (isVideo()) notes.push(t('time.tick'));
    const canAdjust = !!parseDT(it.value);
    h += `<div class="field dt-field"><span class="field-label" id="dtLabel">${esc(t('f.time'))}</span>`
      + `<div class="dt-row"><div class="dt-segs" role="group" aria-labelledby="dtLabel">${dtSegsHtml(it)}</div>`
      + `<button type="button" class="btn${S.adjust ? ' on' : ''}" data-act="adjust" aria-expanded="${S.adjust}"${canAdjust ? '' : ' disabled'}>${esc(t('time.adjust'))}</button></div>`
      + (S.adjust && canAdjust ? adjustHtml() : '') + '</div>'
      + (notes.length ? `<p class="note${S.f.dt ? '' : ' warn'}">${esc(notes.join(' '))}</p>` : '')
      + selectField('fmt', t('f.fmt'), Object.entries(FORMATS), FORMATS[it.fmt] ? it.fmt : 'slash')
      + selectField('clock', t('f.clock'), [['24', t('clock.24')], ['12', t('clock.12')]], it.clock === '12' ? '12' : '24')
      + fontField(it) + colorField(it) + range('size', t('f.size'), it.size * 100, 2, 20, 0.5)
      + range('spacing', t('f.spacing'), (it.spacing || 0) * 100, -10, 60, 1);
  } else if (it.type === 'text') {
    h += `<label class="field"><span class="field-label">${esc(t('f.text'))}</span>`
      + `<input class="txt" data-k="text" value="${esc(it.text)}"></label>`
      + fontField(it) + colorField(it) + range('size', t('f.size'), it.size * 100, 2, 20, 0.5)
      + range('spacing', t('f.spacing'), (it.spacing || 0) * 100, -10, 60, 1);
  } else if (it.type === 'arrow') {
    h += selectField('style', t('f.style'), ['line', 'solid', 'block', 'dart'].map((s) => [s, t(`arrow.${s}`)]), it.style)
      + colorField(it) + range('len', t('f.size'), it.len * 100, 5, 100, 1)
      + `<label class="field"><span class="field-label">${esc(t('f.angle'))} <b data-out="angle">${Math.round(it.angle || 0)}°</b></span>`
      + `<input type="range" data-k="angle" min="0" max="359" step="1" value="${Math.round(it.angle || 0)}"></label>`
      + trackFields(it);
  } else if (it.type === 'mosaic') {
    h += range('block', t('f.block'), it.block * 100, 1, 8, 0.5) + trackFields(it);
  } else if (it.type === 'circle') {
    h += segField('style', t('f.style'), [['ring', t('circle.ring')], ['solid', t('circle.solid')]], it.style)
      + segField('shape', t('f.shape'), [['oval', t('circle.oval')], ['round', t('circle.round')]], it.shape)
      + colorField(it)
      + (it.style === 'solid' ? range('opacity', t('f.opacity'), it.opacity * 100, 10, 100, 1) : range('thick', t('f.thick'), it.thick * 100, 0.2, 4, 0.1))
      + trackFields(it);
  } else if (it.type === 'logo') {
    h += '<div class="logo-tile"><canvas id="logoTile" width="544" height="192"></canvas></div>'
      + `<div class="row"><button type="button" class="btn" data-act="logoChange">${esc(t('logo.change'))}</button>`
      + `<button type="button" class="btn danger" data-act="logoForget">${esc(t('logo.forget'))}</button></div>`;
    h += colorField(it) + range('opacity', t('f.opacity'), it.opacity * 100, 5, 100, 1)
      + range('h', t('f.size'), it.h * 100, 2, 40, 0.5);
  }
  return h;
}

// what's on the picture: kept at the bottom of the panel
function renderLayers() {
  const el = $('#layers');
  el.hidden = !S.f;
  $('#layerGrip').hidden = !S.f;
  if (!S.f) return;
  const del = esc(t('delete'));
  const rows = drawOrder(S.items).map((it) => `<div class="layer-row${it.id === S.sel ? ' on' : ''}">`
    + `<button type="button" class="layer" data-layer="${it.id}">${esc(itemName(it))}</button>`
    + `<button type="button" class="layer-del" data-del="${it.id}" aria-label="${del}" title="${del}">${ICON_TRASH}</button></div>`).join('');
  el.innerHTML = `<div class="layers-head"><h3>${esc(t('layers'))}</h3>`
    + `<button type="button" class="btn link danger" data-act="clearAll"${S.items.length ? '' : ' disabled'}>${esc(t('clear.all'))}</button></div>`
    + `<div class="layer-list">${rows}</div>`;
}

// the object list's height, set by dragging the grip above it and remembered for next time
const LAYERS_MIN = 72;
function setLayersH(px) {
  const el = $('#layers');
  el.classList.add('sized');
  el.style.setProperty('--layers-h', `${Math.round(px)}px`);
}

function renderPanel() {
  const body = $('#sideBody');
  const it = S.f ? selItem() : null;
  if (!S.f) body.innerHTML = `<p class="note">${esc(t('panel.nofile'))}</p>`;
  else if (!it) body.innerHTML = `<p class="note">${esc(t('panel.none'))}</p><p class="note">${esc(t('panel.keys'))}</p>`;
  else body.innerHTML = itemPanel(it);
  renderLayers();
  if (it && it.type === 'logo') drawLogoTile();
  renderRange();
}

function clearAll() {
  if (!S.items.length || !window.confirm(t('clear.confirm'))) return;
  S.items = [];
  S.sel = null;
  S.adjust = false;
  saveTemplate();
  renderPanel();
  requestDraw();
}

function drawLogoTile() {
  const c = $('#logoTile');
  const img = tinted();
  if (!c || !img) return;
  const g = c.getContext('2d');
  g.clearRect(0, 0, c.width, c.height);
  const k = Math.min((c.width - 32) / img.width, (c.height - 32) / img.height);
  const w = img.width * k;
  const h = img.height * k;
  const it = S.items.find((x) => x.type === 'logo');
  g.globalAlpha = it ? it.opacity : 1;
  g.drawImage(img, (c.width - w) / 2, (c.height - h) / 2, w, h);
  g.globalAlpha = 1;
}

// ---------------------------------------------------------------- page

let toastTimer = 0;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 5000);
}

function renderViewer() {
  const has = !!(S.f && src);
  $('#start').hidden = has;
  $('#frame').hidden = !has;
  $('#vbar').classList.toggle('novideo', !(has && isVideo()));
  $$('[data-view]').forEach((b) => b.classList.toggle('on', b.dataset.view === S.view));
  $$('[data-lang]').forEach((b) => b.classList.toggle('on', b.dataset.lang === getLang()));
}

function renderToolbar() {
  $$('.tool').forEach((b) => { b.disabled = !S.f && b.dataset.tool !== 'logo'; });
  $('#saveBtn').disabled = !S.f || S.busy;
  $('#snapBtn').hidden = !isVideo();
  $('#snapBtn').disabled = S.busy;
  if (!S.busy) $('#saveLabel').textContent = t('tool.save');
  $('#app').classList.toggle('busy', S.busy);
}

function renderAll() {
  renderViewer();
  renderToolbar();
  renderPanel();
  fit();
  setPlayIcon(!video.paused);
  lastOverlay = null;
  requestDraw();
}

const allText = () => S.items.map((it) => (it.type === 'text' ? it.text : it.type === 'time' ? it.value : '')).join(' ');

// Google Fonts stylesheet for each extra font, added the first time that font is picked
const FONT_CSS = { round: 'Huninn', kai: 'LXGW+WenKai+TC:wght@700', serif: 'Noto+Serif+TC:wght@700', mono: 'Noto+Sans+Mono:wght@700' };
const fontCss = {};
function loadFontCss(key) {
  if (!FONT_CSS[key]) return Promise.resolve();
  if (!fontCss[key]) {
    fontCss[key] = new Promise((res) => {
      const l = document.createElement('link');
      l.rel = 'stylesheet';
      l.href = `https://fonts.googleapis.com/css2?family=${FONT_CSS[key]}&display=swap`;
      l.onload = res;
      l.onerror = res;
      document.head.appendChild(l);
    });
  }
  return fontCss[key];
}

// Wait (a little) for the fonts the text and time use, so the first frame isn't drawn in a fallback.
async function ensureFonts(text = '') {
  const used = S.items.filter((it) => it.type === 'text' || it.type === 'time').map((it) => (FONTS[it.font] ? it.font : 'sans'));
  const keys = [...new Set(['sans', ...used])];
  try {
    await Promise.race([
      Promise.all(keys.map(async (k) => {
        await loadFontCss(k);
        await document.fonts.load(`700 32px "${FONTS[k].family}"`, `0123456789/:-年月日AMP ${text}`);
      })),
      new Promise((r) => setTimeout(r, 4000)),
    ]);
  } catch { /* fall back to a system font */ }
}

function errText(e) {
  const m = String((e && e.message) || e);
  return m === 'NO_VIDEO_ENCODER' ? t('err.noVideoEnc') : m;
}

async function save() {
  if (!S.f || S.busy) return;
  const f = S.f;
  S.busy = true;
  video.pause();
  renderToolbar();
  renderOverlay();
  const label = $('#saveLabel');
  label.textContent = f.kind === 'video' ? t('save.busy', { p: 0 }) : t('save.working');
  try {
    await ensureFonts(allText());
    const items = S.items;
    const logo = tinted();
    const render = (ctx, W, H, tSec) => renderItems(ctx, W, H, items, { tSec, logo });
    const blob = f.kind === 'video'
      ? await processVideo(f.file, render, (p) => { label.textContent = t('save.busy', { p: Math.round(p * 100) }); })
      : await processImage(f.file, f.kind, f.head, render);
    download(outName(f.name, f.kind), blob);
    S.busy = false;
    renderToolbar();
    label.textContent = t('save.done');
    setTimeout(() => { if (!S.busy) label.textContent = t('tool.save'); }, 2500);
  } catch (err) {
    console.error(err);
    S.busy = false;
    renderToolbar();
    toast(t('save.fail', { msg: errText(err) }));
  }
  requestDraw();
}

// The video frame on screen, at full size with everything drawn on it, as a JPG.
async function snapshot() {
  if (!isVideo() || S.busy) return;
  video.pause();
  const f = S.f;
  const tSec = curT();
  await ensureFonts(allText());
  const c = document.createElement('canvas');
  c.width = video.videoWidth || f.w;
  c.height = video.videoHeight || f.h;
  const ctx = c.getContext('2d');
  ctx.drawImage(video, 0, 0, c.width, c.height);
  renderItems(ctx, c.width, c.height, S.items, { tSec, logo: tinted() });
  const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.92));
  if (!blob) { toast(t('save.fail', { msg: 'JPG' })); return; }
  const s = Math.floor(tSec);
  const base = f.name.replace(/\.[^.]+$/, '');
  download(`${base}_marked_${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s.jpg`, blob);
}

function wire() {
  // opening a file: button, the empty stage, or dropping one anywhere
  $('#openBtn').addEventListener('click', () => $('#fileInput').click());
  $('#empty').addEventListener('click', () => $('#fileInput').click());
  $('#fileInput').addEventListener('change', (e) => { openFile(e.target.files[0]); e.target.value = ''; });
  // a made-up trail camera clip to try things on
  $('#sampleBtn').addEventListener('click', async (e) => {
    const b = e.currentTarget;
    b.disabled = true;
    b.textContent = t('sample.loading');
    try {
      const r = await fetch('sample/trailcam-sample.mp4');
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      await openFile(new File([await r.blob()], 'sample.mp4', { type: 'video/mp4' }));
    } catch (err) {
      console.warn(err);
      toast(t('err.read'));
    }
    b.disabled = false;
    b.textContent = t('sample');
  });
  const stage = $('#stage');
  // a click on the dark area around the picture lets go of the selected item, for a clean look
  stage.addEventListener('pointerdown', (e) => {
    if (S.sel && !S.busy && !e.target.closest('#frame, #start, .toast')) select(null);
  });
  let depth = 0;
  const hasFiles = (e) => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
  window.addEventListener('dragenter', (e) => { if (hasFiles(e)) { depth++; stage.classList.add('over'); } });
  window.addEventListener('dragleave', () => { depth = Math.max(0, depth - 1); if (!depth) stage.classList.remove('over'); });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    depth = 0;
    stage.classList.remove('over');
    if (e.dataTransfer && e.dataTransfer.files.length) openFile(e.dataTransfer.files[0]);
  });

  // toolbar
  $$('.tool').forEach((b) => b.addEventListener('click', () => addItem(b.dataset.tool)));
  $('#saveBtn').addEventListener('click', save);
  $('#snapBtn').addEventListener('click', snapshot);
  $('#logoInput').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    const type = file.type || (/\.svg$/i.test(file.name) ? 'image/svg+xml' : /\.png$/i.test(file.name) ? 'image/png' : 'image/jpeg');
    if (!/png|svg|jpe?g/i.test(type)) { toast(t('err.unsupported', { name: file.name })); return; }
    if (!(await setLogoBlob(file, type, file.name, true))) { toast(t('err.read')); return; }
    if (S.f) {
      let it = S.items.find((x) => x.type === 'logo');
      if (!it) { it = newLogo(); S.items.push(it); }
      saveTemplate();
      S.sel = it.id;
    }
    renderPanel();
    requestDraw();
  });

  // header
  $$('[data-lang]').forEach((b) => b.addEventListener('click', () => { setLang(b.dataset.lang); renderAll(); }));
  $('#themeBtn').addEventListener('click', () => {
    const th = document.documentElement.dataset.theme;
    const dark = th ? th === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
    const next = dark ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    local.set('markedit-theme', next);
  });

  // under the preview
  $('#playBtn').addEventListener('click', togglePlay);
  $('#seek').addEventListener('input', (e) => { if (video.duration) video.currentTime = Number(e.target.value) * video.duration; });
  $$('[data-view]').forEach((b) => b.addEventListener('click', () => { S.view = b.dataset.view; renderViewer(); requestDraw(); }));
  const band = $('#band');
  let bandDrag = null;
  band.addEventListener('pointerdown', (e) => {
    const end = e.target.closest('[data-end]');
    const it = selItem();
    if (!end || !it || S.busy) return;
    if (!video.paused) video.pause();
    bandDrag = { it, end: end.dataset.end };
    end.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  band.addEventListener('pointermove', (e) => {
    if (!bandDrag) return;
    const r = $('#rtrack').getBoundingClientRect();
    const d = vidDur();
    const tm = Math.min(1, Math.max(0, (e.clientX - r.left - THUMB / 2) / (r.width - THUMB))) * d;
    const { it, end } = bandDrag;
    const to = it.to != null ? it.to : d;
    if (end === 'from') setRange(it, Math.min(tm, to - 0.1), it.to);
    else setRange(it, it.from || 0, Math.max(tm, (it.from || 0) + 0.1));
    video.currentTime = tm; // show the frame where the end now is
  });
  const endBand = () => { bandDrag = null; };
  band.addEventListener('pointerup', endBand);
  band.addEventListener('pointercancel', endBand);
  $('#vbar').addEventListener('click', (e) => {
    const b = e.target.closest('[data-act^="range"]');
    const it = selItem();
    if (!b || !it || S.busy) return;
    const now = curT();
    if (b.dataset.act === 'rangeFrom') setRange(it, now, it.to != null && it.to > now ? it.to : null);
    else if (b.dataset.act === 'rangeTo') setRange(it, (it.from || 0) < now ? it.from : 0, now);
    else setRange(it, 0, null);
  });

  // the grip above the object list
  const grip = $('#layerGrip');
  let gripDrag = null;
  grip.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    gripDrag = { y: e.clientY, h: $('#layers').getBoundingClientRect().height };
    grip.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  grip.addEventListener('pointermove', (e) => {
    if (!gripDrag) return;
    const max = Math.max(LAYERS_MIN, $('#side').clientHeight - 120);
    setLayersH(clamp(gripDrag.h + gripDrag.y - e.clientY, LAYERS_MIN, max));
  });
  const endGrip = () => {
    if (!gripDrag) return;
    gripDrag = null;
    local.set('markedit-layers-h', String(Math.round($('#layers').getBoundingClientRect().height)));
  };
  grip.addEventListener('pointerup', endGrip);
  grip.addEventListener('pointercancel', endGrip);

  // settings panel
  const side = $('#side');
  side.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.layer) { select(b.dataset.layer); return; }
    if (b.dataset.del) { askRemove(b.dataset.del); return; }
    if (b.dataset.act === 'clearAll') { clearAll(); return; }
    const it = selItem();
    if (!it) return;
    if (b.dataset.adj) { setShift(it, b.dataset.adj, shiftOf(b.dataset.adj) + Number(b.dataset.d)); return; }
    if (b.dataset.v) {
      it[b.closest('[data-k]').dataset.k] = b.dataset.v;
      if (it.type === 'circle' && it.shape === 'round') roundUp(it);
      if (it.type === 'box') snapBox(it);
      saveTemplate();
      renderPanel();
      requestDraw();
      return;
    }
    const act = b.dataset.act;
    if (act === 'track') trackItem(it, null);
    else if (act === 'retrack') trackItem(it, it.track);
    else if (act === 'ampm') {
      b.textContent = b.textContent === 'PM' ? 'AM' : 'PM';
      readDtSegs(it);
    } else if (act === 'adjust' || act === 'adjustDone') {
      S.adjust = act === 'adjust' ? !S.adjust : false;
      renderPanel();
    } else if (act === 'untrack') {
      const p = posNow(it);
      Object.assign(it, { x: p.x, y: p.y, track: null });
      renderPanel();
      requestDraw();
    } else if (act === 'logoChange') $('#logoInput').click();
    else if (act === 'logoForget') {
      S.logo = null;
      idb.del('logo');
      removeItem(it.id);
    }
  });
  side.addEventListener('input', (e) => {
    const el = e.target;
    const k = el.dataset.k;
    const it = selItem();
    if (it && el.dataset.unit) { if (el.value !== '' && el.value !== '-') setShift(it, el.dataset.unit, el.value); return; }
    if (it && el.dataset.part) { typeDtSeg(it, el); return; }
    if (!k || !it) return;
    if (k === 'hpx') {
      const v = Number(el.value);
      if (!(v >= 1)) return;
      it.h = clamp(v / S.f.h, 1 / S.f.h, 1);
      snapBox(it);
    } else if (k === 'angle') {
      it.angle = Number(el.value);
      const out = side.querySelector('[data-out="angle"]');
      if (out) out.textContent = `${el.value}°`;
    } else if (el.type === 'range') {
      it[k] = Number(el.value) / 100;
      const out = side.querySelector(`[data-out="${k}"]`);
      if (out) out.textContent = `${num(el.value)}%`;
    } else {
      it[k] = el.value;
    }
    if (k === 'fmt' || k === 'clock') fillDtSegs(it);
    if (k === 'font') ensureFonts(allText()).then(requestDraw);
    if (k === 'text') {
      ensureFonts(el.value).then(requestDraw);
      renderLayers();
    }
    if (it.type === 'logo') drawLogoTile();
    saveTemplate();
    requestDraw();
  });

  // a typed shift past its limit shows the limit once the box is left
  side.addEventListener('change', (e) => {
    if (e.target.dataset.unit) e.target.value = shiftOf(e.target.dataset.unit);
  });

  // the time boxes: separators and the arrow keys move between them, Backspace in an empty one
  // goes back, a whole date and time can be pasted, and leaving them half typed shows the time again
  side.addEventListener('keydown', (e) => {
    const el = e.target;
    if (!el.dataset.part) return;
    const atStart = el.selectionStart === 0 && el.selectionEnd === 0;
    if ((e.key === 'Backspace' || e.key === 'ArrowLeft') && atStart) { e.preventDefault(); stepDtSeg(el, -1); }
    else if (e.key === 'ArrowRight' && el.selectionStart === el.value.length) { e.preventDefault(); stepDtSeg(el, 1); }
    else if (/^[\s/\-:.年月日]$/.test(e.key)) { e.preventDefault(); if (el.value) stepDtSeg(el, 1); }
  });
  side.addEventListener('paste', (e) => {
    const el = e.target;
    const it = selItem();
    if (!it || !el.dataset.part) return;
    const text = e.clipboardData ? e.clipboardData.getData('text') : '';
    const nums = text.match(/\d+/g) || [];
    if (nums.length < 2) return; // one number: into this box as usual
    e.preventDefault();
    const d = parseDT(text);
    if (d) { setTimeValue(it, fmtDT(d)); fillDtSegs(it); return; }
    // otherwise the numbers in the order the boxes show them
    $$('#side .dt-seg').forEach((b, i) => { if (nums[i] != null) b.value = nums[i].slice(0, Number(b.dataset.n)); });
    const amp = $('#side .dt-ampm');
    if (amp && /[ap]m/i.test(text)) amp.textContent = /pm/i.test(text) ? 'PM' : 'AM';
    readDtSegs(it);
  });
  side.addEventListener('focusout', (e) => {
    const box = e.target.closest('.dt-segs');
    const it = selItem();
    if (!box || !it || box.contains(e.relatedTarget)) return;
    fillDtSegs(it);
  });

  document.addEventListener('pointerdown', (e) => {
    if (S.adjust && !e.target.closest('.dt-field')) closeAdjust();
  });

  // keyboard
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && S.adjust) { closeAdjust(); return; }
    if (S.busy || e.target.closest('input, textarea, select, [contenteditable]')) return;
    const it = selItem();
    if ((e.key === 'Delete' || e.key === 'Backspace') && it) { e.preventDefault(); askRemove(it.id); }
    else if (e.key === 'Escape' && it) select(null);
    else if (e.key.startsWith('Arrow') && it) { e.preventDefault(); nudge(it, e.key, e.shiftKey ? 0.01 : 0.002); }
    else if (e.key === ' ' && isVideo() && !e.target.closest('button')) { e.preventDefault(); togglePlay(); }
  });

  new ResizeObserver(() => { fit(); renderRange(); requestDraw(); }).observe($('#stage'));
}

async function counter() {
  try {
    const r = await fetch('https://abacus.jasoncameron.dev/hit/markedit-awen-9/live-visits');
    const j = await r.json();
    $('#visits').textContent = String(Number(j.value)).padStart(8, '0');
  } catch { $('#visits').textContent = '—'; }
}

async function init() {
  setLang(detectLang());
  const lh = Number(local.get('markedit-layers-h'));
  if (lh > 0) setLayersH(lh);
  wire();
  renderAll();
  counter();
  template = (await idb.get('template')) || null;
  const lg = await idb.get('logo');
  if (lg && lg.blob) await setLogoBlob(lg.blob, lg.type || '', lg.name || '', false);
  renderAll();
}

init();

// handy for checking things from the console
window.markedit = { S, openFile };
