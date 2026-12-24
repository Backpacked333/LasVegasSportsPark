import { Inject, Injectable } from '@nestjs/common';
import type { Db } from '@sportspark/db';
import { CapabilityService, DATABASE, executorFor, type Trx } from '../../../kernel';
import { PRICING_PORT, type PricingPort } from '../../catalog';
import {
  PERSON_DIRECTORY_PORT,
  survivingPersonIds,
  type PersonDirectoryPort,
} from '../../identity';
import type { ExpectedAtSession, SessionRosterPort } from '../enrollment.ports';
import { attendsSessionSql } from './attended-sessions';

/**
 * SESSION_ROSTER_PORT (SPK-ENTRY-001, SPK-PAY-014, proposed amendment PA-03): who a session of an
 * offering expects. A confirmed registration attends every session unless it carries a day
 * selection, in which case it attends only the sessions selected. A confirmed booking of the
 * session (a makeup, a trial, a pickup game, a package or membership visit) brings its participant
 * too. A person comes once, through the registration when they have both, and as the surviving
 * record when a duplicate of theirs was merged (SPK-IAM-007: the rows keep the old id).
 *
 * Each participant of a registration comes with the add-ons bought for that day (an add-on
 * selected for the registration counts on every day attended) while `price_tiers_addons` is on;
 * the list of people never depends on it. Read-only, from enrollment's own records; add-on names
 * come from catalog's port.
 */
@Injectable()
export class SessionRoster implements SessionRosterPort {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(PRICING_PORT) private readonly pricing: PricingPort,
    private readonly capabilities: CapabilityService,
    @Inject(PERSON_DIRECTORY_PORT) private readonly persons: PersonDirectoryPort,
  ) {}

  async expectedAtSession(
    organizationId: string,
    offeringId: string,
    sessionId: string,
    trx?: Trx,
  ): Promise<ExpectedAtSession[]> {
    const db = trx ?? executorFor(this.db);
    const enrollments = await db
      .selectFrom('enrollments')
      .select(['id', 'participant_person_id', 'basket_line_id'])
      .where('organization_id', '=', organizationId)
      .where('offering_id', '=', offeringId)
      .where('status', '=', 'confirmed')
      // The one rule of which sessions an enrollment attends (`attended-sessions.ts`).
      .where(attendsSessionSql(sessionId))
      .orderBy('participant_person_id')
      .orderBy('id')
      .execute();
    const bookings = await db
      .selectFrom('session_bookings')
      .select(['id', 'participant_person_id'])
      .where('organization_id', '=', organizationId)
      .where('offering_id', '=', offeringId)
      .where('session_id', '=', sessionId)
      .where('status', '=', 'confirmed')
      .orderBy('participant_person_id')
      .orderBy('id')
      .execute();
    const lineIds = enrollments.flatMap((e) => e.basket_line_id ?? []);
    const addonRows =
      lineIds.length > 0 &&
      (await this.capabilities.isEnabled(organizationId, 'price_tiers_addons'))
        ? await db
            .selectFrom('basket_line_addons')
            .select(['basket_line_id', 'addon_id'])
            .where('organization_id', '=', organizationId)
            .where('basket_line_id', 'in', lineIds)
            .where((eb) => eb.or([eb('session_id', 'is', null), eb('session_id', '=', sessionId)]))
            .execute()
        : [];
    const addons =
      addonRows.length > 0
        ? (await this.pricing.offeringExtras(organizationId, offeringId, trx)).addons
        : [];
    const surviving = await survivingPersonIds(
      this.persons,
      organizationId,
      [...enrollments, ...bookings].map((row) => row.participant_person_id),
      trx,
    );
    const expected = new Map<string, ExpectedAtSession>();
    for (const enrollment of enrollments) {
      const personId = surviving(enrollment.participant_person_id);
      const chosen = new Set(
        addonRows
          .filter((row) => row.basket_line_id === enrollment.basket_line_id)
          .map((row) => row.addon_id),
      );
      const known = expected.get(personId);
      // In the catalog's own order of the add-ons, so the list reads the same every day.
      const bought = addons
        .filter((addon) => chosen.has(addon.id))
        .map((addon) => ({ addonId: addon.id, code: addon.code, name: addon.name }));
      if (known) {
        const have = new Set(known.addons.map((addon) => addon.addonId));
        known.addons.push(...bought.filter((addon) => !have.has(addon.addonId)));
        continue;
      }
      expected.set(personId, {
        participantPersonId: personId,
        via: 'enrollment',
        enrollmentId: enrollment.id,
        bookingId: null,
        addons: bought,
      });
    }
    for (const booking of bookings) {
      const personId = surviving(booking.participant_person_id);
      if (expected.has(personId)) continue;
      expected.set(personId, {
        participantPersonId: personId,
        via: 'booking',
        enrollmentId: null,
        bookingId: booking.id,
        addons: [],
      });
    }
    return [...expected.values()];
  }

  async bookedAtSession(organizationId: string, sessionId: string, trx?: Trx): Promise<string[]> {
    const rows = await (trx ?? executorFor(this.db))
      .selectFrom('session_bookings')
      .select('participant_person_id')
      .distinct()
      .where('organization_id', '=', organizationId)
      .where('session_id', '=', sessionId)
      .where('status', '=', 'confirmed')
      .orderBy('participant_person_id')
      .execute();
    const personIds = rows.map((row) => row.participant_person_id);
    const surviving = await survivingPersonIds(this.persons, organizationId, personIds, trx);
    return [...new Set(personIds.map(surviving))];
  }
}
