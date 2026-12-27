import { Inject, Injectable } from '@nestjs/common';
import {
  errors,
  newId,
  type ActivityDetail,
  type ExpectedAbsence,
  type ExpectedAbsenceList,
  type ListExpectedAbsencesQuery,
  type NotComing,
  type Principal,
  type RecordExpectedAbsenceInput,
  type WithdrawExpectedAbsenceInput,
} from '@sportspark/contracts';
import { json, type Db, type ExpectedAbsencesTable } from '@sportspark/db';
import type { Selectable } from 'kysely';
import {
  AuditWriter,
  AuthorizationService,
  CapabilityService,
  CLOCK,
  Outbox,
  snapshotActor,
  UnitOfWork,
  type Clock,
  type Trx,
} from '../../../kernel';
import {
  PERSON_DIRECTORY_PORT,
  personRecordIds,
  survivingPersonIds,
  type PersonDirectoryPort,
} from '../../identity';
import { EntryActions } from '../entry.actions';
import { EntryEvents } from '../entry.events';
import {
  attended,
  currentHeads,
  effectiveState,
  iso,
  observationLike,
  organizationOf,
} from '../entry.shared';
import { ActivityResolver, type ResolvedActivity } from './activity-resolver';
import { ArrivalChecks } from './arrival-checks';
import { attendanceLockKey, lockEntrySubjects } from './subject-locks';

type Row = Selectable<ExpectedAbsencesTable>;
type Reader = Db | Trx;

const CAPABILITY = 'expected_absence' as const;

/**
 * "Not coming" recorded by the desk (PA-19 part 3, SPK-ENTRY-009, DEC-123; handoff S 2a, S 2d).
 * Proposed, behind the `expected_absence` capability switch: a new note needs it; reads and
 * taking a note back stay open.
 *
 * A family tells the desk a participant will not come to an activity. Staff note it with a coarse
 * reason and who told them; the participant then leaves "Still expected" and the assigned coach
 * sees "Not coming". It is an expectation, never an attendance observation: "Absent" stays what
 * someone saw at the activity, and a participant who turns up is recorded present as usual (the
 * note then no longer shows).
 *
 * Append-only: a note is taken back by a `withdrawn` row that follows it, and a later note follows
 * that withdrawal, so each person has one line of rows per activity and its last row is the
 * current answer (the unique indexes of migration 0881 are the guarantee).
 */
@Injectable()
export class ExpectedAbsencesService {
  constructor(
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(PERSON_DIRECTORY_PORT) private readonly people: PersonDirectoryPort,
    private readonly uow: UnitOfWork,
    private readonly authorization: AuthorizationService,
    private readonly audit: AuditWriter,
    private readonly outbox: Outbox,
    private readonly capabilities: CapabilityService,
    private readonly resolver: ActivityResolver,
    private readonly checks: ArrivalChecks,
  ) {}

  /**
   * Whether the activity expects the person: a confirmed registration that attends the session or
   * a confirmed booking of it (enrollment's port, the facts the desk's "Still expected" list and
   * the attendance read's `expected` are made of), or, for an event, a commitment on it or a place
   * on a roster playing in it (scheduling and competition). `ArrivalChecks.participationBasis` is
   * the entry module's one reading of those facts; a participation that is not confirmed yet is
   * not an expected arrival.
   */
  private async isExpected(
    trx: Trx,
    organizationId: string,
    personId: string,
    activity: ResolvedActivity,
  ): Promise<boolean> {
    const basis = await this.checks.participationBasis(trx, organizationId, personId, activity);
    if (!basis) return false;
    return !('status' in basis) || basis.status === 'confirmed';
  }

  private view(note: Row, withdrawal: Row | null, activity: ActivityDetail): ExpectedAbsence {
    return {
      id: note.id,
      personId: note.person_id,
      activity,
      facilityId: note.facility_id,
      status: withdrawal ? 'withdrawn' : 'not_coming',
      reasonCode: note.reason_code ?? 'other',
      toldBy: note.told_by ?? 'other',
      toldByPersonId: note.told_by_person_id,
      recordedAt: iso(note.recorded_at),
      recordedByPersonId: note.recorded_by_person_id,
      withdrawnAt: withdrawal ? iso(withdrawal.recorded_at) : null,
    };
  }

  private chain(db: Reader, organizationId: string, type: string, activityId: string) {
    return db
      .selectFrom('expected_absences')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('activity_type', '=', type as Row['activity_type'])
      .where('activity_id', '=', activityId);
  }

  /** The last row of a person's line for an activity (null: nothing was ever noted). */
  private tailOf(rows: readonly Row[]): Row | null {
    const followed = new Set(rows.flatMap((r) => (r.corrects_id ? [r.corrects_id] : [])));
    return rows.find((r) => !followed.has(r.id)) ?? null;
  }

  private target(organizationId: string, activity: { detail: ActivityDetail; facilityId: string }) {
    return {
      type: 'activity',
      id: activity.detail.id,
      organizationId,
      facilityId: activity.facilityId,
    };
  }

  /**
   * SPK-ENTRY-009: note that a participant is not coming. Refused when the switch is off
   * (CAPABILITY_DISABLED), the activity is canceled or over (RESOURCE_CONFLICT), the person is not
   * among the participants the activity expects (RESOURCE_CONFLICT `not_expected`: the same answer
   * for a person who does not exist, so the desk learns nothing about anyone outside the
   * activity, §4.10, §4.14), or the participant is already recorded present (RESOURCE_CONFLICT
   * `already_here`). Replay-safe: a participant already noted not coming gets the standing note
   * back.
   */
  async record(
    principal: Principal,
    body: RecordExpectedAbsenceInput,
    correlationId: string | null,
  ): Promise<ExpectedAbsence> {
    const organizationId = organizationOf(principal);
    const activity = await this.resolver.resolve(organizationId, body.activity);
    await this.authorization.require(
      principal,
      EntryActions.recordExpectedAbsence,
      this.target(organizationId, activity),
    );
    if (!principal.personId) {
      throw errors.validation('A note is recorded by a named staff member.', {
        code: 'recorder_required',
      });
    }
    const recorder = principal.personId;
    const now = this.clock.now();
    if (activity.canceled) {
      throw errors.resourceConflict('This activity was canceled; nobody is expected at it.', {
        code: 'activity_canceled',
      });
    }
    if (activity.end.getTime() <= now.getTime()) {
      throw errors.resourceConflict(
        'This activity is over; attendance says who came and who did not.',
        { code: 'activity_over', activityEnd: activity.end.toISOString() },
      );
    }
    return this.uow.run(async ({ trx }) => {
      await this.capabilities.require(organizationId, CAPABILITY, trx);
      // Only someone the activity expects can be noted not coming: the note puts the person's
      // name on the coach's tiles and in an append-only table. One answer for "not expected here"
      // and "no such person".
      const person = await this.people.findPerson(organizationId, body.personId, trx);
      if (
        !person ||
        person.status !== 'active' ||
        !(await this.isExpected(trx, organizationId, body.personId, activity))
      ) {
        throw errors.resourceConflict('This person is not expected at this activity.', {
          code: 'not_expected',
        });
      }
      if (body.toldByPersonId) {
        const teller = await this.people.findPerson(organizationId, body.toldByPersonId, trx);
        if (!teller) throw errors.notFound('person', body.toldByPersonId);
      }
      // The same lock attendance takes: a note and an arrival about one person never interleave.
      await lockEntrySubjects(trx, [
        attendanceLockKey(organizationId, activity.detail.type, activity.detail.id, body.personId),
      ]);
      // SPK-IAM-007: seen, or noted, under a record merged into this person since counts.
      const recordsOf = await personRecordIds(this.people, organizationId, [body.personId], trx);
      const ids = recordsOf(body.personId);
      if (await this.isHere(trx, organizationId, activity.detail, ids)) {
        throw errors.resourceConflict('This participant is already recorded at the activity.', {
          code: 'already_here',
        });
      }
      const rows = await this.chain(trx, organizationId, activity.detail.type, activity.detail.id)
        .where('person_id', 'in', ids)
        .execute();
      const tails = ids.map((id) => this.tailOf(rows.filter((r) => r.person_id === id)));
      const standing = tails.find((row) => row?.kind === 'not_coming');
      if (standing) return this.view(standing, null, activity.detail);
      // A line of rows is about one record: a new note follows this record's own line.
      const tail = tails[ids.indexOf(body.personId)] ?? null;
      const id = newId();
      await trx
        .insertInto('expected_absences')
        .values({
          id,
          organization_id: organizationId,
          facility_id: activity.facilityId,
          person_id: body.personId,
          activity_type: activity.detail.type,
          activity_id: activity.detail.id,
          offering_id: activity.detail.offeringId,
          kind: 'not_coming',
          reason_code: body.reasonCode,
          told_by: body.toldBy,
          told_by_person_id: body.toldByPersonId ?? null,
          corrects_id: tail?.id ?? null,
          correction_reason: null,
          recorded_at: now,
          recorded_by_person_id: recorder,
          recorded_by: json(snapshotActor(principal)),
        })
        .execute();
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: EntryActions.recordExpectedAbsence.id,
        targetType: 'expected_absence',
        targetId: id,
        correlationId,
        // Codes only: neither the participant nor anything said about them (§4.14).
        details: {
          activityType: activity.detail.type,
          activityId: activity.detail.id,
          reasonCode: body.reasonCode,
          toldBy: body.toldBy,
        },
      });
      await this.outbox.enqueue(trx, EntryEvents.expectedAbsenceChanged, {
        organizationId,
        aggregateType: 'expected_absence',
        aggregateId: id,
        correlationId,
        payload: {
          expectedAbsenceId: id,
          facilityId: activity.facilityId,
          personId: body.personId,
          activityType: activity.detail.type,
          activityId: activity.detail.id,
          state: 'not_coming',
        },
      });
      const row = await this.load(trx, organizationId, id);
      return this.view(row, null, activity.detail);
    });
  }

  private async load(db: Reader, organizationId: string, id: string): Promise<Row> {
    const row = await db
      .selectFrom('expected_absences')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('id', '=', id)
      .executeTakeFirst();
    if (!row) throw errors.protectedNotFound('expected_absence');
    return row;
  }

  private detailOf(row: Row): ActivityDetail {
    return {
      type: row.activity_type,
      id: row.activity_id,
      offeringId: row.offering_id,
      sessionId: row.activity_type === 'session' ? row.activity_id : null,
      eventId: row.activity_type === 'event' ? row.activity_id : null,
    };
  }

  /**
   * SPK-ENTRY-009: the participant is coming after all. A new `withdrawn` row with the reason;
   * the note itself is never edited. Replay-safe: a note already taken back is returned as it is.
   * A correction, so it works whether or not the `expected_absence` switch is on.
   */
  async withdraw(
    principal: Principal,
    id: string,
    body: WithdrawExpectedAbsenceInput,
    correlationId: string | null,
  ): Promise<ExpectedAbsence> {
    const organizationId = organizationOf(principal);
    const found = await this.uow
      .reader()
      .selectFrom('expected_absences')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('id', '=', id)
      .where('kind', '=', 'not_coming')
      .executeTakeFirst();
    await this.authorization.require(principal, EntryActions.recordExpectedAbsence, {
      type: 'activity',
      id: found?.activity_id,
      organizationId,
      facilityId: found?.facility_id,
      protected: !found,
    });
    if (!found) throw errors.protectedNotFound('expected_absence');
    if (!principal.personId) {
      throw errors.validation('A note is taken back by a named staff member.', {
        code: 'recorder_required',
      });
    }
    const recorder = principal.personId;
    return this.uow.run(async ({ trx }) => {
      // Never gated by the switch (`capabilities.ts`: corrections and reversals never are): a
      // note taken while `expected_absence` was on can always be taken back, or the coach would
      // keep reading "Not coming" for a child who is coming.
      const surviving = await survivingPersonIds(
        this.people,
        organizationId,
        [found.person_id],
        trx,
      );
      await lockEntrySubjects(trx, [
        attendanceLockKey(
          organizationId,
          found.activity_type,
          found.activity_id,
          surviving(found.person_id),
        ),
      ]);
      const follower = await trx
        .selectFrom('expected_absences')
        .selectAll()
        .where('organization_id', '=', organizationId)
        .where('corrects_id', '=', id)
        .executeTakeFirst();
      if (follower) return this.view(found, follower, this.detailOf(found));
      const withdrawalId = newId();
      await trx
        .insertInto('expected_absences')
        .values({
          id: withdrawalId,
          organization_id: organizationId,
          facility_id: found.facility_id,
          person_id: found.person_id,
          activity_type: found.activity_type,
          activity_id: found.activity_id,
          offering_id: found.offering_id,
          kind: 'withdrawn',
          reason_code: null,
          told_by: null,
          told_by_person_id: null,
          corrects_id: id,
          correction_reason: body.reason,
          recorded_at: this.clock.now(),
          recorded_by_person_id: recorder,
          recorded_by: json(snapshotActor(principal)),
        })
        .execute();
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: 'entry.withdraw_expected_absence',
        targetType: 'expected_absence',
        targetId: id,
        reason: body.reason,
        correlationId,
        details: { withdrawalId },
      });
      await this.outbox.enqueue(trx, EntryEvents.expectedAbsenceChanged, {
        organizationId,
        aggregateType: 'expected_absence',
        aggregateId: id,
        correlationId,
        payload: {
          expectedAbsenceId: id,
          facilityId: found.facility_id,
          personId: found.person_id,
          activityType: found.activity_type,
          activityId: found.activity_id,
          state: 'withdrawn',
        },
      });
      const withdrawal = await this.load(trx, organizationId, withdrawalId);
      return this.view(found, withdrawal, this.detailOf(found));
    });
  }

  /** Whether the participant's current attendance says they came (present, late, left early). */
  private async isHere(
    trx: Trx,
    organizationId: string,
    activity: ActivityDetail,
    personIds: readonly string[],
  ): Promise<boolean> {
    const rows = await trx
      .selectFrom('attendance_observations')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('activity_type', '=', activity.type)
      .where('activity_id', '=', activity.id)
      .where('person_id', 'in', [...personIds])
      .execute();
    const state = effectiveState(currentHeads(rows.map(observationLike)));
    return state !== null && attended(state);
  }

  /** The notes that stand for an activity: the last row of each person's line, when not coming. */
  async standing(organizationId: string, activity: ActivityDetail): Promise<Row[]> {
    const rows = await this.chain(this.uow.reader(), organizationId, activity.type, activity.id)
      .orderBy('recorded_at')
      .orderBy('id')
      .execute();
    const followed = new Set(rows.flatMap((r) => (r.corrects_id ? [r.corrects_id] : [])));
    return rows.filter((r) => r.kind === 'not_coming' && !followed.has(r.id));
  }

  /**
   * For the attendance read (S 2d tiles, S 2a "Still expected"): who is noted not coming, by name,
   * without the reason or who told staff. The attendance read has authorized the caller.
   */
  async notComing(organizationId: string, activity: ActivityDetail): Promise<NotComing[]> {
    const rows = await this.standing(organizationId, activity);
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.person_id);
    const surviving = await survivingPersonIds(this.people, organizationId, ids);
    const names = await this.people.displayNames(organizationId, ids.map(surviving));
    return rows.map((r) => {
      const personId = surviving(r.person_id);
      const name = names.get(personId);
      return {
        personId,
        givenName: name?.givenName ?? null,
        familyName: name?.familyName ?? null,
        displayName: name?.displayName ?? null,
        expectedAbsenceId: r.id,
        recordedAt: iso(r.recorded_at),
      };
    });
  }

  /** Desk staff read the standing notes of an activity with the reason and who told staff. */
  async list(principal: Principal, query: ListExpectedAbsencesQuery): Promise<ExpectedAbsenceList> {
    const organizationId = organizationOf(principal);
    const ref =
      query.activityType === 'session'
        ? query.offeringId
          ? { type: 'session' as const, offeringId: query.offeringId, sessionId: query.activityId }
          : null
        : { type: 'event' as const, eventId: query.activityId };
    if (!ref) throw errors.validation('offeringId is required for a session activity.');
    const activity = await this.resolver.resolve(organizationId, ref);
    await this.authorization.require(
      principal,
      EntryActions.readExpectedAbsences,
      this.target(organizationId, activity),
    );
    const rows = await this.standing(organizationId, activity.detail);
    const ids = rows.map((r) => r.person_id);
    const surviving = await survivingPersonIds(this.people, organizationId, ids);
    return {
      items: rows.map((r) => ({
        ...this.view(r, null, activity.detail),
        personId: surviving(r.person_id),
      })),
    };
  }
}
