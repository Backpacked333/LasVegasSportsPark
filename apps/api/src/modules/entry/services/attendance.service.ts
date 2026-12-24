import { Inject, Injectable } from '@nestjs/common';
import {
  errors,
  newId,
  systemPrincipal,
  type ActivityAttendance,
  type AttendanceQuery,
  type CorrectAttendanceObservationBody,
  type ExpectedParticipant,
  type LatestRelease,
  type ObservedState,
  type PersonAttendance,
  type Principal,
  type RecordAttendanceObservationBody,
  type RecordedObservation,
} from '@sportspark/contracts';
import { isUniqueViolation, json, type Db, type ObservationFlag } from '@sportspark/db';
import {
  AuditWriter,
  AuthorizationService,
  CLOCK,
  OperationalExceptions,
  Outbox,
  snapshotActor,
  UnitOfWork,
  type Clock,
  type Trx,
} from '../../../kernel';
import { SESSION_ROSTER_PORT, type SessionRosterPort } from '../../enrollment';
import {
  PERSON_DIRECTORY_PORT,
  personRecordIds,
  survivingPersonIds,
  type PersonDirectoryPort,
  type PersonDisplayName,
} from '../../identity';
import { EntryActions } from '../entry.actions';
import { EntryEvents } from '../entry.events';
import { ENTRY_POLICY, policyForFacility, type EntryPolicy } from '../entry.policy';
import type { AttendancePort, EffectiveAttendance } from '../entry.ports';
import {
  activityDateOf,
  activityDetailOf,
  addMinutes,
  beforeActivityDay,
  contradictedHeads,
  currentHeads,
  effectiveState,
  headsConflict,
  localDayWindow,
  observationLike,
  organizationOf,
  toObservation,
  type ObservationRow,
  type ReadAudience,
} from '../entry.shared';
import { ActivityResolver, refOf, type ResolvedActivity } from './activity-resolver';
import { ExpectedAbsencesService } from './expected-absences.service';
import { GamePlayers } from './game-players';
import { StaffScope } from './staff-scope';
import { standingReleases } from './standing-releases';
import { attendanceLockKey, lockEntrySubjects } from './subject-locks';

export interface NewObservation {
  activity: ResolvedActivity;
  personId: string;
  observedState: ObservedState;
  observedAt: Date;
  source: 'online' | 'offline_sync';
  deviceId?: string | null;
  clientObservationId?: string | null;
  syncBatchId?: string | null;
  snapshotReference?: string | null;
  snapshotTakenAt?: Date | null;
  flags?: ObservationFlag[];
  correctsObservationId?: string | null;
  correctionReason?: string | null;
}

export interface InsertedObservation {
  row: ObservationRow;
  duplicate: boolean;
  conflict: { exceptionId: string; conflictingObservationIds: string[] } | null;
}

/**
 * R4-OPS-MODULES-06 (SPK-ENTRY-001, SPK-ENTRY-005, §4.15): an observation is a fact about an
 * activity that takes place, judged at the moment it was observed. None is recorded for an
 * activity that was already canceled when observed (the owning module's cancellation time), nor
 * one observed before the activity's facility-local day (attendance taken as people arrive earlier
 * that day is fine). An observation made before a later cancellation is a fact about an activity
 * that was taking place and is recorded (`observedBeforeCancellation`). Corrections of an existing
 * observation are not limited by this. Shared by online recording and offline sync; offline sync
 * keeps every item it still refuses for review (`entry.offline_attendance_unrecorded`).
 */
export function attendanceWindowIssue(
  activity: ResolvedActivity,
  observedAt: Date,
): 'activity_canceled' | 'activity_not_today' | null {
  if (activity.canceled && !observedBeforeCancellation(activity, observedAt)) {
    return 'activity_canceled';
  }
  if (beforeActivityDay(activity, observedAt)) return 'activity_not_today';
  return null;
}

/**
 * Whether the activity was canceled after `observedAt` (by the owning module's cancellation time).
 * A canceled activity without a recorded cancellation time is treated as canceled throughout.
 */
export function observedBeforeCancellation(activity: ResolvedActivity, observedAt: Date): boolean {
  return (
    activity.canceled &&
    activity.canceledAt !== null &&
    observedAt.getTime() < activity.canceledAt.getTime()
  );
}

/** The open review exception of one person's attendance in one activity (dedupe and affected id). */
export const ATTENDANCE_CONFLICT = 'entry.attendance_conflict';
export function conflictSubject(
  activityType: string,
  activityId: string,
  personId: string,
): string {
  return `${activityType}:${activityId}:${personId}`;
}

/**
 * Attendance observations (§4.4, §4.5, §4.8 POST /v1/attendance-observations, SPK-ENTRY-005).
 * Observations are append-only facts about one person in one activity, recorded by desk staff or
 * by the coach or official assigned to that activity. A correction is a new observation naming
 * the one it corrects, with the actor, time and reason; the original is never edited. When
 * independent observations disagree (one says present, another absent) both are kept, flagged
 * `conflict`, and an operational exception asks the attendance review queue to resolve it with a
 * correction (§4.15 "Reconnection must preserve conflicting observations for review").
 */
@Injectable()
export class AttendanceService implements AttendancePort {
  constructor(
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(ENTRY_POLICY) private readonly policy: EntryPolicy,
    @Inject(PERSON_DIRECTORY_PORT) private readonly people: PersonDirectoryPort,
    private readonly uow: UnitOfWork,
    private readonly authorization: AuthorizationService,
    private readonly audit: AuditWriter,
    private readonly outbox: Outbox,
    private readonly exceptions: OperationalExceptions,
    private readonly resolver: ActivityResolver,
    private readonly scope: StaffScope,
    @Inject(SESSION_ROSTER_PORT) private readonly roster: SessionRosterPort,
    private readonly expectedAbsences: ExpectedAbsencesService,
    private readonly gamePlayers: GamePlayers,
  ) {}

  async record(
    principal: Principal,
    body: RecordAttendanceObservationBody,
    correlationId: string | null,
  ): Promise<RecordedObservation> {
    const organizationId = organizationOf(principal);
    const activity = await this.resolver.resolve(organizationId, body.activity);
    await this.scope.requireForActivity(
      principal,
      EntryActions.recordAttendance,
      EntryActions.recordAssignedAttendance,
      activity,
    );
    const now = this.clock.now();
    const policy = policyForFacility(this.policy, activity.facilitySettings);
    const observedAt = body.observedAt ? new Date(body.observedAt) : now;
    if (observedAt.getTime() > addMinutes(now, policy.clockSkewToleranceMinutes).getTime()) {
      throw errors.validation('An observation cannot be recorded for a future time.', {
        code: 'observed_in_future',
      });
    }
    const outside = attendanceWindowIssue(activity, observedAt);
    if (outside === 'activity_canceled') {
      throw errors.resourceConflict(
        'This activity was canceled before the observed time; no attendance is recorded for it.',
        {
          code: 'activity_canceled',
          canceledAt: activity.canceledAt?.toISOString() ?? null,
        },
      );
    }
    if (outside === 'activity_not_today') {
      throw errors.resourceConflict(
        'Attendance is observed on the day of the activity at its facility.',
        {
          code: 'activity_not_today',
          activityDate: activityDateOf(activity),
          activityStart: activity.start.toISOString(),
        },
      );
    }
    return this.uow.run(async ({ trx }) => {
      const person = await this.people.findPerson(organizationId, body.personId, trx);
      if (!person || person.status !== 'active') throw errors.notFound('person', body.personId);
      const inserted = await this.insert(
        trx,
        principal,
        organizationId,
        {
          activity,
          personId: body.personId,
          observedState: body.observedState,
          observedAt,
          source: 'online',
          deviceId: body.deviceId ?? null,
          clientObservationId: body.clientObservationId ?? null,
        },
        correlationId,
        body.reason ?? null,
      );
      return {
        observation: toObservation(inserted.row),
        duplicate: inserted.duplicate,
        conflict: inserted.conflict,
      };
    });
  }

  async correct(
    principal: Principal,
    id: string,
    body: CorrectAttendanceObservationBody,
    correlationId: string | null,
  ): Promise<RecordedObservation> {
    const organizationId = organizationOf(principal);
    const original = await this.load(this.uow.reader(), organizationId, id);
    if (!original) throw errors.notFound('attendance_observation', id);
    const activity = await this.resolver.resolve(organizationId, refOf(activityDetailOf(original)));
    await this.scope.requireForActivity(
      principal,
      EntryActions.correctAttendance,
      EntryActions.correctAssignedAttendance,
      activity,
    );
    return this.uow.run(async ({ trx }) => {
      const correction = await trx
        .selectFrom('attendance_observations')
        .select('id')
        .where('organization_id', '=', organizationId)
        .where('corrects_observation_id', '=', id)
        .executeTakeFirst();
      if (correction) {
        throw errors.resourceConflict(
          'This observation was already corrected; correct the latest observation instead.',
          { code: 'already_corrected', correctedByObservationId: correction.id },
        );
      }
      const inserted = await this.insert(
        trx,
        principal,
        organizationId,
        {
          activity,
          personId: original.person_id,
          observedState: body.observedState,
          // The corrected state applies to the moment originally observed; the correction's own
          // time is its received time (SPK-ENTRY-005: actor, time and reason are preserved).
          observedAt: new Date(original.observed_at),
          source: 'online',
          correctsObservationId: id,
          correctionReason: body.reason,
        },
        correlationId,
        body.reason,
      ).catch((error: unknown) => {
        if (isUniqueViolation(error)) {
          throw errors.resourceConflict('This observation was already corrected.', {
            code: 'already_corrected',
          });
        }
        throw error;
      });
      return {
        observation: toObservation(inserted.row),
        duplicate: false,
        conflict: inserted.conflict,
      };
    });
  }

  async attendance(principal: Principal, query: AttendanceQuery): Promise<ActivityAttendance> {
    const organizationId = organizationOf(principal);
    const ref =
      query.activityType === 'session'
        ? query.offeringId
          ? { type: 'session' as const, offeringId: query.offeringId, sessionId: query.activityId }
          : null
        : { type: 'event' as const, eventId: query.activityId };
    if (!ref) throw errors.validation('offeringId is required for a session activity.');
    const activity = await this.resolver.resolve(organizationId, ref);
    let personFilter = query.personId ?? null;
    let audience: ReadAudience = 'staff';
    const target = {
      type: 'activity',
      id: activity.detail.id,
      organizationId,
      facilityId: activity.facilityId,
    };
    // Staff readers see the whole activity (no subject persons in the target, so only a staff role
    // can satisfy it); the assigned coach or official too; anyone else one person they may view.
    const staff = await this.authorization.decide(principal, EntryActions.readAttendance, target);
    if (!staff.allowed) {
      const field = await this.authorization.decide(
        principal,
        EntryActions.readAssignedAttendance,
        target,
      );
      const assigned =
        field.allowed &&
        principal.personId !== null &&
        (await this.scope.isAssigned(organizationId, activity, principal.personId));
      if (!assigned) {
        // A customer reads one person's attendance with `view` over them; nothing else (§4.10).
        if (!query.personId) throw errors.protectedNotFound('attendance');
        await this.authorization.require(principal, EntryActions.readAttendance, {
          ...target,
          type: 'attendance',
          subjectPersonIds: [query.personId],
          protected: true,
        });
        personFilter = query.personId;
        // §4.14 field-level: a customer reads the history without staff or device identifiers.
        audience = 'customer';
      }
    }
    let q = this.uow
      .reader()
      .selectFrom('attendance_observations')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('activity_type', '=', activity.detail.type)
      .where('activity_id', '=', activity.detail.id)
      .orderBy('person_id')
      .orderBy('received_at')
      .orderBy('id');
    // ENT-04, SPK-IAM-007: a person's attendance includes what was recorded under the people
    // merged into them (rows keep their original person id); only the surviving (canonical) person
    // is expanded, so asking about a merged id never reveals the survivor's history. On the whole
    // list each person is one line, the surviving record, as among those expected.
    if (personFilter) {
      const resolving = await this.people.personIdsResolvingTo(organizationId, personFilter);
      q = q.where('person_id', 'in', resolving[0] === personFilter ? resolving : [personFilter]);
    }
    const rows = await q.execute();
    const surviving = await survivingPersonIds(
      this.people,
      organizationId,
      personFilter ? [] : rows.map((row) => row.person_id),
    );
    const byPerson = new Map<string, ObservationRow[]>();
    for (const row of rows) {
      const key = personFilter ?? surviving(row.person_id);
      const list = byPerson.get(key) ?? [];
      list.push(row);
      byPerson.set(key, list);
    }
    // ENT-01, SPK-UX-002/007: names are read only after the read above was authorized, and only
    // the names (never date of birth or contacts, §4.14).
    const names = await this.people.displayNames(organizationId, [...byPerson.keys()]);
    // SPK-ENTRY-007: staff and the assigned coach see who has already left and with whom, so one
    // screen never offers a child another has released. A family reads its own release records.
    const left =
      audience === 'staff'
        ? await this.latestReleases(organizationId, activity, [...byPerson.keys()])
        : null;
    const people: PersonAttendance[] = [...byPerson.entries()].map(([personId, list]) => ({
      ...summarize(personId, list, audience),
      ...nameFields(names.get(personId)),
      ...(left ? { latestRelease: left.get(personId) ?? null } : {}),
    }));
    return {
      activity: activity.detail,
      people,
      // PA-19 (SPK-ENTRY-009): staff and the assigned coach see who is noted not coming.
      notComing:
        audience === 'staff' && personFilter === null
          ? await this.expectedAbsences.notComing(organizationId, activity.detail)
          : null,
      expected: await this.expected(organizationId, activity, audience, personFilter),
    };
  }

  /** The release each of these people left with and has not come back from (names for staff only). */
  private async latestReleases(
    organizationId: string,
    activity: ResolvedActivity,
    personIds: readonly string[],
  ): Promise<Map<string, LatestRelease>> {
    const standing = await standingReleases(
      this.uow.reader(),
      organizationId,
      activity.facilityId,
      personIds,
      await personRecordIds(this.people, organizationId, personIds),
      {
        activityId: activity.detail.id,
        ...localDayWindow(activity.timezone, activity.start),
      },
    );
    const names = await this.people.displayNames(
      organizationId,
      [...standing.values()]
        .flatMap((r) => [r.collectorPersonId, r.staffPersonId])
        .filter((id): id is string => id !== null),
    );
    return new Map(
      [...standing.values()].map((release) => [
        release.childPersonId,
        {
          releasedAt: release.releasedAt.toISOString(),
          collectorDisplayName:
            (release.collectorPersonId && names.get(release.collectorPersonId)?.displayName) ||
            release.collectorDescription,
          staffDisplayName: release.staffPersonId
            ? (names.get(release.staffPersonId)?.displayName ?? null)
            : null,
        },
      ]),
    );
  }

  /**
   * SPK-ENTRY-001, SPK-UX-007: who a session expects, for staff and the assigned coach reading the
   * whole activity (enrollment's SESSION_ROSTER_PORT): everyone registered whose days include it
   * and everyone with a booking of it, whatever optional capabilities are on (add-ons for the day
   * come only with `price_tiers_addons`, SPK-PAY-014, proposed amendment PA-03). For a league
   * game, the players of both teams (`GamePlayers`). Null for any other event and for a read of
   * one person. Names are read only after the attendance read was authorized,
   * and never a date of birth or a contact (§4.14).
   */
  private async expected(
    organizationId: string,
    resolved: ResolvedActivity,
    audience: ReadAudience,
    personFilter: string | null,
  ): Promise<ExpectedParticipant[] | null> {
    if (audience !== 'staff' || personFilter !== null) return null;
    const activity = resolved.detail;
    if (activity.type !== 'session') {
      const players = await this.gamePlayers.expectedAt(organizationId, resolved);
      if (!players) return null;
      const known = await this.people.displayNames(organizationId, [...players.keys()]);
      return [...players].map(([personId, player]) => ({
        personId,
        ...nameFields(known.get(personId)),
        via: 'roster' as const,
        enrollmentId: null,
        addons: [],
        player,
      }));
    }
    if (!activity.offeringId || !activity.sessionId) return null;
    const rows = await this.roster.expectedAtSession(
      organizationId,
      activity.offeringId,
      activity.sessionId,
    );
    const names = await this.people.displayNames(
      organizationId,
      rows.map((row) => row.participantPersonId),
    );
    return rows.map((row) => ({
      personId: row.participantPersonId,
      ...nameFields(names.get(row.participantPersonId)),
      via: row.via,
      enrollmentId: row.enrollmentId,
      addons: row.addons,
    }));
  }

  // -------------------------------------------------------------------------------------------
  // AttendancePort
  // -------------------------------------------------------------------------------------------

  async effectiveAttendance(
    organizationId: string,
    activityType: 'session' | 'event',
    activityId: string,
    trx?: Trx,
  ): Promise<EffectiveAttendance[]> {
    const rows = await (trx ?? this.uow.reader())
      .selectFrom('attendance_observations')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('activity_type', '=', activityType)
      .where('activity_id', '=', activityId)
      .orderBy('person_id')
      .execute();
    const byPerson = new Map<string, ObservationRow[]>();
    for (const row of rows)
      byPerson.set(row.person_id, [...(byPerson.get(row.person_id) ?? []), row]);
    return [...byPerson.entries()].map(([personId, list]) => {
      const heads = currentHeads(list.map(observationLike));
      return { personId, state: effectiveState(heads), conflict: headsConflict(heads) };
    });
  }

  async openVisitOf(
    organizationId: string,
    facilityId: string,
    personId: string,
    trx?: Trx,
  ): Promise<{ visitId: string; arrivedAt: Date } | null> {
    const row = await (trx ?? this.uow.reader())
      .selectFrom('visits')
      .select(['id', 'arrived_at'])
      .where('organization_id', '=', organizationId)
      .where('facility_id', '=', facilityId)
      .where('person_id', '=', personId)
      .where('status', '=', 'on_site')
      .executeTakeFirst();
    return row ? { visitId: row.id, arrivedAt: new Date(row.arrived_at) } : null;
  }

  // -------------------------------------------------------------------------------------------
  // Shared with offline synchronization
  // -------------------------------------------------------------------------------------------

  /**
   * Inserts one observation. A repeated client observation id (same device) inserts nothing and
   * returns the stored row (idempotent synchronization). A contradiction with the current heads is
   * flagged and raised for review; both observations stay.
   */
  async insert(
    trx: Trx,
    principal: Principal,
    organizationId: string,
    input: NewObservation,
    correlationId: string | null,
    reason: string | null,
  ): Promise<InsertedObservation> {
    if (input.clientObservationId && input.deviceId) {
      const existing = await this.byClientId(
        trx,
        organizationId,
        input.deviceId,
        input.clientObservationId,
      );
      if (existing) return { row: existing, duplicate: true, conflict: null };
    }
    // SPK-IAM-007: a correction keeps the id of the observation it corrects, which may be a record
    // merged into this child since; what was seen under either id is about one child.
    const recordsOf = await personRecordIds(this.people, organizationId, [input.personId], trx);
    const [survivor = input.personId, ...mergedInto] = recordsOf(input.personId);
    // §4.15 / SPK-AT-018: serialize writes about this person in this activity, so two devices (or
    // two staff) recording contradicting states at once cannot both miss the other's head; the
    // waiting writer's next read sees the committed contradiction and raises it for review.
    await lockEntrySubjects(trx, [
      attendanceLockKey(
        organizationId,
        input.activity.detail.type,
        input.activity.detail.id,
        survivor,
      ),
    ]);
    const prior = await trx
      .selectFrom('attendance_observations')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('activity_type', '=', input.activity.detail.type)
      .where('activity_id', '=', input.activity.detail.id)
      .where('person_id', 'in', [survivor, ...mergedInto])
      .execute();
    const contradicted = contradictedHeads(
      prior.map(observationLike),
      input.observedState,
      input.correctsObservationId ?? null,
    );
    const flags = new Set<ObservationFlag>(input.flags ?? []);
    if (contradicted.length > 0) flags.add('conflict');
    const activity = input.activity;
    const row = await trx
      .insertInto('attendance_observations')
      .values({
        id: newId(),
        organization_id: organizationId,
        facility_id: activity.facilityId,
        person_id: input.personId,
        activity_type: activity.detail.type,
        activity_id: activity.detail.id,
        offering_id: activity.offeringId,
        offering_session_id: activity.detail.type === 'session' ? activity.detail.id : null,
        scheduling_event_id: activity.schedulingEventId,
        observed_state: input.observedState,
        observed_at: input.observedAt,
        received_at: this.clock.now(),
        source: input.source,
        device_id: input.deviceId ?? null,
        client_observation_id: input.clientObservationId ?? null,
        sync_batch_id: input.syncBatchId ?? null,
        snapshot_reference: input.snapshotReference ?? null,
        snapshot_taken_at: input.snapshotTakenAt ?? null,
        flags: [...flags],
        corrects_observation_id: input.correctsObservationId ?? null,
        correction_reason: input.correctionReason ?? null,
        recorded_by: json(snapshotActor(principal)),
        recorded_by_person_id: principal.personId,
      })
      .onConflict((oc) =>
        oc
          .columns(['organization_id', 'device_id', 'client_observation_id'])
          .where('client_observation_id', 'is not', null)
          .doNothing(),
      )
      .returningAll()
      .executeTakeFirst();
    if (!row) {
      // A concurrent upload of the same client observation committed first.
      const existing = await this.byClientId(
        trx,
        organizationId,
        input.deviceId ?? '',
        input.clientObservationId ?? '',
      );
      if (!existing) throw errors.internal('observation insert conflicted without a stored row');
      return { row: existing, duplicate: true, conflict: null };
    }
    let conflict: InsertedObservation['conflict'] = null;
    if (contradicted.length === 0 && input.correctsObservationId) {
      // ENT-03, §4.15: a correction that leaves the current observations agreeing resolves the
      // open review exception it answered; the exception's history keeps who and when (system).
      const heads = currentHeads([...prior, row].map(observationLike));
      if (!headsConflict(heads)) {
        for (const personId of [survivor, ...mergedInto]) {
          await this.resolveConflictReview(trx, organizationId, activity, personId, row);
        }
      }
    }
    if (contradicted.length > 0) {
      const policy = policyForFacility(this.policy, activity.facilitySettings);
      const ids = [...contradicted.map((c) => c.id), row.id];
      const raised = await this.exceptions.raise(trx, {
        organizationId,
        facilityId: activity.facilityId,
        category: ATTENDANCE_CONFLICT,
        severity: 'warning',
        title: 'Conflicting attendance observations need review',
        affectedType: 'attendance',
        affectedId: conflictSubject(activity.detail.type, activity.detail.id, survivor),
        ownerQueue: policy.attendanceReviewQueue,
        dedupeKey: `entry.attendance_conflict:${activity.detail.id}:${survivor}`,
        details: {
          activityType: activity.detail.type,
          activityId: activity.detail.id,
          personId: survivor,
          observationIds: ids,
          nextAction: 'record_a_correction_naming_the_effective_state',
        },
      });
      conflict = { exceptionId: raised.id, conflictingObservationIds: ids };
    }
    await this.audit.record(trx, {
      organizationId,
      actor: principal,
      action: input.correctsObservationId
        ? EntryActions.correctAttendance.id
        : EntryActions.recordAttendance.id,
      targetType: 'attendance_observation',
      targetId: row.id,
      afterRevision: 1,
      reason,
      correlationId,
      details: {
        observedState: row.observed_state,
        source: row.source,
        correctsObservationId: row.corrects_observation_id,
        flags: row.flags,
        // R4-OPS-MODULES-06: observed before the owning module canceled the activity.
        ...(activity.canceled
          ? { activityCanceledAt: activity.canceledAt?.toISOString() ?? null }
          : {}),
      },
    });
    await this.outbox.enqueue(trx, EntryEvents.attendanceObserved, {
      organizationId,
      aggregateType: 'attendance_observation',
      aggregateId: row.id,
      payload: {
        observationId: row.id,
        facilityId: row.facility_id,
        personId: row.person_id,
        activityType: row.activity_type,
        activityId: row.activity_id,
        observedState: row.observed_state,
        correctsObservationId: row.corrects_observation_id,
        source: row.source,
        flags: [...row.flags],
      },
      correlationId,
    });
    return { row, duplicate: false, conflict };
  }

  /** Resolves the open `entry.attendance_conflict` exception of one person in one activity. */
  private async resolveConflictReview(
    trx: Trx,
    organizationId: string,
    activity: ResolvedActivity,
    personId: string,
    correction: ObservationRow,
  ): Promise<void> {
    const open = await this.exceptions.list(
      organizationId,
      {
        statuses: ['open', 'acknowledged'],
        category: ATTENDANCE_CONFLICT,
        affectedType: 'attendance',
        affectedId: conflictSubject(activity.detail.type, activity.detail.id, personId),
      },
      trx,
    );
    const system = systemPrincipal(organizationId, 'entry.attendance_correction');
    for (const exception of open.items) {
      await this.exceptions.transition(trx, system, exception.id, 'resolved', {
        reason: 'A correction resolved the conflicting attendance observations.',
        resolution: {
          resolvedByObservationId: correction.id,
          effectiveState: correction.observed_state,
        },
      });
    }
  }

  async byClientId(
    db: Db | Trx,
    organizationId: string,
    deviceId: string,
    clientObservationId: string,
  ): Promise<ObservationRow | undefined> {
    return db
      .selectFrom('attendance_observations')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('device_id', '=', deviceId)
      .where('client_observation_id', '=', clientObservationId)
      .executeTakeFirst();
  }

  private async load(db: Db | Trx, organizationId: string, id: string) {
    return db
      .selectFrom('attendance_observations')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('id', '=', id)
      .executeTakeFirst();
  }
}

function nameFields(
  name: PersonDisplayName | undefined,
): Pick<PersonAttendance, 'givenName' | 'familyName' | 'displayName' | 'colour'> {
  return {
    givenName: name?.givenName ?? null,
    familyName: name?.familyName ?? null,
    displayName: name?.displayName ?? null,
    // The family's colour travels with the name (SPK-IAM-008, Proposed; PA-21).
    colour: name?.colour ?? null,
  };
}

/** One person's attendance in an activity: the current heads and the full, uncut history. */
export function summarize(
  personId: string,
  rows: readonly ObservationRow[],
  audience: ReadAudience = 'staff',
): Omit<PersonAttendance, 'givenName' | 'familyName' | 'displayName'> {
  const likes = rows.map(observationLike);
  const heads = currentHeads(likes);
  const correctedBy = new Map<string, string>();
  for (const row of rows) {
    if (row.corrects_observation_id) correctedBy.set(row.corrects_observation_id, row.id);
  }
  const conflict = headsConflict(heads);
  return {
    personId,
    effectiveState: effectiveState(heads),
    status: conflict ? 'conflict' : 'recorded',
    currentObservationIds: heads.map((h) => h.id),
    history: rows.map((row) => ({
      ...toObservation(row, audience),
      correctedByObservationId: correctedBy.get(row.id) ?? null,
    })),
  };
}
