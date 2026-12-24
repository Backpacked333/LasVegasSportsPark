import { describe, expect, it } from 'vitest';
import { PRIVATE_PUSH_TEXT, pushWords } from './push-text';

const notice = (body: string, kind: 'staff_broadcast' | 'injury_report' = 'staff_broadcast') =>
  ({ kind, title: 'Saturday', body }) as const;

describe('push words on a locked screen (§4.13, §4.14, SPK-COMMS-007)', () => {
  it('keeps a text that names no child the notice is about', () => {
    expect(pushWords(notice('U10 Comets play at 9:00 AM on Field 2.'), ['Sam', 'Mia'])).toEqual({
      title: 'Saturday',
      body: 'U10 Comets play at 9:00 AM on Field 2.',
    });
    // Part of another word is not a name.
    expect(pushWords(notice('The same field, samples welcome.'), ['Sam']).title).toBe('Saturday');
  });

  it.each([
    ['Sam', "Bring Sam's shin guards."],
    ['Sam', 'SAM, please bring water'],
    ['Mary Ann', 'mary scored twice'],
    ['José', 'Pick up Jose\u0301 at the gate.'],
    ['Zoë', 'Zoë: practice moved'],
  ])('replaces a text that names %s', (name, body) => {
    expect(pushWords(notice(body), ['Mia', name])).toEqual(PRIVATE_PUSH_TEXT);
  });

  it('never tells of an injury', () => {
    expect(pushWords(notice('A coach recorded an injury.', 'injury_report'), [])).toEqual(
      PRIVATE_PUSH_TEXT,
    );
  });
});
