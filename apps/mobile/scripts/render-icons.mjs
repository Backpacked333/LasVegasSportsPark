// Draws the app's icons and splash picture from the three SVG files in assets/icon (the app shows
// PNG files only, and the stores accept nothing else). To put the complex's own logo in, replace
// mark.svg and mark-mono.svg (square, transparent around the logo), change background.svg if the
// logo needs another ground, run `pnpm --filter @sportspark/mobile icons`, look at the PNG files
// and commit them. Uses the Chromium that the browser tests install; nothing runs at build time.
import { readFileSync, writeFileSync } from 'node:fs';
import { Buffer } from 'node:buffer';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync, inflateSync, crc32 } from 'node:zlib';
import { chromium } from '@playwright/test';

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../assets/icon');
const svg = (name) =>
  `data:image/svg+xml;base64,${readFileSync(path.join(dir, name)).toString('base64')}`;

// `mark` is how much of the width the mark takes. Android crops an adaptive icon to a shape of the
// phone's choice and promises to keep only the middle circle of 66 of its 108 units.
const PICTURES = [
  { file: 'ios.png', size: 1024, ground: 'background.svg', source: 'mark.svg', mark: 0.64 },
  { file: 'android-background.png', size: 1024, ground: 'background.svg' },
  { file: 'android-foreground.png', size: 1024, source: 'mark.svg', mark: 0.5 },
  { file: 'android-monochrome.png', size: 1024, source: 'mark-mono.svg', mark: 0.5 },
  { file: 'android-notification.png', size: 96, source: 'mark-mono.svg', mark: 0.92 },
  { file: 'splash.png', size: 768, source: 'mark.svg', mark: 0.96 },
];

const browser = await chromium.launch();
try {
  for (const { file, size, ground, source, mark } of PICTURES) {
    const page = await browser.newPage({ viewport: { width: size, height: size } });
    const layers = [
      ground ? `<img src="${svg(ground)}" style="inset:0;width:100%;height:100%">` : '',
      source
        ? `<img src="${svg(source)}" style="inset:${((1 - mark) / 2) * 100}%;width:${mark * 100}%;height:${mark * 100}%">`
        : '',
    ];
    await page.setContent(
      `<style>html,body{margin:0;background:transparent}img{position:absolute}</style>${layers.join('')}`,
      { waitUntil: 'load' },
    );
    const png = await page.screenshot({ omitBackground: !ground });
    // The App Store refuses an icon with an alpha channel, even a fully opaque one.
    writeFileSync(path.join(dir, file), ground ? withoutAlpha(png) : png);
    await page.close();
    console.log(`${file}: ${size}x${size}${ground ? ', no transparency' : ''}`);
  }
} finally {
  await browser.close();
}

/** The same 8-bit picture as plain red, green and blue; an opaque picture passes through. */
function withoutAlpha(png) {
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  const colorType = png[25];
  if (png[24] !== 8 || png[28] !== 0) throw new Error('Expected an 8-bit PNG, not interlaced.');
  if (colorType === 2) return png;
  if (colorType !== 6) throw new Error(`Unexpected PNG colour type ${colorType}.`);
  const data = [];
  for (let at = 8; at < png.length;) {
    const length = png.readUInt32BE(at);
    if (png.toString('latin1', at + 4, at + 8) === 'IDAT') {
      data.push(png.subarray(at + 8, at + 8 + length));
    }
    at += length + 12;
  }
  const raw = inflateSync(Buffer.concat(data));
  const stride = width * 4;
  const out = Buffer.alloc(height * (width * 3 + 1));
  let above = Buffer.alloc(stride);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    const row = Buffer.from(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    for (let x = 0; x < stride; x += 1) {
      const a = x >= 4 ? row[x - 4] : 0;
      const b = above[x];
      const c = x >= 4 ? above[x - 4] : 0;
      const p = a + b - c;
      const paeth =
        Math.abs(p - a) <= Math.abs(p - b) && Math.abs(p - a) <= Math.abs(p - c)
          ? a
          : Math.abs(p - b) <= Math.abs(p - c)
            ? b
            : c;
      row[x] = (row[x] + [0, a, b, (a + b) >> 1, paeth][filter]) & 0xff;
    }
    for (let x = 0; x < width; x += 1) {
      if (row[x * 4 + 3] !== 255) throw new Error('The icon has a see-through pixel.');
      row.copy(out, y * (width * 3 + 1) + 1 + x * 3, x * 4, x * 4 + 3);
    }
    above = row;
  }
  const header = Buffer.from(png.subarray(16, 29));
  header[9] = 2;
  return Buffer.concat([
    png.subarray(0, 8),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(out, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function chunk(type, body) {
  const name = Buffer.from(type, 'latin1');
  const out = Buffer.alloc(body.length + 12);
  out.writeUInt32BE(body.length, 0);
  name.copy(out, 4);
  body.copy(out, 8);
  out.writeUInt32BE(crc32(Buffer.concat([name, body])), body.length + 8);
  return out;
}
