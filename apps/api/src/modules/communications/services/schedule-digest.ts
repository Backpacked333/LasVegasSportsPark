import { createHash } from 'node:crypto';
import type { EventDetails, EventPayload } from '@sportspark/contracts';
import type { EventsChangedTogether } from '../../scheduling';
import { noticeTitle } from '../communications.shared';
import {
  ANSWER_AGAIN,
  asksAgain,
  describe,
  noticeKindFor,
  when,
  where,
  type GameFacts,
  type ScheduleNoticeKind,
} from './schedule-text';

/** Engineering defaults: a season for one player fits; the rest is in the app. */
export const DIGEST_LINES = 20;
const DIGEST_LENGTH = 3_500;

type GroupChange = EventPayload<typeof EventsChangedTogether>['changes'][number];

/** One event of a group, with the notice it would have been on its own. */
export interface DigestItem extends GroupChange {
  kind: ScheduleNoticeKind;
  /** What the league knows about the game behind the event (SPK-FIX-002, SPK-CAP-003). */
  facts?: GameFacts;
  /** The reason given for this event's change; undefined: the reason of the whole group. */
  reason?: string | null;
}

/** The changes people are told about; one that never left the draft is nobody's news. */
export function digestItems(changes: readonly GroupChange[]): DigestItem[] {
  return inOrder(
    changes.flatMap((change) => {
      const kind = noticeKindFor(change);
      return kind ? [{ ...change, kind }] : [];
    }),
  );
}

/** In the order of their dates, as a message lists them. */
export function inOrder(items: readonly DigestItem[]): DigestItem[] {
  return [...items].sort((a, b) => startOf(a) - startOf(b) || a.eventId.localeCompare(b.eventId));
}

export function digestKind(items: readonly DigestItem[]): ScheduleNoticeKind {
  const kinds = new Set(items.map((i) => i.kind));
  const [only] = kinds;
  return kinds.size === 1 && only ? only : 'schedule_changed';
}

/**
 * One message for everything a group of changes means to one person (SPK-COMMS-002,
 * SPK-COMMS-005): how many, the first date, then each event in a line of its own with old and new
 * details for what changed. What was called off or moved comes before what was added, also in the
 * title: nobody should have to open a message to learn that Saturday's class is off.
 */
export function describeTogether(
  items: readonly DigestItem[],
  reason: string | null,
): { title: string; body: string } {
  const [only] = items;
  const reasonOf = (item: DigestItem): string | null =>
    (item.reason === undefined ? reason : item.reason) || null;
  if (items.length === 1 && only) {
    return describe(only.kind, { ...only, reason: reasonOf(only) }, only.facts);
  }
  const kind = digestKind(items);
  const title =
    kind === 'schedule_published'
      ? `New on your schedule: ${firstOf(items)}`
      : (calledOffTitle(items) ?? `Schedule changed: ${counts(items)}`);
  const order: readonly ScheduleNoticeKind[] = [
    'cancellation',
    'schedule_changed',
    'schedule_published',
  ];
  const mixed = new Set(items.map(wordOf)).size > 1;
  const sorted = order.flatMap((k) => items.filter((i) => i.kind === k));
  // Changes made at different times can have different reasons: each then stands with its event.
  const reasons = new Set(items.map(reasonOf));
  const [shared] = reasons;
  const lines: string[] = [];
  let length = 0;
  for (const item of sorted) {
    const own = reasons.size > 1 ? reasonOf(item) : null;
    const line = `${lineOf(item, mixed)}${own ? `. Reason: ${own}` : ''}`;
    if (lines.length === DIGEST_LINES || length + line.length > DIGEST_LENGTH) break;
    lines.push(line);
    length += line.length + 1;
  }
  const left = sorted.length - lines.length;
  if (left > 0) lines.push(`And ${left} more in the app.`);
  const after = [
    ...(items.some(waits) ? ['You will be told when a postponed game has a new date.'] : []),
    ...(items.some((i) => asksAgain(i, i.facts ?? {})) ? [ANSWER_AGAIN] : []),
    ...(reasons.size === 1 && shared ? [`Reason: ${shared}`] : []),
    'Times can still change. The app always shows the current schedule.',
  ];
  return { title, body: [lines.join('\n'), ...after].join('\n\n') };
}

/** The de-duplication key of one message of a group: the same people get it once, replayed or not. */
export function digestKey(
  sourceEventId: string,
  eventIds: readonly string[],
  part: number,
): string {
  const name = `${sourceEventId}:${part}:${[...eventIds].sort().join(',')}`;
  const hex = createHash('sha256').update(name).digest('hex').slice(0, 32).split('');
  hex[12] = '8'; // a version-8 UUID: application-defined content (RFC 9562)
  hex[16] = ((parseInt(hex[16] as string, 16) & 0x3) | 0x8).toString(16);
  const h = hex.join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

const detailsOf = (item: DigestItem): EventDetails | null => item.after ?? item.before;
const startOf = (change: GroupChange): number => {
  const details = change.after ?? change.before;
  return details ? new Date(details.scheduledStart).getTime() : 0;
};

/** "3 games, first Sat, Nov 7, 10:00 AM" */
const firstOf = (items: readonly DigestItem[]): string =>
  `${items.length} ${noun(items)}, first ${startWords(detailsOf(items[0] as DigestItem))}`;

/**
 * "Canceled: U10 clinic, Sat, Jan 16, 10:00 AM. Also 1 added", or how many when there are several.
 * Null when nothing was called off, or when some games wait for a new date and others do not.
 */
function calledOffTitle(items: readonly DigestItem[]): string | null {
  const off = items.filter((i) => i.kind === 'cancellation');
  const [one] = off;
  if (!one || new Set(off.map(wordOf)).size > 1) return null;
  const others = counts(items.filter((i) => i.kind !== 'cancellation'));
  const also = others ? `. Also ${others}` : '';
  const details = detailsOf(one);
  return off.length === 1
    ? noticeTitle(
        `${wordOf(one)}: `,
        details?.title ?? 'Activity',
        `, ${startWords(details)}${also}`,
      )
    : `${wordOf(one)}: ${firstOf(off)}${also}`;
}

function noun(items: readonly DigestItem[]): string {
  return items.every((i) => detailsOf(i)?.kind === 'game') ? 'games' : 'activities';
}

function counts(items: readonly DigestItem[]): string {
  return (['Postponed', 'Canceled', 'Changed', 'Added'] as const)
    .map((word) => [items.filter((i) => wordOf(i) === word).length, word.toLowerCase()] as const)
    .filter(([count]) => count > 0)
    .map(([count, word]) => `${count} ${word}`)
    .join(', ');
}

/** "Sat, Nov 21, 10:00 AM" on the facility's clock (SPK-SCHED-008). */
function startWords(details: EventDetails | null): string {
  if (!details) return 'at a time to be confirmed';
  return new Intl.DateTimeFormat('en-US', {
    timeZone: details.timezone,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(details.scheduledStart));
}

/** A game that lost its event and is still to be played (SPK-FIX-002). */
const waits = (item: DigestItem): boolean =>
  item.kind === 'cancellation' && item.facts?.waitsForDate === true;

function wordOf(item: DigestItem): 'Postponed' | 'Canceled' | 'Changed' | 'Added' {
  if (item.kind === 'cancellation') return waits(item) ? 'Postponed' : 'Canceled';
  return item.kind === 'schedule_changed' ? 'Changed' : 'Added';
}

function lineOf(item: DigestItem, mixed: boolean): string {
  const name = detailsOf(item)?.title ?? 'Activity';
  const word = mixed ? `${wordOf(item)}: ` : '';
  switch (item.kind) {
    case 'cancellation':
      return `${word}${name}, ${when(item.before)} at ${where(item.before)}`;
    case 'schedule_changed':
      return `${word}${name}. Was ${when(item.before)} at ${where(item.before)}. Now ${when(item.after)} at ${where(item.after)}`;
    case 'schedule_published':
      return `${word}${name}, ${when(item.after)} at ${where(item.after)}`;
  }
}
