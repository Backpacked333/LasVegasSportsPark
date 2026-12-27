import { describe, expect, it } from 'vitest';
import { TEST_CONFIG_ENV } from '../../testing';
import { OffsetClock, SystemClock, clockFor } from '../clock';
import { loadConfig } from '../config';

/**
 * The demo clock (development only): `SPORTSPARK_DEMO_TIME_SHIFT_MS` runs the injected clock a
 * fixed offset from real time, so `pnpm demo --at HH:MM` shows the park at a daytime hour. Its
 * production refusal is tested with the other boot guards in config.spec.ts.
 */
describe('demo clock (SPORTSPARK_DEMO_TIME_SHIFT_MS)', () => {
  it('accepts a whole number of milliseconds up to a week either way outside production; unset is real time', () => {
    expect(
      loadConfig({ ...TEST_CONFIG_ENV, SPORTSPARK_DEMO_TIME_SHIFT_MS: '-25200000' })
        .SPORTSPARK_DEMO_TIME_SHIFT_MS,
    ).toBe(-25_200_000);
    expect(loadConfig(TEST_CONFIG_ENV).SPORTSPARK_DEMO_TIME_SHIFT_MS).toBeUndefined();
    expect(() =>
      loadConfig({ ...TEST_CONFIG_ENV, SPORTSPARK_DEMO_TIME_SHIFT_MS: String(8 * 86_400_000) }),
    ).toThrow(/SPORTSPARK_DEMO_TIME_SHIFT_MS/);
    expect(() => loadConfig({ ...TEST_CONFIG_ENV, SPORTSPARK_DEMO_TIME_SHIFT_MS: '1.5' })).toThrow(
      /SPORTSPARK_DEMO_TIME_SHIFT_MS/,
    );
  });

  it('the injected clock is real time without a shift, and real time plus the offset with one', () => {
    expect(clockFor({})).toBeInstanceOf(SystemClock);
    expect(clockFor({ SPORTSPARK_DEMO_TIME_SHIFT_MS: 0 })).toBeInstanceOf(SystemClock);
    const shifted = clockFor({ SPORTSPARK_DEMO_TIME_SHIFT_MS: 7 * 3_600_000 });
    expect(shifted).toBeInstanceOf(OffsetClock);
    expect((shifted as OffsetClock).offsetMs).toBe(7 * 3_600_000);
  });

  it('now() is the real time plus the offset, and keeps moving (an offset, not a frozen clock)', () => {
    let real = Date.parse('2026-12-12T11:31:00.000Z');
    const clock = new OffsetClock(-90 * 60_000, () => real);
    expect(clock.now().toISOString()).toBe('2026-12-12T10:01:00.000Z');
    real += 5 * 60_000;
    expect(clock.now().toISOString()).toBe('2026-12-12T10:06:00.000Z');
    // Without an injected source it follows the system clock.
    const live = new OffsetClock(3_600_000);
    const before = Date.now();
    const at = live.now().getTime();
    expect(at).toBeGreaterThanOrEqual(before + 3_600_000);
    expect(at).toBeLessThanOrEqual(Date.now() + 3_600_000);
  });
});
