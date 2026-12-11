// Drawing the edits onto a frame. Shared by the live preview and the export, so what
// you see is what gets saved. Positions and sizes are fractions (0–1) of the frame's
// width/height, so the same layout fits any resolution.
//
// Item types:
//   box    { x, y, w, h, cmode, custom, opacity, snap }  solid cover box; snap 'top' | 'bottom' = full width on that edge
//   time   { x, y, size, cmode, custom, fmt, clock, value, spacing, font }   clock '24' | '12'   date/time, ticks in videos
//   text   { x, y, size, cmode, custom, text, spacing, font }
//   arrow  { x, y, len, angle, style, cmode, custom, track }   x, y = centre; len × height
//   mosaic { x, y, w, h, block, track }
//   circle { x, y, w, h, style, shape, thick, cmode, custom, opacity, track }   style 'ring' | 'solid',
//          shape 'oval' | 'round'; thick = line width × height (rings), opacity (solid ones)
// track = { t, cx, cy }: the followed centre at each frame of a video (mosaics, circles, arrows).
//   logo   { x, y, h, cmode, custom, opacity }           cmode may also be 'original'
// `size` is the font size as a fraction of the frame height; `spacing` is extra room between
// letters, as a fraction of the font size. In videos, every item shows only from `from`
// to `to` (seconds; missing = from the start / to the end).

// Fonts for text and the time (key → CSS font list). Chinese the chosen font lacks falls back to Noto Sans TC.
const SANS = '"Noto Sans TC", "Noto Sans CJK TC", "Microsoft JhengHei", sans-serif';
export const FONTS = {
  sans: { family: 'Noto Sans TC', css: SANS },
  round: { family: 'Huninn', css: `"Huninn", ${SANS}` },
  kai: { family: 'LXGW WenKai TC', css: `"LXGW WenKai TC", ${SANS}` },
  serif: { family: 'Noto Serif TC', css: `"Noto Serif TC", ${SANS}` },
  mono: { family: 'Noto Sans Mono', css: `"Noto Sans Mono", ${SANS}` },
};
const fontOf = (item) => (FONTS[item.font] || FONTS.sans).css;
const LINE = 1.25; // text box height ÷ font size
const PAD = 0.15;  // space left and right of text, × font size

// ---- date & time ----

export function parseDT(s) {
  const m = String(s || '').trim()
    .match(/^(\d{4})[/\-:.](\d{1,2})[/\-:.](\d{1,2})[ T]+(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?$/);
  if (!m) return null;
  const d = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
  return Number.isNaN(d.getTime()) ? null : d;
}

// How the time item can be written (key → pattern; the pattern is also the menu label).
export const FORMATS = {
  slash: 'YYYY/MM/DD hh:mm:ss',
  dashs: 'YYYY-MM-DD hh:mm:ss',
  slashm: 'YYYY/MM/DD hh:mm',
  dash: 'YYYY-MM-DD hh:mm',
  cjk: 'YYYY年MM月DD日 hh:mm:ss',
  dmy: 'DD/MM/YYYY hh:mm:ss',
  mdy: 'MM/DD/YYYY hh:mm:ss',
};

// the pattern a time item is written in: its format, with AM/PM on the end on a 12-hour clock
export function timePat(item) {
  if (item.fmt === 'ampm') return `${FORMATS.slash} AM/PM`; // saved before there was a clock menu
  return (FORMATS[item.fmt] || FORMATS.slash) + (item.clock === '12' ? ' AM/PM' : '');
}

export function fmtDT(d, pat = FORMATS.slash) {
  const p = (n) => String(n).padStart(2, '0');
  const h = d.getHours();
  const twelve = pat.includes('AM/PM');
  const v = {
    YYYY: d.getFullYear(), MM: p(d.getMonth() + 1), DD: p(d.getDate()),
    hh: p(twelve ? h % 12 || 12 : h), mm: p(d.getMinutes()), ss: p(d.getSeconds()), 'AM/PM': h < 12 ? 'AM' : 'PM',
  };
  return pat.replace(/YYYY|MM|DD|hh|mm|ss|AM\/PM/g, (k) => v[k]);
}

// The time item's text `tSec` seconds into a video. Text that isn't a date is shown as typed.
export function timeString(item, tSec = 0) {
  const base = parseDT(item.value);
  if (!base) return String(item.value || '').trim();
  return fmtDT(new Date(base.getTime() + Math.floor(tSec + 1e-6) * 1000), timePat(item));
}

// ---- colours ----

export function colorOf(item) {
  if (item.cmode === 'white') return '#ffffff';
  if (item.cmode === 'custom') return item.custom || '#e53935';
  return '#000000';
}

// Outline colour that stands out against the text colour.
function outlineOf(hex) {
  const n = parseInt(hex.slice(1), 16);
  const lum = (0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
  return lum > 0.55 ? '#000000' : '#ffffff';
}

// ---- geometry ----

// Mosaics first, then boxes (and solid circles), then text, then the logo: the order things
// are drawn in, and (reversed) the order clicks find them in.
const RANK = { mosaic: 0, box: 1, time: 2, text: 2, arrow: 2, circle: 2, logo: 3 };
const rank = (it) => (it.type === 'circle' && it.style === 'solid' ? 1 : RANK[it.type]);
export function drawOrder(items) {
  return items.map((it, i) => [it, i]).sort((a, b) => (rank(a[0]) - rank(b[0])) || (a[1] - b[1])).map((p) => p[0]);
}

export function isShown(item, tSec = 0) {
  return !(item.from > tSec + 1e-6) && !(item.to != null && tSec > item.to + 1e-6);
}

export function frameAt(times, tSec) {
  if (!times.length || tSec <= times[0]) return 0;
  let lo = 0;
  let hi = times.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (times[mid] <= tSec + 1e-4) lo = mid; else hi = mid - 1;
  }
  return lo;
}

// The followed centre at time tSec, or null when the item isn't tracked.
function trackedAt(item, tSec) {
  const tr = item.track;
  if (!tr) return null;
  const i = frameAt(tr.t, tSec);
  return { x: tr.cx[i], y: tr.cy[i] };
}

// Top-left of a mosaic or circle at time tSec (follows its track when it has one).
export function mosaicPos(item, tSec = 0) {
  const c = trackedAt(item, tSec);
  return c ? { x: c.x - item.w / 2, y: c.y - item.h / 2 } : { x: item.x, y: item.y };
}

// Centre of an arrow at time tSec.
export function arrowPos(item, tSec = 0) {
  return trackedAt(item, tSec) || { x: item.x, y: item.y };
}

function fontPx(item, H) { return Math.max(4, item.size * H); }
function setFont(ctx, px, item) { ctx.font = `700 ${px}px ${fontOf(item)}`; }

// Width of a line with the item's letter spacing (letters measured one by one when spaced).
function lineWidth(ctx, s, sp) {
  if (!sp) return ctx.measureText(s).width;
  const chars = Array.from(s);
  let w = 0;
  for (const ch of chars) w += ctx.measureText(ch).width;
  return w + sp * Math.max(0, chars.length - 1);
}

function eachLetter(ctx, s, x, y, sp, fn) {
  if (!sp) { fn(s, x, y); return; }
  for (const ch of Array.from(s)) { fn(ch, x, y); x += ctx.measureText(ch).width + sp; }
}

// What a text item draws, and the string its box is sized by (digits as 0, so a ticking
// clock doesn't make the box twitch; an empty time keeps a box you can still grab).
function texts(item, tSec) {
  if (item.type === 'time') {
    const s = timeString(item, tSec);
    return { draw: s, measure: (s || fmtDT(new Date(2000, 0, 1), timePat(item))).replace(/\d/g, '0') };
  }
  return { draw: item.text || '', measure: item.text || '  ' };
}

// Arrow shapes, pointing right and centred on 0, in parts of the arrow's length:
// s = half the shaft's thickness, hl = head length, hw = half the head's width.
const ARROW = {
  line: { s: 0.03, hl: 0.26, hw: 0.16 },
  solid: { s: 0.035, hl: 0.3, hw: 0.15 },
  block: { s: 0.12, hl: 0.42, hw: 0.28 },
  dart: { s: 0, hl: 0.25, hw: 0.44 }, // no shaft: a pointed head with a notched back (hl = notch depth)
};
const EDGE = 0.025; // the contrasting edge, × length

function arrowGeom(item, W, H, tSec) {
  const L = Math.max(8, item.len * H);
  const g = ARROW[item.style] || ARROW.solid;
  const c = arrowPos(item, tSec);
  return { L, cx: c.x * W, cy: c.y * H, a: ((item.angle || 0) * Math.PI) / 180, s: g.s * L, hl: g.hl * L, hw: g.hw * L, o: EDGE * L };
}

// Pixel rectangle of an item on a W×H frame, or null when it has nothing to show.
export function itemRect(ctx, item, W, H, env = {}) {
  if (item.type === 'box') return { x: item.x * W, y: item.y * H, w: item.w * W, h: item.h * H };
  if (item.type === 'arrow') {
    // the turned arrow's outer box
    const g = arrowGeom(item, W, H, env.tSec || 0);
    const ex = g.L / 2 + g.s + g.o;
    const ey = g.hw + g.s + g.o;
    const c = Math.abs(Math.cos(g.a));
    const s = Math.abs(Math.sin(g.a));
    const hx = ex * c + ey * s;
    const hy = ex * s + ey * c;
    return { x: g.cx - hx, y: g.cy - hy, w: hx * 2, h: hy * 2 };
  }
  if (item.type === 'mosaic' || item.type === 'circle') {
    const p = mosaicPos(item, env.tSec || 0);
    return { x: p.x * W, y: p.y * H, w: item.w * W, h: item.h * H };
  }
  if (item.type === 'logo') {
    if (!env.logo) return null;
    const h = item.h * H;
    return { x: item.x * W, y: item.y * H, w: h * env.logo.width / env.logo.height, h };
  }
  const px = fontPx(item, H);
  setFont(ctx, px, item);
  const w = lineWidth(ctx, texts(item, env.tSec || 0).measure, (item.spacing || 0) * px) + px * PAD * 2;
  return { x: item.x * W, y: item.y * H, w, h: px * LINE };
}

// ---- drawing ----

let scratch = null;
function pixelate(ctx, r, block) {
  const x0 = Math.max(0, Math.floor(r.x));
  const y0 = Math.max(0, Math.floor(r.y));
  const x1 = Math.min(ctx.canvas.width, Math.ceil(r.x + r.w));
  const y1 = Math.min(ctx.canvas.height, Math.ceil(r.y + r.h));
  const w = x1 - x0;
  const h = y1 - y0;
  if (w < 1 || h < 1) return;
  const bw = Math.max(1, Math.round(w / block));
  const bh = Math.max(1, Math.round(h / block));
  if (!scratch) scratch = document.createElement('canvas');
  scratch.width = bw;
  scratch.height = bh;
  const g = scratch.getContext('2d');
  g.imageSmoothingEnabled = true;
  g.drawImage(ctx.canvas, x0, y0, w, h, 0, 0, bw, bh);
  ctx.save();
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(scratch, 0, 0, bw, bh, x0, y0, w, h);
  ctx.restore();
}

function drawText(ctx, item, W, H, tSec) {
  const s = texts(item, tSec).draw;
  if (!s) return;
  const px = fontPx(item, H);
  const fill = colorOf(item);
  setFont(ctx, px, item);
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  ctx.miterLimit = 2;
  ctx.lineWidth = px * 0.16;
  ctx.strokeStyle = outlineOf(fill);
  const x = item.x * W + px * PAD;
  const y = item.y * H + (px * LINE) / 2;
  const sp = (item.spacing || 0) * px;
  eachLetter(ctx, s, x, y, sp, (ch, cx, cy) => ctx.strokeText(ch, cx, cy));
  ctx.fillStyle = fill;
  eachLetter(ctx, s, x, y, sp, (ch, cx, cy) => ctx.fillText(ch, cx, cy));
}

function drawArrow(ctx, item, W, H, tSec) {
  const g = arrowGeom(item, W, H, tSec);
  const fill = colorOf(item);
  const edge = outlineOf(fill);
  const e = g.L / 2;
  ctx.save();
  ctx.translate(g.cx, g.cy);
  ctx.rotate(g.a);
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  const path = new Path2D();
  if (item.style === 'line') {
    path.moveTo(-e, 0);
    path.lineTo(e, 0);
    path.moveTo(e - g.hl, -g.hw);
    path.lineTo(e, 0);
    path.lineTo(e - g.hl, g.hw);
    ctx.strokeStyle = edge;
    ctx.lineWidth = (g.s + g.o) * 2;
    ctx.stroke(path);
    ctx.strokeStyle = fill;
    ctx.lineWidth = g.s * 2;
    ctx.stroke(path);
  } else {
    if (item.style === 'dart') {
      path.moveTo(e, 0);
      path.lineTo(-e, -g.hw);
      path.lineTo(-e + g.hl, 0);
      path.lineTo(-e, g.hw);
    } else {
      const b = e - g.hl;
      path.moveTo(-e, -g.s);
      path.lineTo(b, -g.s);
      path.lineTo(b, -g.hw);
      path.lineTo(e, 0);
      path.lineTo(b, g.hw);
      path.lineTo(b, g.s);
      path.lineTo(-e, g.s);
    }
    path.closePath();
    ctx.strokeStyle = edge;
    ctx.lineWidth = g.o * 2;
    ctx.stroke(path);
    ctx.fillStyle = fill;
    ctx.fill(path);
  }
  ctx.restore();
}

// A ring (in its colour, with a contrasting edge, all inside its box) or a solid circle.
function drawCircle(ctx, item, W, H, tSec) {
  const p = mosaicPos(item, tSec);
  const rx = (item.w * W) / 2;
  const ry = (item.h * H) / 2;
  const cx = p.x * W + rx;
  const cy = p.y * H + ry;
  const fill = colorOf(item);
  ctx.beginPath();
  if (item.style === 'solid') {
    ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
    ctx.globalAlpha = item.opacity ?? 1;
    ctx.fillStyle = fill;
    ctx.fill();
    ctx.globalAlpha = 1;
    return;
  }
  const lw = Math.max(1, (item.thick || 0.01) * H);
  const o = Math.max(1, lw * 0.3);
  ctx.ellipse(cx, cy, Math.max(1, rx - lw / 2 - o), Math.max(1, ry - lw / 2 - o), 0, 0, Math.PI * 2);
  ctx.strokeStyle = outlineOf(fill);
  ctx.lineWidth = lw + o * 2;
  ctx.stroke();
  ctx.strokeStyle = fill;
  ctx.lineWidth = lw;
  ctx.stroke();
}

// env: { tSec, logo } — logo is the logo image already in its chosen colour.
export function renderItems(ctx, W, H, items, env = {}) {
  ctx.save();
  for (const it of drawOrder(items)) {
    if (!isShown(it, env.tSec || 0)) continue;
    if (it.type === 'mosaic') {
      pixelate(ctx, itemRect(ctx, it, W, H, env), Math.max(2, it.block * H));
    } else if (it.type === 'box') {
      ctx.globalAlpha = it.opacity;
      ctx.fillStyle = colorOf(it);
      ctx.fillRect(it.x * W, it.y * H, it.w * W, it.h * H);
      ctx.globalAlpha = 1;
    } else if (it.type === 'time' || it.type === 'text') {
      drawText(ctx, it, W, H, env.tSec || 0);
    } else if (it.type === 'arrow') {
      drawArrow(ctx, it, W, H, env.tSec || 0);
    } else if (it.type === 'circle') {
      drawCircle(ctx, it, W, H, env.tSec || 0);
    } else if (it.type === 'logo' && env.logo) {
      const r = itemRect(ctx, it, W, H, env);
      ctx.globalAlpha = it.opacity;
      ctx.drawImage(env.logo, r.x, r.y, r.w, r.h);
      ctx.globalAlpha = 1;
    }
  }
  ctx.restore();
}
