// The demo clock for `pnpm demo --at HH:MM` (development only). Pure functions, so they are
// tested (apps/api/src/dev/__tests__/demo-time.spec.ts) and `scripts/demo.mjs` stays a launcher.
//
// The demo seeds "today" around the API's injected clock. `--at 10:30` computes, once, how far
// 10:30 today on the demo facility's clock is from now, and passes that offset to the seed and the
// server as SPORTSPARK_DEMO_TIME_SHIFT_MS, so both run on one moving clock that reads 10:30 when
// the demo starts. The API refuses the variable in production.

/** The demo facility's time zone (`DEMO_TIMEZONE` in apps/api/src/dev/seed-demo.ts). */
export const DEMO_TIME_ZONE = 'America/Los_Angeles';

/**
 * The value of `--at` in the arguments (`--at 10:30` or `--at=10:30`), or null without it.
 * Throws when the flag has no value.
 */
export function readAtArgument(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--at=')) return requireValue(arg.slice('--at='.length));
    if (arg === '--at') return requireValue(argv[i + 1]);
  }
  return null;
}

function requireValue(value) {
  if (value === undefined || value === '' || value.startsWith('--')) {
    throw new Error('--at needs a time of day on the facility clock, for example --at 10:30.');
  }
  return value;
}

/** "10:30" or "9:05" (24-hour, facility-local) as hours and minutes; throws otherwise. */
export function parseTimeOfDay(text) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(text).trim());
  const hour = match ? Number(match[1]) : NaN;
  const minute = match ? Number(match[2]) : NaN;
  if (!match || hour > 23 || minute > 59) {
    throw new Error(`--at takes a 24-hour time such as 10:30 or 16:00, not "${text}".`);
  }
  return { hour, minute };
}

function wallClock(instantMs, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(instantMs));
  const get = (type) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    hour: get('hour') % 24,
    minute: get('minute'),
    second: get('second'),
  };
}

/** Milliseconds the zone's wall clock is ahead of UTC at the instant. */
function zoneOffsetMs(instantMs, timeZone) {
  const w = wallClock(instantMs, timeZone);
  const asUtc = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
  return asUtc - Math.floor(instantMs / 1000) * 1000;
}

/**
 * The offset, in whole milliseconds, from `now` to `at` (HH:MM) on the same facility-local day:
 * ahead when that time is later today, behind when it has passed. Time keeps moving from there.
 */
export function demoTimeShift(at, now, timeZone = DEMO_TIME_ZONE) {
  const { hour, minute } = parseTimeOfDay(at);
  const nowMs = now.getTime();
  const today = wallClock(nowMs, timeZone);
  const wall = Date.UTC(today.year, today.month - 1, today.day, hour, minute);
  // Two passes settle the zone offset of the target itself (daylight saving between now and it).
  let target = wall - zoneOffsetMs(wall, timeZone);
  target = wall - zoneOffsetMs(target, timeZone);
  return target - nowMs;
}

/** "Sat, Dec 12, 10:30 AM PST": the demo's time as the banner prints it. */
export function formatDemoTime(instant, timeZone = DEMO_TIME_ZONE) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  })
    .format(instant)
    .replace(/[\u202f\u00a0]/g, ' ');
}
