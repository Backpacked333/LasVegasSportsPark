import { Inject, Injectable } from '@nestjs/common';
import type { EventDetails } from '@sportspark/contracts';
import type { Trx } from '../../../kernel';
import { COMMUNICATIONS_POLICY, type CommunicationsPolicy } from '../communications.policy';
import { reachedBy } from './reach-evidence';
import type { ScheduleNoticeKind } from './schedule-text';

/** What an earlier grouped notice said of one event (migrations 1016 and 1046). */
export interface SaidOfEvent {
  eventId: string;
  kind: ScheduleNoticeKind;
  before: EventDetails | null;
  after: EventDetails | null;
  reason: string | null;
  sourceType: string | null;
  sourceId: string | null;
}

/** A grouped notice that some of its people have neither been sent in full nor read. */
export interface OpenGroup {
  notificationId: string;
  personIds: ReadonlySet<string>;
  events: readonly SaidOfEvent[];
}

interface Attempt {
  recipient_id: string;
  channel: string;
  status: string;
  failure_code: string | null;
  attempted_at: unknown;
}

/** Push, email or SMS that is still to go out: withdrawn when a newer notice replaces this one. */
const stillToGoOut = (a: Attempt): boolean =>
  a.channel !== 'in_app' && a.status === 'queued' && a.attempted_at === null;
/** Read in the app, or handed to a provider: with an unknown outcome it may have arrived. */
const mayHaveReached = (a: Attempt): boolean =>
  reachedBy(a) || (a.channel !== 'in_app' && a.status !== 'failed' && a.attempted_at !== null);

/**
 * SPK-COMMS-005 for a notice about several events (SPK-COMMS-002): the older grouped notices a new
 * change of one of their events still can replace, and for whom. A single notice is replaced
 * outright, because it says nothing else. A group also told of other events, so it is replaced
 * only for people who have not been told yet: the notice is not dispatched, one of their messages
 * is still to go out, or nothing reached them and they did not open it in the app. Their new
 * message repeats what the group said of its other events (`ScheduleNotices`). Everyone else keeps
 * the group they were sent, and is told of the new change on its own.
 */
@Injectable()
export class OpenGroups {
  constructor(@Inject(COMMUNICATIONS_POLICY) private readonly policy: CommunicationsPolicy) {}

  /**
   * The open grouped notices naming any of the events, oldest first. They stay locked until the
   * caller's transaction ends, so neither a dispatch nor the handler of another change of the same
   * group works from what this one is about to replace.
   */
  async naming(
    trx: Trx,
    organizationId: string,
    eventIds: readonly string[],
  ): Promise<OpenGroup[]> {
    const kinds = [...this.policy.supersedableKinds];
    if (eventIds.length === 0 || kinds.length === 0) return [];
    const locked = () =>
      trx
        .selectFrom('notifications as n')
        .select(['n.id', 'n.status'])
        .where('n.organization_id', '=', organizationId)
        .where('n.kind', 'in', kinds)
        .where('n.status', 'in', ['queued', 'dispatched'])
        .where('n.superseded_by_notification_id', 'is', null)
        .where((eb) =>
          eb.exists(
            eb
              .selectFrom('notification_events as e')
              .select('e.event_id')
              .whereRef('e.organization_id', '=', 'n.organization_id')
              .whereRef('e.notification_id', '=', 'n.id')
              .where('e.event_id', 'in', [...eventIds]),
          ),
        )
        .orderBy('n.created_at')
        .orderBy('n.id')
        .forUpdate('n')
        .execute();
    // Having waited for another change of the same group, a second look sees the notice that
    // change composed in its place; it is as open as the one it replaced.
    let notices = await locked();
    for (;;) {
      const again = await locked();
      const same = again.map((n) => n.id).join() === notices.map((n) => n.id).join();
      notices = again;
      if (same) break;
    }
    if (notices.length === 0) return [];
    const ids = notices.map((n) => n.id);
    const recipients = await trx
      .selectFrom('notification_recipients')
      .select(['id', 'notification_id', 'person_id'])
      .where('organization_id', '=', organizationId)
      .where('notification_id', 'in', ids)
      .where('status', '<>', 'revoked')
      .where('superseded_by_notification_id', 'is', null)
      .execute();
    const attempts = await trx
      .selectFrom('delivery_attempts')
      .select(['recipient_id', 'channel', 'status', 'failure_code', 'attempted_at'])
      .where('organization_id', '=', organizationId)
      .where('notification_id', 'in', ids)
      .execute();
    const attemptsOf = new Map<string, Attempt[]>();
    for (const a of attempts) {
      attemptsOf.set(a.recipient_id, [...(attemptsOf.get(a.recipient_id) ?? []), a]);
    }
    const said = await trx
      .selectFrom('notification_events')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('notification_id', 'in', ids)
      .orderBy('event_id')
      .execute();
    return notices.flatMap((notice) => {
      const personIds = new Set(
        recipients
          .filter((r) => r.notification_id === notice.id)
          .filter((r) => {
            const own = attemptsOf.get(r.id) ?? [];
            return (
              notice.status === 'queued' || own.some(stillToGoOut) || !own.some(mayHaveReached)
            );
          })
          .map((r) => r.person_id),
      );
      if (personIds.size === 0) return [];
      return [
        {
          notificationId: notice.id,
          personIds,
          events: said
            .filter((e) => e.notification_id === notice.id)
            .map((e) => ({
              eventId: e.event_id,
              kind: e.kind,
              before: e.details_before as unknown as EventDetails | null,
              after: e.details_after as unknown as EventDetails | null,
              reason: e.reason,
              sourceType: e.source_type,
              sourceId: e.source_id,
            })),
        },
      ];
    });
  }
}
