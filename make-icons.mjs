// make-icons.mjs — PWA icon generator (zero deps: node:zlib + manual PNG encoding).
// Draws the Strata brand mark (three rounded bars, see
// public/host/brand/strata-mark-dark.svg) on the dark app background #0e1113.
// Outputs: public/icon-192.png, public/icon-512.png, public/icon-maskable-512.png
// Run: F:\Strata\node\node.exe make-icons.mjs
import { deflateSync } from 'node:zlib';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');

// ---- minimal PNG encoder --------------------------------------------------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function png(width, height, rgba) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type: RGBA
  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    rgba.copy(raw, y * stride + 1, y * width * 4, (y + 1) * width * 4);
  }
  return Buffer.concat([
    sig,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---- drawing --------------------------------------------------------------
const BG = [14, 17, 19]; // #0e1113, the app's dark background
// Brand bars in the 48x48 design space of strata-mark-dark.svg.
const BARS = [
  { x: 11, y: 9, w: 26, h: 7, r: 3.5, c: [238, 241, 243] }, // #eef1f3
  { x: 5, y: 20.5, w: 38, h: 7, r: 3.5, c: [52, 211, 153] }, // #34d399
  { x: 11, y: 32, w: 26, h: 7, r: 3.5, c: [238, 241, 243] }, // #eef1f3
];

// Signed distance to a rounded box; negative inside, positive outside.
function sdRoundBox(px, py, b) {
  const cx = b.x + b.w / 2;
  const cy = b.y + b.h / 2;
  const dx = Math.abs(px - cx) - (b.w / 2 - b.r);
  const dy = Math.abs(py - cy) - (b.h / 2 - b.r);
  const ax = Math.max(dx, 0);
  const ay = Math.max(dy, 0);
  return Math.hypot(ax, ay) + Math.min(Math.max(dx, dy), 0) - b.r;
}

function makeIcon(size, markScale) {
  const rgba = Buffer.alloc(size * size * 4);
  const s = (size * markScale) / 48; // design space (48) -> device pixels
  const off = (size - 48 * s) / 2; // keep the mark centered
  const SS = 2; // 2x2 supersampling for smooth edges
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let ar = 0, ag = 0, ab = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const x = (px + (sx + 0.5) / SS - off) / s;
          const y = (py + (sy + 0.5) / SS - off) / s;
          let r = BG[0], g = BG[1], b = BG[2];
          for (const bar of BARS) {
            const cov = Math.min(1, Math.max(0, 0.5 - sdRoundBox(x, y, bar)));
            if (cov > 0) {
              r += (bar.c[0] - r) * cov;
              g += (bar.c[1] - g) * cov;
              b += (bar.c[2] - b) * cov;
            }
          }
          ar += r; ag += g; ab += b;
        }
      }
      const inv = 1 / (SS * SS);
      const i = (py * size + px) * 4;
      rgba[i] = Math.round(ar * inv);
      rgba[i + 1] = Math.round(ag * inv);
      rgba[i + 2] = Math.round(ab * inv);
      rgba[i + 3] = 255;
    }
  }
  return png(size, size, rgba);
}

writeFileSync(path.join(OUT, 'icon-192.png'), makeIcon(192, 1));
writeFileSync(path.join(OUT, 'icon-512.png'), makeIcon(512, 1));
// Maskable: mark shrunk to ~72% so it stays inside the 80% safe zone under
// any launcher mask (circle/squircle); background bleeds to the edges.
writeFileSync(path.join(OUT, 'icon-maskable-512.png'), makeIcon(512, 0.72));
console.log('wrote icon-192.png, icon-512.png, icon-maskable-512.png into', OUT);