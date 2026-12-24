/**
 * Where a notice row on Home opens (SPK-UX-003, PA-11 **Proposed**: Home rows open the item they
 * are about). A pure function of the notice's subject (`InboxItem.subject`, the `{ type, id }` the
 * API composes the notice with) to the screen of that record:
 *
 * | Subject type           | Customer word   | Route                           |
 * | ---------------------- | --------------- | ------------------------------- |
 * | `fixture`              | game            | `/fixtures/{id}`                |
 * | `enrollment`           | registration    | `/enrollments/{id}`             |
 * | `obligation`           | amount due      | `/payments/{id}`                |
 * | `payment_attempt`      | payment         | `/payments/attempt/{id}`        |
 * | `order`                | order           | `/payments/order/{id}`          |
 * | `waitlist_entry`       | waitlist entry  | `/registration/waitlist/{id}`   |
 * | `team_entry`           | team            | `/team/{id}`                    |
 * | `contribution_request` | your share      | `/team/contribution/{id}`       |
 * | `booking`              | booking         | `/bookings/{id}`                |
 * | `makeup_entitlement`   | makeup          | `/credits/makeup/{id}`          |
 * | `offering`             | activity        | `/registration/offering/{id}`   |
 * | `message_thread`       | conversation    | `/messages/thread/{id}`         |
 * | `desk_reservation`     | reserved place  | `/registration/basket/{cart}`   |
 *
 * An availability request (COM-06) opens its game, from the subject or from its details. A waitlist
 * offer opens the place on the waitlist its details name (SPK-REG-008), where it is accepted. Anything
 * else (a schedule change about an event, which the inbox shows with its old and new details; a
 * subject without a screen of its own; an id that is not a record id) opens the notice in the
 * inbox, as before. Routes carry opaque record ids only (§4.14).
 */
import type { Schema } from '@sportspark/api-client';
import type { Href } from 'expo-router';
import { availabilityRequestOf, reservedBasketOf } from './notices';

type InboxItem = Schema<'InboxItem'>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The route of each subject type that has a screen of its own. */
const ROUTES: Readonly<Record<string, (id: string) => string>> = {
  fixture: (id) => `/fixtures/${id}`,
  enrollment: (id) => `/enrollments/${id}`,
  obligation: (id) => `/payments/${id}`,
  payment_attempt: (id) => `/payments/attempt/${id}`,
  order: (id) => `/payments/order/${id}`,
  waitlist_entry: (id) => `/registration/waitlist/${id}`,
  team_entry: (id) => `/team/${id}`,
  contribution_request: (id) => `/team/contribution/${id}`,
  booking: (id) => `/bookings/${id}`,
  makeup_entitlement: (id) => `/credits/makeup/${id}`,
  offering: (id) => `/registration/offering/${id}`,
  // A conversation with a coach or a team's thread (SPK-COMMS-010, proposed).
  message_thread: (id) => `/messages/thread/${id}`,
  // A place to pay at the front desk opens its cart, with the code and the deadline (SPK-REG-006).
  basket: (id) => `/registration/basket/${id}`,
};

/** The subject types a notice row opens directly (the rest open the inbox). */
export const NOTICE_TARGET_SUBJECTS = Object.keys(ROUTES);

export type NoticeTarget =
  /** The record the notice is about. */
  | { kind: 'subject'; href: string }
  /** The notice itself, in the inbox (which marks it read on opening). */
  | { kind: 'inbox'; href: Href };

type NoticeFacts = Pick<InboxItem, 'attemptId' | 'kind' | 'subject' | 'detailsAfter'>;

/** The record a notice row opens; an empty type when it names none. */
export function noticeSubject(item: NoticeFacts): { type: string; id: string } {
  const request = availabilityRequestOf(item as InboxItem);
  if (request) return { type: 'fixture', id: request.fixtureId };
  const entryId = item.detailsAfter?.waitlistEntryId;
  if (item.subject?.type === 'waitlist_offer' && typeof entryId === 'string') {
    return { type: 'waitlist_entry', id: entryId };
  }
  const basketId = reservedBasketOf(item);
  if (basketId) return { type: 'basket', id: basketId };
  return item.subject ?? { type: '', id: '' };
}

/** What a notice row opens: the record it is about, or the notice in the inbox. */
export function noticeTarget(item: NoticeFacts): NoticeTarget {
  const subject = noticeSubject(item);
  const route = Object.prototype.hasOwnProperty.call(ROUTES, subject.type)
    ? ROUTES[subject.type]
    : undefined;
  if (route && UUID.test(subject.id)) return { kind: 'subject', href: route(subject.id) };
  return { kind: 'inbox', href: { pathname: '/inbox', params: { open: item.attemptId } } as Href };
}
