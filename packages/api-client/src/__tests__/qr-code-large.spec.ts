/**
 * Symbols of versions 7 to 10, the sizes the key of an authenticator app needs (§4.14). Each is
 * compared module for module with the symbol an independent encoder made of the same text and mask
 * (`qr-code-large.fixtures.ts`). The smaller versions are checked, and decoded back, by the
 * customer app's `qr-code.test.ts`.
 */
import { describe, expect, it } from 'vitest';
import { QR_MAX_BYTES, qrMatrix, versionBits, versionFor } from '../qr-code';
import { LARGE_SYMBOLS } from './qr-code-large.fixtures';

describe('QR symbols of versions 7 to 10 (§4.14)', () => {
  it.each(LARGE_SYMBOLS.map((symbol) => [versionFor(symbol.text.length), symbol] as const))(
    'version %i is drawn as an independent encoder draws it',
    (version, { text, mask, rows }) => {
      expect(rows).toHaveLength(17 + 4 * version);
      const drawn = qrMatrix(text, { mask }).map((row) =>
        BigInt(`0b${row.map((dark) => (dark ? '1' : '0')).join('')}`).toString(16),
      );
      expect(drawn).toEqual(rows);
    },
  );

  it('covers versions 7 to 10, with the version information of the standard', () => {
    expect(LARGE_SYMBOLS.map((s) => versionFor(s.text.length))).toEqual([7, 8, 9, 10]);
    // ISO/IEC 18004 annex D: version 7 is 000111 110010010100.
    expect(versionBits(7)).toBe(0b000111110010010100);
  });

  it('refuses a text that fits no symbol, and draws the longest one that does', () => {
    expect(qrMatrix('x'.repeat(QR_MAX_BYTES))).toHaveLength(57);
    expect(() => qrMatrix('x'.repeat(QR_MAX_BYTES + 1))).toThrow(RangeError);
  });
});
