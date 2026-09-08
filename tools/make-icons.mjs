/**
 * 확장 아이콘 PNG 생성기 — 외부 의존성 없이 zlib만으로 PNG를 인코딩한다.
 *
 *   node tools/make-icons.mjs
 *
 * 도안: 보라-파랑 그라디언트 라운드 사각형 위에, 아래로 향하던 화살표가
 *       바닥 막대에 막혀 있는 모양 = "아래로 끌려 내려가는 것을 막는다".
 */
import { deflateSync, crc32 as zlibCrc32 } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'extension', 'icons');
const SIZES = [16, 32, 48, 128];
const SS = 4; // 슈퍼샘플링 배율 (안티에일리어싱)

const COLOR_A = [0x4f, 0x6b, 0xed];
const COLOR_B = [0x8b, 0x5c, 0xf6];
const WHITE = [0xff, 0xff, 0xff];

// ---------------------------------------------------------------- 도형 판정
const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

function inRoundedRect(x, y, x0, y0, x1, y1, r) {
  if (x < x0 || x > x1 || y < y0 || y > y1) return false;
  const cx = Math.min(Math.max(x, x0 + r), x1 - r);
  const cy = Math.min(Math.max(y, y0 + r), y1 - r);
  const dx = x - cx;
  const dy = y - cy;
  return dx * dx + dy * dy <= r * r;
}

/** 위가 넓고 아래 꼭짓점으로 모이는 삼각형(아래 화살표 머리) */
function inArrowHead(x, y) {
  const top = 0.40;
  const tip = 0.68;
  if (y < top || y > tip) return false;
  const t = (y - top) / (tip - top);
  const halfWidth = 0.21 * (1 - t);
  return Math.abs(x - 0.5) <= halfWidth;
}

function glyph(x, y) {
  if (inRoundedRect(x, y, 0.425, 0.15, 0.575, 0.45, 0.05)) return true; // 화살표 몸통
  if (inArrowHead(x, y)) return true; // 화살표 머리
  if (inRoundedRect(x, y, 0.23, 0.76, 0.77, 0.865, 0.05)) return true; // 막는 바닥
  return false;
}

// -------------------------------------------------------------- 픽셀 렌더링
function render(size) {
  const px = Buffer.alloc(size * size * 4);
  const step = 1 / (size * SS);

  for (let py = 0; py < size; py++) {
    for (let pxi = 0; pxi < size; pxi++) {
      let bgHits = 0;
      let fgHits = 0;
      let gradSum = 0;

      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const x = (pxi * SS + sx + 0.5) * step;
          const y = (py * SS + sy + 0.5) * step;
          if (!inRoundedRect(x, y, 0, 0, 1, 1, 0.22)) continue;
          bgHits++;
          gradSum += clamp01((x + y) / 2);
          if (glyph(x, y)) fgHits++;
        }
      }

      const samples = SS * SS;
      const alpha = bgHits / samples;
      const i = (py * size + pxi) * 4;
      if (alpha === 0) continue;

      const t = gradSum / bgHits;
      const bg = COLOR_A.map((c, k) => c + (COLOR_B[k] - c) * t);
      const fgRatio = fgHits / (bgHits || 1);
      for (let k = 0; k < 3; k++) {
        px[i + k] = Math.round(bg[k] + (WHITE[k] - bg[k]) * fgRatio);
      }
      px[i + 3] = Math.round(alpha * 255);
    }
  }
  return px;
}

// ------------------------------------------------------------- PNG 인코딩
const crcTable = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  if (typeof zlibCrc32 === 'function') return zlibCrc32(buf) >>> 0;
  let c = -1;
  for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

function encodePng(size, pixels) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // truecolour with alpha
  ihdr[10] = 0; // deflate
  ihdr[11] = 0; // adaptive filtering
  ihdr[12] = 0; // no interlace

  const stride = size * 4;
  const raw = Buffer.alloc((stride + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (stride + 1)] = 0; // filter: none
    pixels.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// -------------------------------------------------------------------- main
mkdirSync(OUT_DIR, { recursive: true });
for (const size of SIZES) {
  const file = join(OUT_DIR, `icon${size}.png`);
  writeFileSync(file, encodePng(size, render(size)));
  console.log(`wrote ${file}`);
}
