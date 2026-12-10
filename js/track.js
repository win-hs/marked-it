// Following an object through a video, so a mosaic can stay on it.
// Every frame is read once as a small grey picture. A trail camera stands still, so what
// differs from the still scene is something moving; the box follows that.
import { mb } from './media.js';

const READ_W = 256; // width of the small frames

// { w, h, times: Float64Array (seconds from the first frame), grey: Uint8Array[] }
export async function readFrames(file, onProgress) {
  const M = await mb();
  const input = new M.Input({ source: new M.BlobSource(file), formats: M.ALL_FORMATS });
  try {
    const vt = await input.getPrimaryVideoTrack();
    if (!vt) throw new Error('no video track');
    const dur = (await vt.computeDuration()) || 1;
    const sink = new M.CanvasSink(vt, { width: READ_W, poolSize: 2 });
    const times = [];
    const grey = [];
    let first = null;
    let w = 0;
    let h = 0;
    for await (const { canvas, timestamp } of sink.canvases()) {
      if (first === null) first = timestamp;
      w = canvas.width;
      h = canvas.height;
      const d = canvas.getContext('2d').getImageData(0, 0, w, h).data;
      const g = new Uint8Array(w * h);
      for (let i = 0, j = 0; j < g.length; i += 4, j++) g[j] = (d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8;
      times.push(timestamp - first);
      grey.push(g);
      if (onProgress) onProgress(Math.min(1, (timestamp - first) / dur));
    }
    return { w, h, times: Float64Array.from(times), grey };
  } finally {
    if (input.dispose) input.dispose();
  }
}

// The still scene: for every pixel, the median over frames spread through the video.
// A trail camera doesn't move, so whatever differs from this is something moving.
function background(data) {
  const { w, h, grey } = data;
  const n = grey.length;
  const take = Math.min(n, 45);
  const idx = Array.from({ length: take }, (_, i) => Math.floor(i * (n - 1) / Math.max(1, take - 1)));
  const bg = new Uint8Array(w * h);
  const col = new Uint8Array(take);
  for (let p = 0; p < w * h; p++) {
    for (let j = 0; j < take; j++) col[j] = grey[idx[j]][p];
    col.sort();
    bg[p] = col[take >> 1];
  }
  return bg;
}

// How much brighter or darker this frame is overall (night-vision exposure shifts).
function shiftOf(g, bg) {
  const d = new Int16Array(Math.ceil(g.length / 13));
  for (let p = 0, j = 0; p < g.length; p += 13, j++) d[j] = g[p] - bg[p];
  d.sort();
  return d[d.length >> 1];
}

const THRESHOLD = 18; // grey levels a pixel must differ from the still scene to count as moving

const CAP = 40;   // a pixel that changed completely counts no more than this (headlights, glare)
const LEARN = 0.15; // how fast the box learns the thing's current look

// Follow the thing under `rect` ({x, y, w, h} fractions, as seen in frame i0) frame by
// frame in direction dir (+1 forward, -1 backward). Each frame, the moving pixels under
// the box are looked for a little further on, compared both with the last frame (keeps up
// with blur and turning) and with a slowly learned look (something passing in front for a
// moment doesn't take over). While nothing moves under the box it stays where it is; it
// never goes looking elsewhere, so it can't jump to cars or swaying grass. When the thing
// runs out of the picture, the box goes out with it.
// `ignore` lists areas not to watch (under cover boxes, e.g. the camera's ticking clock).
// Returns [{ i, cx, cy }] box centres as fractions, starting at i0.
export function follow(data, i0, rect, dir, ignore = []) {
  const { w, h, grey } = data;
  if (!data.bg) data.bg = background(data);
  const { bg } = data;
  const skip = new Uint8Array(w * h);
  for (const r of ignore) {
    const xa = Math.max(0, Math.floor(r.x * w));
    const xb = Math.min(w, Math.ceil((r.x + r.w) * w));
    const ya = Math.max(0, Math.floor(r.y * h));
    const yb = Math.min(h, Math.ceil((r.y + r.h) * h));
    for (let y = ya; y < yb; y++) skip.fill(1, y * w + xa, y * w + xb);
  }
  const bw = rect.w * w;
  const bh = rect.h * h;
  let bx = (rect.x + rect.w / 2) * w; // box centre, in small-frame pixels
  let by = (rect.y + rect.h / 2) * h;
  const R = Math.min(24, Math.max(4, Math.round(0.35 * Math.max(bw, bh)))); // search reach per frame
  // points spread over the box (offsets from its centre), at most about 700 of them
  const stride = Math.max(1, Math.round(Math.sqrt(bw * bh / 700)));
  const ox = [];
  const oy = [];
  for (let y = -bh / 2; y < bh / 2; y += stride) for (let x = -bw / 2; x < bw / 2; x += stride) { ox.push(x); oy.push(y); }
  const K = ox.length;
  const tv = new Float32Array(K); // learned look at each point
  const tw = new Float32Array(K); // how surely each point is on the moving thing (0..1)
  const fv = new Float32Array(K); // look in the last frame
  const fw = new Uint8Array(K);   // which points were moving in the last frame
  const at = (x, y) => {
    x = Math.round(x);
    y = Math.round(y);
    return x < 0 || y < 0 || x >= w || y >= h ? -1 : y * w + x;
  };
  const moving = (g, sh, p) => p >= 0 && !skip[p] && Math.abs(g[p] - bg[p] - sh) > THRESHOLD;
  const remember = (g, sh, learn) => {
    for (let k = 0; k < K; k++) {
      const p = at(bx + ox[k], by + oy[k]);
      if (p < 0) { fw[k] = 0; continue; }
      const m = moving(g, sh, p) ? 1 : 0;
      tv[k] += learn * (g[p] - tv[k]);
      tw[k] += learn * (m - tw[k]);
      fv[k] = g[p];
      fw[k] = m;
    }
  };
  // centre of the moving pixels in a box at (cx, cy), relative to the box centre
  const mass = (g, sh, cx, cy) => {
    let sx = 0;
    let sy = 0;
    let n = 0;
    for (let k = 0; k < K; k++) {
      if (moving(g, sh, at(cx + ox[k], cy + oy[k]))) { sx += ox[k]; sy += oy[k]; n++; }
    }
    return { n, rx: n ? sx / n : 0, ry: n ? sy / n : 0 };
  };
  const minN = Math.max(6, K * 0.06);
  const sh0 = shiftOf(grey[i0], bg);
  remember(grey[i0], sh0, 1);
  const m0 = mass(grey[i0], sh0, bx, by);
  const r0x = m0.n >= minN ? m0.rx : 0; // where the moving pixels sit in the box
  const r0y = m0.n >= minN ? m0.ry : 0;
  let vx = 0;
  let vy = 0;
  let gone = false; // left the picture: keeps going the way it went
  const out = [{ i: i0, cx: bx / w, cy: by / h }];
  for (let i = i0 + dir; i >= 0 && i < grey.length; i += dir) {
    const g = grey[i];
    const sh = shiftOf(g, bg);
    let sw = 0;
    let fn = 0;
    for (let k = 0; k < K; k++) { sw += tw[k]; fn += fw[k]; }
    if (!gone && sw >= minN) {
      const cost = (dx, dy) => {
        let s = 0;
        let ws = 0;
        let sf = 0;
        let nf = 0;
        for (let k = 0; k < K; k++) {
          if (tw[k] < 0.05 && !fw[k]) continue;
          const p = at(bx + ox[k] + dx, by + oy[k] + dy);
          if (p < 0) continue;
          const v = g[p];
          if (tw[k] >= 0.05) { s += tw[k] * Math.min(CAP, Math.abs(tv[k] - v)); ws += tw[k]; }
          if (fw[k]) { sf += Math.min(CAP, Math.abs(fv[k] - v)); nf++; }
        }
        if (ws < sw * 0.3) return Infinity; // mostly outside the picture
        return (s / ws + (nf >= Math.max(4, fn * 0.3) ? sf / nf : CAP)) / 2;
      };
      const px = Math.round(vx);
      const py = Math.round(vy);
      let best = Infinity;
      let raw = Infinity;
      let bdx = px;
      let bdy = py;
      const tryAt = (dx, dy) => {
        const c0 = cost(dx, dy);
        const c1 = c0 + 0.1 * Math.hypot(dx - vx, dy - vy); // a slight preference for the way it was going
        if (c1 < best) { best = c1; raw = c0; bdx = dx; bdy = dy; }
      };
      for (let dy = py - R; dy <= py + R; dy += 2) for (let dx = px - R; dx <= px + R; dx += 2) tryAt(dx, dy);
      const cx0 = bdx;
      const cy0 = bdy;
      for (let dy = cy0 - 1; dy <= cy0 + 1; dy++) for (let dx = cx0 - 1; dx <= cx0 + 1; dx++) tryAt(dx, dy);
      if (raw === Infinity) {
        gone = true;
      } else {
        let nx = bx + bdx;
        let ny = by + bdy;
        const sp = Math.hypot(vx, vy);
        if (sp > 1.5) {
          // on the move: if it is slipping out of the front of the box, catch up (only
          // along the way it is going, so a change of shape doesn't push the box sideways)
          const ux = vx / sp;
          const uy = vy / sp;
          for (let n = 0; n < 2; n++) {
            const m = mass(g, sh, nx, ny);
            if (m.n < minN) break;
            const a = Math.max(-R / 2, Math.min(R / 2, 0.5 * ((m.rx - r0x) * ux + (m.ry - r0y) * uy)));
            nx += a * ux;
            ny += a * uy;
          }
        }
        vx = 0.5 * vx + 0.5 * (nx - bx);
        vy = 0.5 * vy + 0.5 * (ny - by);
        bx = nx;
        by = ny;
        remember(g, sh, LEARN);
        const ax = Math.abs(vx);
        const ay = Math.abs(vy);
        if ((bx + bw / 2 >= w && vx > 2 && ax >= ay) || (bx - bw / 2 <= 0 && vx < -2 && ax >= ay)
          || (by + bh / 2 >= h && vy > 2 && ay >= ax) || (by - bh / 2 <= 0 && vy < -2 && ay >= ax)) gone = true;
      }
    } else if (!gone) {
      // nothing moving under the box: it stays, and keeps watching in case the thing moves again
      const atEdge = bx - bw / 2 < 0 || bx + bw / 2 > w || by - bh / 2 < 0 || by + bh / 2 > h;
      if (atEdge && Math.hypot(vx, vy) > 1) gone = true;
      else { vx = 0; vy = 0; remember(g, sh, LEARN); }
    }
    if (gone) {
      // carry on out of the picture, then wait just outside it
      bx = Math.max(-bw, Math.min(w + bw, bx + vx));
      by = Math.max(-bh, Math.min(h + bh, by + vy));
    }
    out.push({ i, cx: bx / w, cy: by / h });
  }
  return out;
}

// Average each centre with its neighbours (frames a..b) to take out small jitter.
export function smooth(arr, a, b, r = 2) {
  const src = Float32Array.from(arr);
  for (let i = a; i <= b; i++) {
    let s = 0;
    let n = 0;
    for (let j = Math.max(a, i - r); j <= Math.min(b, i + r); j++) { s += src[j]; n++; }
    arr[i] = s / n;
  }
}
