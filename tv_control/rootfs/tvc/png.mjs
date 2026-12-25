// Minimal PNG decode -> area-average downscale -> PNG encode, in plain Node (zlib only), so the app
// needs no image library. Handles what `screencap -p` writes: 8-bit RGBA or RGB, not interlaced.
import zlib from 'node:zlib';

const SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

// How far into the answer the picture may start: a TV's own libraries can print a few lines before it.
const LEAD = 4096;

export function decodePng(raw0) {
  const start = Buffer.isBuffer(raw0) ? raw0.subarray(0, LEAD + SIG.length).indexOf(SIG) : -1;
  if (start < 0 || raw0.length - start < 33) {
    const n = Buffer.isBuffer(raw0) ? raw0.length : 0;
    throw new Error(`not a PNG (${n} bytes${n ? `, starts with ${raw0.subarray(0, 16).toString('hex')}` : ''})`);
  }
  const buf = raw0.subarray(start);
  let off = 8; let w = 0; let h = 0; let depth = 0; let ctype = 0; let interlace = 0;
  const idat = [];
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off); const type = buf.toString('latin1', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4); depth = data[8]; ctype = data[9]; interlace = data[12]; }
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  if (depth !== 8 || ![2, 6].includes(ctype) || interlace) throw new Error(`unsupported PNG (depth ${depth}, color ${ctype}, interlace ${interlace})`);
  if (!w || !h || w > 8192 || h > 8192) throw new Error('PNG size out of range');
  const bpp = ctype === 6 ? 4 : 3;
  const raw = zlib.inflateSync(Buffer.concat(idat), { maxOutputLength: (w * bpp + 1) * h + 16 });
  const stride = w * bpp;
  const px = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    const src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const row = px.subarray(y * stride, (y + 1) * stride);
    const prev = y ? px.subarray((y - 1) * stride, y * stride) : null;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? row[x - bpp] : 0; const b = prev ? prev[x] : 0; const c = prev && x >= bpp ? prev[x - bpp] : 0;
      let v = src[x];
      if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const p = a + b - c; const pa = Math.abs(p - a); const pb = Math.abs(p - b); const pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      else if (f !== 0) throw new Error(`bad PNG filter ${f}`);
      row[x] = v & 255;
    }
  }
  // Always hand back RGB (alpha dropped: a TV screen is opaque).
  if (bpp === 3) return { width: w, height: h, rgb: px };
  const rgb = Buffer.alloc(w * h * 3);
  for (let i = 0, j = 0; i < px.length; i += 4, j += 3) { rgb[j] = px[i]; rgb[j + 1] = px[i + 1]; rgb[j + 2] = px[i + 2]; }
  return { width: w, height: h, rgb };
}

/** Area-average downscale to at most maxWidth wide (aspect kept). Returns the input when it is already small enough. */
export function downscale(img, maxWidth) {
  if (img.width <= maxWidth) return img;
  const W = maxWidth; const H = Math.max(1, Math.round((img.height * W) / img.width));
  const out = Buffer.alloc(W * H * 3);
  const sx = img.width / W; const sy = img.height / H;
  for (let y = 0; y < H; y++) {
    const y0 = Math.floor(y * sy); const y1 = Math.max(y0 + 1, Math.floor((y + 1) * sy));
    for (let x = 0; x < W; x++) {
      const x0 = Math.floor(x * sx); const x1 = Math.max(x0 + 1, Math.floor((x + 1) * sx));
      let r = 0; let g = 0; let b = 0; let n = 0;
      for (let yy = y0; yy < y1; yy++) {
        let i = (yy * img.width + x0) * 3;
        for (let xx = x0; xx < x1; xx++, i += 3) { r += img.rgb[i]; g += img.rgb[i + 1]; b += img.rgb[i + 2]; n++; }
      }
      const o = (y * W + x) * 3; out[o] = r / n; out[o + 1] = g / n; out[o + 2] = b / n;
    }
  }
  return { width: W, height: H, rgb: out };
}

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; }
  return t;
})();
function crc32(buf) { let c = -1; for (const b of buf) c = CRC_TABLE[(c ^ b) & 255] ^ (c >>> 8); return (c ^ -1) >>> 0; }
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

/** Encode RGB as PNG (filter "Sub" on every row: small for flat UI screens). */
export function encodePng(img) {
  const stride = img.width * 3;
  const raw = Buffer.alloc((stride + 1) * img.height);
  for (let y = 0; y < img.height; y++) {
    const o = y * (stride + 1); raw[o] = 1;
    const row = img.rgb.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x++) raw[o + 1 + x] = (row[x] - (x >= 3 ? row[x - 3] : 0)) & 255;
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(img.width, 0); ihdr.writeUInt32BE(img.height, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([SIG, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 6 })), chunk('IEND', Buffer.alloc(0))]);
}

/** Mean brightness 0-255 (a black screenshot usually means protected or HDR video, or a sleeping screen). */
export function meanLuma(img) {
  let s = 0; const n = img.width * img.height;
  const step = Math.max(1, Math.floor(n / 50000));
  let k = 0;
  for (let p = 0; p < n; p += step, k++) { const i = p * 3; s += 0.2126 * img.rgb[i] + 0.7152 * img.rgb[i + 1] + 0.0722 * img.rgb[i + 2]; }
  return k ? Math.round(s / k) : 0;
}
