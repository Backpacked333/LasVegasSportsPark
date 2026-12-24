import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { Db, UndeliverableReason } from '@sportspark/db';
import { UnitOfWork, type Trx } from '../../../kernel';
import { PeopleService } from '../../identity';
import type { NotificationRow } from '../communications.shared';
import type { ExternalChannel } from '../ports';

/** Why a person has no usable address on a channel, in the order it is worth telling staff. */
export type AddressProblem = 'complained' | 'bounced' | 'not_confirmed' | 'none';

export interface ResolvedAddresses {
  /** One email address or phone number, or every active device token. Empty: nothing usable. */
  addresses: string[];
  problem: AddressProblem | null;
}

/** What the front desk reads on the failed attempt and its item (no contact detail in it). */
export const ADDRESS_PROBLEM_TEXT: Record<AddressProblem, (channel: ExternalChannel) => string> = {
  complained: () => 'the person reported our email as spam, so nothing more is sent to it',
  bounced: () => 'earlier email to this address came back; ask for a working address',
  not_confirmed: (channel) =>
    channel === 'email' ? 'address not confirmed' : 'phone number not confirmed',
  none: (channel) =>
    channel === 'push'
      ? 'no active push device is registered for the recipient'
      : `no ${channel} contact point for the recipient`,
};

/**
 * Resolves where an external channel reaches a person, immediately before the provider call.
 * Email and SMS: contact points stay owned by identity (read through its exported service, never
 * its tables) and are never copied onto delivery attempts; one address. Push (COM-01, SPK-UX-001):
 * every active device the person registered (this module's `push_devices`); a revoked device is
 * never addressed, and a person with no active device has no push address (the attempt fails with
 * NO_ADDRESS).
 *
 * Confirmed addresses (SPK-COMMS-003, §4.14): an address typed at a desk or taken over by an
 * import may belong to a stranger. A protected notice, a notice about anybody but the recipient and
 * a notice to a child go only to an address the person has confirmed (`contact_points.verified_at`);
 * without one there is no address, however many unconfirmed ones are on record. An ordinary
 * operational notice about the adult themself may still use an unconfirmed address, their primary
 * one first. So no child's name ever goes to an address nobody confirmed.
 *
 * Dead addresses (SPK-COMMS-004): one that bounced, or whose owner reported our mail as spam, is
 * skipped (`undeliverable_addresses`). A bounced address confirmed again since is tried again; a
 * spam report stands.
 */
@Injectable()
export class RecipientAddresses {
  constructor(
    private readonly people: PeopleService,
    private readonly uow: UnitOfWork,
  ) {}

  async resolve(
    organizationId: string,
    personId: string,
    channel: ExternalChannel,
    options: { confirmedOnly: boolean },
    db?: Db | Trx,
  ): Promise<ResolvedAddresses> {
    const reader = db ?? this.uow.reader();
    if (channel === 'push') {
      const devices = await reader
        .selectFrom('push_devices')
        .select('token')
        .where('organization_id', '=', organizationId)
        .where('person_id', '=', personId)
        .where('status', '=', 'active')
        .orderBy('registered_at')
        .orderBy('id')
        .execute();
      const tokens = devices.map((d) => d.token).filter((t): t is string => t !== null);
      return { addresses: tokens, problem: tokens.length > 0 ? null : 'none' };
    }
    const person = await this.people.loadPerson(reader, organizationId, personId);
    if (!person) return { addresses: [], problem: 'none' };
    const { contactPoints } = await this.people.detail(reader, organizationId, personId);
    const candidates = contactPoints.filter(
      (c) => c.kind === (channel === 'email' ? 'email' : 'phone'),
    );
    if (candidates.length === 0) return { addresses: [], problem: 'none' };
    const confirmedOnly = options.confirmedOnly || person.kind === 'child';
    const allowed = confirmedOnly
      ? candidates.filter((c) => c.verifiedAt !== null)
      : [...candidates];
    if (allowed.length === 0) return { addresses: [], problem: 'not_confirmed' };
    // Primary and confirmed, then primary, then confirmed, then whatever there is.
    const rank = (c: (typeof allowed)[number]): number =>
      (c.isPrimary ? 2 : 0) + (c.verifiedAt !== null ? 1 : 0);
    allowed.sort((a, b) => rank(b) - rank(a));
    const dead = await this.deadAddresses(
      reader,
      organizationId,
      channel,
      allowed.map((c) => c.value),
    );
    let problem: AddressProblem = 'bounced';
    for (const contact of allowed) {
      const report = dead.get(addressHash(contact.value));
      if (!report) return { addresses: [contact.value], problem: null };
      if (report.reason === 'complained') problem = 'complained';
      else if (contact.verifiedAt !== null && new Date(contact.verifiedAt) > report.reportedAt) {
        return { addresses: [contact.value], problem: null };
      }
    }
    return { addresses: [], problem };
  }

  /** Whether the notice may go only to a confirmed address of this recipient (see above). */
  confirmedOnly(
    notification: Pick<NotificationRow, 'protected'>,
    recipient: { person_id: string; subject_person_ids: string[] },
  ): boolean {
    return (
      notification.protected ||
      recipient.subject_person_ids.some((subject) => subject !== recipient.person_id)
    );
  }

  private async deadAddresses(
    db: Db | Trx,
    organizationId: string,
    channel: 'email' | 'sms',
    addresses: string[],
  ): Promise<Map<string, { reason: UndeliverableReason; reportedAt: Date }>> {
    const rows = await db
      .selectFrom('undeliverable_addresses')
      .select(['address_hash', 'reason', 'reported_at'])
      .where('organization_id', '=', organizationId)
      .where('channel', '=', channel)
      .where('address_hash', 'in', [...new Set(addresses.map(addressHash))])
      .execute();
    return new Map(
      rows.map((r) => [r.address_hash, { reason: r.reason, reportedAt: new Date(r.reported_at) }]),
    );
  }
}

/** How an address is recognized again without being stored: case and outer spaces do not count. */
export function addressHash(address: string): string {
  return createHash('sha256').update(address.trim().toLowerCase()).digest('hex');
}
