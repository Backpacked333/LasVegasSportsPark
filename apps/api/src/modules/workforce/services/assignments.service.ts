import { Inject, Injectable } from '@nestjs/common';
import {
  AssignmentMachine,
  decodeCursor,
  encodeCursor,
  errors,
  newId,
  systemPrincipal,
  z,
  type Assignment,
  type AssignmentOutcome,
  type AssignmentStatus,
  type AssignmentTransitionBody,
  type AssignmentWarning,
  type ClosureImpact,
  type CreateAssignmentBody,
  type DeclineAssignmentBody,
  type DomainEvent,
  type EventPayload,
  type AssignmentEventValue,
  type ListAssignmentsQuery,
  type Page,
  type Principal,
  type StaffAssignment,
  type WithdrawAssignmentBody,
} from '@sportspark/contracts';
import {
  isExclusionViolation,
  isUniqueViolation,
  json,
  pgConstraintName,
  pgErrorCode,
  type AssignmentKind,
  type Database,
  type Db,
} from '@sportspark/db';
import { sql, type UpdateObject } from 'kysely';
import {
  assertExpectedRevision,
  AuditWriter,
  AuthorizationService,
  CLOCK,
  DATABASE,
  OperationsService,
  Outbox,
  snapshotActor,
  UnitOfWork,
  type Clock,
  type HandlerContext,
  type Trx,
  listFacilityScope,
} from '../../../kernel';
import type { CatalogEvents } from '../../catalog';
import type { CompetitionEvents } from '../../competition';
import { PERSON_DIRECTORY_PORT, type PersonDirectoryPort } from '../../identity';
import { localDateOf, type EventChanged } from '../../scheduling';
import { WorkforceActions } from '../workforce.actions';
import { WorkforceEvents } from '../workforce.events';
import {
  turnaroundFor,
  WORKFORCE_POLICY,
  workforcePolicyForFacility,
  type WorkforcePolicy,
} from '../workforce.policy';
import {
  addMinutes,
  COVERING_STATUSES,
  LIVE_STATUSES,
  organizationOf,
  toAssignment,
  type AssignmentRow,
  type RequirementRow,
} from '../workforce.shared';
import { AvailabilityService } from './availability.service';
import { CommitmentChecker, lockPerson } from './commitment-checker';
import { CoverageService, type UncoveredCause, type UncoveredNotice } from './coverage.service';
import { QualificationsService } from './qualifications.service';
import { SafeguardingService, type SafeguardedActivity } from './safeguarding.service';
import { TargetResolver, type FacilityFacts, type ResolvedTarget } from './target-resolver';
import { TemporaryAccessService } from './temporary-access.service';

const Cursor = z.object({
  start: z.string(),
  id: z.string(),
  /** The order the cursor continues (absent on cursors issued before `order` existed: ascending). */
  order: z.enum(['asc', 'desc']).default('asc'),
});

/** The staff action that performs each machine event (§4.6, WRK-01 availableActions). */
const EVENT_ACTIONS = {
  offer: WorkforceActions.proposeAssignment,
  accept: WorkforceActions.acceptAssignment,
  decline: WorkforceActions.declineAssignment,
  withdraw: WorkforceActions.withdrawAssignment,
  complete: WorkforceActions.completeAssignment,
} as const satisfies Record<AssignmentEventValue, unknown>;
/** Events whose command authorizes against the assignee as subject (the assignee's own authority). */
const SUBJECT_EVENTS: ReadonlySet<AssignmentEventValue> = new Set([
  'accept',
  'decline',
  'withdraw',
]);

/** `restrict_violation` from `assignments_requirement_not_retired` (migration 0704, WRK-02). */
const requirementRetired = (role: string) =>
  errors.resourceConflict(`The ${role} requirement of this activity was retired.`, {
    conflicts: [{ code: 'requirement_retired', role }],
  });

export interface AssignabilityInput {
  organizationId: string;
  facility: FacilityFacts;
  personId: string;
  /** What the work is, for the background check of work with children (SafeguardingService). */
  activity: SafeguardedActivity;
  requirement: RequirementRow | undefined;
  scheduledStart: Date;
  scheduledEnd: Date;
  turnaroundMinutes: number;
  schedulingEventId: string | null;
  ignoreAssignmentIds: string[];
  /** Declared unavailability blocks proposals and offers (staff acts); the assignee may still accept. */
  checkAvailability: boolean;
}

const activityOf = (row: AssignmentRow): SafeguardedActivity => ({
  targetType: row.target_type,
  offeringId: row.offering_id,
  schedulingEventId: row.scheduling_event_id,
});

export interface NewAssignmentInput {
  organizationId: string;
  principal: Principal;
  target: ResolvedTarget;
  personId: string;
  kind: AssignmentKind;
  role: string;
  slot: number;
  engagement: 'regular' | 'temporary' | 'substitute';
  turnaroundMinutes: number;
  /** The facility policy's turnaround, recorded with an override below it (§4.9). */
  policyTurnaroundMinutes?: number;
  offer: boolean;
  replacesAssignmentId: string | null;
  reason: string | null;
  correlationId: string | null;
  operationId?: string | null;
}

/**
 * Assignments (§4.6 Assignment machine, SPK-STAFF-001..004, §4.8 `POST /v1/assignments/{id}/accept`).
 *
 *  - Propose/offer: staff assigners; the person must exist, hold the requirement's qualifications
 *    at the start, not have declared themselves unavailable, and be free of overlapping
 *    commitments including turnaround (SPK-STAFF-001/003).
 *  - Accept/decline: only the assignee. Acceptance re-checks qualification and commitments; the
 *    database guarantees one accepted assignment per slot and no overlapping accepted or
 *    completed assignments of a person (turnaround included, migration 0701). A temporary or
 *    substitute acceptance grants time-bounded access through identity (SPK-STAFF-004) as a
 *    recorded operation.
 *  - Decline/withdraw of a required slot close to the start raises an uncovered-slot exception
 *    and event (SPK-STAFF-003, SPK-AT-012); acceptance of the slot resolves it.
 *  - Complete: staff, once the activity has started; nothing is ever deleted.
 */
@Injectable()
export class AssignmentsService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(WORKFORCE_POLICY) private readonly policy: WorkforcePolicy,
    @Inject(PERSON_DIRECTORY_PORT) private readonly people: PersonDirectoryPort,
    private readonly uow: UnitOfWork,
    private readonly authorization: AuthorizationService,
    private readonly audit: AuditWriter,
    private readonly outbox: Outbox,
    private readonly operations: OperationsService,
    private readonly targets: TargetResolver,
    private readonly checker: CommitmentChecker,
    private readonly coverage: CoverageService,
    private readonly qualifications: QualificationsService,
    private readonly availability: AvailabilityService,
    private readonly access: TemporaryAccessService,
    private readonly safeguarding: SafeguardingService,
  ) {}

  // -------------------------------------------------------------------------------------------
  // Commands
  // -------------------------------------------------------------------------------------------

  async create(
    principal: Principal,
    body: CreateAssignmentBody,
    correlationId: string | null,
  ): Promise<AssignmentOutcome> {
    const organizationId = organizationOf(principal);
    const target = await this.targets.resolve(organizationId, body);
    await this.authorization.require(principal, WorkforceActions.proposeAssignment, {
      type: 'assignment',
      organizationId,
      facilityId: target.facilityId,
    });
    if (body.engagement !== 'regular') {
      await this.authorization.require(principal, WorkforceActions.grantTemporaryAccess, {
        type: 'assignment',
        organizationId,
        facilityId: target.facilityId,
      });
    }
    if (target.scheduledEnd.getTime() <= this.clock.now().getTime()) {
      throw errors.validation('The activity has already ended.', { code: 'target_ended' });
    }
    const policy = workforcePolicyForFacility(this.policy, target.facilitySettings);
    // WRK-06: an unconfigured turnaround is 0 (only overlaps are refused, DEC-011 pending).
    const policyTurnaround = turnaroundFor(policy, body.kind);
    const turnaround = body.turnaroundMinutes ?? policyTurnaround;
    if (turnaround < policyTurnaround) {
      // §4.9, SPK-STAFF-003: shortening the required turnaround is an override: it needs its own
      // authority (POL-033 pending) and a reason, and the audit records both values.
      await this.authorization.require(principal, WorkforceActions.overrideTurnaround, {
        type: 'assignment',
        organizationId,
        facilityId: target.facilityId,
      });
      if (!body.reason) {
        throw errors.validation('A turnaround below the facility policy needs a reason.', {
          code: 'turnaround_override_reason_required',
          turnaroundMinutes: turnaround,
          policyTurnaroundMinutes: policyTurnaround,
        });
      }
    }
    const { row, warnings } = await this.uow.run(async ({ trx }) => {
      // WRK-02: the requirement's share lock comes first (the order a retirement takes too).
      const locked = await this.coverage.lockRequirementShared(
        trx,
        organizationId,
        target.targetType,
        target.targetId,
        body.role,
      );
      if (locked?.retired_at) throw requirementRetired(body.role);
      const requirement = locked;
      if (requirement && requirement.kind !== body.kind) {
        throw errors.validation(`The ${body.role} requirement is for kind ${requirement.kind}.`, {
          requirementId: requirement.id,
        });
      }
      const slot =
        body.slot ?? (await this.defaultSlot(trx, organizationId, target, body.role, requirement));
      if (requirement && slot > requirement.required_count) {
        throw errors.validation(
          `Slot ${slot} exceeds the ${requirement.required_count} required ${body.role}.`,
          { requirementId: requirement.id },
        );
      }
      return this.insertAssignment(trx, {
        organizationId,
        principal,
        target,
        personId: body.personId,
        kind: body.kind,
        role: body.role,
        slot,
        engagement: body.engagement,
        turnaroundMinutes: turnaround,
        policyTurnaroundMinutes: policyTurnaround,
        offer: body.offer,
        replacesAssignmentId: null,
        reason: body.reason ?? null,
        correlationId,
      });
    });
    return {
      assignment: toAssignment(row, this.clock.now()),
      operationId: null,
      uncovered: null,
      warnings,
    };
  }

  async offer(
    principal: Principal,
    id: string,
    body: AssignmentTransitionBody,
    correlationId: string | null,
  ): Promise<AssignmentOutcome> {
    const organizationId = organizationOf(principal);
    const existing = await this.authorizeView(principal, id);
    await this.authorization.require(principal, WorkforceActions.proposeAssignment, {
      type: 'assignment',
      id,
      organizationId,
      facilityId: existing.facility_id,
    });
    await this.assertTargetScheduled(organizationId, existing);
    const facility = await this.targets.facility(this.db, organizationId, existing.facility_id);
    const { row, warnings } = await this.uow.run(async ({ trx }) => {
      await this.lockRequirementOf(trx, existing);
      const current = await this.lock(trx, organizationId, id);
      assertExpectedRevision(body.expectedRevision, current.revision);
      const next = AssignmentMachine.next(current.status, 'offer');
      this.assertNotEnded(current);
      const warnings = await this.assertAssignable(trx, {
        organizationId,
        facility,
        personId: current.person_id,
        activity: activityOf(current),
        requirement: await this.coverage.requirementFor(
          trx,
          organizationId,
          current.target_type,
          current.target_id,
          current.role,
        ),
        scheduledStart: new Date(current.scheduled_start),
        scheduledEnd: new Date(current.scheduled_end),
        turnaroundMinutes: current.turnaround_minutes,
        schedulingEventId: current.scheduling_event_id,
        ignoreAssignmentIds: [current.id],
        checkAvailability: true,
      });
      const row = await this.transition(trx, principal, current, next, {
        set: { offered_at: this.clock.now(), offered_by_person_id: principal.personId },
        action: 'workforce.assignment_offered',
        reason: body.reason ?? null,
        correlationId,
        ...(warnings.length > 0 ? { details: { warnings: warnings.map((w) => w.code) } } : {}),
      });
      return { row, warnings };
    });
    return {
      assignment: toAssignment(row, this.clock.now()),
      operationId: null,
      uncovered: null,
      warnings,
    };
  }

  async accept(
    principal: Principal,
    id: string,
    body: AssignmentTransitionBody,
    correlationId: string | null,
  ): Promise<AssignmentOutcome> {
    const organizationId = organizationOf(principal);
    const existing = await this.authorizeView(principal, id);
    // §4.8: only the assignee accepts; staff who can see the assignment get an authority error.
    await this.authorization.require(principal, WorkforceActions.acceptAssignment, {
      type: 'assignment',
      id,
      organizationId,
      facilityId: existing.facility_id,
      subjectPersonIds: [existing.person_id],
    });
    // SPK-STAFF-004, §4.6: work on a canceled, postponed or unscheduled activity is never accepted
    // (and so grants no access), even when the offer predates the cancellation's follow-up.
    await this.assertTargetScheduled(organizationId, existing);
    const facility = await this.targets.facility(this.db, organizationId, existing.facility_id);
    const { row, operationId } = await this.uow.run(async ({ trx }) => {
      await this.lockRequirementOf(trx, existing);
      const current = await this.lock(trx, organizationId, id);
      assertExpectedRevision(body.expectedRevision, current.revision);
      const next = AssignmentMachine.next(current.status, 'accept');
      this.assertNotEnded(current);
      await this.assertAssignable(trx, {
        organizationId,
        facility,
        personId: current.person_id,
        activity: activityOf(current),
        requirement: await this.coverage.requirementFor(
          trx,
          organizationId,
          current.target_type,
          current.target_id,
          current.role,
        ),
        scheduledStart: new Date(current.scheduled_start),
        scheduledEnd: new Date(current.scheduled_end),
        turnaroundMinutes: current.turnaround_minutes,
        schedulingEventId: current.scheduling_event_id,
        ignoreAssignmentIds: [current.id],
        checkAvailability: false,
      });
      // WRK-06: read under the person's party lock taken by assertAssignable above.
      await this.assertOfficialDailyLimit(trx, current, facility);
      const needsAccess = this.access.required(current);
      const opId = needsAccess
        ? await this.operations.create(trx, {
            organizationId,
            kind: 'workforce.accept_assignment',
            requestedBy: principal,
            correlationId,
            input: { assignmentId: id, engagement: current.engagement },
            status: 'running',
          })
        : null;
      const now = this.clock.now();
      const updated = await this.transition(trx, principal, current, next, {
        set: {
          accepted_at: now,
          responded_at: now,
          access_status: needsAccess ? 'pending' : current.access_status,
        },
        action: WorkforceActions.acceptAssignment.id,
        reason: body.reason ?? null,
        correlationId,
        operationId: opId,
      });
      await this.coverage.resolveIfCovered(trx, updated, correlationId);
      // SPK-STAFF-004, §4.7 invariant 12: the access is granted in this transaction (identity's
      // command joins it), so an acceptance never commits with its access left `pending`.
      if (opId) await this.access.grant(principal, id, organizationId, opId, correlationId);
      return { row: updated, operationId: opId };
    });
    const final = await this.load(this.db, organizationId, id);
    return {
      assignment: toAssignment(final ?? row, this.clock.now()),
      operationId,
      uncovered: null,
      warnings: [],
    };
  }

  async decline(
    principal: Principal,
    id: string,
    body: DeclineAssignmentBody,
    correlationId: string | null,
  ): Promise<AssignmentOutcome> {
    const organizationId = organizationOf(principal);
    const existing = await this.authorizeView(principal, id);
    await this.authorization.require(principal, WorkforceActions.declineAssignment, {
      type: 'assignment',
      id,
      organizationId,
      facilityId: existing.facility_id,
      subjectPersonIds: [existing.person_id],
    });
    const facility = await this.targets.facility(this.db, organizationId, existing.facility_id);
    const { row, uncovered } = await this.uow.run(async ({ trx }) => {
      // WRK-02: requirement before assignment (the escalation below reads the requirement).
      await this.coverage.lockRequirementShared(
        trx,
        organizationId,
        existing.target_type,
        existing.target_id,
        existing.role,
      );
      const current = await this.lock(trx, organizationId, id);
      assertExpectedRevision(body.expectedRevision, current.revision);
      const next = AssignmentMachine.next(current.status, 'decline');
      const now = this.clock.now();
      const updated = await this.transition(trx, principal, current, next, {
        set: { declined_at: now, responded_at: now, decline_reason: body.reason ?? null },
        action: WorkforceActions.declineAssignment.id,
        reason: body.reason ?? null,
        correlationId,
      });
      const notice = await this.coverage.escalateIfUncovered(
        trx,
        updated,
        'declined',
        correlationId,
        facility.settings,
      );
      return { row: updated, uncovered: notice };
    });
    return {
      assignment: toAssignment(row, this.clock.now()),
      warnings: [],
      operationId: null,
      uncovered,
    };
  }

  async withdraw(
    principal: Principal,
    id: string,
    body: WithdrawAssignmentBody,
    correlationId: string | null,
  ): Promise<AssignmentOutcome> {
    const organizationId = organizationOf(principal);
    const existing = await this.authorizeView(principal, id);
    await this.authorization.require(principal, WorkforceActions.withdrawAssignment, {
      type: 'assignment',
      id,
      organizationId,
      facilityId: existing.facility_id,
      subjectPersonIds: [existing.person_id],
    });
    const facility = await this.targets.facility(this.db, organizationId, existing.facility_id);
    const result = await this.uow.run(async ({ trx }) => {
      // WRK-02: requirement before assignment (the escalation below reads the requirement).
      await this.coverage.lockRequirementShared(
        trx,
        organizationId,
        existing.target_type,
        existing.target_id,
        existing.role,
      );
      const current = await this.lock(trx, organizationId, id);
      assertExpectedRevision(body.expectedRevision, current.revision);
      const withdrawn = await this.withdrawInTransaction(trx, principal, current, {
        reason: body.reason,
        cause: 'withdrawn',
        correlationId,
        facilitySettings: facility.settings,
      });
      // SPK-STAFF-004: granted access ends with the withdrawal, in the same transaction.
      if (withdrawn.operationId) {
        await this.access.end(
          principal,
          id,
          organizationId,
          withdrawn.operationId,
          body.reason,
          correlationId,
        );
      }
      return withdrawn;
    });
    const final = await this.load(this.db, organizationId, id);
    return {
      assignment: toAssignment(final ?? result.row, this.clock.now()),
      operationId: result.operationId,
      uncovered: result.uncovered,
      warnings: [],
    };
  }

  async complete(
    principal: Principal,
    id: string,
    body: AssignmentTransitionBody,
    correlationId: string | null,
  ): Promise<AssignmentOutcome> {
    const organizationId = organizationOf(principal);
    const existing = await this.authorizeView(principal, id);
    await this.authorization.require(principal, WorkforceActions.completeAssignment, {
      type: 'assignment',
      id,
      organizationId,
      facilityId: existing.facility_id,
    });
    const row = await this.uow.run(async ({ trx }) => {
      const current = await this.lock(trx, organizationId, id);
      assertExpectedRevision(body.expectedRevision, current.revision);
      const next = AssignmentMachine.next(current.status, 'complete');
      const now = this.clock.now();
      if (now.getTime() < new Date(current.scheduled_start).getTime()) {
        throw errors.validation('Work can be completed only once the activity has started.', {
          code: 'not_started',
          scheduledStart: new Date(current.scheduled_start).toISOString(),
        });
      }
      return this.transition(trx, principal, current, next, {
        set: { completed_at: now, completed_by: json(snapshotActor(principal)) },
        action: WorkforceActions.completeAssignment.id,
        reason: body.reason ?? null,
        correlationId,
      });
    });
    return {
      assignment: toAssignment(row, this.clock.now()),
      operationId: null,
      uncovered: null,
      warnings: [],
    };
  }

  // -------------------------------------------------------------------------------------------
  // Queries
  // -------------------------------------------------------------------------------------------

  async get(principal: Principal, id: string): Promise<Assignment> {
    const row = await this.authorizeView(principal, id);
    return toAssignment(row, this.clock.now());
  }

  async list(principal: Principal, query: ListAssignmentsQuery): Promise<Page<StaffAssignment>> {
    const organizationId = organizationOf(principal);
    await this.authorization.require(principal, WorkforceActions.viewAssignments, {
      type: 'assignment',
      organizationId,
      subjectPersonIds: query.personId ? [query.personId] : [],
      protected: query.personId !== undefined,
    });
    const cursor = decodeCursor(query.cursor, Cursor);
    const order = query.order;
    if (cursor && cursor.order !== order) {
      throw errors.validation('This cursor continues the other order; start the list again.', {
        code: 'cursor_order_mismatch',
        path: 'cursor',
        cursorOrder: cursor.order,
      });
    }
    let q = this.db
      .selectFrom('assignments')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .orderBy('scheduled_start', order)
      .orderBy('id', order)
      .limit(query.limit + 1);
    if (query.targetType) q = q.where('target_type', '=', query.targetType);
    if (query.targetId) q = q.where('target_id', '=', query.targetId);
    if (query.personId) q = q.where('person_id', '=', query.personId);
    if (query.status) q = q.where('status', '=', query.status);
    if (query.from) q = q.where('scheduled_end', '>', new Date(query.from));
    if (query.to) q = q.where('scheduled_start', '<', new Date(query.to));
    // Staff limited to some facilities see those facilities' assignments only (§4.3), through the
    // roles that hold the view action (§4.14, identity-05).
    const selfOnly = query.personId !== undefined && query.personId === principal.personId;
    const scope = selfOnly ? null : listFacilityScope(principal, WorkforceActions.viewAssignments);
    if (scope) {
      q =
        scope.length > 0 ? q.where('facility_id', 'in', [...scope]) : q.where(sql<boolean>`false`);
    }
    if (cursor) {
      const after = sql<boolean>`(scheduled_start, id) > (${new Date(cursor.start)}::timestamptz, ${cursor.id}::uuid)`;
      const before = sql<boolean>`(scheduled_start, id) < (${new Date(cursor.start)}::timestamptz, ${cursor.id}::uuid)`;
      q = q.where(order === 'desc' ? before : after);
    }
    const rows = await q.execute();
    const now = this.clock.now();
    const page = rows.slice(0, query.limit);
    const last = page[page.length - 1];
    const decisions = new Map<string, Promise<boolean>>();
    const items: StaffAssignment[] = [];
    for (const row of page) {
      items.push({
        ...toAssignment(row, now),
        availableActions: await this.availableActions(principal, row, now, decisions),
        safeguarding: selfOnly ? null : await this.safeguardingOf(row),
      });
    }
    return {
      items,
      nextCursor:
        rows.length > query.limit && last
          ? encodeCursor({
              start: new Date(last.scheduled_start).toISOString(),
              id: last.id,
              order,
            })
          : null,
    };
  }

  /** The background check of a live assignment with children, for the staff list (SPK-STAFF-001). */
  private async safeguardingOf(row: AssignmentRow): Promise<StaffAssignment['safeguarding']> {
    if (!LIVE_STATUSES.includes(row.status)) return null;
    const held = await this.safeguarding.statusOf(
      this.db,
      row.organization_id,
      row.person_id,
      activityOf(row),
      new Date(row.scheduled_start),
    );
    return held ? { status: held.status, validTo: held.validTo } : null;
  }

  /**
   * WRK-01 (SPK-STAFF-001..004, SCR-S-32/33): the machine events allowed from the assignment's
   * current state that the caller may perform now. Offer and accept are refused once the activity
   * has ended and completion before it starts, as the commands refuse them; each remaining event
   * is kept only when AuthorizationService.decide allows the action that performs it, against the
   * same target the command authorizes (the assignment's facility, and the assignee as subject for
   * accept, decline and withdraw). Decisions are shared across one response.
   */
  private async availableActions(
    principal: Principal,
    row: AssignmentRow,
    now: Date,
    decisions: Map<string, Promise<boolean>>,
  ): Promise<AssignmentEventValue[]> {
    const ended = now.getTime() >= new Date(row.scheduled_end).getTime();
    const started = now.getTime() >= new Date(row.scheduled_start).getTime();
    const out: AssignmentEventValue[] = [];
    for (const event of AssignmentMachine.eventsFrom(row.status)) {
      if ((event === 'offer' || event === 'accept') && ended) continue;
      if (event === 'complete' && !started) continue;
      const subject = SUBJECT_EVENTS.has(event) ? row.person_id : null;
      const key = `${event}:${row.facility_id}:${subject ?? ''}`;
      let allowed = decisions.get(key);
      if (!allowed) {
        allowed = this.authorization
          .decide(principal, EVENT_ACTIONS[event], {
            type: 'assignment',
            id: row.id,
            organizationId: row.organization_id,
            facilityId: row.facility_id,
            subjectPersonIds: subject ? [subject] : [],
          })
          .then((decision) => decision.allowed);
        decisions.set(key, allowed);
      }
      if (await allowed) out.push(event);
    }
    return out;
  }

  /** Loads the assignment and requires view authority; otherwise NOT_FOUND (§4.10). */
  async authorizeView(principal: Principal, id: string): Promise<AssignmentRow> {
    const organizationId = organizationOf(principal);
    const row = await this.load(this.db, organizationId, id);
    if (!row) throw errors.protectedNotFound('assignment');
    await this.authorization.require(principal, WorkforceActions.viewAssignments, {
      type: 'assignment',
      id,
      organizationId,
      facilityId: row.facility_id,
      subjectPersonIds: [row.person_id],
      protected: true,
    });
    return row;
  }

  // -------------------------------------------------------------------------------------------
  // Building blocks shared with the replacement workflow
  // -------------------------------------------------------------------------------------------

  async load(db: Db | Trx, organizationId: string, id: string): Promise<AssignmentRow | undefined> {
    return db
      .selectFrom('assignments')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('id', '=', id)
      .executeTakeFirst();
  }

  async lock(trx: Trx, organizationId: string, id: string): Promise<AssignmentRow> {
    const row = await trx
      .selectFrom('assignments')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirst();
    if (!row) throw errors.protectedNotFound('assignment');
    return row;
  }

  /**
   * Qualification (SPK-STAFF-001), declared unavailability, and overlapping commitments with
   * turnaround (SPK-STAFF-003). Throws ELIGIBILITY_FAILED or RESOURCE_CONFLICT with reasons.
   *
   * R2-RACES-02 (SPK-STAFF-001, SPK-READY-004): the person's party lock comes first, before any of
   * these reads. A qualification revocation takes the same lock before it writes, so an acceptance
   * either reads the revocation (and is refused) or commits before the revocation looks for the
   * accepted assignments it must raise `workforce.unqualified_assignment` for.
   */
  async assertAssignable(trx: Trx, input: AssignabilityInput): Promise<AssignmentWarning[]> {
    await lockPerson(trx, input.organizationId, input.personId);
    const person = await this.people.findPerson(input.organizationId, input.personId, trx);
    if (!person || person.status !== 'active') {
      throw errors.notFound('person', input.personId);
    }
    const required = input.requirement?.required_qualifications ?? [];
    if (required.length > 0) {
      const checks = await this.qualifications.check(
        trx,
        input.organizationId,
        input.personId,
        required,
        input.scheduledStart,
      );
      const missing = checks.filter((c) => c.status !== 'held');
      if (missing.length > 0) {
        throw errors.eligibility('The person does not hold the required qualifications.', {
          reasons: missing.map((c) => ({
            code: `qualification_${c.status}`,
            kind: c.kind,
            qualificationIds: c.qualificationIds,
          })),
        });
      }
    }
    const warnings = await this.safeguarding.warningsFor(
      trx,
      input.organizationId,
      input.personId,
      input.activity,
      input.scheduledStart,
    );
    const conflicts: Array<Record<string, unknown>> = [];
    if (input.checkAvailability) {
      const windows = await this.availability.overlapping(
        trx,
        input.organizationId,
        input.personId,
        input.scheduledStart,
        input.scheduledEnd,
      );
      const unavailable = windows.filter((w) => w.kind === 'unavailable');
      if (unavailable.length > 0) {
        conflicts.push({
          code: 'person_unavailable',
          message: 'The person declared themselves unavailable for this time.',
          availabilityIds: unavailable.map((w) => w.id),
        });
      }
    }
    const commitments = await this.checker.conflicts(trx, {
      organizationId: input.organizationId,
      facility: { id: input.facility.id, timezone: input.facility.timezone },
      personId: input.personId,
      scheduledStart: input.scheduledStart,
      scheduledEnd: input.scheduledEnd,
      turnaroundMinutes: input.turnaroundMinutes,
      schedulingEventId: input.schedulingEventId,
      ignoreAssignmentIds: input.ignoreAssignmentIds,
    });
    conflicts.push(...commitments.map((c) => ({ ...c })));
    if (conflicts.length > 0) {
      throw errors.resourceConflict('The person has conflicting commitments for this time.', {
        conflicts,
        conflictingAssignmentIds: [...new Set(commitments.flatMap((c) => c.assignmentIds))].sort(),
        conflictingEventIds: [...new Set(commitments.flatMap((c) => c.conflictingEventIds))].sort(),
      });
    }
    return warnings;
  }

  /** Inserts a proposed (or offered) assignment after the assignability checks. */
  async insertAssignment(
    trx: Trx,
    input: NewAssignmentInput,
  ): Promise<{ row: AssignmentRow; warnings: AssignmentWarning[] }> {
    const facility = await this.targets.facility(
      trx,
      input.organizationId,
      input.target.facilityId,
    );
    // WRK-02: the share lock first (see lockRequirementShared); a retired requirement takes no one.
    const locked = await this.coverage.lockRequirementShared(
      trx,
      input.organizationId,
      input.target.targetType,
      input.target.targetId,
      input.role,
    );
    if (locked?.retired_at) throw requirementRetired(input.role);
    const requirement = locked;
    const warnings = await this.assertAssignable(trx, {
      organizationId: input.organizationId,
      facility,
      personId: input.personId,
      activity: {
        targetType: input.target.targetType,
        offeringId: input.target.offeringId,
        schedulingEventId: input.target.schedulingEventId,
      },
      requirement,
      scheduledStart: input.target.scheduledStart,
      scheduledEnd: input.target.scheduledEnd,
      turnaroundMinutes: input.turnaroundMinutes,
      schedulingEventId: input.target.schedulingEventId,
      ignoreAssignmentIds: input.replacesAssignmentId ? [input.replacesAssignmentId] : [],
      checkAvailability: true,
    });
    const id = newId();
    const now = this.clock.now();
    const status = input.offer
      ? AssignmentMachine.next(AssignmentMachine.initial, 'offer')
      : AssignmentMachine.initial;
    try {
      await trx
        .insertInto('assignments')
        .values({
          id,
          organization_id: input.organizationId,
          facility_id: input.target.facilityId,
          person_id: input.personId,
          kind: input.kind,
          target_type: input.target.targetType,
          target_id: input.target.targetId,
          fixture_id: input.target.fixtureId,
          scheduling_event_id: input.target.schedulingEventId,
          offering_session_id: input.target.offeringSessionId,
          offering_id: input.target.offeringId,
          target_title: input.target.title,
          role: input.role,
          slot: input.slot,
          engagement: input.engagement,
          status,
          scheduled_start: input.target.scheduledStart,
          scheduled_end: input.target.scheduledEnd,
          turnaround_minutes: input.turnaroundMinutes,
          committed_end: addMinutes(input.target.scheduledEnd, input.turnaroundMinutes),
          replaces_assignment_id: input.replacesAssignmentId,
          offered_at: input.offer ? now : null,
          offered_by_person_id: input.offer ? input.principal.personId : null,
          responded_at: null,
          accepted_at: null,
          declined_at: null,
          decline_reason: null,
          withdrawn_at: null,
          withdrawn_reason: null,
          withdrawn_by: null,
          completed_at: null,
          completed_by: null,
          access_membership_id: null,
          access_from: null,
          access_until: null,
          created_by: json(snapshotActor(input.principal)),
          created_by_person_id: input.principal.personId,
        })
        .execute();
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw errors.resourceConflict('The person already holds a live assignment for this slot.', {
          conflicts: [{ code: 'already_assigned_to_slot', constraint: pgConstraintName(error) }],
        });
      }
      if (pgErrorCode(error) === '23001') throw requirementRetired(input.role);
      throw error;
    }
    await this.audit.record(trx, {
      organizationId: input.organizationId,
      actor: input.principal,
      action: input.replacesAssignmentId
        ? WorkforceActions.triggerReplacement.id
        : WorkforceActions.proposeAssignment.id,
      targetType: 'assignment',
      targetId: id,
      afterRevision: 1,
      reason: input.reason,
      correlationId: input.correlationId,
      operationId: input.operationId ?? null,
      details: {
        personId: input.personId,
        targetType: input.target.targetType,
        targetId: input.target.targetId,
        role: input.role,
        slot: input.slot,
        status,
        engagement: input.engagement,
        replacesAssignmentId: input.replacesAssignmentId,
        turnaroundMinutes: input.turnaroundMinutes,
        ...(input.policyTurnaroundMinutes !== undefined &&
        input.turnaroundMinutes < input.policyTurnaroundMinutes
          ? { policyTurnaroundMinutes: input.policyTurnaroundMinutes, turnaroundOverride: true }
          : {}),
        ...(warnings.length > 0 ? { warnings: warnings.map((w) => w.code) } : {}),
      },
    });
    const row = (await this.load(trx, input.organizationId, id)) as AssignmentRow;
    await this.notify(trx, row, null, input.reason, input.correlationId, input.operationId ?? null);
    return { row, warnings };
  }

  /**
   * Withdraws inside the caller's transaction. Returns the operation that must end granted access
   * (the caller ends it in the same transaction through TemporaryAccessService.end) and the
   * uncovered-slot notice, if any.
   */
  async withdrawInTransaction(
    trx: Trx,
    principal: Principal,
    current: AssignmentRow,
    options: {
      reason: string;
      cause: UncoveredCause;
      correlationId: string | null;
      facilitySettings: Record<string, unknown>;
      operationId?: string | null;
    },
  ): Promise<{
    row: AssignmentRow;
    operationId: string | null;
    uncovered: UncoveredNotice | null;
  }> {
    const next = AssignmentMachine.next(current.status, 'withdraw');
    const endsAccess = current.access_status === 'granted';
    const operationId =
      options.operationId ??
      (endsAccess
        ? await this.operations.create(trx, {
            organizationId: current.organization_id,
            kind: 'workforce.withdraw_assignment',
            requestedBy: principal,
            correlationId: options.correlationId,
            input: { assignmentId: current.id },
            status: 'running',
          })
        : null);
    const updated = await this.transition(trx, principal, current, next, {
      set: {
        withdrawn_at: this.clock.now(),
        withdrawn_reason: options.reason,
        withdrawn_by: json(snapshotActor(principal)),
      },
      action: WorkforceActions.withdrawAssignment.id,
      reason: options.reason,
      correlationId: options.correlationId,
      operationId,
    });
    const uncovered =
      current.status === 'accepted'
        ? await this.coverage.escalateIfUncovered(
            trx,
            updated,
            options.cause,
            options.correlationId,
            options.facilitySettings,
          )
        : null;
    return { row: updated, operationId: endsAccess ? operationId : null, uncovered };
  }

  // -------------------------------------------------------------------------------------------
  // Following the targets (outbox handlers; idempotent under replay, writes through ctx.trx)
  // -------------------------------------------------------------------------------------------

  /** competition.fixture_changed: retime live assignments, withdraw them when the game is off. */
  async onFixtureChanged(
    event: DomainEvent<EventPayload<typeof CompetitionEvents.fixtureChanged>>,
    ctx: HandlerContext,
  ): Promise<void> {
    const p = event.payload;
    const rows = await this.liveFor(ctx.trx, event.organizationId, 'fixture', p.fixtureId);
    // §4.12, §4.6: a delivery can arrive after a newer change of the same fixture (a retry, or two
    // changes committed together), so assignments follow the fixture's CURRENT state read in this
    // transaction, never the payload: every delivery, in any order, converges on the latest times.
    const current = await this.targets.currentFixture(ctx.trx, event.organizationId, p.fixtureId);
    if (!current) return;
    if (['canceled', 'postponed', 'unscheduled'].includes(current.status)) {
      for (const row of rows) {
        await this.systemWithdraw(ctx.trx, row, `The fixture was ${current.status}.`, event, false);
      }
      // SPK-UX-006, SPK-AT-012: the slot no longer needs covering at this time; the queue must not
      // keep sending managers to the replacement workflow of a game that will not be played.
      await this.coverage.closeUncovered(
        ctx.trx,
        event.organizationId,
        'fixture',
        p.fixtureId,
        `The fixture was ${current.status}.`,
        event.correlationId,
      );
      return;
    }
    if (rows.length === 0) return;
    if (current.status === 'scheduled' && current.scheduledStart && current.scheduledEnd) {
      await this.retime(
        ctx.trx,
        rows,
        new Date(current.scheduledStart),
        new Date(current.scheduledEnd),
        current.schedulingEventId,
        event,
      );
    }
  }

  /** scheduling.event_changed: the same for assignments whose target is the event itself. */
  async onSchedulingEventChanged(
    event: DomainEvent<EventPayload<typeof EventChanged>>,
    ctx: HandlerContext,
  ): Promise<void> {
    const p = event.payload;
    const rows = await this.liveFor(ctx.trx, event.organizationId, 'event', p.eventId);
    if (
      rows.length === 0 &&
      !(await this.coverage.hasOpenUncovered(ctx.trx, event.organizationId, 'event', p.eventId))
    ) {
      return;
    }
    // §4.12, §4.6: deliveries arrive late and out of order (a retried move can follow a newer
    // move), so assignments follow the event's CURRENT state read in this transaction, never the
    // payload's `after`: every delivery, in any order, converges on the latest committed times.
    const current = await this.targets.currentEvent(event.organizationId, p.eventId);
    if (!current) return;
    if (current.status === 'canceled') {
      for (const row of rows) {
        await this.systemWithdraw(ctx.trx, row, 'The event was canceled.', event, false);
      }
      await this.coverage.closeUncovered(
        ctx.trx,
        event.organizationId,
        'event',
        p.eventId,
        'The event was canceled.',
        event.correlationId,
      );
      return;
    }
    if (rows.length === 0) return;
    await this.retime(
      ctx.trx,
      rows,
      new Date(current.scheduledStart),
      new Date(current.scheduledEnd),
      p.eventId,
      event,
    );
  }

  /** catalog.session_canceled: live assignments of the session are withdrawn. */
  async onSessionCanceled(
    event: DomainEvent<EventPayload<typeof CatalogEvents.sessionCanceled>>,
    ctx: HandlerContext,
  ): Promise<void> {
    const rows = await this.liveFor(
      ctx.trx,
      event.organizationId,
      'session',
      event.payload.sessionId,
    );
    for (const row of rows) {
      await this.systemWithdraw(ctx.trx, row, 'The session was canceled.', event, false);
    }
    await this.coverage.closeUncovered(
      ctx.trx,
      event.organizationId,
      'session',
      event.payload.sessionId,
      'The session was canceled.',
      event.correlationId,
    );
  }

  /**
   * catalog.session_retimed (R2-JOURNEYS-03, SPK-STAFF-003, SPK-STAFF-004): live assignments of
   * the session follow it to its new time, read from the session as it is now (never the
   * payload), through the same retime as a moved fixture or event, so the commitment and overlap
   * checks run at the real time and granted access follows. A session that is no longer scheduled
   * moves nothing (its cancellation withdraws them through `onSessionCanceled`).
   */
  async onSessionRetimed(
    event: DomainEvent<EventPayload<typeof CatalogEvents.sessionRetimed>>,
    ctx: HandlerContext,
  ): Promise<void> {
    const p = event.payload;
    const rows = await this.liveFor(ctx.trx, event.organizationId, 'session', p.sessionId);
    if (rows.length === 0) return;
    const current = await this.targets.currentSession(ctx.trx, event.organizationId, p.sessionId);
    if (!current || current.status !== 'scheduled') return;
    await this.retime(
      ctx.trx,
      rows,
      new Date(current.scheduledStart),
      new Date(current.scheduledEnd),
      current.schedulingEventId,
      event,
    );
  }

  /**
   * SPK-SCHED-009: the live assignments on scheduling events, for the closure impact. A session's
   * assignment is found through the session as it is now as well: a session can get its space after
   * its coach, and the event id the assignment copied is then still empty.
   */
  async liveOnEvents(
    db: Db | Trx,
    organizationId: string,
    eventIds: readonly string[],
  ): Promise<NonNullable<ClosureImpact['staff']>> {
    if (eventIds.length === 0) return [];
    const eventOfSession = await this.targets.eventsOfSessions(db, organizationId, eventIds);
    const sessionIds = [...eventOfSession.keys()];
    const rows = await db
      .selectFrom('assignments')
      .select(['id', 'person_id', 'scheduling_event_id', 'target_type', 'target_id'])
      .select(['kind', 'role', 'status'])
      .where('organization_id', '=', organizationId)
      .where((eb) =>
        eb.or([
          eb('scheduling_event_id', 'in', [...eventIds]),
          ...(sessionIds.length > 0
            ? [eb.and([eb('target_type', '=', 'session'), eb('target_id', 'in', sessionIds)])]
            : []),
        ]),
      )
      .where('status', 'in', [...LIVE_STATUSES])
      .orderBy('id')
      .execute();
    return rows.map((r) => ({
      assignmentId: r.id,
      personId: r.person_id,
      eventId: (r.target_type === 'session'
        ? (eventOfSession.get(r.target_id) ?? r.scheduling_event_id)
        : r.scheduling_event_id) as string,
      kind: r.kind,
      role: r.role,
      status: r.status,
    }));
  }

  private async liveFor(
    trx: Trx,
    organizationId: string,
    targetType: 'fixture' | 'event' | 'session',
    targetId: string,
  ): Promise<AssignmentRow[]> {
    return trx
      .selectFrom('assignments')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('target_type', '=', targetType)
      .where('target_id', '=', targetId)
      .where('status', 'in', [...LIVE_STATUSES])
      .orderBy('id')
      .forUpdate()
      .execute();
  }

  private async retime(
    trx: Trx,
    rows: AssignmentRow[],
    start: Date,
    end: Date,
    schedulingEventId: string | null,
    event: DomainEvent<unknown>,
  ): Promise<void> {
    const retimeTo = { start, end, schedulingEventId };
    for (const row of rows) {
      const unchanged =
        new Date(row.scheduled_start).getTime() === start.getTime() &&
        new Date(row.scheduled_end).getTime() === end.getTime() &&
        row.scheduling_event_id === schedulingEventId;
      if (unchanged) continue;
      if (row.status === 'accepted') {
        // SPK-STAFF-003, SPK-SCHED-004: an accepted assignment keeps holding the person at its new
        // time only when that time is free of their other commitments, including person
        // commitments held in scheduling (no exclusion constraint spans the two modules' tables).
        const conflicts = await this.checker.conflicts(trx, {
          organizationId: row.organization_id,
          facility: await this.targets.facility(trx, row.organization_id, row.facility_id),
          personId: row.person_id,
          scheduledStart: start,
          scheduledEnd: end,
          turnaroundMinutes: row.turnaround_minutes,
          schedulingEventId,
          ignoreAssignmentIds: [row.id],
        });
        if (conflicts.length > 0) {
          await this.systemWithdraw(
            trx,
            row,
            'The rescheduled time overlaps another commitment of the person.',
            event,
            true,
            retimeTo,
          );
          continue;
        }
      }
      const savepoint = sql.id(`workforce_retime_${row.id.replaceAll('-', '')}`);
      await sql`savepoint ${savepoint}`.execute(trx);
      let changed: boolean;
      try {
        const result = await trx
          .updateTable('assignments')
          .set({
            scheduled_start: start,
            scheduled_end: end,
            committed_end: addMinutes(end, row.turnaround_minutes),
            scheduling_event_id: schedulingEventId,
            revision: row.revision + 1,
          })
          .where('organization_id', '=', row.organization_id)
          .where('id', '=', row.id)
          .where('revision', '=', row.revision)
          .executeTakeFirst();
        changed = Number(result.numUpdatedRows) > 0;
        await sql`release savepoint ${savepoint}`.execute(trx);
      } catch (error) {
        if (!isExclusionViolation(error)) throw error;
        // The new time collides with another accepted assignment of the person (SPK-STAFF-003):
        // the moved assignment is withdrawn and its slot reported uncovered, never double-booked.
        await sql`rollback to savepoint ${savepoint}`.execute(trx);
        await this.systemWithdraw(
          trx,
          row,
          'The rescheduled time overlaps another accepted assignment of the person.',
          event,
          true,
          retimeTo,
        );
        continue;
      }
      if (!changed) continue;
      // SPK-STAFF-004: granted access follows the new time (identity's command joins this
      // transaction), so it neither expires before a later game nor outlives an earlier one.
      await this.access.move(
        systemPrincipal(row.organization_id, 'workforce.target_sync'),
        (await this.load(trx, row.organization_id, row.id)) as AssignmentRow,
        end,
        event.correlationId,
      );
      const updated = (await this.load(trx, row.organization_id, row.id)) as AssignmentRow;
      await this.audit.record(trx, {
        organizationId: row.organization_id,
        actor: systemPrincipal(row.organization_id, 'workforce.target_sync'),
        action: 'workforce.assignment_retimed',
        targetType: 'assignment',
        targetId: row.id,
        beforeRevision: row.revision,
        afterRevision: updated.revision,
        correlationId: event.correlationId,
        details: {
          sourceEventId: event.id,
          before: {
            start: new Date(row.scheduled_start).toISOString(),
            end: new Date(row.scheduled_end).toISOString(),
          },
          after: { start: start.toISOString(), end: end.toISOString() },
        },
      });
      // previousStatus = status marks the retime; the previous times let the assignee's notice show
      // the old and new details (SPK-COMMS-002 schedule change, SPK-COMMS-005, WRK-04).
      await this.notify(
        trx,
        updated,
        row.status,
        'The activity was rescheduled.',
        event.correlationId,
        null,
        { start: new Date(row.scheduled_start), end: new Date(row.scheduled_end) },
      );
    }
  }

  /**
   * Withdrawal decided by a follow-up (target canceled, rescheduled into a conflict). Granted
   * access ends with it inside the handler's transaction (identity's command joins it), so a
   * withdrawn official or coach keeps no staff role (§4.14 least privilege, SPK-STAFF-004).
   *
   * `retimeTo` (a reschedule into a conflict): the withdrawal records the target's new time in the
   * same update, so the escalation window, the deadline and the replacement workflow use the
   * activity's current time (SPK-STAFF-003, SPK-AT-012). A withdrawn row holds no commitment, so the
   * exclusion constraint permits it.
   */
  private async systemWithdraw(
    trx: Trx,
    row: AssignmentRow,
    reason: string,
    event: DomainEvent<unknown>,
    escalate: boolean,
    retimeTo?: { start: Date; end: Date; schedulingEventId: string | null },
  ): Promise<void> {
    const system = systemPrincipal(row.organization_id, 'workforce.target_sync');
    const facility = await this.targets.facility(trx, row.organization_id, row.facility_id);
    const next = AssignmentMachine.next(row.status, 'withdraw');
    const endsAccess = row.access_status === 'granted';
    const operationId = endsAccess
      ? await this.operations.create(trx, {
          organizationId: row.organization_id,
          kind: 'workforce.withdraw_assignment',
          requestedBy: system,
          correlationId: event.correlationId,
          input: { assignmentId: row.id, sourceEventId: event.id },
          status: 'running',
        })
      : null;
    const updated = await this.transition(trx, system, row, next, {
      set: {
        withdrawn_at: this.clock.now(),
        withdrawn_reason: reason,
        withdrawn_by: json(snapshotActor(system)),
        ...(retimeTo
          ? {
              scheduled_start: retimeTo.start,
              scheduled_end: retimeTo.end,
              committed_end: addMinutes(retimeTo.end, row.turnaround_minutes),
              scheduling_event_id: retimeTo.schedulingEventId,
            }
          : {}),
      },
      action: 'workforce.assignment_withdrawn_by_target_change',
      reason,
      correlationId: event.correlationId,
      operationId,
      previousTimes: retimeTo
        ? { start: new Date(row.scheduled_start), end: new Date(row.scheduled_end) }
        : null,
      details: {
        sourceEventId: event.id,
        sourceEventType: event.type,
        ...(retimeTo
          ? {
              before: {
                start: new Date(row.scheduled_start).toISOString(),
                end: new Date(row.scheduled_end).toISOString(),
              },
              after: { start: retimeTo.start.toISOString(), end: retimeTo.end.toISOString() },
            }
          : {}),
      },
    });
    if (operationId) {
      await this.access.end(
        system,
        row.id,
        row.organization_id,
        operationId,
        reason,
        event.correlationId,
      );
    }
    if (escalate && row.status === 'accepted') {
      await this.coverage.escalateIfUncovered(
        trx,
        updated,
        'schedule_conflict',
        event.correlationId,
        facility.settings,
      );
    }
  }

  // -------------------------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------------------------

  /**
   * The activity is still scheduled in its owning module (TargetResolver refuses a canceled,
   * postponed, unscheduled or finished fixture, a canceled event and an unscheduled session with
   * `target_not_scheduled`). Runs outside the transaction, like every target resolution.
   */
  private async assertTargetScheduled(organizationId: string, row: AssignmentRow): Promise<void> {
    await this.targets.resolve(organizationId, {
      targetType: row.target_type,
      targetId: row.target_id,
      offeringId: row.offering_id,
    });
  }

  /**
   * WRK-02: takes the share lock of the assignment's requirement before the assignment row lock
   * (the order a retirement takes them in), and refuses a retired requirement early (the trigger
   * `assignments_requirement_not_retired` is the guarantee).
   */
  private async lockRequirementOf(trx: Trx, row: AssignmentRow): Promise<void> {
    const requirement = await this.coverage.lockRequirementShared(
      trx,
      row.organization_id,
      row.target_type,
      row.target_id,
      row.role,
    );
    if (requirement?.retired_at) throw requirementRetired(row.role);
  }

  /**
   * WRK-06 (DEC-011 / POL-033 pending): with `WORKFORCE_OFFICIAL_MAX_ASSIGNMENTS_PER_DAY` set, an
   * official holding that many accepted or completed official assignments starting on the
   * facility-local day of this one (the facility's IANA zone, SPK-SCHED-008) cannot accept
   * another: VALIDATION_FAILED `OFFICIAL_DAILY_LIMIT`. Unset, nothing is checked. Read under the
   * person's party lock, so two acceptances for one person are counted one after the other.
   */
  private async assertOfficialDailyLimit(
    trx: Trx,
    current: AssignmentRow,
    facility: FacilityFacts,
  ): Promise<void> {
    const limit = this.policy.officialMaxAssignmentsPerDay;
    if (limit === null || current.kind !== 'official') return;
    const start = new Date(current.scheduled_start);
    const localDate = localDateOf(facility.timezone, start);
    // A local day spans at most 26 hours; the margin keeps every same-day start in the read.
    const margin = 36 * 3_600_000;
    const held = await trx
      .selectFrom('assignments')
      .select(['id', 'scheduled_start'])
      .where('organization_id', '=', current.organization_id)
      .where('person_id', '=', current.person_id)
      .where('kind', '=', 'official')
      .where('status', 'in', [...COVERING_STATUSES])
      .where('id', '<>', current.id)
      .where('scheduled_start', '>', new Date(start.getTime() - margin))
      .where('scheduled_start', '<', new Date(start.getTime() + margin))
      .orderBy('scheduled_start')
      .orderBy('id')
      .execute();
    const sameDay = held.filter(
      (r) => localDateOf(facility.timezone, new Date(r.scheduled_start)) === localDate,
    );
    if (sameDay.length >= limit) {
      throw errors.validation(
        `The official already holds ${sameDay.length} accepted assignment(s) on ${localDate}; the configured limit is ${limit} per day.`,
        {
          code: 'OFFICIAL_DAILY_LIMIT',
          limit,
          localDate,
          timezone: facility.timezone,
          assignmentIds: sameDay.map((r) => r.id),
        },
      );
    }
  }

  private assertNotEnded(row: AssignmentRow): void {
    if (this.clock.now().getTime() >= new Date(row.scheduled_end).getTime()) {
      throw errors.validation('The activity has already ended.', { code: 'target_ended' });
    }
  }

  /** The lowest required slot without an accepted assignment (slot 1 when nothing is declared). */
  private async defaultSlot(
    trx: Trx,
    organizationId: string,
    target: ResolvedTarget,
    role: string,
    requirement: RequirementRow | undefined,
  ): Promise<number> {
    if (!requirement) return 1;
    const covered = await trx
      .selectFrom('assignments')
      .select('slot')
      .where('organization_id', '=', organizationId)
      .where('target_type', '=', target.targetType)
      .where('target_id', '=', target.targetId)
      .where('role', '=', role)
      .where('status', 'in', [...COVERING_STATUSES])
      .execute();
    const taken = new Set(covered.map((r) => r.slot));
    for (let slot = 1; slot <= requirement.required_count; slot += 1) {
      if (!taken.has(slot)) return slot;
    }
    throw errors.resourceConflict(`Every required ${role} slot is already covered.`, {
      conflicts: [{ code: 'slots_covered', requirementId: requirement.id }],
    });
  }

  private async transition(
    trx: Trx,
    principal: Principal,
    current: AssignmentRow,
    next: AssignmentStatus,
    options: {
      set: UpdateObject<Database, 'assignments'>;
      action: string;
      reason: string | null;
      correlationId: string | null;
      operationId?: string | null;
      details?: Record<string, unknown>;
      /** The change also moved the assignment from these times (see `notify`). */
      previousTimes?: { start: Date; end: Date } | null;
    },
  ): Promise<AssignmentRow> {
    try {
      await trx
        .updateTable('assignments')
        .set({ ...options.set, status: next, revision: current.revision + 1 })
        .where('organization_id', '=', current.organization_id)
        .where('id', '=', current.id)
        .where('revision', '=', current.revision)
        .execute();
    } catch (error) {
      if (isExclusionViolation(error)) {
        throw errors.resourceConflict(
          'The person already holds an accepted or completed assignment overlapping this one (turnaround included).',
          { conflicts: [{ code: 'assignment_overlap' }], constraint: pgConstraintName(error) },
        );
      }
      if (isUniqueViolation(error)) {
        throw errors.resourceConflict('The slot already has an accepted assignment.', {
          conflicts: [{ code: 'slot_covered' }],
          constraint: pgConstraintName(error),
        });
      }
      if (pgErrorCode(error) === '23001') throw requirementRetired(current.role);
      throw error;
    }
    await this.audit.record(trx, {
      organizationId: current.organization_id,
      actor: principal,
      action: options.action,
      targetType: 'assignment',
      targetId: current.id,
      beforeRevision: current.revision,
      afterRevision: current.revision + 1,
      reason: options.reason,
      correlationId: options.correlationId,
      operationId: options.operationId ?? null,
      details: { from: current.status, to: next, ...(options.details ?? {}) },
    });
    const updated = (await this.load(trx, current.organization_id, current.id)) as AssignmentRow;
    await this.notify(
      trx,
      updated,
      current.status,
      options.reason,
      options.correlationId,
      options.operationId ?? null,
      options.previousTimes ?? null,
    );
    return updated;
  }

  /**
   * `previousTimes`: the assignment's times before this change, when the change moved it (a retime,
   * or a withdrawal because the new time conflicts), so the assignee's notice can show the old and
   * new practical details (SPK-COMMS-005, WRK-04).
   */
  private async notify(
    trx: Trx,
    row: AssignmentRow,
    previousStatus: AssignmentStatus | null,
    reason: string | null,
    correlationId: string | null,
    operationId: string | null,
    previousTimes: { start: Date; end: Date } | null = null,
  ): Promise<void> {
    await this.outbox.enqueue(trx, WorkforceEvents.assignmentChanged, {
      organizationId: row.organization_id,
      aggregateType: 'assignment',
      aggregateId: row.id,
      correlationId,
      operationId,
      payload: {
        assignmentId: row.id,
        personId: row.person_id,
        kind: row.kind,
        targetType: row.target_type,
        targetId: row.target_id,
        facilityId: row.facility_id,
        role: row.role,
        slot: row.slot,
        engagement: row.engagement,
        status: row.status,
        previousStatus,
        scheduledStart: new Date(row.scheduled_start).toISOString(),
        scheduledEnd: new Date(row.scheduled_end).toISOString(),
        replacesAssignmentId: row.replaces_assignment_id,
        reason,
        previousScheduledStart: previousTimes ? previousTimes.start.toISOString() : null,
        previousScheduledEnd: previousTimes ? previousTimes.end.toISOString() : null,
      },
    });
  }
}
