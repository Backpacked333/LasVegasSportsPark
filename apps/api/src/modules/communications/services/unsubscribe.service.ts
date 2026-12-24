import { Injectable } from '@nestjs/common';
import { UnitOfWork } from '../../../kernel';
import { MessageLinks } from './message-links';
import { PreferencesService } from './preferences.service';

export interface UnsubscribeSender {
  organizationId: string;
  personId: string;
  attemptId: string;
  /** The facility, else the organization, as the email named itself. */
  senderName: string;
}

/**
 * The opt-out link of a promotional email (SPK-COMMS-007). It works without signing in, for the
 * person the email was sent to and for nothing but promotional email; the link is signed, so it
 * cannot be made for someone else, and using it twice is the same as using it once.
 */
@Injectable()
export class UnsubscribeService {
  constructor(
    private readonly links: MessageLinks,
    private readonly preferences: PreferencesService,
    private readonly uow: UnitOfWork,
  ) {}

  /** Who the link belongs to; null for a link this service did not write. */
  async read(token: unknown): Promise<UnsubscribeSender | null> {
    const attemptId = this.links.readUnsubscribe(token);
    if (attemptId === null) return null;
    const row = await this.uow
      .reader()
      .selectFrom('delivery_attempts as a')
      .innerJoin('notification_recipients as r', (join) =>
        join
          .onRef('r.organization_id', '=', 'a.organization_id')
          .onRef('r.id', '=', 'a.recipient_id'),
      )
      .innerJoin('notifications as n', (join) =>
        join
          .onRef('n.organization_id', '=', 'a.organization_id')
          .onRef('n.id', '=', 'a.notification_id'),
      )
      .innerJoin('organizations as o', 'o.id', 'a.organization_id')
      .leftJoin('facilities as f', (join) =>
        join
          .onRef('f.organization_id', '=', 'n.organization_id')
          .onRef('f.id', '=', 'n.facility_id'),
      )
      .select(['a.organization_id', 'r.person_id', 'f.name as facility', 'o.name as organization'])
      .where('a.id', '=', attemptId)
      .where('a.channel', '=', 'email')
      .where('n.category', '=', 'promotional')
      .executeTakeFirst();
    return row
      ? {
          organizationId: row.organization_id,
          personId: row.person_id,
          attemptId,
          senderName: row.facility ?? row.organization,
        }
      : null;
  }

  async optOut(token: unknown, correlationId: string | null): Promise<UnsubscribeSender | null> {
    const sender = await this.read(token);
    if (sender === null) return null;
    await this.preferences.optOutOfPromotionalEmail(sender.organizationId, sender.personId, {
      attemptId: sender.attemptId,
      correlationId,
    });
    return sender;
  }
}
