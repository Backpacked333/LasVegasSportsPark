import { Inject, Injectable } from '@nestjs/common';
import { systemPrincipal } from '@sportspark/contracts';
import type { Db } from '@sportspark/db';
import { DATABASE, executorFor, type Trx } from '../../../kernel';
import { lastDayIsOver, type CurrentParticipationPort } from '../../catalog';
import { SeasonsService, TEAM_ENTRY_QUERY_PORT, type TeamEntryQueryPort } from '../../competition';
import { PERSON_DIRECTORY_PORT, type PersonDirectoryPort } from '../../identity';
import { BOOKING_INTENTS } from '../enrollment.policy';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * What a person takes part in now (SPK-REG-011), registered as catalog's
 * CURRENT_PARTICIPATION_IMPL: catalog asks which of its waivers somebody still needs. Enrollment
 * joins its own registrations and reservations with competition's rosters. A read: it writes
 * nothing. Records of one person that were merged count as one (SPK-IAM-007): their registrations
 * keep the id they were made under.
 *
 * - `registered`: pending and confirmed registrations, applications waiting for a decision, and
 *   trials without a date.
 * - `reserved`: session bookings (a dated trial has one) and rentals that are not over, places
 *   reserved to be paid at the desk, and the season's registration offering of each team the
 *   person plays for, until the season ends (the offering the desk and the readiness check take a
 *   player's forms from).
 */
@Injectable()
export class CurrentParticipationReader implements CurrentParticipationPort {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(TEAM_ENTRY_QUERY_PORT) private readonly teamEntries: TeamEntryQueryPort,
    @Inject(PERSON_DIRECTORY_PORT) private readonly persons: PersonDirectoryPort,
    private readonly seasons: SeasonsService,
  ) {}

  async offeringsOf(
    organizationId: string,
    personId: string,
    at: Date,
    trx?: Trx,
  ): Promise<{ registered: string[]; reserved: string[] }> {
    const db = trx ?? executorFor(this.db);
    const resolving = await this.persons.personIdsResolvingTo(organizationId, personId, trx);
    const personIds = resolving.length > 0 ? resolving : [personId];
    const enrollments = await db
      .selectFrom('enrollments')
      .select('offering_id')
      .where('organization_id', '=', organizationId)
      .where('participant_person_id', 'in', personIds)
      .where('status', 'in', ['pending', 'confirmed'])
      // A rental or a party counts by its own dates, below.
      .where('intent', 'not in', [...BOOKING_INTENTS])
      .execute();
    const applications = await db
      .selectFrom('applications')
      .select('offering_id')
      .where('organization_id', '=', organizationId)
      .where('participant_person_id', 'in', personIds)
      .where('status', 'in', ['submitted', 'awaiting_review'])
      .execute();
    const trials = await db
      .selectFrom('trial_participations')
      .select('offering_id')
      .where('organization_id', '=', organizationId)
      .where('participant_person_id', 'in', personIds)
      .where('status', '=', 'scheduled')
      .where('session_booking_id', 'is', null)
      .execute();
    const reservedForDesk = await db
      .selectFrom('desk_reservations as d')
      .innerJoin('basket_lines as l', (join) =>
        join
          .onRef('l.organization_id', '=', 'd.organization_id')
          .onRef('l.basket_id', '=', 'd.basket_id'),
      )
      .select('l.offering_id')
      .where('d.organization_id', '=', organizationId)
      .where('d.status', '=', 'waiting')
      .where('d.pay_by', '>', at)
      .where('l.participant_person_id', 'in', personIds)
      .execute();
    const sessions = await db
      .selectFrom('session_bookings')
      .select('offering_id')
      .where('organization_id', '=', organizationId)
      .where('participant_person_id', 'in', personIds)
      .where('status', 'in', ['pending', 'confirmed'])
      .where('scheduled_end', '>', at)
      .execute();
    const bookings = await db
      .selectFrom('bookings as b')
      .select('b.offering_id')
      .where('b.organization_id', '=', organizationId)
      .where('b.status', 'in', ['requested', 'held', 'awaiting_staff', 'confirmed'])
      .where('b.last_end', '>', at)
      .where((eb) =>
        eb.or([
          eb('b.booker_person_id', 'in', personIds),
          eb.exists(
            eb
              .selectFrom('booking_roster_members as m')
              .select('m.id')
              .whereRef('m.organization_id', '=', 'b.organization_id')
              .whereRef('m.booking_id', '=', 'b.id')
              .where('m.person_id', 'in', personIds)
              .where('m.status', '=', 'joined'),
          ),
        ]),
      )
      .execute();
    const ids = (rows: ReadonlyArray<{ offering_id: string }>) => rows.map((r) => r.offering_id);
    return {
      registered: [...new Set([...ids(enrollments), ...ids(applications), ...ids(trials)])],
      reserved: [
        ...new Set([
          ...ids(sessions),
          ...ids(bookings),
          ...ids(reservedForDesk),
          ...(await this.teamOfferings(organizationId, personIds, at, trx)),
        ]),
      ],
    };
  }

  private async teamOfferings(
    organizationId: string,
    personIds: readonly string[],
    at: Date,
    trx?: Trx,
  ): Promise<string[]> {
    const offerings: string[] = [];
    const system = systemPrincipal(organizationId, 'enrollment.participation');
    const places = [];
    for (const id of personIds) {
      places.push(...(await this.teamEntries.entriesOfPerson(organizationId, id, at, trx)));
    }
    for (const place of places) {
      // A captain or coach who is not on the roster plays in no game.
      if (place.membershipStatus === null) continue;
      const entry = await this.teamEntries.findTeamEntry(organizationId, place.teamEntryId, trx);
      if (!entry || entry.status === 'withdrawn' || entry.status === 'rejected') continue;
      const season = await this.seasons.getSeason(system, place.seasonId);
      const ref = season.registrationOfferingRef;
      if (ref && UUID.test(ref) && !lastDayIsOver(season.endsOn, at)) offerings.push(ref);
    }
    return offerings;
  }
}
