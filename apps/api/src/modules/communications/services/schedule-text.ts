import type { EventDetails, EventPayload } from '@sportspark/contracts';
import type { EventChanged, SchedulePublished } from '../../scheduling';
import { noticeTitle } from '../communications.shared';

type EventChangedPayload = EventPayload<typeof EventChanged>;

export type ScheduleNoticeKind = 'schedule_published' | 'schedule_changed' | 'cancellation';

/** What a notice says beyond the event itself, when the event is a league game. */
export interface GameFacts {
  /** SPK-FIX-002: the game lost its event but is still to be played; it is not a canceled game. */
  waitsForDate?: boolean;
  /** SPK-CAP-003: the game had another date before, so earlier answers no longer count. */
  hasNewDate?: boolean;
}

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
      // SPK-COMMS-005: a new name, or the space it already had, is no news. "Was: X. Now: X."
      // would make a family look for a change that is not there.
      return payload.after?.status === 'published' && practicalDetailsDiffer(payload)
        ? 'schedule_changed'
        : null;
    case 'canceled':
      return payload.before?.status === 'published' ? 'cancellation' : null;
  }
}

/** Whether the time or the space is another one; true when the change does not say what was. */
function practicalDetailsDiffer({
  before,
  after,
}: Pick<EventChangedPayload, 'before' | 'after'>): boolean {
  if (!before || !after) return true;
  const spaces = (d: EventDetails) =>
    d.resources
      .map((r) => r.id)
      .sort()
      .join();
  return (
    before.scheduledStart !== after.scheduledStart ||
    before.scheduledEnd !== after.scheduledEnd ||
    spaces(before) !== spaces(after)
  );
}

export function describe(
  kind: ScheduleNoticeKind,
  payload: Pick<EventChangedPayload, 'before' | 'after' | 'reason' | 'sourceType'>,
  facts: GameFacts = {},
): { title: string; body: string } {
  const after = payload.after;
  const before = payload.before;
  const name = (after ?? before)?.title ?? 'Activity';
  switch (kind) {
    case 'schedule_changed':
      return {
        title: noticeTitle('Schedule changed: ', name),
        body: `Was: ${when(before)} at ${where(before)}. Now: ${when(after)} at ${where(after)}.${asksAgain(payload, facts) ? ` ${ANSWER_AGAIN}` : ''}${reasonSuffix(payload.reason)}`,
      };
    case 'cancellation':
      if (facts.waitsForDate) {
        return {
          title: noticeTitle('Postponed: ', name),
          body: `${name} on ${when(before)} at ${where(before)} is postponed. ${NEW_DATE_COMES}${reasonSuffix(payload.reason)}`,
        };
      }
      return {
        title: noticeTitle('Canceled: ', name),
        body: `${name} on ${when(before)} at ${where(before)} has been canceled.${reasonSuffix(payload.reason)}`,
      };
    default:
      return {
        title: noticeTitle('Scheduled: ', name),
        body: `${name} is scheduled for ${when(after)} at ${where(after)}.${asksAgain(payload, facts) ? ` ${ANSWER_AGAIN}` : ''}`,
      };
  }
}

/**
 * The old and new details a notice carries (SPK-COMMS-005). A game that waits for a new date says
 * so (SPK-FIX-002): the app must not call it canceled next to the word "Postponed", and with the
 * game's id it knows when the game has its new date.
 */
export function detailsOf(
  {
    before,
    after,
    sourceId,
  }: Pick<EventChangedPayload, 'before' | 'after'> & { sourceId?: string | null | undefined },
  { waitsForDate = false }: GameFacts = {},
): { detailsBefore?: Record<string, unknown>; detailsAfter?: Record<string, unknown> } {
  return {
    ...(before ? { detailsBefore: { ...before } } : {}),
    ...(waitsForDate
      ? { detailsAfter: { ...after, waitsForDate, fixtureId: sourceId } }
      : after
        ? { detailsAfter: { ...after } }
        : {}),
  };
}

const reasonSuffix = (reason: string | null): string => (reason ? ` Reason: ${reason}` : '');

export const ANSWER_AGAIN = 'Players: please answer again whether you can play.';
export const NEW_DATE_COMES = 'You will be told when it has a new date.';

/** SPK-CAP-003: a player's answer was about the old time of a game, so it no longer counts. */
export const asksAgain = (
  { sourceType, before, after }: Pick<EventChangedPayload, 'before' | 'after' | 'sourceType'>,
  { hasNewDate = false }: GameFacts,
): boolean =>
  hasNewDate ||
  (sourceType === 'fixture' &&
    before !== null &&
    after !== null &&
    before.scheduledStart !== after.scheduledStart);

/** Facility-local wall-clock rendering (SPK-SCHED-008); deterministic for a given zone. */
export function when(details: EventDetails | null): string {
  if (!details) return 'an unknown time';
  return localTimes(
    new Date(details.scheduledStart),
    new Date(details.scheduledEnd),
    details.timezone,
  );
}

/** "Mon, Jan 11, 7:00 PM to 7:40 PM" on the facility's clock. */
export function localTimes(from: Date, to: Date, timezone: string): string {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
  const start = formatter.format(from);
  const end = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hour: 'numeric',
    minute: '2-digit',
  }).format(to);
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

/** What is left of a big publication is on its page; the notice names the first of it. */
const TODO_LINES = 20;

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
  const todo = payload.remainingObligations.slice(0, TODO_LINES).map((o) => {
    const owner = OWNER_WORDS[o.owner];
    const about = [owner, o.deadline ? `by ${day.format(new Date(o.deadline))}` : null].filter(
      (part) => part !== null && part !== undefined,
    );
    const message = o.message.replace(/\.$/, '');
    return `${message}${about.length > 0 ? ` (${about.join(', ')})` : ''}.`;
  });
  const left = payload.remainingObligations.length - todo.length;
  if (left > 0) todo.push(`And ${left} more on the publication page.`);
  return {
    title: `Schedule published: ${counts || 'no changes'}`,
    body: [
      'Everyone on these events has been told once, with their own dates.',
      todo.length === 0 ? 'Nothing is left to do.' : ['Still to do:', ...todo].join('\n'),
    ].join('\n\n'),
  };
}
