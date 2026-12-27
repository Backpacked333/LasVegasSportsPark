/** §4.14: which words a deletion removes, and from whose records. */
import { describe, expect, it } from 'vitest';
import { erasureTerms } from '../privacy/erasure-terms';

const child = { givenName: 'Wren', familyName: 'Castellan', dateOfBirth: '2016-04-02' };
const own = { kind: 'phone' as const, value: '+17025550188' };
const shared = { kind: 'email' as const, value: 'Parent.Castellan@example.test', shared: true };
const finds = (patterns: string[], text: string) =>
  patterns.some((p) => new RegExp(p, 'i').test(text));

describe('the words a deletion looks for (§4.14)', () => {
  it('a phone number is found as people write it', () => {
    const terms = erasureTerms([child], [own]);
    for (const text of ['+17025550188', '(702) 555-0188', 'call 702.555.0188 after 5']) {
      expect(finds(terms.contacts, text)).toBe(true);
    }
    expect(finds(terms.contacts, '7025550189')).toBe(false);
  });

  it('a detail somebody who stays has too is only looked for in rows about the deleted person', () => {
    const terms = erasureTerms([child], [own, shared]);
    const text = 'write to parent.castellan@example.test';
    expect(finds(terms.contacts, text)).toBe(false);
    expect(finds(terms.looseContacts, text)).toBe(true);
    expect(finds([terms.search], text)).toBe(false);
    expect(finds([terms.looseSearch], text)).toBe(true);
    // Everybody's texts still lose the full name and the number only the child had.
    expect(finds([terms.search], 'Castellan, Wren came late')).toBe(true);
    expect(finds([terms.search], 'on 702 555 0188')).toBe(true);
  });

  it('a first name on its own is somebody else too: only in rows about the person', () => {
    const terms = erasureTerms([child], []);
    expect(finds([terms.search], 'Wren was late')).toBe(false);
    expect(finds([terms.looseSearch], 'Wren was late')).toBe(true);
  });

  it('nobody and nothing: no text is found', () => {
    expect(finds([erasureTerms([], []).search], 'anything')).toBe(false);
  });
});
