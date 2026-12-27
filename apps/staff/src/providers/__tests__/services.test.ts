/**
 * Management walkthrough issue 5: the dashboard's "now" follows the API's clock (its `Date`
 * header, the injected clock) when the device is more than two minutes away, as under the demo
 * clock, so a stored instant is never compared with a clock the API does not keep.
 */
import { describe, expect, it } from 'vitest';
import { apiFollowingClock } from '../services';

const answer = (date: string | null) => ({
  headers: new Headers(date === null ? {} : { Date: date }),
});

describe('apiFollowingClock (walkthrough issue 5)', () => {
  it('§4.15: follows the API when its clock is hours away, keeps the device clock within two minutes', () => {
    let real = Date.parse('2026-12-13T12:05:00.000Z');
    const clock = apiFollowingClock(() => real);
    expect(clock.now().toISOString()).toBe('2026-12-13T12:05:00.000Z');
    // The demo API runs six hours and twenty minutes ahead.
    clock.observe(answer('Sun, 13 Dec 2026 18:25:00 GMT'));
    expect(clock.now().toISOString()).toBe('2026-12-13T18:25:00.000Z');
    real += 60_000;
    expect(clock.now().toISOString()).toBe('2026-12-13T18:26:00.000Z');
    // An answer without a readable Date changes nothing.
    clock.observe(answer(null));
    clock.observe(answer('not a date'));
    expect(clock.now().toISOString()).toBe('2026-12-13T18:26:00.000Z');
    // Within two minutes (the header's second, the trip) the device clock is kept.
    clock.observe(answer('Sun, 13 Dec 2026 12:06:40 GMT'));
    expect(clock.now().toISOString()).toBe('2026-12-13T12:06:00.000Z');
  });
});
