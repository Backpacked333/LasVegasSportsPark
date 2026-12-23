import type { EventDetails, EventPayload } from '@sportspark/contracts';
import type { EventChanged, SchedulePublished } from '../../scheduling';
import { noticeTitle } from '../communications.shared';

type EventChangedPayload = EventPayload<typeof EventChanged>;

export type ScheduleNoticeKind = 'schedule_published' | 'schedule_changed' | 'cancellation';

/** How one change of an event reads (SPK-COMMS-002, SPK-COMMS-005). */

/** The notice a change of one event calls for; null for a draft (SPK-SCHED-005). */
export function noticeKindFor(
  payload: Pick<EventChangedPayload, 'change' | 'before' | 'after'>,
): ScheduleNoticeKind | null {
  switch (payload.change) {
    case 'created':
    case 'published':
      return payload.after?.status === 'published' ? 'schedule_published' : null;
    case 'moved':
    case 'resized':
    case 'resource_changed':
    case 'updated':
      return payload.after?.status === 'published' ? 'schedule_changed' : null;
    case 'canceled':
      return payload.before?.status === 'published' ? 'cancellation' : null;
  }
}

export function describe(
  kind: ScheduleNoticeKind,
  payload: Pick<EventChangedPayload, 'before' | 'after' | 'reason'>,
): { title: string; body: string } {
  const after = payload.after;
  const before = payload.before;
  const name = (after ?? before)?.title ?? 'Activity';
  switch (kind) {
    case 'schedule_changed':
      return {
        title: noticeTitle('Schedule changed: ', name),
        body: `Was: ${when(before)} at ${where(before)}. Now: ${when(after)} at ${where(after)}.${reasonSuffix(payload.reason)}`,
      };
    case 'cancellation':
      return {
        title: noticeTitle('Canceled: ', name),
        body: `${name} on ${when(before)} at ${where(before)} has been canceled.${reasonSuffix(payload.reason)}`,
      };
    default:
      return {
        title: noticeTitle('Scheduled: ', name),
        body: `${name} is scheduled for ${when(after)} at ${where(after)}.`,
      };
  }
}

const reasonSuffix = (reason: string | null): string => (reason ? ` Reason: ${reason}` : '');

/** Facility-local wall-clock rendering (SPK-SCHED-008); deterministic for a given zone. */
export function when(details: EventDetails | null): string {
  if (!details) return 'an unknown time';
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: details.timezone,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
  const start = formatter.format(new Date(details.scheduledStart));
  const end = new Intl.DateTimeFormat('en-US', {
    timeZone: details.timezone,
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(details.scheduledEnd));
  return `${start} to ${end}`;
}

export function where(details: EventDetails | null): string {
  if (!details || details.resources.length === 0) return 'an unassigned space';
  return details.resources.map((r) => r.name).join(', ');
}

const CHANGE_WORDS: ReadonlyArray<[kinds: readonly string[], word: string]> = [
  [['create'], 'added'],
  [['move', 'resize', 'resource_change'], 'changed'],
  [['cancel'], 'canceled'],
];
const OWNER_WORDS: Readonly<Record<string, string>> = {
  league_manager: 'League manager',
  program_manager: 'Program manager',
  scheduler: 'Scheduler',
};

/** What staff read about a publication: counts and what is still to do, never a code or an id. */
export function describePublication(
  payload: Pick<EventPayload<typeof SchedulePublished>, 'changes' | 'remainingObligations'>,
  timezone: string,
): { title: string; body: string } {
  const counts = CHANGE_WORDS.map(
    ([kinds, word]) =>
      [payload.changes.filter((c) => kinds.includes(c.kind)).length, word] as const,
  )
    .filter(([count]) => count > 0)
    .map(([count, word]) => `${count} ${word}`)
    .join(', ');
  const day = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  });
  const todo = payload.remainingObligations.map((o) => {
    const owner = OWNER_WORDS[o.owner];
    const about = [owner, o.deadline ? `by ${day.format(new Date(o.deadline))}` : null].filter(
      (part) => part !== null && part !== undefined,
    );
    const message = o.message.replace(/\.$/, '');
    return `${message}${about.length > 0 ? ` (${about.join(', ')})` : ''}.`;
  });
  return {
    title: `Schedule published: ${counts || 'no changes'}`,
    body: [
      'Everyone on these events has been told once, with their own dates.',
      todo.length === 0 ? 'Nothing is left to do.' : ['Still to do:', ...todo].join('\n'),
    ].join('\n\n'),
  };
}
