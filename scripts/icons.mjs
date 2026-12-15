/**
 * Minimal PNG icon generator — no dependencies.
 * Draws the NetReplace mark (two opposing arrows on an accent square).
 */

import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

export function pngRGBA(w, h, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc(h * (w * 4 + 1));
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0; // filter none
    rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

export function drawIcon(size) {
  const px = Buffer.alloc(size * size * 4);
  const set = (x, y, r, g, b, a = 255) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    const i = (y * size + x) * 4;
    px[i] = r;
    px[i + 1] = g;
    px[i + 2] = b;
    px[i + 3] = a;
  };
  const S = (v) => Math.round((v * size) / 128);
  const rad = S(24);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const inCorner = (cx, cy) => (x - cx) ** 2 + (y - cy) ** 2 < rad * rad;
      const ok =
        (x >= rad && x < size - rad) ||
        (y >= rad && y < size - rad) ||
        inCorner(rad, rad) ||
        inCorner(size - rad - 1, rad) ||
        inCorner(rad, size - rad - 1) ||
        inCorner(size - rad - 1, size - rad - 1);
      if (ok) set(x, y, 0x0b, 0x5f, 0xff);
    }
  }
  // top arrow → right; bottom arrow → left
  const bar = (y0, y1, x0, x1) => {
    for (let y = S(y0); y < S(y1); y++) for (let x = S(x0); x < S(x1); x++) set(x, y, 255, 255, 255);
  };
  /** Horizontal triangle head: apex at (tipX, cy), base column at baseX
   *  spanning cy±half. */
  const tri = (tipX, baseX, cy, half) => {
    for (let y = S(cy - half); y <= S(cy + half); y++) {
      const t = Math.abs(y - S(cy)) / Math.max(1, S(half)); // 0 center → 1 edge
      const edge = Math.round(S(baseX) + (S(tipX) - S(baseX)) * t);
      for (let x = Math.min(S(baseX), edge); x <= Math.max(S(baseX), edge); x++)
        set(x, y, 255, 255, 255);
    }
  };
  bar(38, 52, 26, 84);
  tri(104, 84, 45, 17);
  bar(76, 90, 44, 102);
  tri(24, 44, 83, 17);
  return px;
}

export function writeIcons(dir) {
  mkdirSync(dir, { recursive: true });
  for (const s of [16, 32, 48, 128]) {
    writeFileSync(join(dir, `icon-${s}.png`), pngRGBA(s, s, drawIcon(s)));
  }
}
