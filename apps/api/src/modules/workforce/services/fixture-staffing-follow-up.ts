import { Inject, Injectable } from '@nestjs/common';
import {
  newId,
  systemPrincipal,
  type DomainEvent,
  type EventPayload,
  type Principal,
} from '@sportspark/contracts';
import { json } from '@sportspark/db';
import {
  AuditWriter,
  CLOCK,
  Outbox,
  snapshotActor,
  type Clock,
  type HandlerContext,
  type Trx,
} from '../../../kernel';
import type { CompetitionEvents } from '../../competition';
import { WorkforceActions } from '../workforce.actions';
import { WorkforceEvents } from '../workforce.events';
import type { RequirementRow } from '../workforce.shared';
import { CoverageService } from './coverage.service';
import { TargetResolver } from './target-resolver';

/** Who declares the officials of a generated game; a requirement it made is retired by it too. */
export const FIXTURE_OFFICIALS_CALLER = 'workforce.fixture_officials';

/** The role a generated game asks for. Staff add other roles (an assistant, a scorer) by hand. */
export const GAME_OFFICIAL_ROLE = 'referee';

/**
 * The officials a league game needs (SPK-STAFF-002, SPK-FIX-001, SPK-READY-001). The schedule plan
 * of a division says how many officials each game takes, one added by hand or a replay included;
 * this follow-up of `competition.fixture_changed` turns that number into the game's assignment
 * requirement, so a game nobody referees blocks readiness and stands in the uncovered-shifts list.
 * A plan that says 0 declares a requirement of none, which nothing has to cover.
 *
 *  - A scheduled game whose plan names a number gets one must-be-accepted `referee` requirement.
 *    One that exists already is never touched: staff may have changed it, and a replay adds none.
 *  - A canceled game has the requirement this follow-up made retired (when, why, by whom); one
 *    that staff declared stays as they left it. The live assignments are withdrawn by
 *    `workforce.follow_fixture`.
 *  - A postponed game keeps its requirement: the new date needs the same officials.
 *
 * The game is read in the handler's transaction after the requirement key is locked, so two
 * deliveries running at the same time (scheduled, then canceled) always end on the latest state.
 */
@Injectable()
export class FixtureStaffingFollowUp {
  constructor(
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly audit: AuditWriter,
    private readonly outbox: Outbox,
    private readonly targets: TargetResolver,
    private readonly coverage: CoverageService,
  ) {}

  async onFixtureChanged(
    event: DomainEvent<EventPayload<typeof CompetitionEvents.fixtureChanged>>,
    { trx }: HandlerContext,
  ): Promise<void> {
    const { organizationId, correlationId } = event;
    const { fixtureId } = event.payload;
    await this.coverage.lockRequirementKey(
      trx,
      organizationId,
      'fixture',
      fixtureId,
      GAME_OFFICIAL_ROLE,
    );
    const fixture = await this.targets.currentFixture(trx, organizationId, fixtureId);
    if (!fixture) return;
    const actor = systemPrincipal(organizationId, FIXTURE_OFFICIALS_CALLER);
    if (fixture.status === 'canceled') {
      await this.retire(trx, actor, organizationId, fixtureId, correlationId);
      return;
    }
    if (fixture.status !== 'scheduled' || !fixture.schedulingEventId || !fixture.scheduledEnd) {
      return;
    }
    // A game entered after it was played needs nobody found for it.
    if (new Date(fixture.scheduledEnd) <= this.clock.now()) return;
    const count = await this.targets.officialsRequired(trx, organizationId, fixtureId);
    if (count === null) return;
    const venue = await this.targets.currentEvent(organizationId, fixture.schedulingEventId);
    if (!venue) return;
    await this.declare(trx, actor, {
      organizationId,
      fixtureId,
      facilityId: venue.facilityId,
      count,
      correlationId,
    });
  }

  private async declare(
    trx: Trx,
    actor: Principal,
    input: {
      organizationId: string;
      fixtureId: string;
      facilityId: string;
      count: number;
      correlationId: string | null;
    },
  ): Promise<void> {
    const row = await trx
      .insertInto('assignment_requirements')
      .values({
        id: newId(),
        organization_id: input.organizationId,
        facility_id: input.facilityId,
        target_type: 'fixture',
        target_id: input.fixtureId,
        fixture_id: input.fixtureId,
        scheduling_event_id: null,
        offering_session_id: null,
        offering_id: null,
        kind: 'official',
        role: GAME_OFFICIAL_ROLE,
        required_count: input.count,
        must_be_accepted: true,
        required_qualifications: [],
        created_by: json(snapshotActor(actor)),
      })
      .onConflict((oc) =>
        oc.columns(['organization_id', 'target_type', 'target_id', 'role']).doNothing(),
      )
      .returningAll()
      .executeTakeFirst();
    if (!row) return;
    await this.audit.record(trx, {
      organizationId: input.organizationId,
      actor,
      action: WorkforceActions.manageRequirements.id,
      targetType: 'assignment_requirement',
      targetId: row.id,
      afterRevision: 1,
      correlationId: input.correlationId,
      details: {
        operation: 'declare_fixture_officials',
        targetType: 'fixture',
        targetId: input.fixtureId,
        kind: 'official',
        role: GAME_OFFICIAL_ROLE,
        requiredCount: input.count,
        mustBeAccepted: true,
      },
    });
    await this.notify(trx, row, input.correlationId);
  }

  private async retire(
    trx: Trx,
    actor: Principal,
    organizationId: string,
    fixtureId: string,
    correlationId: string | null,
  ): Promise<void> {
    const current = await trx
      .selectFrom('assignment_requirements')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('target_type', '=', 'fixture')
      .where('target_id', '=', fixtureId)
      .where('role', '=', GAME_OFFICIAL_ROLE)
      .where('retired_at', 'is', null)
      .forUpdate()
      .executeTakeFirst();
    if (!current) return;
    const madeBy = current.created_by as { kind?: string; actorLabel?: string | null };
    if (madeBy.kind !== 'system' || madeBy.actorLabel !== FIXTURE_OFFICIALS_CALLER) return;
    const reason = 'The game was called off.';
    const row = await trx
      .updateTable('assignment_requirements')
      .set({
        retired_at: this.clock.now(),
        retired_reason: reason,
        retired_by: json(snapshotActor(actor)),
        revision: current.revision + 1,
      })
      .where('organization_id', '=', organizationId)
      .where('id', '=', current.id)
      .where('revision', '=', current.revision)
      .returningAll()
      .executeTakeFirstOrThrow();
    await this.audit.record(trx, {
      organizationId,
      actor,
      action: 'workforce.requirement_retired',
      targetType: 'assignment_requirement',
      targetId: current.id,
      beforeRevision: current.revision,
      afterRevision: row.revision,
      reason,
      correlationId,
      details: { targetType: 'fixture', targetId: fixtureId, role: GAME_OFFICIAL_ROLE },
    });
    await this.notify(trx, row, correlationId);
  }

  private async notify(trx: Trx, row: RequirementRow, correlationId: string | null): Promise<void> {
    await this.outbox.enqueue(trx, WorkforceEvents.requirementChanged, {
      organizationId: row.organization_id,
      aggregateType: 'assignment_requirement',
      aggregateId: row.id,
      correlationId,
      payload: {
        requirementId: row.id,
        targetType: row.target_type,
        targetId: row.target_id,
        role: row.role,
        requiredCount: row.required_count,
        mustBeAccepted: row.must_be_accepted,
        retiredAt: row.retired_at ? new Date(row.retired_at).toISOString() : null,
      },
    });
  }
}
