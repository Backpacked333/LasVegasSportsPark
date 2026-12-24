/**
 * The pass symbol's encoder (SPK-ENTRY-010 **Proposed**, amendment PA-22; SPK-ENTRY-002):
 *
 * - known vectors: the Reed-Solomon codewords and format bits of the standard's worked examples,
 *   and whole symbols made by an independent encoder (`qr-code.fixtures.ts`);
 * - the round trip: a decoder written here from the standard (it shares no code with the encoder:
 *   its own format table search, unmasking, codeword reading, de-interleaving and Reed-Solomon
 *   syndrome check) reads every symbol back to exactly the reference, and to nothing more.
 */
import {
  errorCorrection,
  formatBits,
  QR_MAX_BYTES,
  qrMatrix,
  qrPath,
  utf8Bytes,
  versionFor,
  type QrMatrix,
} from '../qr-code';
import { SYMBOL_FIXTURES } from './qr-code.fixtures';

const rowsOf = (matrix: QrMatrix) =>
  matrix.map((row) => row.map((dark) => (dark ? '1' : '0')).join(''));

function fixtureRows(rows: readonly string[]): string[] {
  return rows.map((hex) => BigInt(`0x${hex}`).toString(2).padStart(rows.length, '0'));
}

// ---- A decoder, from ISO/IEC 18004, for byte-mode symbols of versions 1 to 10 -----------------

/** Level M block layout per version: [error correction codewords per block, data per block…]. */
const LAYOUT: Record<number, [number, number[]]> = {
  1: [10, [16]],
  2: [16, [28]],
  3: [26, [44]],
  4: [18, [32, 32]],
  5: [24, [43, 43]],
  6: [16, [27, 27, 27, 27]],
  7: [18, [31, 31, 31, 31]],
  8: [22, [38, 38, 39, 39]],
  9: [22, [36, 36, 36, 37, 37]],
  10: [26, [43, 43, 43, 43, 44]],
};

/** Alignment pattern coordinates (annex E), version 7 and above; one pattern below that. */
const ALIGNMENT: Record<number, number[]> = {
  7: [6, 22, 38],
  8: [6, 24, 42],
  9: [6, 26, 46],
  10: [6, 28, 50],
};
/** The 18 version bits of annex D. */
const VERSION_WORDS: Record<number, number> = { 7: 0x07c94, 8: 0x085bc, 9: 0x09a99, 10: 0x0a4d3 };

function gfTables() {
  const exp: number[] = [];
  const log: number[] = new Array<number>(256).fill(0);
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    exp.push(x);
    log[x] = i;
    x *= 2;
    if (x > 255) x ^= 285;
  }
  return { exp, log };
}

/** Evaluates the received block as a polynomial at a^power: zero for every power when intact. */
function syndrome(block: readonly number[], power: number): number {
  const { exp, log } = gfTables();
  let value = 0;
  for (const byte of block) {
    const shifted = value === 0 ? 0 : (exp[((log[value] as number) + power) % 255] as number);
    value = shifted ^ byte;
  }
  return value;
}

const MASK_TESTS: ((i: number, j: number) => boolean)[] = [
  (i, j) => (i + j) % 2 === 0,
  (i) => i % 2 === 0,
  (_, j) => j % 3 === 0,
  (i, j) => (i + j) % 3 === 0,
  (i, j) => (Math.floor(i / 2) + Math.floor(j / 3)) % 2 === 0,
  (i, j) => ((i * j) % 2) + ((i * j) % 3) === 0,
  (i, j) => (((i * j) % 2) + ((i * j) % 3)) % 2 === 0,
  (i, j) => (((i + j) % 2) + ((i * j) % 3)) % 2 === 0,
];

/** The 32 valid format words (level bits, mask bits, BCH remainder; masked with 0x5412). */
function formatWords(): Map<number, { level: number; mask: number }> {
  const words = new Map<number, { level: number; mask: number }>();
  for (let data = 0; data < 32; data += 1) {
    let remainder = data << 10;
    for (let bit = 14; bit >= 10; bit -= 1) {
      if (remainder & (1 << bit)) remainder ^= 0x537 << (bit - 10);
    }
    words.set(((data << 10) | remainder) ^ 0x5412, { level: data >> 3, mask: data & 7 });
  }
  return words;
}

function decode(matrix: QrMatrix): {
  text: string;
  version: number;
  mask: number;
  level: number;
  bytes: number[];
} {
  const size = matrix.length;
  expect(matrix.every((row) => row.length === size)).toBe(true);
  const version = (size - 17) / 4;
  const at = (row: number, column: number) => (matrix[row] as boolean[])[column] === true;

  // Format information, both copies, most significant bit first.
  const first: boolean[] = [];
  for (const column of [0, 1, 2, 3, 4, 5, 7, 8]) first.push(at(8, column));
  for (const row of [7, 5, 4, 3, 2, 1, 0]) first.push(at(row, 8));
  const second: boolean[] = [];
  for (let k = 0; k < 7; k += 1) second.push(at(size - 1 - k, 8));
  for (let k = 0; k < 8; k += 1) second.push(at(8, size - 8 + k));
  const word = (bits: boolean[]) => bits.reduce((value, bit) => (value << 1) | (bit ? 1 : 0), 0);
  expect(word(second)).toBe(word(first));
  const format = formatWords().get(word(first));
  if (!format) throw new Error('The format information is not a valid word');
  // The module that is always dark.
  expect(at(size - 8, 8)).toBe(true);

  const centres = ALIGNMENT[version] ?? (version >= 2 ? [6, size - 7] : []);
  const last = size - 7;
  const alignments = centres
    .flatMap((r) => centres.map((c) => [r, c] as const))
    .filter(([r, c]) => !(r === 6 && (c === 6 || c === last)) && !(r === last && c === 6));

  // Function patterns: where data never goes.
  const isFunction = (row: number, column: number) => {
    if (row === 6 || column === 6) return true;
    if (row <= 8 && column <= 8) return true;
    if (row <= 8 && column >= size - 8) return true;
    if (row >= size - 8 && column <= 8) return true;
    if (version >= 7) {
      if (row < 6 && column >= size - 11) return true;
      if (column < 6 && row >= size - 11) return true;
    }
    return alignments.some(([r, c]) => Math.abs(row - r) <= 2 && Math.abs(column - c) <= 2);
  };

  // Finder patterns, timing and alignment are drawn as the standard says.
  for (const [top, left] of [
    [0, 0],
    [0, size - 7],
    [size - 7, 0],
  ] as const) {
    for (let r = 0; r < 7; r += 1) {
      for (let c = 0; c < 7; c += 1) {
        const ring = Math.max(Math.abs(r - 3), Math.abs(c - 3));
        expect(at(top + r, left + c)).toBe(ring !== 2);
      }
    }
  }
  for (let i = 8; i < size - 8; i += 1) {
    expect(at(6, i)).toBe(i % 2 === 0);
    expect(at(i, 6)).toBe(i % 2 === 0);
  }
  for (const [row, column] of alignments) {
    for (let r = -2; r <= 2; r += 1) {
      for (let c = -2; c <= 2; c += 1) {
        expect(at(row + r, column + c)).toBe(Math.max(Math.abs(r), Math.abs(c)) !== 1);
      }
    }
  }
  // Version information, both copies, from version 7.
  if (version >= 7) {
    for (let bit = 0; bit < 18; bit += 1) {
      const dark = (((VERSION_WORDS[version] as number) >> bit) & 1) === 1;
      expect(at(Math.floor(bit / 3), size - 11 + (bit % 3))).toBe(dark);
      expect(at(size - 11 + (bit % 3), Math.floor(bit / 3))).toBe(dark);
    }
  }

  // Codewords, unmasked, in placement order.
  const bits: number[] = [];
  let upward = true;
  for (let right = size - 1; right > 0; right -= 2) {
    if (right === 6) right -= 1;
    for (let step = 0; step < size; step += 1) {
      const row = upward ? size - 1 - step : step;
      for (const column of [right, right - 1]) {
        if (isFunction(row, column)) continue;
        const masked = (MASK_TESTS[format.mask] as (i: number, j: number) => boolean)(row, column);
        bits.push(at(row, column) !== masked ? 1 : 0);
      }
    }
    upward = !upward;
  }
  const [ecPerBlock, dataSizes] = LAYOUT[version] as [number, number[]];
  const total = dataSizes.reduce((a, b) => a + b, 0) + ecPerBlock * dataSizes.length;
  const codewords: number[] = [];
  for (let i = 0; i < total; i += 1) {
    codewords.push(bits.slice(i * 8, i * 8 + 8).reduce((value, bit) => (value << 1) | bit, 0));
  }
  // Whatever is left over is the remainder bits: light before masking.
  expect(bits.slice(total * 8).every((bit) => bit === 0)).toBe(true);

  // De-interleave, then check every block against its error correction codewords.
  const blocks: number[][] = dataSizes.map(() => []);
  let index = 0;
  for (let i = 0; i < Math.max(...dataSizes); i += 1) {
    dataSizes.forEach((blockSize, b) => {
      if (i < blockSize) (blocks[b] as number[]).push(codewords[index++] as number);
    });
  }
  const corrections: number[][] = dataSizes.map(() => []);
  for (let i = 0; i < ecPerBlock; i += 1) {
    dataSizes.forEach((_, b) => (corrections[b] as number[]).push(codewords[index++] as number));
  }
  blocks.forEach((block, b) => {
    const received = [...block, ...(corrections[b] as number[])];
    for (let power = 0; power < ecPerBlock; power += 1) {
      expect(syndrome(received, power)).toBe(0);
    }
  });

  // The segment: byte mode, a length, the bytes, then only a terminator and padding.
  const stream = blocks.flat().flatMap((byte) => {
    const out: number[] = [];
    for (let k = 7; k >= 0; k -= 1) out.push((byte >> k) & 1);
    return out;
  });
  const take = (offset: number, length: number) =>
    stream.slice(offset, offset + length).reduce((value, bit) => (value << 1) | bit, 0);
  expect(take(0, 4)).toBe(0b0100);
  const countBits = version < 10 ? 8 : 16;
  const length = take(4, countBits);
  const bytes: number[] = [];
  for (let i = 0; i < length; i += 1) bytes.push(take(4 + countBits + i * 8, 8));
  // Nothing else is carried: after the bytes come the terminator (when there is room) and the two
  // padding codewords in turn.
  const after = 4 + countBits + length * 8;
  const terminator = Math.min(4, stream.length - after);
  expect(take(after, terminator)).toBe(0);
  const padding = blocks.flat().slice(Math.ceil((after + terminator) / 8));
  padding.forEach((byte, i) => expect(byte).toBe(i % 2 === 0 ? 0xec : 0x11));

  return {
    text: Buffer.from(bytes).toString('utf8'),
    version,
    mask: format.mask,
    level: format.level,
    bytes,
  };
}

/** A reference shaped like the API's: the prefix and 43 URL-safe characters (256 bits). */
function referenceLike(seed: number): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  let state = seed;
  let out = 'spp_';
  for (let i = 0; i < 43; i += 1) {
    state = (state * 1103515245 + 12345) % 2147483648;
    out += alphabet.charAt(state % alphabet.length);
  }
  return out;
}

describe('SPK-ENTRY-010 (Proposed): the pass symbol encoder', () => {
  it('known vector: the Reed-Solomon codewords of the standard tutorial example (version 1-M)', () => {
    const data = [32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17];
    expect(errorCorrection(data, 10)).toEqual([196, 35, 39, 119, 235, 215, 231, 226, 93, 23]);
  });

  it('known vector: the format information words for level M (ISO/IEC 18004 Annex C)', () => {
    expect([0, 1, 2, 3, 4, 5, 6, 7].map((mask) => formatBits(mask).toString(2))).toEqual([
      '101010000010010',
      '101000100100101',
      '101111001111100',
      '101101101001011',
      '100010111111001',
      '100000011001110',
      '100111110010111',
      '100101010100000',
    ]);
  });

  it('known vectors: whole symbols equal the ones an independent encoder made, module for module', () => {
    expect(SYMBOL_FIXTURES.map((f) => f.version)).toEqual([1, 1, 2, 4, 4, 5, 6, 1]);
    for (const fixture of SYMBOL_FIXTURES) {
      const mine = rowsOf(qrMatrix(fixture.text, { mask: fixture.mask }));
      expect(mine).toEqual(fixtureRows(fixture.rows));
    }
  });

  it('the decoder here reads the independent symbols, so it is a fair judge of ours', () => {
    for (const fixture of SYMBOL_FIXTURES) {
      const matrix = fixtureRows(fixture.rows).map((row) => [...row].map((bit) => bit === '1'));
      const read = decode(matrix);
      expect(read.text).toBe(fixture.text);
      expect(read.mask).toBe(fixture.mask);
      expect(read.level).toBe(0); // level M
    }
  });

  it('SPK-ENTRY-002: the symbol of a pass reference decodes to exactly the reference, and nothing more', () => {
    for (let seed = 1; seed <= 40; seed += 1) {
      const reference = referenceLike(seed);
      const read = decode(qrMatrix(reference));
      expect(read.text).toBe(reference);
      expect(read.bytes).toHaveLength(reference.length);
      expect(read.version).toBe(4); // 33 modules a side for a 47-character reference
      expect(read.level).toBe(0);
    }
  });

  it('every mask and every length from 1 byte to the most that fits reads back the same', () => {
    for (let length = 1; length <= QR_MAX_BYTES; length += length < 106 ? 7 : 27) {
      const text = referenceLike(length).repeat(5).slice(0, length);
      for (let mask = 0; mask < 8; mask += 1) {
        expect(decode(qrMatrix(text, { mask })).text).toBe(text);
      }
      expect(decode(qrMatrix(text)).text).toBe(text);
    }
    const full = 'x'.repeat(QR_MAX_BYTES);
    expect(decode(qrMatrix(full)).text).toBe(full);
    expect(decode(qrMatrix('é✓ Maya')).text).toBe('é✓ Maya');
  });

  it('picks the smallest version that fits and refuses what does not fit', () => {
    expect([1, 14, 15, 26, 27, 42, 43, 62, 63, 84, 85, 106].map(versionFor)).toEqual([
      1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6,
    ]);
    expect([107, 122, 123, 152, 153, 180, 181, 213].map(versionFor)).toEqual([
      7, 7, 8, 8, 9, 9, 10, 10,
    ]);
    expect(qrMatrix('A')).toHaveLength(21);
    expect(qrMatrix(referenceLike(1))).toHaveLength(33);
    expect(() => qrMatrix('x'.repeat(QR_MAX_BYTES + 1))).toThrow(RangeError);
    expect(utf8Bytes('é✓')).toEqual([0xc3, 0xa9, 0xe2, 0x9c, 0x93]);
  });

  it('is deterministic: the same reference always gives the same symbol', () => {
    const reference = referenceLike(7);
    expect(rowsOf(qrMatrix(reference))).toEqual(rowsOf(qrMatrix(reference)));
    expect(rowsOf(qrMatrix(reference))).not.toEqual(rowsOf(qrMatrix(referenceLike(8))));
  });

  it('the drawing covers exactly the dark modules, inside a quiet zone of four', () => {
    const matrix = qrMatrix(referenceLike(3));
    const path = qrPath(matrix, 4);
    const dark = matrix.flat().filter(Boolean).length;
    let drawn = 0;
    for (const [, x, y, width] of path.matchAll(/M(\d+) (\d+)h(\d+)v1h-\d+z/g)) {
      drawn += Number(width);
      expect(Number(x)).toBeGreaterThanOrEqual(4);
      expect(Number(x) + Number(width)).toBeLessThanOrEqual(matrix.length + 4);
      expect(Number(y)).toBeGreaterThanOrEqual(4);
      expect(Number(y)).toBeLessThan(matrix.length + 4);
    }
    expect(drawn).toBe(dark);
  });
});
