import { Inject, Injectable } from '@nestjs/common';
import type { IncidentFamilyNotice, Principal } from '@sportspark/contracts';
import type { DeliveryChannel } from '@sportspark/db';
import { CLOCK, UnitOfWork, type Clock } from '../../../kernel';
import { InjuryNoticesService } from '../../competition';
import { PeopleService } from '../../identity';
import { organizationOf } from '../communications.shared';
import { notAChannel, reachedBy } from './reach-evidence';

const CHANNELS: readonly DeliveryChannel[] = ['in_app', 'push', 'email', 'sms'];
const OPENED: readonly string[] = ['read', 'acknowledged'];

/**
 * How far the message about an injury got (SPK-COMMS-004, SPK-DISC-001, §4.5). Whoever may follow
 * the injury up (its reporter, the front desk, the managers; decided by competition) sees the ways
 * that were really tried and their state, as counts: no name, no address and no text. A copy in the
 * inbox of an adult without an account is not a way to tell them, so it is not counted.
 */
@Injectable()
export class IncidentFamilyNoticeService {
  constructor(
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly uow: UnitOfWork,
    private readonly injuries: InjuryNoticesService,
    private readonly people: PeopleService,
  ) {}

  async get(principal: Principal, incidentId: string): Promise<IncidentFamilyNotice> {
    const organizationId = organizationOf(principal);
    await this.injuries.requireFollowUp(principal, incidentId);
    const reader = this.uow.reader();
    const answer = (
      state: IncidentFamilyNotice['state'],
      adults = 0,
      channels: IncidentFamilyNotice['channels'] = [],
    ): IncidentFamilyNotice => ({
      incidentId,
      state,
      adults,
      channels,
      opened: channels.some((c) => c.opened > 0),
      readAt: this.clock.now().toISOString(),
    });
    const notice = await reader
      .selectFrom('notifications')
      .select(['id', 'status'])
      .where('organization_id', '=', organizationId)
      .where('kind', '=', 'injury_report')
      .where('subject_type', '=', 'incident')
      .where('subject_id', '=', incidentId)
      .orderBy('created_at', 'desc')
      .limit(1)
      .executeTakeFirst();
    if (!notice || notice.status === 'composed' || notice.status === 'queued') {
      return answer('preparing');
    }
    const recipients = await reader
      .selectFrom('notification_recipients')
      .select(['id', 'person_id'])
      .where('organization_id', '=', organizationId)
      .where('notification_id', '=', notice.id)
      .where('status', '=', 'authorized')
      .execute();
    if (notice.status !== 'dispatched' || recipients.length === 0) return answer('none');
    const accounts = await this.people.personsWithActiveAccount(
      organizationId,
      recipients.map((r) => r.person_id),
    );
    const personOf = new Map(recipients.map((r) => [r.id, r.person_id]));
    const attempts = (
      await reader
        .selectFrom('delivery_attempts')
        .select(['recipient_id', 'channel', 'status', 'failure_code', 'created_at'])
        .where('organization_id', '=', organizationId)
        .where('notification_id', '=', notice.id)
        .orderBy('created_at')
        .orderBy('id')
        .execute()
    ).filter((a) => {
      const person = personOf.get(a.recipient_id);
      if (!person || notAChannel(a)) return false;
      return a.channel !== 'in_app' || accounts.has(person);
    });
    const channels = CHANNELS.flatMap((channel) => {
      // The last attempt per adult speaks for that way; an earlier one was retried.
      const last = new Map(
        attempts.filter((a) => a.channel === channel).map((a) => [a.recipient_id, a]),
      );
      const tried = [...last.values()];
      if (tried.length === 0) return [];
      const opened = tried.filter((a) => OPENED.includes(a.status)).length;
      return [
        {
          channel,
          tried: tried.length,
          waiting: tried.filter((a) => a.status === 'queued' || a.status === 'unknown').length,
          arrived: tried.filter((a) => a.status === 'delivered' || reachedBy(a)).length,
          opened,
          failed: tried.filter((a) => a.status === 'failed').length,
        },
      ];
    });
    return answer('sent', recipients.length, channels);
  }
}
