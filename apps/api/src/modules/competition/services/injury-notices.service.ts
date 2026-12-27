import { Inject, Injectable } from '@nestjs/common';
import {
  errors,
  newId,
  systemPrincipal,
  type InjuryNotice,
  type InjuryNoticeList,
  type ListInjuryNoticesQuery,
  type Principal,
  type RecordFamilyContactInput,
} from '@sportspark/contracts';
import {
  json,
  type Db,
  type IncidentFamilyContactsTable,
  type IncidentsTable,
} from '@sportspark/db';
import { sql, type Selectable, type SqlBool } from 'kysely';
import {
  AuditWriter,
  AuthorizationService,
  CLOCK,
  DATABASE,
  OperationalExceptions,
  UnitOfWork,
  snapshotActor,
  type Clock,
  type Trx,
} from '../../../kernel';
import { PERSON_DIRECTORY_PORT, type PersonDirectoryPort } from '../../identity';
import { InjuryActions } from '../competition-injuries.actions';
import { INJURY_FAMILY_CONTACT } from '../competition-matches.policy';
import { fixtureFacilityIdOf } from '../competition.queries';
import { iso, organizationOf } from '../competition.shared';

type InjuryRow = Pick<
  Selectable<IncidentsTable>,
  | 'id'
  | 'subject_person_id'
  | 'occurred_at'
  | 'severity'
  | 'summary'
  | 'offering_session_id'
  | 'fixture_id'
  | 'facility_id'
  | 'reported_by_person_id'
>;
/** Everything but the restricted columns: the narrative and the evidence are never even read. */
const LIMITED = [
  'id',
  'subject_person_id',
  'occurred_at',
  'severity',
  'summary',
  'offering_session_id',
  'fixture_id',
  'facility_id',
  'reported_by_person_id',
] as const;

/** A match has its facility through the fixture's venue or division, a session its own. */
const FACILITY_OF_INCIDENT = sql<string | null>`coalesce(
  i.facility_id,
  (select coalesce(f.venue_facility_id, d.facility_id)
     from fixtures f
     left join divisions d on d.organization_id = f.organization_id and d.id = f.division_id
     where f.organization_id = i.organization_id and f.id = i.fixture_id))`;

/**
 * Reported injuries for the people who look after the family (SPK-DISC-001, SPK-DISC-004,
 * SPK-COMMS-004, §4.14). The front desk, the managers and the reporter read who is hurt, when, how
 * serious, the safe summary, and the phone calls made (the facility's list holds children only: an
 * adult has no family to phone); a coach or an official only their own reports. Nothing else about an incident is readable here, and another kind of incident is not
 * found. A recorded call that somebody answered takes "Phone the family" off the desk's list; a
 * call nobody answered leaves it there.
 */
@Injectable()
export class InjuryNoticesService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly uow: UnitOfWork,
    private readonly authorization: AuthorizationService,
    private readonly audit: AuditWriter,
    private readonly exceptions: OperationalExceptions,
    @Inject(PERSON_DIRECTORY_PORT) private readonly persons: PersonDirectoryPort,
  ) {}

  async list(principal: Principal, query: ListInjuryNoticesQuery): Promise<InjuryNoticeList> {
    const organizationId = organizationOf(principal);
    await this.authorization.require(principal, InjuryActions.readInjuryNotices, {
      type: 'incident',
      organizationId,
      facilityId: query.facilityId,
    });
    const since = new Date(this.clock.now().getTime() - query.days * 24 * 3_600_000);
    const rows = await this.db
      .selectFrom('incidents as i')
      .select(LIMITED.map((column) => `i.${column}` as const))
      .where('i.organization_id', '=', organizationId)
      .where('i.kind', '=', 'injury')
      .where('i.subject_person_id', 'is not', null)
      .where('i.occurred_at', '>=', since)
      .where(sql<SqlBool>`${FACILITY_OF_INCIDENT} = ${query.facilityId}::uuid`)
      .orderBy('i.occurred_at', 'desc')
      .orderBy('i.id')
      .limit(200)
      .execute();
    // An adult answers for themselves: there is no family to phone, so the desk does not follow it.
    const names = await this.persons.displayNames(
      organizationId,
      rows.flatMap((r) => r.subject_person_id ?? []),
    );
    const children = rows.filter(
      (r) => r.subject_person_id !== null && names.get(r.subject_person_id)?.kind === 'child',
    );
    return { items: await this.present(this.db, organizationId, children) };
  }

  async get(principal: Principal, id: string): Promise<InjuryNotice> {
    const organizationId = organizationOf(principal);
    const row = await this.authorized(
      this.db,
      principal,
      organizationId,
      id,
      InjuryActions.readInjuryNotices,
    );
    return (await this.present(this.db, organizationId, [row]))[0] as InjuryNotice;
  }

  /** POST /v1/incidents/{id}/family-contact: one phone call, as it happened. */
  async recordContact(
    principal: Principal,
    id: string,
    input: RecordFamilyContactInput,
    correlationId: string | null,
  ): Promise<InjuryNotice> {
    const organizationId = organizationOf(principal);
    return this.uow.run(async ({ trx }) => {
      const row = await this.authorized(
        trx,
        principal,
        organizationId,
        id,
        InjuryActions.recordFamilyContact,
      );
      const now = this.clock.now();
      const contactedAt = input.contactedAt ? new Date(input.contactedAt) : now;
      if (contactedAt.getTime() > now.getTime()) {
        throw errors.validation('A call is recorded after it was made.', {
          contactedAt: input.contactedAt,
        });
      }
      const contactId = newId();
      await trx
        .insertInto('incident_family_contacts')
        .values({
          id: contactId,
          organization_id: organizationId,
          incident_id: id,
          contacted_name: input.contactedName,
          relationship: input.relationship ?? null,
          answered: input.answered,
          contacted_at: contactedAt,
          recorded_by: json(snapshotActor(principal)),
          recorded_by_person_id: principal.personId,
          recorded_at: now,
        })
        .execute();
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: InjuryActions.recordFamilyContact.id,
        targetType: 'incident',
        targetId: id,
        reason: input.reason ?? null,
        correlationId,
        // §4.14: whom they phoned stays with the injury; the audit log says that they phoned.
        details: { contactId, answered: input.answered, contactedAt: contactedAt.toISOString() },
      });
      if (input.answered) await this.settle(trx, organizationId, id, contactId);
      return (await this.present(trx, organizationId, [row]))[0] as InjuryNotice;
    });
  }

  /**
   * Whether this principal may follow the injury up, for another module's read about it (whether
   * the message to the family arrived). Throws the same protected answer as `get`.
   */
  async requireFollowUp(principal: Principal, id: string): Promise<{ facilityId: string | null }> {
    const organizationId = organizationOf(principal);
    const row = await this.authorized(
      this.db,
      principal,
      organizationId,
      id,
      InjuryActions.readInjuryNotices,
    );
    return { facilityId: row.facility_id };
  }

  /** The desk's role in the injury's facility, or the reporter's own report; else not found. */
  private async authorized(
    db: Db | Trx,
    principal: Principal,
    organizationId: string,
    id: string,
    action: (typeof InjuryActions)['readInjuryNotices' | 'recordFamilyContact'],
  ): Promise<InjuryRow> {
    const row = await db
      .selectFrom('incidents')
      .select([...LIMITED])
      .where('organization_id', '=', organizationId)
      .where('id', '=', id)
      .where('kind', '=', 'injury')
      .where('subject_person_id', 'is not', null)
      .executeTakeFirst();
    if (!row) throw errors.protectedNotFound('incident');
    const target = {
      type: 'incident',
      id,
      organizationId,
      facilityId:
        row.facility_id ??
        (row.fixture_id ? await fixtureFacilityIdOf(db, organizationId, row.fixture_id) : null),
      protected: true,
    };
    const desk = await this.authorization.decide(principal, action, target);
    if (desk.allowed) return row;
    const own =
      principal.personId !== null &&
      row.reported_by_person_id === principal.personId &&
      (await this.authorization.decide(principal, InjuryActions.followUpOwnInjury, target)).allowed;
    if (!own) throw errors.protectedNotFound('incident');
    return row;
  }

  private async present(
    db: Db | Trx,
    organizationId: string,
    rows: readonly InjuryRow[],
  ): Promise<InjuryNotice[]> {
    if (rows.length === 0) return [];
    const contacts = await db
      .selectFrom('incident_family_contacts')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where(
        'incident_id',
        'in',
        rows.map((r) => r.id),
      )
      .orderBy('contacted_at')
      .orderBy('id')
      .execute();
    const people = [
      ...rows.flatMap((r) => [r.subject_person_id, r.reported_by_person_id]),
      ...contacts.map((c) => c.recorded_by_person_id),
    ].filter((id): id is string => id !== null);
    const names = await this.persons.displayNames(organizationId, people);
    const nameOf = (id: string | null) => (id ? (names.get(id)?.displayName ?? null) : null);
    return rows.map((row) => {
      const calls = contacts.filter((c) => c.incident_id === row.id);
      const reached = calls.find((c) => c.answered);
      return {
        incidentId: row.id,
        personId: row.subject_person_id as string,
        personDisplayName: nameOf(row.subject_person_id),
        occurredAt: iso(row.occurred_at),
        severity: row.severity,
        summary: row.summary,
        sessionId: row.offering_session_id,
        fixtureId: row.fixture_id,
        facilityId: row.facility_id,
        reportedByName: nameOf(row.reported_by_person_id),
        familyReachedAt: reached ? iso(reached.contacted_at) : null,
        familyContacts: calls.map((call) => toFamilyContact(call, nameOf)),
      };
    });
  }

  /** "Phone the family" leaves the desk's list once somebody of the family answered. */
  private async settle(
    trx: Trx,
    organizationId: string,
    incidentId: string,
    contactId: string,
  ): Promise<void> {
    const open = await this.exceptions.list(
      organizationId,
      {
        category: INJURY_FAMILY_CONTACT.category,
        affectedType: 'incident',
        affectedId: incidentId,
        statuses: ['open', 'acknowledged'],
      },
      trx,
    );
    for (const exception of open.items) {
      await this.exceptions.transition(
        trx,
        systemPrincipal(organizationId, 'competition.injury_follow_up'),
        exception.id,
        'resolved',
        { resolution: { familyContactId: contactId } },
      );
    }
  }
}

function toFamilyContact(
  row: Selectable<IncidentFamilyContactsTable>,
  nameOf: (id: string | null) => string | null,
): InjuryNotice['familyContacts'][number] {
  return {
    id: row.id,
    contactedName: row.contacted_name,
    relationship: row.relationship,
    answered: row.answered,
    contactedAt: iso(row.contacted_at),
    phonedBy: nameOf(row.recorded_by_person_id),
  };
}
