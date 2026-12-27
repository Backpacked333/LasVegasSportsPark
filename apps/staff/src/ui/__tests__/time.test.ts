/**
 * SPK-SCHED-008 and SPK-UX-010: every staff date-and-time field names the clock it is read in, in
 * one wording across the dashboard ("Facility time (X)." or "Your device's time zone (X)."). The
 * device here is in America/New_York.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { deviceTimeZone, deviceZonePhrase, inputZoneHint, knownTimeZone } from '../time';

describe('SPK-SCHED-008 / SPK-UX-010 the clock of a date-and-time field, in one wording', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('SPK-SCHED-008: names the facility zone when known, otherwise the device zone by name', () => {
    vi.stubEnv('TZ', 'America/New_York');
    expect(inputZoneHint('America/Los_Angeles')).toBe('Facility time (America/Los_Angeles).');
    expect(inputZoneHint(null)).toBe("Your device's time zone (America/New_York).");
    expect(inputZoneHint(undefined)).toBe("Your device's time zone (America/New_York).");
    // A zone the platform does not know is never shown as the facility's clock.
    expect(knownTimeZone('Not/AZone')).toBeNull();
    expect(inputZoneHint('Not/AZone')).toBe("Your device's time zone (America/New_York).");
  });

  it('SPK-UX-010: the device clock reads the same in a hint and inside a sentence', () => {
    vi.stubEnv('TZ', 'America/New_York');
    expect(deviceTimeZone()).toBe('America/New_York');
    expect(deviceZonePhrase()).toBe("your device's time zone (America/New_York)");
    expect(`From midnight in ${deviceZonePhrase()}.`).toBe(
      "From midnight in your device's time zone (America/New_York).",
    );
  });
});

describe('tour issue 3-5: every shared staff time formatter writes "3:31 AM", never "03:31" or a bare "4:00" (SPK-UX-010)', () => {
  // 11:31 UTC on Dec 12 is 3:31 AM in Los Angeles (PST); 00:00 UTC on Dec 13 is 4:00 PM.
  const NIGHT = '2026-12-12T11:31:00.000Z';
  const AFTERNOON = '2026-12-13T00:00:00.000Z';
  const LA = 'America/Los_Angeles';

  it('SPK-UX-010: the dashboard, competition, finance and report formatters', async () => {
    const ui = await import('../time');
    const competition = await import('../../features/competition/format');
    const finance = await import('../../features/registration-finance/format');
    const insight = await import('../../features/insight-admin/format');
    const workspace = await import('../../screens/workspace/WorkspaceScreen');
    expect(ui.formatDateTime(NIGHT, LA)).toBe('Dec 12, 3:31 AM PST');
    expect(ui.formatTime(AFTERNOON, LA)).toBe('4:00 PM');
    expect(ui.formatTimeRange(NIGHT, AFTERNOON, LA)).toBe('3:31 AM to 4:00 PM PST');
    expect(competition.formatInstant(NIGHT, LA)).toBe('Sat, Dec 12, 2026, 3:31 AM PST');
    expect(finance.formatInstant(NIGHT, LA)).toBe('Sat, Dec 12, 2026, 3:31 AM PST');
    expect(insight.formatInstant(NIGHT, LA)).toBe('Dec 12, 2026, 3:31 AM PST');
    expect(workspace.formatActivityTime(AFTERNOON, '2026-12-13T01:00:00.000Z', LA)).toBe(
      'Sat, Dec 12, 4:00 PM PST to 5:00 PM',
    );
  });

  it('SPK-UX-010: the desk clock and the Today short time always say AM or PM', async () => {
    const { deskClock } = await import('../../screens/arrival/desk/deskModel');
    const { shortTime } = await import('../../screens/today/today-model');
    expect(deskClock(AFTERNOON, LA)).toBe('4:00 PM');
    expect(deskClock(NIGHT, LA)).toBe('3:31 AM');
    expect(deskClock('2026-12-12T11:31:12.000Z', LA, true)).toBe('3:31:12 AM');
    expect(shortTime(AFTERNOON, LA)).toBe('4:00 PM');
  });
});
