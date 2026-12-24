import { Inject, Injectable } from '@nestjs/common';
import { DomainError, type AssignmentKind, type AssignmentTargetType } from '@sportspark/contracts';
import type { Db } from '@sportspark/db';
import { sql } from 'kysely';
import {
  CLOCK,
  OperationalExceptions,
  Outbox,
  UnitOfWork,
  type Clock,
  type Trx,
} from '../../../kernel';
import {
  FIXTURE_PORT,
  type AssignmentCheckPort,
  type FixturePort,
  type ReadinessCheckContext,
  type ReadinessIssue,
} from '../../competition';
import type { AssignmentCoveragePort, RoleCoverage } from '../ports';
import { WorkforceEvents } from '../workforce.events';
import {
  UNCOVERED_ASSIGNMENT,
  WORKFORCE_POLICY,
  workforcePolicyForFacility,
  type WorkforcePolicy,
} from '../workforce.policy';
import {
  COVERING_STATUSES,
  iso,
  type AssignmentRow,
  type RequirementRow,
} from '../workforce.shared';
import { settleIfStillOpen } from './exception-settlement';
import { QualificationsService } from './qualifications.service';
import { lockRequirementKey, lockRequirementShared } from './requirement-locks';
import { TargetResolver } from './target-resolver';

export interface UncoveredNotice {
  exceptionId: string;
  role: string;
  slot: number;
  startsAt: string;
}

export type UncoveredCause = 'declined' | 'withdrawn' | 'schedule_conflict';

/**
 * WRK-02: the assignment (table alias `alias`) does not belong to a retired requirement of its
 * target and role. Assignments without any requirement (declared ad hoc) still count.
 */
export function notOfRetiredRequirement(alias: string) {
  return sql<boolean>`not exists (
    select 1 from assignment_requirements rr
     where rr.organization_id = ${sql.ref(`${alias}.organization_id`)}
       and rr.target_type = ${sql.ref(`${alias}.target_type`)}
       and rr.target_id = ${sql.ref(`${alias}.target_id`)}
       and rr.role = ${sql.ref(`${alias}.role`)}
       and rr.retired_at is not null)`;
}

/** The key of one assignment target in {@link CoverageService.coverageForTargets} results. */
export const coverageTargetKey = (targetType: string, targetId: string): string =>
  `${targetType}:${targetId}`;

/**
 * Coverage per requirement from the target's live assignment rows (SPK-STAFF-002): only accepted
 * (or completed) assignments cover a slot; offered and proposed ones are counted, never covering.
 */
function coverageOf(
  requirements: readonly RequirementRow[],
  rows: ReadonlyArray<{
    person_id: string;
    role: string;
    slot: number;
    status: AssignmentRow['status'];
  }>,
): RoleCoverage[] {
  return requirements.map((req) => {
    const own = rows.filter((r) => r.role === req.role && r.slot <= req.required_count);
    const covering = own.filter((r) => COVERING_STATUSES.includes(r.status));
    const covered = new Set(covering.map((r) => r.slot));
    const uncoveredSlots: number[] = [];
    for (let slot = 1; slot <= req.required_count; slot += 1) {
      if (!covered.has(slot)) uncoveredSlots.push(slot);
    }
    return {
      requirementId: req.id,
      role: req.role,
      kind: req.kind,
      requiredCount: req.required_count,
      mustBeAccepted: req.must_be_accepted,
      acceptedPersonIds: covering.map((r) => r.person_id),
      offered: own.filter((r) => r.status === 'offered').length,
      proposed: own.filter((r) => r.status === 'proposed').length,
      uncoveredSlots,
    };
  });
}

export const uncoveredDedupeKey = (
  targetType: string,
  targetId: string,
  role: string,
  slot: number,
): string => `${UNCOVERED_ASSIGNMENT}:${targetType}:${targetId}:${role}:${slot}`;

/**
 * Coverage of required roles (SPK-STAFF-002): only accepted (or completed) assignments satisfy a
 * requirement; proposed and offered ones are reported but never counted. Serves:
 *  - competition's readiness check registry (`workforce.required_officials`, SPK-READY-001);
 *  - competition's ASSIGNMENT_CHECK_PORT (an accepted official may submit results, SPK-STAFF-005);
 *  - the escalation of a required slot left uncovered close to the start (SPK-STAFF-003,
 *    SPK-AT-012) and its resolution once the slot is covered again.
 * Reads go through the caller's transaction when one is active.
 */
@Injectable()
export class CoverageService implements AssignmentCheckPort, AssignmentCoveragePort {
  constructor(
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(WORKFORCE_POLICY) private readonly policy: WorkforcePolicy,
    @Inject(FIXTURE_PORT) private readonly fixtures: FixturePort,
    private readonly uow: UnitOfWork,
    private readonly exceptions: OperationalExceptions,
    private readonly outbox: Outbox,
    private readonly qualifications: QualificationsService,
    private readonly targets: TargetResolver,
  ) {}

  /** The target's requirements in force (WRK-02: retired requirements are skipped). */
  async requirements(
    db: Db | Trx,
    organizationId: string,
    targetType: AssignmentTargetType,
    targetId: string,
  ): Promise<RequirementRow[]> {
    return db
      .selectFrom('assignment_requirements')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('target_type', '=', targetType)
      .where('target_id', '=', targetId)
      .where('retired_at', 'is', null)
      .orderBy('role')
      .execute();
  }

  /** The requirement in force for the target and role (WRK-02: never a retired one). */
  async requirementFor(
    db: Db | Trx,
    organizationId: string,
    targetType: AssignmentTargetType,
    targetId: string,
    role: string,
  ): Promise<RequirementRow | undefined> {
    const row = await this.anyRequirementFor(db, organizationId, targetType, targetId, role);
    return row && row.retired_at === null ? row : undefined;
  }

  /** The requirement for the target and role, retired or not (unique per target and role). */
  async anyRequirementFor(
    db: Db | Trx,
    organizationId: string,
    targetType: AssignmentTargetType,
    targetId: string,
    role: string,
  ): Promise<RequirementRow | undefined> {
    return db
      .selectFrom('assignment_requirements')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('target_type', '=', targetType)
      .where('target_id', '=', targetId)
      .where('role', '=', role)
      .executeTakeFirst();
  }

  /**
   * Takes the requirement's shared key lock and its row's share lock before an assignment of its
   * role is locked or inserted (WRK-02, R2-RACES-02; see `requirement-locks.ts`): the trigger
   * `assignments_requirement_not_retired` takes the same row lock, a retirement locks the
   * requirement before the assignments, so both take the locks in one order, and a requirement
   * being created for the role holds the key exclusively until it commits. Returns the requirement
   * (retired or not), if any.
   */
  async lockRequirementShared(
    trx: Trx,
    organizationId: string,
    targetType: AssignmentTargetType,
    targetId: string,
    role: string,
  ): Promise<RequirementRow | undefined> {
    return lockRequirementShared(trx, organizationId, targetType, targetId, role);
  }

  /**
   * R2-RACES-02: the requirement key's exclusive lock, taken by a command creating the requirement
   * for (target, role) before it inserts the row (see `requirement-locks.ts`).
   */
  async lockRequirementKey(
    trx: Trx,
    organizationId: string,
    targetType: AssignmentTargetType,
    targetId: string,
    role: string,
  ): Promise<void> {
    await lockRequirementKey(trx, organizationId, targetType, targetId, role, 'exclusive');
  }

  /** Coverage per requirement, computed from the assignment rows (never stored, SPK-READY-004). */
  async coverage(
    organizationId: string,
    targetType: AssignmentTargetType,
    targetId: string,
    trx?: Trx,
  ): Promise<RoleCoverage[]> {
    const db = trx ?? this.uow.reader();
    const requirements = await this.requirements(db, organizationId, targetType, targetId);
    if (requirements.length === 0) return [];
    const rows = await db
      .selectFrom('assignments')
      .select(['person_id', 'role', 'slot', 'status'])
      .where('organization_id', '=', organizationId)
      .where('target_type', '=', targetType)
      .where('target_id', '=', targetId)
      .where('status', 'in', ['proposed', 'offered', 'accepted', 'completed'])
      .execute();
    return coverageOf(requirements, rows);
  }

  /**
   * R3-PERFORMANCE-01 (SPK-UX-006, SPK-STAFF-002): the requirements in force and their coverage for
   * many targets in two queries (one for the requirements, one for the assignments), keyed by
   * {@link coverageTargetKey}. Each target gets exactly what {@link requirements} and
   * {@link coverage} give it one at a time; a target without requirements is answered with empty
   * lists.
   */
  async coverageForTargets(
    db: Db | Trx,
    organizationId: string,
    targets: ReadonlyArray<{ targetType: AssignmentTargetType; targetId: string }>,
  ): Promise<Map<string, { requirements: RequirementRow[]; coverage: RoleCoverage[] }>> {
    const out = new Map<string, { requirements: RequirementRow[]; coverage: RoleCoverage[] }>();
    const idsByType = new Map<AssignmentTargetType, Set<string>>();
    for (const t of targets) {
      out.set(coverageTargetKey(t.targetType, t.targetId), { requirements: [], coverage: [] });
      const ids = idsByType.get(t.targetType) ?? new Set<string>();
      ids.add(t.targetId);
      idsByType.set(t.targetType, ids);
    }
    if (idsByType.size === 0) return out;
    const groups = [...idsByType].map(([type, ids]) => ({ type, ids: [...ids] }));
    const requirements = await db
      .selectFrom('assignment_requirements')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where((eb) =>
        eb.or(
          groups.map((g) => eb.and([eb('target_type', '=', g.type), eb('target_id', 'in', g.ids)])),
        ),
      )
      .where('retired_at', 'is', null)
      .orderBy('role')
      .execute();
    if (requirements.length === 0) return out;
    const required = new Set(
      requirements.map((r) => coverageTargetKey(r.target_type, r.target_id)),
    );
    const assignmentGroups = groups
      .map((g) => ({
        type: g.type,
        ids: g.ids.filter((id) => required.has(coverageTargetKey(g.type, id))),
      }))
      .filter((g) => g.ids.length > 0);
    const rows = await db
      .selectFrom('assignments')
      .select(['target_type', 'target_id', 'person_id', 'role', 'slot', 'status'])
      .where('organization_id', '=', organizationId)
      .where((eb) =>
        eb.or(
          assignmentGroups.map((g) =>
            eb.and([eb('target_type', '=', g.type), eb('target_id', 'in', g.ids)]),
          ),
        ),
      )
      .where('status', 'in', ['proposed', 'offered', 'accepted', 'completed'])
      .execute();
    for (const [key, entry] of out) {
      entry.requirements = requirements.filter(
        (r) => coverageTargetKey(r.target_type, r.target_id) === key,
      );
      if (entry.requirements.length === 0) continue;
      entry.coverage = coverageOf(
        entry.requirements,
        rows.filter((r) => coverageTargetKey(r.target_type, r.target_id) === key),
      );
    }
    return out;
  }

  /**
   * IF-34, WRK-03 (SPK-UX-007 assigned activities only, SPK-YOUTH-005): whether the person holds an
   * accepted or completed assignment of the kind on any session of the offering. Proposed and
   * offered assignments never count; assignments of a retired requirement are skipped (WRK-02).
   * Reads through the passed transaction, else the active one.
   */
  async isAcceptedOnOffering(
    organizationId: string,
    offeringId: string,
    personId: string,
    kind: AssignmentKind,
    trx?: Trx,
  ): Promise<boolean> {
    const row = await (trx ?? this.uow.reader())
      .selectFrom('assignments as a')
      .select('a.id')
      .where('a.organization_id', '=', organizationId)
      .where('a.target_type', '=', 'session')
      .where('a.offering_id', '=', offeringId)
      .where('a.person_id', '=', personId)
      .where('a.kind', '=', kind)
      .where('a.status', 'in', [...COVERING_STATUSES])
      .where(notOfRetiredRequirement('a'))
      .limit(1)
      .executeTakeFirst();
    return row !== undefined;
  }

  /** People holding an accepted (or completed) assignment of the kind (retired requirements skipped). */
  async acceptedAssignees(
    organizationId: string,
    targetType: AssignmentTargetType,
    targetId: string,
    kind?: AssignmentKind,
    trx?: Trx,
  ): Promise<string[]> {
    let q = (trx ?? this.uow.reader())
      .selectFrom('assignments as a')
      .select('a.person_id')
      .distinct()
      .where('a.organization_id', '=', organizationId)
      .where('a.target_type', '=', targetType)
      .where('a.target_id', '=', targetId)
      .where('a.status', 'in', [...COVERING_STATUSES])
      .where(notOfRetiredRequirement('a'));
    if (kind) q = q.where('a.kind', '=', kind);
    return (await q.execute()).map((r) => r.person_id).sort();
  }

  /**
   * ASSIGNMENT_CHECK_PORT (competition, S 4d): a program session's facility, resolved through the
   * owning modules (outside any transaction), and whether the person holds an accepted (or
   * completed) coach assignment for it. Null when the session is not a scheduled session of the
   * offering.
   */
  async sessionCoverage(
    organizationId: string,
    offeringId: string,
    sessionId: string,
    personId: string | null,
    trx?: Trx,
  ): Promise<{ facilityId: string; acceptedCoach: boolean } | null> {
    const target = await this.targets
      .resolve(organizationId, { targetType: 'session', targetId: sessionId, offeringId })
      .catch((error: unknown) => {
        if (DomainError.is(error)) return null;
        throw error;
      });
    if (!target) return null;
    const coaches = personId
      ? await this.acceptedAssignees(organizationId, 'session', sessionId, 'coach', trx)
      : [];
    return {
      facilityId: target.facilityId,
      acceptedCoach: personId !== null && coaches.includes(personId),
    };
  }

  /** ASSIGNMENT_CHECK_PORT (competition): an accepted (or completed) official assignment for the fixture. */
  async isAcceptedOfficial(
    organizationId: string,
    fixtureId: string,
    personId: string,
    trx?: Trx,
  ): Promise<boolean> {
    const row = await (trx ?? this.uow.reader())
      .selectFrom('assignments as a')
      .select('a.id')
      .where('a.organization_id', '=', organizationId)
      .where('a.target_type', '=', 'fixture')
      .where('a.target_id', '=', fixtureId)
      .where('a.person_id', '=', personId)
      .where('a.kind', '=', 'official')
      .where('a.status', 'in', [...COVERING_STATUSES])
      .where(notOfRetiredRequirement('a'))
      .executeTakeFirst();
    return row !== undefined;
  }

  /**
   * ASSIGNMENT_CHECK_PORT (competition): the people `isAcceptedOfficial` answers yes for, per
   * fixture (SPK-RESULT-001: a missing result is asked of them).
   */
  async acceptedOfficials(
    organizationId: string,
    fixtureIds: readonly string[],
    trx?: Trx,
  ): Promise<Map<string, string[]>> {
    const out = new Map<string, string[]>();
    if (fixtureIds.length === 0) return out;
    const rows = await (trx ?? this.uow.reader())
      .selectFrom('assignments as a')
      .select(['a.target_id', 'a.person_id'])
      .distinct()
      .where('a.organization_id', '=', organizationId)
      .where('a.target_type', '=', 'fixture')
      .where('a.target_id', 'in', [...fixtureIds])
      .where('a.kind', '=', 'official')
      .where('a.status', 'in', [...COVERING_STATUSES])
      .where(notOfRetiredRequirement('a'))
      .orderBy('a.target_id')
      .orderBy('a.person_id')
      .execute();
    for (const row of rows) {
      out.set(row.target_id, [...(out.get(row.target_id) ?? []), row.person_id]);
    }
    return out;
  }

  /**
   * Readiness check `workforce.required_officials` (SPK-READY-001/003, SPK-STAFF-002). Each
   * requirement short of accepted people is a blocking issue (a warning when the requirement does
   * not demand acceptance); proposed and offered assignments are named but never counted.
   *
   * SPK-READY-002/004, SPK-STAFF-001: an accepted assignee must still hold the requirement's
   * qualifications, verified and valid at the activity's (current) start, evaluated now from the
   * qualification records: a revocation after acceptance, a requirement edited to add a
   * qualification, or a reschedule past the qualification's validity each make the check blocked
   * (`required_official_unqualified`). The coverage counts stay the assignment fact. The message
   * names no person and no qualification status, because readiness reaches team members.
   */
  async readinessIssues(context: ReadinessCheckContext): Promise<ReadinessIssue[]> {
    const coverage = await this.coverage(
      context.organizationId,
      'fixture',
      context.fixtureId,
      context.trx,
    );
    if (coverage.length === 0) {
      return [
        {
          code: 'officials_not_required',
          severity: 'info',
          message: 'No official or staff requirement is declared for this fixture.',
          source: { type: 'fixture', id: context.fixtureId },
          responsibleRole: 'league_manager',
          requiredAction: 'Declare an assignment requirement if the fixture needs officials.',
          deadline: null,
        },
      ];
    }
    const fixture = await this.fixtures.findFixture(
      context.organizationId,
      context.fixtureId,
      context.trx,
    );
    const deadline = fixture?.scheduledStart ? iso(fixture.scheduledStart) : null;
    const issues: ReadinessIssue[] = [];
    for (const role of coverage) {
      if (role.uncoveredSlots.length === 0) continue;
      const accepted = role.requiredCount - role.uncoveredSlots.length;
      const pending =
        role.offered + role.proposed > 0
          ? ` ${role.offered} offered and ${role.proposed} proposed assignment(s) do not count until accepted.`
          : '';
      issues.push({
        code:
          role.kind === 'official'
            ? 'required_officials_not_accepted'
            : 'required_staff_not_accepted',
        severity: role.mustBeAccepted ? 'blocking' : 'warning',
        message: `${accepted} of ${role.requiredCount} required ${role.role} accepted.${pending}`,
        source: { type: 'assignment_requirement', id: role.requirementId },
        responsibleRole: 'league_manager',
        requiredAction:
          'Offer the role to a qualified, available person and obtain acceptance (see the replacement candidates of the open assignment).',
        deadline,
      });
    }
    issues.push(...(await this.unqualifiedIssues(context, deadline)));
    return issues;
  }

  /** Accepted assignees of required slots who no longer hold the required qualifications. */
  private async unqualifiedIssues(
    context: ReadinessCheckContext,
    deadline: string | null,
  ): Promise<ReadinessIssue[]> {
    const db = context.trx ?? this.uow.reader();
    const requirements = (
      await this.requirements(db, context.organizationId, 'fixture', context.fixtureId)
    ).filter((req) => req.required_qualifications.length > 0);
    const issues: ReadinessIssue[] = [];
    for (const req of requirements) {
      const accepted = await db
        .selectFrom('assignments')
        .select(['person_id', 'scheduled_start'])
        .where('organization_id', '=', context.organizationId)
        .where('target_type', '=', 'fixture')
        .where('target_id', '=', context.fixtureId)
        .where('role', '=', req.role)
        .where('slot', '<=', req.required_count)
        .where('status', '=', 'accepted')
        .execute();
      let unqualified = 0;
      for (const row of accepted) {
        const checks = await this.qualifications.check(
          db,
          context.organizationId,
          row.person_id,
          req.required_qualifications,
          new Date(row.scheduled_start),
        );
        if (checks.some((c) => c.status !== 'held')) unqualified += 1;
      }
      if (unqualified === 0) continue;
      issues.push({
        code:
          req.kind === 'official' ? 'required_official_unqualified' : 'required_staff_unqualified',
        severity: req.must_be_accepted ? 'blocking' : 'warning',
        message: `${unqualified} accepted ${req.role} assignment(s) lack a required qualification (${req.required_qualifications.join(', ')}) valid at the start.`,
        source: { type: 'assignment_requirement', id: req.id },
        responsibleRole: 'league_manager',
        requiredAction:
          'Verify current qualification evidence or replace the assignee (see the replacement candidates of the assignment).',
        deadline,
      });
    }
    return issues;
  }

  /**
   * After a decline or withdrawal: when the slot is required, demands acceptance, has no accepted
   * assignment any more and the activity starts within the escalation window, raise
   * `workforce.uncovered_assignment` (league manager queue for fixtures, scheduler otherwise) and
   * enqueue `workforce.assignment_uncovered` (SPK-STAFF-003, SPK-AT-012).
   */
  async escalateIfUncovered(
    trx: Trx,
    row: AssignmentRow,
    cause: UncoveredCause,
    correlationId: string | null,
    facilitySettings: Record<string, unknown>,
  ): Promise<UncoveredNotice | null> {
    // WRK-02: read under the requirement's share lock, so an escalation racing a retirement either
    // sees the requirement retired (nothing to cover) or is seen by the retirement and resolved.
    const locked = await this.lockRequirementShared(
      trx,
      row.organization_id,
      row.target_type,
      row.target_id,
      row.role,
    );
    const requirement = locked && locked.retired_at === null ? locked : undefined;
    if (!requirement || !requirement.must_be_accepted) return null;
    if (row.slot > requirement.required_count) return null;
    // SPK-UX-006: serialized with an acceptance of the same slot (resolveIfCovered takes the same
    // lock), so a decline and a concurrent acceptance never leave an open exception on a covered slot.
    await this.lockSlot(trx, row);
    const covering = await trx
      .selectFrom('assignments')
      .select('id')
      .where('organization_id', '=', row.organization_id)
      .where('target_type', '=', row.target_type)
      .where('target_id', '=', row.target_id)
      .where('role', '=', row.role)
      .where('slot', '=', row.slot)
      .where('status', 'in', [...COVERING_STATUSES])
      .executeTakeFirst();
    if (covering) return null;
    const now = this.clock.now();
    const start = new Date(row.scheduled_start);
    const end = new Date(row.scheduled_end);
    const policy = workforcePolicyForFacility(this.policy, facilitySettings);
    if (now.getTime() >= end.getTime()) return null;
    // WRK-06 (DEC-011 pending): without a configured escalation window the slot escalates at once.
    if (
      policy.uncoveredEscalationHours !== null &&
      start.getTime() - now.getTime() > policy.uncoveredEscalationHours * 3_600_000
    ) {
      return null;
    }
    const raised = await this.exceptions.raise(trx, {
      organizationId: row.organization_id,
      facilityId: row.facility_id,
      category: UNCOVERED_ASSIGNMENT,
      severity: 'high',
      title: `Uncovered ${row.role.replaceAll('_', ' ')} (slot ${row.slot}) for ${row.target_title}`,
      affectedType: row.target_type,
      affectedId: row.target_id,
      ownerQueue: row.target_type === 'fixture' ? 'league_manager' : 'scheduler',
      deadlineAt: start,
      dedupeKey: uncoveredDedupeKey(row.target_type, row.target_id, row.role, row.slot),
      details: {
        assignmentId: row.id,
        role: row.role,
        slot: row.slot,
        targetTitle: row.target_title,
        cause,
        startsAt: start.toISOString(),
        replacementsHref: `/v1/assignments/${row.id}/replacements`,
      },
    });
    if (!raised.deduplicated) {
      await this.outbox.enqueue(trx, WorkforceEvents.assignmentUncovered, {
        organizationId: row.organization_id,
        aggregateType: 'assignment',
        aggregateId: row.id,
        correlationId,
        payload: {
          assignmentId: row.id,
          targetType: row.target_type,
          targetId: row.target_id,
          facilityId: row.facility_id,
          role: row.role,
          slot: row.slot,
          startsAt: start.toISOString(),
          cause,
          exceptionId: raised.id,
        },
      });
    }
    return {
      exceptionId: raised.id,
      role: row.role,
      slot: row.slot,
      startsAt: start.toISOString(),
    };
  }

  /** Resolves an open uncovered-slot exception once an accepted assignment covers the slot again. */
  async resolveIfCovered(
    trx: Trx,
    row: AssignmentRow,
    correlationId: string | null,
  ): Promise<string | null> {
    await this.lockSlot(trx, row);
    const open = await trx
      .selectFrom('operational_exceptions')
      .select('id')
      .where('organization_id', '=', row.organization_id)
      .where(
        'dedupe_key',
        '=',
        uncoveredDedupeKey(row.target_type, row.target_id, row.role, row.slot),
      )
      .where('status', 'in', ['open', 'acknowledged'])
      .executeTakeFirst();
    if (!open) return null;
    // An operator may have settled the card meanwhile; that never fails the acceptance.
    const settled = await settleIfStillOpen(
      this.exceptions,
      trx,
      row.organization_id,
      open.id,
      'resolved',
      {
        reason: `Slot covered by accepted assignment ${row.id}.`,
        resolution: { coveredByAssignmentId: row.id, personId: row.person_id },
        correlationId,
      },
    );
    return settled ? open.id : null;
  }

  /** Whether the target has an open (or acknowledged) uncovered-slot exception. */
  async hasOpenUncovered(
    trx: Trx,
    organizationId: string,
    targetType: AssignmentTargetType,
    targetId: string,
  ): Promise<boolean> {
    const row = await this.openUncovered(
      trx,
      organizationId,
      targetType,
      targetId,
    ).executeTakeFirst();
    return row !== undefined;
  }

  /**
   * Closes the target's open uncovered-slot exceptions when the activity itself is canceled,
   * postponed or unscheduled (SPK-UX-006: the queue reflects reality; SPK-AT-012). They stay as
   * history. Idempotent under replay: only open or acknowledged exceptions match, and one an
   * operator settles meanwhile is skipped ({@link settleIfStillOpen}). Returns the closed ids.
   */
  async closeUncovered(
    trx: Trx,
    organizationId: string,
    targetType: AssignmentTargetType,
    targetId: string,
    reason: string,
    correlationId: string | null,
  ): Promise<string[]> {
    const open = await this.openUncovered(trx, organizationId, targetType, targetId).execute();
    const closed: string[] = [];
    for (const exception of open) {
      const settled = await settleIfStillOpen(
        this.exceptions,
        trx,
        organizationId,
        exception.id,
        'closed',
        { reason, correlationId },
      );
      if (settled) closed.push(exception.id);
    }
    return closed;
  }

  /**
   * WRK-02: a retired requirement needs no covering, so the open (or acknowledged) uncovered-slot
   * exceptions of its role on the target are resolved, naming the retirement. They stay as
   * history; idempotent (only open or acknowledged exceptions match, and one an operator settles
   * meanwhile is skipped, {@link settleIfStillOpen}).
   */
  async resolveUncoveredOfRetired(
    trx: Trx,
    organizationId: string,
    targetType: AssignmentTargetType,
    targetId: string,
    roles: readonly string[],
    reason: string,
    resolution: Record<string, unknown>,
    correlationId: string | null,
  ): Promise<string[]> {
    if (roles.length === 0) return [];
    const open = await trx
      .selectFrom('operational_exceptions')
      .select(['id', 'dedupe_key'])
      .where('organization_id', '=', organizationId)
      .where('category', '=', UNCOVERED_ASSIGNMENT)
      .where('affected_type', '=', targetType)
      .where('affected_id', '=', targetId)
      .where('status', 'in', ['open', 'acknowledged'])
      .orderBy('id')
      .execute();
    const prefixes = roles.map(
      (role) => `${UNCOVERED_ASSIGNMENT}:${targetType}:${targetId}:${role}:`,
    );
    const resolved: string[] = [];
    for (const exception of open) {
      const key = exception.dedupe_key;
      if (!key || !prefixes.some((prefix) => key.startsWith(prefix))) continue;
      const settled = await settleIfStillOpen(
        this.exceptions,
        trx,
        organizationId,
        exception.id,
        'resolved',
        { reason, resolution, correlationId },
      );
      if (settled) resolved.push(exception.id);
    }
    return resolved;
  }

  /**
   * R4-OPS-MODULES-08 (SPK-UX-006, SPK-STAFF-003, SPK-AT-012): after an edit of the requirement
   * (`requirement` is the row as the edit wrote it), a slot it no longer requires needs no
   * covering, so that slot's open (or acknowledged) uncovered-slot exception is resolved: every
   * slot above the required count, or every slot once acceptance is no longer demanded (the facts
   * under which {@link escalateIfUncovered} would not raise it). Exceptions of slots still required
   * stay open. The caller holds the requirement row `FOR UPDATE`, which every escalation and
   * acceptance waits for (they take its share lock first), and each slot's lock is taken as an
   * escalation or a resolution takes it. They stay as history; idempotent under replay (only open
   * or acknowledged exceptions match). An operator settling the card on Today takes neither lock,
   * so the exception is re-read under its own row lock after the slot's and skipped when it is
   * settled by then: a card closed or resolved meanwhile never fails the edit (R4-OPS-MODULES-08
   * rework, {@link settleIfStillOpen}). Returns the resolved exception ids.
   */
  async resolveUncoveredNoLongerRequired(
    trx: Trx,
    requirement: RequirementRow,
    reason: string,
    resolution: Record<string, unknown>,
    correlationId: string | null,
  ): Promise<string[]> {
    const { organization_id: organizationId, target_type, target_id, role } = requirement;
    const prefix = `${UNCOVERED_ASSIGNMENT}:${target_type}:${target_id}:${role}:`;
    const open = await this.openUncovered(trx, organizationId, target_type, target_id)
      .select('dedupe_key')
      .execute();
    const resolved: string[] = [];
    for (const exception of open) {
      const key = exception.dedupe_key;
      if (!key?.startsWith(prefix)) continue;
      const rest = key.slice(prefix.length);
      if (!/^[1-9]\d*$/.test(rest)) continue;
      const slot = Number(rest);
      if (requirement.must_be_accepted && slot <= requirement.required_count) continue;
      await this.lockSlotOf(trx, organizationId, target_type, target_id, role, slot);
      const settled = await settleIfStillOpen(
        this.exceptions,
        trx,
        organizationId,
        exception.id,
        'resolved',
        {
          reason: `Slot ${slot} is no longer required: ${reason}`,
          resolution: { ...resolution, slot },
          correlationId,
        },
      );
      if (settled) resolved.push(exception.id);
    }
    return resolved;
  }

  private openUncovered(
    trx: Trx,
    organizationId: string,
    targetType: AssignmentTargetType,
    targetId: string,
  ) {
    return trx
      .selectFrom('operational_exceptions')
      .select('id')
      .where('organization_id', '=', organizationId)
      .where('category', '=', UNCOVERED_ASSIGNMENT)
      .where('affected_type', '=', targetType)
      .where('affected_id', '=', targetId)
      .where('status', 'in', ['open', 'acknowledged'])
      .orderBy('id');
  }

  /** Transaction-scoped lock of one required slot (escalation and resolution are serialized). */
  private async lockSlot(trx: Trx, row: AssignmentRow): Promise<void> {
    await this.lockSlotOf(
      trx,
      row.organization_id,
      row.target_type,
      row.target_id,
      row.role,
      row.slot,
    );
  }

  private async lockSlotOf(
    trx: Trx,
    organizationId: string,
    targetType: AssignmentTargetType,
    targetId: string,
    role: string,
    slot: number,
  ): Promise<void> {
    const key = `workforce.slot:${uncoveredDedupeKey(targetType, targetId, role, slot)}:${organizationId}`;
    await sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`.execute(trx);
  }
}
