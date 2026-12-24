import { Inject, Injectable } from '@nestjs/common';
import {
  errors,
  newId,
  type ContactLogEntry,
  type ContactLogList,
  type ContactSubjectType,
  type ListContactLogQuery,
  type LogContactInput,
  type Principal,
  type RetractContactInput,
} from '@sportspark/contracts';
import { json, type ContactLogEntriesTable, type Db } from '@sportspark/db';
import type { Selectable } from 'kysely';
import {
  AuditWriter,
  AuthorizationService,
  CapabilityService,
  CLOCK,
  DATABASE,
  listFacilityScope,
  snapshotActor,
  UnitOfWork,
  unknownRecord,
  type Clock,
  type Trx,
} from '../../../kernel';
import { PeopleService } from '../../identity';
import { SupportActions } from '../support.actions';
import { iso, isPermissionError, organizationOf, type Reader } from '../support.shared';
import { CasesService } from './cases.service';

type Row = Selectable<ContactLogEntriesTable>;

/** A contact with the instant it was taken back, if it was. */
export type ContactRow = Row & { retracted_at: Date | string | null };

const CAPABILITY = 'contact_log' as const;

/**
 * Contact log (PA-19 part 2, SPK-SUPPORT-004, DEC-122; handoff S 2c "Call family", S 4c).
 * Proposed, behind the `contact_log` capability switch: logging a contact needs it; reads and
 * retracting an entry stay open.
 *
 * - Staff-only. A customer of any household, and staff without the role, learn nothing
 *   (NOT_FOUND, §4.10): the log is a customer-private record.
 * - Authorized like reading the person's contact details: after the staff action, identity's own
 *   read of the person runs with the operator's principal (`PeopleService.getPerson`), so whoever
 *   could not see the phone number cannot log or read a call to it.
 * - Append-only. A contact logged in error is taken back by its recorder (or a manager) with a
 *   reason: a new `retraction` row; the contact stays and is shown as retracted.
 * - No free text (§4.14): who, when, channel, outcome and the record it was about.
 */
@Injectable()
export class ContactLogService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly uow: UnitOfWork,
    private readonly authorization: AuthorizationService,
    private readonly audit: AuditWriter,
    private readonly capabilities: CapabilityService,
    private readonly people: PeopleService,
    private readonly cases: CasesService,
  ) {}

  private view(principal: Principal, row: ContactRow): ContactLogEntry {
    return {
      id: row.id,
      personId: row.person_id,
      channel: row.channel ?? 'phone',
      outcome: row.outcome,
      subject:
        row.subject_type && row.subject_id ? { type: row.subject_type, id: row.subject_id } : null,
      facilityId: row.facility_id,
      contactedAt: iso(row.contacted_at),
      recordedByPersonId: row.recorded_by_person_id,
      mine: principal.personId === row.recorded_by_person_id,
      retractedAt: row.retracted_at ? iso(row.retracted_at) : null,
    };
  }

  private contacts(db: Reader, organizationId: string) {
    return db
      .selectFrom('contact_log_entries as c')
      .leftJoin('contact_log_entries as r', (join) =>
        join
          .onRef('r.organization_id', '=', 'c.organization_id')
          .onRef('r.corrects_id', '=', 'c.id'),
      )
      .selectAll('c')
      .select('r.contacted_at as retracted_at')
      .where('c.organization_id', '=', organizationId)
      .where('c.kind', '=', 'contact');
  }

  /** The staff action, then identity's own read of the person with the operator's principal. */
  private async requireOn(
    principal: Principal,
    action: typeof SupportActions.logContact | typeof SupportActions.readContactLog,
    organizationId: string,
    personId: string,
    facilityId: string | null | undefined,
  ): Promise<void> {
    await this.authorization.require(principal, action, {
      type: 'contact_log_entry',
      organizationId,
      facilityId: facilityId ?? undefined,
      subjectPersonIds: [personId],
      protected: true,
    });
    try {
      await this.people.getPerson(principal, personId);
    } catch (error) {
      if (isPermissionError(error)) throw errors.protectedNotFound('person');
      throw error;
    }
  }

  /** SPK-SUPPORT-004: note a contact with a person, now, by the caller. */
  async log(
    principal: Principal,
    input: LogContactInput,
    correlationId: string | null,
  ): Promise<ContactLogEntry> {
    const organizationId = organizationOf(principal);
    await this.requireOn(
      principal,
      SupportActions.logContact,
      organizationId,
      input.personId,
      input.facilityId,
    );
    if (!principal.personId) {
      throw errors.validation('A contact is logged by a named staff member.', {
        code: 'RECORDER_REQUIRED',
      });
    }
    const recorder = principal.personId;
    return this.uow.run(async ({ trx }) => {
      await this.capabilities.require(organizationId, CAPABILITY, trx);
      const id = newId();
      const now = this.clock.now();
      await trx
        .insertInto('contact_log_entries')
        .values({
          id,
          organization_id: organizationId,
          person_id: input.personId,
          kind: 'contact',
          channel: input.channel,
          outcome: input.outcome ?? null,
          subject_type: input.subject?.type ?? null,
          subject_id: input.subject?.id ?? null,
          facility_id: input.facilityId ?? null,
          corrects_id: null,
          reason: null,
          contacted_at: now,
          recorded_by_person_id: recorder,
          recorded_by: json(snapshotActor(principal)),
        })
        .execute()
        .catch(
          unknownRecord({
            contact_log_entries_organization_id_facility_id_fkey: () =>
              errors.notFound('facility', input.facilityId),
          }),
        );
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: SupportActions.logContact.id,
        targetType: 'contact_log_entry',
        targetId: id,
        reason: input.reason ?? null,
        correlationId,
        // The person contacted is the target's own column; the audit names no one (§4.14).
        details: {
          channel: input.channel,
          outcome: input.outcome ?? null,
          subject: input.subject ?? null,
        },
      });
      return this.view(principal, await this.load(trx, organizationId, id));
    });
  }

  private async load(db: Reader, organizationId: string, id: string): Promise<ContactRow> {
    const row = await this.contacts(db, organizationId).where('c.id', '=', id).executeTakeFirst();
    if (!row) throw errors.protectedNotFound('contact_log_entry');
    return row;
  }

  /**
   * SPK-SUPPORT-004: take back a contact logged in error. Its recorder, or a manager
   * (`support.manage_contact_log`), with a reason. Replay-safe: an entry already retracted is
   * returned as it is.
   */
  async retract(
    principal: Principal,
    id: string,
    input: RetractContactInput,
    correlationId: string | null,
  ): Promise<ContactLogEntry> {
    const organizationId = organizationOf(principal);
    const found = await this.contacts(this.db, organizationId)
      .where('c.id', '=', id)
      .executeTakeFirst();
    if (!found) {
      // Staff-only and protected: nobody learns whether an entry exists.
      await this.authorization.require(principal, SupportActions.logContact, {
        type: 'contact_log_entry',
        organizationId,
        protected: true,
      });
      throw errors.protectedNotFound('contact_log_entry');
    }
    await this.requireOn(
      principal,
      SupportActions.logContact,
      organizationId,
      found.person_id,
      found.facility_id,
    );
    if (found.recorded_by_person_id !== principal.personId) {
      await this.authorization.require(principal, SupportActions.manageContactLog, {
        type: 'contact_log_entry',
        id,
        organizationId,
        facilityId: found.facility_id ?? undefined,
      });
    }
    if (!principal.personId) {
      throw errors.validation('A contact is retracted by a named staff member.', {
        code: 'RECORDER_REQUIRED',
      });
    }
    const recorder = principal.personId;
    return this.uow.run(async ({ trx }) => {
      // Never gated by the switch (`capabilities.ts`: corrections and reversals never are): a
      // call logged against the wrong family while `contact_log` was on can always be retracted.
      // Serialize on the entry: the partial unique index is the guarantee, this the early answer.
      await this.lockEntry(trx, organizationId, id);
      const current = await this.load(trx, organizationId, id);
      if (current.retracted_at) return this.view(principal, current);
      const retractionId = newId();
      await trx
        .insertInto('contact_log_entries')
        .values({
          id: retractionId,
          organization_id: organizationId,
          person_id: current.person_id,
          kind: 'retraction',
          channel: null,
          outcome: null,
          subject_type: current.subject_type,
          subject_id: current.subject_id,
          facility_id: current.facility_id,
          corrects_id: id,
          reason: input.reason,
          contacted_at: this.clock.now(),
          recorded_by_person_id: recorder,
          recorded_by: json(snapshotActor(principal)),
        })
        .execute();
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: 'support.retract_contact',
        targetType: 'contact_log_entry',
        targetId: id,
        reason: input.reason,
        correlationId,
        details: { retractionId },
      });
      return this.view(principal, await this.load(trx, organizationId, id));
    });
  }

  private async lockEntry(trx: Trx, organizationId: string, id: string): Promise<void> {
    await trx
      .selectFrom('contact_log_entries')
      .select('id')
      .where('organization_id', '=', organizationId)
      .where('id', '=', id)
      .forUpdate()
      .execute();
  }

  /**
   * Staff read the log of a person, or of the records of one type (the rows of a list). Entries
   * about a person the caller may not read, or of a facility outside their scope, are left out.
   */
  async list(principal: Principal, query: ListContactLogQuery): Promise<ContactLogList> {
    const organizationId = organizationOf(principal);
    await this.authorization.require(principal, SupportActions.readContactLog, {
      type: 'contact_log_entry',
      organizationId,
      subjectPersonIds: query.personId ? [query.personId] : undefined,
      protected: true,
    });
    let q = this.contacts(this.db, organizationId);
    if (query.personId) {
      await this.requireOn(
        principal,
        SupportActions.readContactLog,
        organizationId,
        query.personId,
        null,
      );
      q = q.where(
        'c.person_id',
        'in',
        await this.cases.resolvingIds(organizationId, query.personId),
      );
    }
    if (query.subjectType && query.subjectIds) {
      q = q
        .where('c.subject_type', '=', query.subjectType)
        .where('c.subject_id', 'in', [...query.subjectIds]);
    }
    const rows = await q
      .orderBy('c.contacted_at', 'desc')
      .orderBy('c.id', 'desc')
      .limit(query.limit)
      .execute();
    return { items: await this.readable(principal, organizationId, rows, query.personId) };
  }

  /** The rows the caller may read: their facilities, and people identity lets them read. */
  private async readable(
    principal: Principal,
    organizationId: string,
    rows: readonly ContactRow[],
    alreadyChecked?: string,
  ): Promise<ContactLogEntry[]> {
    const scope = listFacilityScope(principal, SupportActions.readContactLog);
    const facilities = scope ? new Set(scope) : null;
    const allowed = new Map<string, boolean>();
    const resolved = alreadyChecked
      ? new Set(await this.cases.resolvingIds(organizationId, alreadyChecked))
      : new Set<string>();
    const out: ContactLogEntry[] = [];
    for (const row of rows) {
      if (row.facility_id && facilities && !facilities.has(row.facility_id)) continue;
      if (!resolved.has(row.person_id)) {
        let ok = allowed.get(row.person_id);
        if (ok === undefined) {
          try {
            await this.people.getPerson(principal, row.person_id);
            ok = true;
          } catch (error) {
            if (!isPermissionError(error)) throw error;
            ok = false;
          }
          allowed.set(row.person_id, ok);
        }
        if (!ok) continue;
      }
      out.push(this.view(principal, row));
    }
    return out;
  }

  /**
   * The contacts about the given people, newest first, from a keyset position: the customer
   * timeline's source (S 4c). The caller has already authorized the timeline read; whether the
   * viewer may see the contact log is `mayRead`.
   */
  async about(
    organizationId: string,
    personIds: readonly string[],
    from: { at: string; id: string } | null,
    limit: number,
  ): Promise<ContactRow[]> {
    if (personIds.length === 0) return [];
    let q = this.contacts(this.db, organizationId).where('c.person_id', 'in', [...personIds]);
    if (from) {
      q = q.where((eb) =>
        eb.or([
          eb('c.contacted_at', '<', new Date(from.at)),
          eb.and([eb('c.contacted_at', '=', new Date(from.at)), eb('c.id', '<', from.id)]),
        ]),
      );
    }
    return q.orderBy('c.contacted_at', 'desc').orderBy('c.id', 'desc').limit(limit).execute();
  }

  async mayRead(principal: Principal, organizationId: string): Promise<boolean> {
    const decision = await this.authorization.decide(principal, SupportActions.readContactLog, {
      type: 'contact_log_entry',
      organizationId,
    });
    return decision.allowed;
  }

  subjectLabel(type: ContactSubjectType | null): string | null {
    switch (type) {
      case 'waitlist_offer':
        return 'a waitlist offer';
      case 'expected_arrival':
        return 'an expected arrival';
      case 'enrollment':
        return 'a registration';
      case 'booking':
        return 'a booking';
      case 'support_case':
        return 'a support request';
      default:
        return null;
    }
  }
}
