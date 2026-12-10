// Turning the open file into its marked copy, and downloading it.
// `render(ctx, W, H, tSec)` draws the edits onto a full-size frame (see render.js).
import { mb, binToU8 } from './media.js';

export function outName(name, kind) {
  const dot = name.lastIndexOf('.');
  const base = dot > 0 ? name.slice(0, dot) : name;
  const ext = kind === 'video' ? '.mp4' : (dot > 0 ? name.slice(dot) : (kind === 'png' ? '.png' : '.jpg'));
  return `${base}_marked${ext}`;
}

// ---- photos ----

export async function processImage(file, kind, head, render) {
  const bmp = await createImageBitmap(file);
  const W = bmp.width;
  const H = bmp.height;
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bmp, 0, 0);
  bmp.close();
  render(ctx, W, H, 0);
  const type = kind === 'png' ? 'image/png' : 'image/jpeg';
  const blob = await new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('encode failed'))), type, 0.92));
  c.width = 1;
  c.height = 1;
  return kind === 'jpg' ? withExif(blob, head) : blob;
}

// Find the raw APP1 (EXIF) segment in the start of a JPEG, as a byte array.
function rawApp1(head) {
  const u8 = binToU8(head);
  let p = 2;
  while (p + 4 < u8.length && u8[p] === 0xFF) {
    const marker = u8[p + 1];
    const len = (u8[p + 2] << 8) | u8[p + 3];
    if (marker === 0xE1 && u8[p + 4] === 0x45) return u8.subarray(p + 4, p + 2 + len); // "Exif.."
    if (marker === 0xDA) break;
    p += 2 + len;
  }
  return null;
}

// Copy the original EXIF into the new JPEG: Orientation reset to 1 (pixels are already
// upright) and the old embedded thumbnail dropped (it would still show the old stamp).
async function withExif(blob, head) {
  if (!head) return blob;
  let payload = null;
  try {
    const px = window.piexif;
    const o = px.load(head);
    if (o['0th']) o['0th'][px.ImageIFD.Orientation] = 1;
    o['1st'] = {};
    o.thumbnail = null;
    payload = binToU8(px.dump(o));
  } catch {
    payload = rawApp1(head);
  }
  if (!payload || payload.length + 2 > 65535) return blob;
  const out = new Uint8Array(await blob.arrayBuffer());
  let p = 2;
  if (out[2] === 0xFF && out[3] === 0xE0) p = 4 + ((out[4] << 8) | out[5]); // drop the JFIF APP0
  const seg = new Uint8Array(4 + payload.length);
  seg[0] = 0xFF;
  seg[1] = 0xE1;
  seg[2] = (payload.length + 2) >> 8;
  seg[3] = (payload.length + 2) & 255;
  seg.set(payload, 4);
  return new Blob([out.subarray(0, 2), seg, out.subarray(p)], { type: 'image/jpeg' });
}

// ---- videos ----

export async function processVideo(file, render, onProgress) {
  if (typeof VideoEncoder === 'undefined') throw new Error('NO_VIDEO_ENCODER');
  const M = await mb();
  const input = new M.Input({ source: new M.BlobSource(file), formats: M.ALL_FORMATS });
  try {
    const vt = await input.getPrimaryVideoTrack();
    if (!vt) throw new Error('no video track');
    const W = vt.displayWidth;
    const H = vt.displayHeight;
    let bitrate = 0;
    try { bitrate = (await vt.computePacketStats(300)).averageBitrate; } catch { /* estimate below */ }
    if (!Number.isFinite(bitrate) || bitrate <= 0) bitrate = W * H * 30 * 0.12;
    bitrate = Math.round(bitrate);

    let codec;
    try { if (await M.canEncodeVideo('avc', { width: W, height: H, bitrate })) codec = 'avc'; } catch { /* let Mediabunny pick */ }

    const target = new M.BufferTarget();
    const output = new M.Output({ format: new M.Mp4OutputFormat({ fastStart: 'in-memory' }), target });
    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    let first = null;
    // Mediabunny drops creationTime from the tags it hands to `tags`, so read it here
    let created = null;
    try { created = (await input.getMetadataTags()).creationTime; } catch { /* none */ }
    if (!(created instanceof Date) || !(created.getFullYear() > 1990)) created = null;

    const conv = await M.Conversion.init({
      input,
      output,
      showWarnings: false,
      // only the main picture: some cameras add a small preview track, which would
      // otherwise come out blown up to full size as a second video
      video: (track) => (track.id !== vt.id ? { discard: true } : {
        forceTranscode: true,
        ...(codec ? { codec } : {}),
        quality: new M.Quality({ bitrate }),
        process: (sample) => {
          sample.draw(ctx, 0, 0, W, H);
          if (first === null) first = sample.timestamp;
          render(ctx, W, H, sample.timestamp - first);
          return canvas;
        },
      }),
      // keep the original recording time (the default would write "now")
      tags: (tags) => ({ ...tags, creationTime: created }),
    });
    if (!conv.isValid) {
      throw new Error(conv.discardedTracks.map((d) => d.reason).join(', ') || 'cannot convert');
    }
    conv.onProgress = (p) => onProgress && onProgress(p);
    await conv.execute();
    canvas.width = 1;
    canvas.height = 1;
    return new Blob([target.buffer], { type: 'video/mp4' });
  } finally {
    if (input.dispose) input.dispose();
  }
}

// ---- saving ----

export function download(name, blob) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
