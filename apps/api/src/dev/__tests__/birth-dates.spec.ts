import { describe, expect, it } from 'vitest';
import { ageOn } from '../../modules/enrollment/eligibility/registration-eligibility';
import { birthDateFor } from '../demo/birth-dates';

/**
 * Tour issue 3-7 (SPK-REG-002): a seeded child is the age the dataset names, today and on the
 * reference date of an activity that started or starts within months, so Home ("Leo is 5") and
 * the registration sheet ("Age 5 · can join") agree. Born on December 1, Leo was 6 in December
 * and 5 on a November start date.
 */
describe('seeded dates of birth (tour issue 3-7)', () => {
  it('SPK-REG-002: Leo is 5 today and on any reference date within six months, in every month of the year', () => {
    for (const today of ['2026-12-12', '2026-01-03', '2026-06-30', '2026-07-01']) {
      const birth = birthDateFor(today, 5);
      const [y, m, d] = today.split('-').map(Number) as [number, number, number];
      const around = (months: number) =>
        new Date(Date.UTC(y, m - 1 + months, d)).toISOString().slice(0, 10);
      expect(ageOn(birth, today)).toBe(5);
      for (const months of [-5, -1, 1, 5]) expect(ageOn(birth, around(months))).toBe(5);
    }
    expect(birthDateFor('2026-12-12', 5)).toBe('2021-06-15');
  });

  it('SPK-REG-002: a child has the age asked for today and 60 days later, on every kind of day', () => {
    const days = [
      ...Array.from({ length: 12 }, (_, m) => `2026-${String(m + 1).padStart(2, '0')}-15`),
      '2026-12-01',
      '2026-12-31',
      '2026-01-01',
      '2028-02-29',
    ];
    for (const today of days) {
      const later = new Date(Date.parse(today) + 60 * 86_400_000).toISOString().slice(0, 10);
      for (const age of [5, 8, 17]) {
        const birth = birthDateFor(today, age);
        expect(ageOn(birth, today), `${birth} on ${today}`).toBe(age);
        expect(ageOn(birth, later), `${birth} on ${later}`).toBe(age);
      }
    }
  });
});
