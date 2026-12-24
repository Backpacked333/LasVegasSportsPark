/**
 * A QR Code symbol made on the device with no network and no library, for both apps: the pass
 * reference in the customer app (SPK-ENTRY-010 **Proposed**, amendment PA-22, capability
 * `pass_symbol`, DEC-127; SPK-ENTRY-002), and the claim code the front desk hands over on the staff
 * site (SPK-IAM-002), so a customer scans it instead of typing it. The staff site also draws the key
 * of an authenticator app with it (§4.14 multifactor authentication for privileged staff).
 *
 * What it encodes is exactly the text it is given and nothing else: byte mode, error correction
 * level M, versions 1 to 10 (21 to 57 modules a side, up to 213 bytes), the mask chosen by the
 * standard's penalty rules. A longer text is refused rather than drawn wrongly.
 *
 * Follows ISO/IEC 18004: data codewords, Reed-Solomon error correction over GF(256) (polynomial
 * 0x11D), block interleaving, function patterns, zigzag placement, masking and format information
 * (BCH 15,5 with mask 0x5412) and, from version 7, version information (BCH 18,6). The app's
 * `qr-code.test.ts` checks versions 1 to 6 against symbols made independently and decodes them back
 * to the text; `qr-code-large.spec.ts` compares versions 7 to 10 with symbols made independently.
 */

/** A square of modules: `true` is dark. `modules[row][column]`. */
export type QrMatrix = readonly (readonly boolean[])[];

interface VersionSpec {
  /** Error correction codewords per block (level M). */
  ecPerBlock: number;
  /** Data codewords of each block, in order (level M). */
  blocks: readonly number[];
  /** Row and column coordinates of the alignment patterns' centres; none for version 1. */
  alignment: readonly number[];
}

/** ISO/IEC 18004 table 9 and annex E, level M, versions 1 to 10. */
const VERSIONS: readonly VersionSpec[] = [
  { ecPerBlock: 10, blocks: [16], alignment: [] },
  { ecPerBlock: 16, blocks: [28], alignment: [6, 18] },
  { ecPerBlock: 26, blocks: [44], alignment: [6, 22] },
  { ecPerBlock: 18, blocks: [32, 32], alignment: [6, 26] },
  { ecPerBlock: 24, blocks: [43, 43], alignment: [6, 30] },
  { ecPerBlock: 16, blocks: [27, 27, 27, 27], alignment: [6, 34] },
  { ecPerBlock: 18, blocks: [31, 31, 31, 31], alignment: [6, 22, 38] },
  { ecPerBlock: 22, blocks: [38, 38, 39, 39], alignment: [6, 24, 42] },
  { ecPerBlock: 22, blocks: [36, 36, 36, 37, 37], alignment: [6, 26, 46] },
  { ecPerBlock: 26, blocks: [43, 43, 43, 43, 44], alignment: [6, 28, 50] },
];

/** The most bytes a symbol built here can carry (version 10, level M, byte mode). */
export const QR_MAX_BYTES = 213;
/** From this version on the length of the text takes two bytes, below it one. */
const LONG_COUNT_VERSION = 10;

const sum = (values: readonly number[]) => values.reduce((a, b) => a + b, 0);

/** UTF-8 bytes of a string (the pass reference is ASCII; other text is still encoded correctly). */
export function utf8Bytes(text: string): number[] {
  const bytes: number[] = [];
  for (const character of text) {
    const code = character.codePointAt(0) as number;
    if (code < 0x80) bytes.push(code);
    else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    else if (code < 0x10000) {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  return bytes;
}

// --- GF(256) arithmetic (primitive polynomial x^8 + x^4 + x^3 + x^2 + 1) ---------------------
const EXP: number[] = new Array<number>(512);
const LOG: number[] = new Array<number>(256).fill(0);
{
  let value = 1;
  for (let i = 0; i < 255; i += 1) {
    EXP[i] = value;
    LOG[value] = i;
    value <<= 1;
    if (value & 0x100) value ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) EXP[i] = EXP[i - 255] as number;
}

function multiply(a: number, b: number): number {
  return a === 0 || b === 0 ? 0 : (EXP[(LOG[a] as number) + (LOG[b] as number)] as number);
}

/** The Reed-Solomon error correction codewords of `data` (`count` of them). */
export function errorCorrection(data: readonly number[], count: number): number[] {
  // Generator polynomial (x - a^0)(x - a^1)…(x - a^(count-1)), highest power first.
  let generator = [1];
  for (let i = 0; i < count; i += 1) {
    const next = new Array<number>(generator.length + 1).fill(0);
    generator.forEach((coefficient, index) => {
      next[index] = (next[index] as number) ^ coefficient;
      next[index + 1] = (next[index + 1] as number) ^ multiply(coefficient, EXP[i] as number);
    });
    generator = next;
  }
  const remainder = new Array<number>(count).fill(0);
  for (const byte of data) {
    const factor = byte ^ (remainder.shift() as number);
    remainder.push(0);
    for (let i = 0; i < count; i += 1) {
      remainder[i] = (remainder[i] as number) ^ multiply(generator[i + 1] as number, factor);
    }
  }
  return remainder;
}

/** The smallest version (1 to 10) that holds `byteCount` bytes at level M. */
export function versionFor(byteCount: number): number {
  // Four bits of mode, the length, the bytes: a byte and a half or two and a half beside the text.
  const index = VERSIONS.findIndex(
    (v, i) => byteCount + (i + 1 < LONG_COUNT_VERSION ? 2 : 3) <= sum(v.blocks),
  );
  if (index < 0) throw new RangeError('The text is too long for this symbol.');
  return index + 1;
}

/** The data codewords: mode, length, the bytes, terminator and padding. */
function dataCodewords(bytes: readonly number[], capacity: number, countBits: number): number[] {
  const bits: number[] = [];
  const push = (value: number, length: number) => {
    for (let i = length - 1; i >= 0; i -= 1) bits.push((value >> i) & 1);
  };
  push(0b0100, 4); // byte mode
  push(bytes.length, countBits); // character count
  for (const byte of bytes) push(byte, 8);
  push(0, Math.min(4, capacity * 8 - bits.length)); // terminator
  while (bits.length % 8 !== 0) bits.push(0);
  const codewords: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    codewords.push(bits.slice(i, i + 8).reduce((value, bit) => (value << 1) | bit, 0));
  }
  for (let pad = 0xec; codewords.length < capacity; pad ^= 0xec ^ 0x11) codewords.push(pad);
  return codewords;
}

/** Data and error correction codewords, interleaved block by block. */
function finalCodewords(bytes: readonly number[], spec: VersionSpec, countBits: number): number[] {
  const data = dataCodewords(bytes, sum(spec.blocks), countBits);
  const blocks: number[][] = [];
  let offset = 0;
  for (const size of spec.blocks) {
    blocks.push(data.slice(offset, offset + size));
    offset += size;
  }
  const corrections = blocks.map((block) => errorCorrection(block, spec.ecPerBlock));
  const out: number[] = [];
  const longest = Math.max(...spec.blocks);
  for (let i = 0; i < longest; i += 1) {
    for (const block of blocks) if (i < block.length) out.push(block[i] as number);
  }
  for (let i = 0; i < spec.ecPerBlock; i += 1) {
    for (const correction of corrections) out.push(correction[i] as number);
  }
  return out;
}

const MASKS: readonly ((row: number, column: number) => boolean)[] = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

/** The 15 format bits for level M and a mask (most significant first). */
export function formatBits(mask: number): number {
  const data = (0b00 << 3) | mask; // level M is 00
  let remainder = data << 10;
  for (let i = 14; i >= 10; i -= 1) {
    if ((remainder >> i) & 1) remainder ^= 0b10100110111 << (i - 10);
  }
  return ((data << 10) | remainder) ^ 0b101010000010010;
}

/** The 18 version bits a symbol of version 7 or more carries twice (most significant first). */
export function versionBits(version: number): number {
  let remainder = version << 12;
  for (let i = 17; i >= 12; i -= 1) {
    if ((remainder >> i) & 1) remainder ^= 0b1111100100101 << (i - 12);
  }
  return (version << 12) | remainder;
}

const FINDER_LIKE: readonly boolean[] = [true, false, true, true, true, false, true];

/** The standard's four penalty rules: the lower, the easier the symbol is to read. */
function penalty(modules: boolean[][]): number {
  const size = modules.length;
  let score = 0;
  const line = (get: (i: number) => boolean) => {
    // Rule 1: runs of five or more of one colour.
    let run = 1;
    for (let i = 1; i <= size; i += 1) {
      if (i < size && get(i) === get(i - 1)) run += 1;
      else {
        if (run >= 5) score += run - 2;
        run = 1;
      }
    }
    // Rule 3: the finder-like 1:1:3:1:1 pattern with a light area four modules wide before or
    // after it. Beyond the edge is the quiet zone, which is light.
    const light = (from: number, to: number) => {
      for (let i = Math.max(from, 0); i < Math.min(to, size); i += 1) if (get(i)) return false;
      return true;
    };
    for (let i = 0; i + 7 <= size;) {
      const found = FINDER_LIKE.every((dark, k) => get(i + k) === dark);
      if (found && (light(i - 4, i) || light(i + 7, i + 11))) {
        score += 40;
        i += 7;
      } else {
        i += found ? 4 : 1;
      }
    }
  };
  for (let i = 0; i < size; i += 1) {
    const row = modules[i] as boolean[];
    line((k) => row[k] as boolean);
    line((k) => (modules[k] as boolean[])[i] as boolean);
  }
  // Rule 2: 2×2 blocks of one colour.
  let dark = 0;
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      const value = (modules[r] as boolean[])[c] as boolean;
      if (value) dark += 1;
      if (
        r + 1 < size &&
        c + 1 < size &&
        value === (modules[r] as boolean[])[c + 1] &&
        value === (modules[r + 1] as boolean[])[c] &&
        value === (modules[r + 1] as boolean[])[c + 1]
      ) {
        score += 3;
      }
    }
  }
  // Rule 4: how far the share of dark modules is from half.
  score += Math.floor(Math.abs((dark * 100) / (size * size) - 50) / 5) * 10;
  return score;
}

/**
 * The symbol for `text`, without its quiet zone (draw four light modules around it). Throws a
 * RangeError when the text does not fit (more than `QR_MAX_BYTES` bytes). The mask is the one
 * with the lowest penalty unless `options.mask` names one.
 */
export function qrMatrix(text: string, options: { mask?: number } = {}): QrMatrix {
  const bytes = utf8Bytes(text);
  const version = versionFor(bytes.length);
  const spec = VERSIONS[version - 1] as VersionSpec;
  const size = 17 + 4 * version;
  const modules: boolean[][] = Array.from({ length: size }, () =>
    new Array<boolean>(size).fill(false),
  );
  const reserved: boolean[][] = Array.from({ length: size }, () =>
    new Array<boolean>(size).fill(false),
  );
  const set = (row: number, column: number, dark: boolean) => {
    if (row < 0 || column < 0 || row >= size || column >= size) return;
    (modules[row] as boolean[])[column] = dark;
    (reserved[row] as boolean[])[column] = true;
  };

  // Finder patterns with their separators.
  for (const [top, left] of [
    [0, 0],
    [0, size - 7],
    [size - 7, 0],
  ] as const) {
    for (let r = -1; r <= 7; r += 1) {
      for (let c = -1; c <= 7; c += 1) {
        const ring = Math.max(Math.abs(r - 3), Math.abs(c - 3));
        set(top + r, left + c, ring !== 2 && ring <= 3);
      }
    }
  }
  // Timing patterns.
  for (let i = 8; i < size - 8; i += 1) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }
  // The alignment patterns: at every crossing of their coordinates that no finder pattern covers.
  for (const row of spec.alignment) {
    for (const column of spec.alignment) {
      const finders = [row, column].filter((at) => at === 6).length;
      if (finders === 2 || (finders === 1 && (row === size - 7 || column === size - 7))) continue;
      for (let r = -2; r <= 2; r += 1) {
        for (let c = -2; c <= 2; c += 1) {
          set(row + r, column + c, Math.max(Math.abs(r), Math.abs(c)) !== 1);
        }
      }
    }
  }
  // Version information, from version 7: left of the top-right finder and above the bottom-left.
  if (version >= 7) {
    const bits = versionBits(version);
    for (let i = 0; i < 18; i += 1) {
      const dark = ((bits >> i) & 1) === 1;
      const along = Math.floor(i / 3);
      const across = size - 11 + (i % 3);
      set(along, across, dark);
      set(across, along, dark);
    }
  }
  // The format information areas (filled once the mask is chosen) and the dark module.
  for (let i = 0; i < 9; i += 1) {
    if (i !== 6) {
      set(8, i, false);
      set(i, 8, false);
    }
  }
  for (let i = 0; i < 8; i += 1) {
    set(8, size - 1 - i, false);
    set(size - 1 - i, 8, false);
  }
  set(size - 8, 8, true);

  // Data: two columns at a time from the right, upwards then downwards, skipping column 6.
  const codewords = finalCodewords(bytes, spec, version < LONG_COUNT_VERSION ? 8 : 16);
  const data: [number, number][] = [];
  let bit = 0;
  let upward = true;
  for (let right = size - 1; right > 0; right -= 2) {
    if (right === 6) right -= 1;
    for (let step = 0; step < size; step += 1) {
      const row = upward ? size - 1 - step : step;
      for (const column of [right, right - 1]) {
        if ((reserved[row] as boolean[])[column]) continue;
        const byte = codewords[bit >> 3];
        // Past the last codeword come the remainder bits: light.
        const dark = byte !== undefined && ((byte >> (7 - (bit & 7))) & 1) === 1;
        (modules[row] as boolean[])[column] = dark;
        data.push([row, column]);
        bit += 1;
      }
    }
    upward = !upward;
  }

  const withMask = (mask: number): boolean[][] => {
    const out = modules.map((row) => [...row]);
    const test = MASKS[mask] as (row: number, column: number) => boolean;
    for (const [row, column] of data) {
      if (test(row, column)) (out[row] as boolean[])[column] = !(out[row] as boolean[])[column];
    }
    const bits = formatBits(mask);
    for (let i = 0; i < 15; i += 1) {
      const dark = ((bits >> (14 - i)) & 1) === 1;
      // Around the top-left finder: along row 8 then up column 8.
      if (i < 8) (out[8] as boolean[])[i < 6 ? i : i + 1] = dark;
      else (out[i < 9 ? 7 : 14 - i] as boolean[])[8] = dark;
      // The second copy: up column 8 from the bottom, then along row 8 to the right edge.
      if (i < 7) (out[size - 1 - i] as boolean[])[8] = dark;
      else (out[8] as boolean[])[size - 15 + i] = dark;
    }
    return out;
  };

  // A given mask (0 to 7) is used as is: every mask reads back the same text.
  if (options.mask !== undefined) return withMask(options.mask & 7);
  let best: boolean[][] | null = null;
  let bestScore = Infinity;
  for (let mask = 0; mask < MASKS.length; mask += 1) {
    const candidate = withMask(mask);
    const score = penalty(candidate);
    if (score < bestScore) {
      best = candidate;
      bestScore = score;
    }
  }
  return best as boolean[][];
}

/**
 * One SVG path drawing the dark modules of a symbol with a quiet zone of `quiet` modules, in a
 * square of `matrix.length + 2 * quiet` units (rows of dark modules merged into rectangles).
 */
export function qrPath(matrix: QrMatrix, quiet = 4): string {
  let path = '';
  matrix.forEach((row, r) => {
    let start = -1;
    for (let c = 0; c <= row.length; c += 1) {
      const dark = c < row.length && row[c] === true;
      if (dark && start < 0) start = c;
      if (!dark && start >= 0) {
        path += `M${start + quiet} ${r + quiet}h${c - start}v1h${start - c}z`;
        start = -1;
      }
    }
  });
  return path;
}
