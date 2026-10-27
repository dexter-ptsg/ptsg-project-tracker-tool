// Generates the PWA / home-screen icons into public/ (no dependencies).
// Run with: node scripts/make-icons.mjs
import { writeFileSync, mkdirSync } from 'node:fs';
import { deflateSync } from 'node:zlib';

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function png(size, px) {
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    px.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// Signed distance to a rounded rectangle, for anti-aliased edges.
function sdRoundRect(x, y, cx, cy, hw, hh, r) {
  const qx = Math.abs(x - cx) - hw + r;
  const qy = Math.abs(y - cy) - hh + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

/** Blue gradient tile with the four-square logo. `pad` shrinks the logo (maskable safe zone). */
function draw(size, { rounded, pad }) {
  const px = Buffer.alloc(size * size * 4);
  const s = size;
  const corner = rounded ? s * 0.225 : 0;
  const logo = s * (1 - pad * 2) * 0.56;
  const cell = logo * 0.44;
  const gap = logo - cell * 2;
  const ox = (s - logo) / 2;
  const cells = [
    [0, 0, 1],
    [1, 0, 0.6],
    [0, 1, 0.6],
    [1, 1, 0.34],
  ];
  for (let y = 0; y < s; y++)
    for (let x = 0; x < s; x++) {
      const t = (x + y) / (2 * s);
      let r = 47 + (0 - 47) * t, g = 140 + (88 - 140) * t, b = 255 + (196 - 255) * t;
      for (const [cx, cy, a] of cells) {
        const x0 = ox + cx * (cell + gap) + cell / 2;
        const y0 = ox + cy * (cell + gap) + cell / 2;
        const cov = Math.min(1, Math.max(0, 0.5 - sdRoundRect(x + 0.5, y + 0.5, x0, y0, cell / 2, cell / 2, cell * 0.27))) * a;
        r += (255 - r) * cov;
        g += (255 - g) * cov;
        b += (255 - b) * cov;
      }
      const alpha = corner ? Math.min(1, Math.max(0, 0.5 - sdRoundRect(x + 0.5, y + 0.5, s / 2, s / 2, s / 2, s / 2, corner))) : 1;
      const i = (y * s + x) * 4;
      px[i] = r;
      px[i + 1] = g;
      px[i + 2] = b;
      px[i + 3] = Math.round(alpha * 255);
    }
  return png(size, px);
}

mkdirSync('public', { recursive: true });
const out = {
  'icon-192.png': draw(192, { rounded: true, pad: 0 }),
  'icon-512.png': draw(512, { rounded: true, pad: 0 }),
  'icon-maskable-512.png': draw(512, { rounded: false, pad: 0.1 }),
  'apple-touch-icon.png': draw(180, { rounded: false, pad: 0 }),
  'favicon-64.png': draw(64, { rounded: true, pad: 0 }),
};
for (const [name, buf] of Object.entries(out)) writeFileSync(`public/${name}`, buf);
console.log('Wrote', Object.keys(out).join(', '));
