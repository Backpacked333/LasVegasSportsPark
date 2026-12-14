import { Inject, Injectable } from '@nestjs/common';
import {
  errors,
  newId,
  systemPrincipal,
  type CreateFacilityGateInput,
  type FacilityGate,
  type FacilityWayfinding,
  type GateRemoved,
  type Principal,
  type RemoveFacilityGateInput,
  type SetSpaceGateInput,
  type SetWalkTimeInput,
  type SpaceGateOutcome,
  type UpdateFacilityGateInput,
  type WalkTime,
  type WalkTimeOutcome,
} from '@sportspark/contracts';
import {
  isUniqueViolation,
  json,
  type Db,
  type FacilityGatesTable,
  type WalkTimesTable,
} from '@sportspark/db';
import type { Selectable } from 'kysely';
import {
  assertExpectedRevision,
  AuditWriter,
  AuthorizationService,
  executorFor,
  Outbox,
  snapshotActor,
  UnitOfWork,
  type Trx,
} from '../../../kernel';
import { DATABASE } from '../../../kernel/tokens';
import { ResourcesService } from '../../scheduling';
import { FacilitiesActions } from '../facilities.actions';
import { WayfindingChanged } from '../facilities.events';
import { FacilitiesReader, organizationOf, type DbHandle } from './facilities-reader';

type GateRow = Selectable<FacilityGatesTable>;
type WalkRow = Selectable<WalkTimesTable>;

const toGate = (row: GateRow): FacilityGate => ({
  id: row.id,
  facilityId: row.facility_id,
  name: row.name,
  latitude: Number(row.latitude),
  longitude: Number(row.longitude),
  revision: row.revision,
});
const toWalk = (row: WalkRow): WalkTime => ({
  id: row.id,
  facilityId: row.facility_id,
  fromGateId: row.from_gate_id,
  fromResourceId: row.from_resource_id,
  toResourceId: row.to_resource_id,
  minutes: row.minutes,
  revision: row.revision,
});

/**
 * How a visitor reaches a space (migration 0976; SPK-UX-004, SPK-SCHED-008; parent-app redesign
 * M 1b, M 1h): gates with a map pin, the gate a space is reached through, and walking minutes.
 * Recorded facts only: nothing is estimated, and what is not recorded is absent from the read.
 *
 * - The read is open to every signed-in person of the organization (place facts, no personal
 *   data). Space names come from scheduling's own read (§4.2), asked as the system because a
 *   customer holds no inventory authority; a reader who may not maintain wayfinding is shown only
 *   the spaces a gate or a walk time is recorded for, never the whole inventory.
 * - The commands need `facilities.manage_wayfinding` on the facility, a revision once a record
 *   exists (§4.9), and are audited; each announces `facilities.wayfinding_changed`.
 * - The database guarantees one gate per name and facility, one gate per space, one walk time per
 *   pair, and that a gate, a space and a walk time are of one facility.
 */
@Injectable()
export class WayfindingService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    private readonly uow: UnitOfWork,
    private readonly authorization: AuthorizationService,
    private readonly audit: AuditWriter,
    private readonly outbox: Outbox,
    private readonly reader: FacilitiesReader,
    private readonly resources: ResourcesService,
  ) {}

  /** `GET /v1/facilities/{id}/wayfinding`. */
  async read(principal: Principal, facilityId: string): Promise<FacilityWayfinding> {
    const organizationId = organizationOf(principal);
    const db = executorFor(this.db);
    const facility = await this.reader.loadFacility(db, organizationId, facilityId);
    const [gates, links, walks, spaces, manage] = await Promise.all([
      db
        .selectFrom('facility_gates')
        .selectAll()
        .where('organization_id', '=', organizationId)
        .where('facility_id', '=', facility.id)
        .orderBy('name')
        .execute(),
      db
        .selectFrom('space_gates')
        .select(['resource_id', 'gate_id', 'revision'])
        .where('organization_id', '=', organizationId)
        .where('facility_id', '=', facility.id)
        .execute(),
      db
        .selectFrom('walk_times')
        .selectAll()
        .where('organization_id', '=', organizationId)
        .where('facility_id', '=', facility.id)
        .orderBy('created_at')
        .orderBy('id')
        .execute(),
      this.spacesOf(organizationId, facility.id),
      this.authorization.decide(principal, FacilitiesActions.manageWayfinding, {
        type: 'facility',
        id: facility.id,
        organizationId,
        facilityId: facility.id,
      }),
    ]);
    const linkOf = new Map(links.map((link) => [link.resource_id, link]));
    // The whole inventory of spaces is scheduling's to show (its own authority). A reader who may
    // not maintain wayfinding sees only the spaces something is recorded for.
    const recorded = new Set<string>(links.map((link) => link.resource_id));
    for (const walk of walks) {
      recorded.add(walk.to_resource_id);
      if (walk.from_resource_id) recorded.add(walk.from_resource_id);
    }
    const shown = manage.allowed ? spaces : spaces.filter((space) => recorded.has(space.id));
    return {
      facilityId: facility.id,
      gates: gates.map(toGate),
      spaces: shown.map((space) => ({
        resourceId: space.id,
        name: space.name,
        gateId: linkOf.get(space.id)?.gate_id ?? null,
        gateRevision: linkOf.get(space.id)?.revision ?? null,
      })),
      walkTimes: walks.map(toWalk),
      availableActions: manage.allowed ? ['manage'] : [],
    };
  }

  /** `POST /v1/facility-gates`. */
  async createGate(
    principal: Principal,
    input: CreateFacilityGateInput,
    correlationId?: string,
  ): Promise<FacilityGate> {
    const organizationId = organizationOf(principal);
    return this.uow.run(async ({ trx }) => {
      const facility = await this.reader.loadFacility(trx, organizationId, input.facilityId);
      await this.requireManage(principal, organizationId, facility.id);
      const actor = json(snapshotActor(principal));
      const id = newId();
      try {
        await trx
          .insertInto('facility_gates')
          .values({
            id,
            organization_id: organizationId,
            facility_id: facility.id,
            name: input.name,
            latitude: input.latitude,
            longitude: input.longitude,
            created_by: actor,
            updated_by: actor,
          })
          .execute();
      } catch (error) {
        if (isUniqueViolation(error)) throw gateNameTaken(input.name);
        throw error;
      }
      const row = await this.loadGate(trx, organizationId, id);
      await this.record(trx, principal, organizationId, facility.id, {
        subject: 'gate',
        subjectId: id,
        change: 'recorded',
        afterRevision: row.revision,
        reason: input.reason,
        correlationId,
        details: {
          name: row.name,
          latitude: Number(row.latitude),
          longitude: Number(row.longitude),
        },
      });
      return toGate(row);
    });
  }

  /** `PATCH /v1/facility-gates/{id}`. */
  async updateGate(
    principal: Principal,
    gateId: string,
    input: UpdateFacilityGateInput,
    correlationId?: string,
  ): Promise<FacilityGate> {
    const organizationId = organizationOf(principal);
    return this.uow.run(async ({ trx }) => {
      const current = await this.loadGate(trx, organizationId, gateId, true);
      await this.requireManage(principal, organizationId, current.facility_id);
      assertExpectedRevision(input.expectedRevision, current.revision);
      try {
        await trx
          .updateTable('facility_gates')
          .set({
            name: input.name ?? current.name,
            latitude: input.latitude ?? current.latitude,
            longitude: input.longitude ?? current.longitude,
            updated_by: json(snapshotActor(principal)),
            revision: current.revision + 1,
          })
          .where('organization_id', '=', organizationId)
          .where('id', '=', current.id)
          .where('revision', '=', current.revision)
          .execute();
      } catch (error) {
        if (isUniqueViolation(error)) throw gateNameTaken(input.name ?? current.name);
        throw error;
      }
      const row = await this.loadGate(trx, organizationId, gateId);
      await this.record(trx, principal, organizationId, row.facility_id, {
        subject: 'gate',
        subjectId: row.id,
        change: 'changed',
        beforeRevision: current.revision,
        afterRevision: row.revision,
        reason: input.reason,
        correlationId,
        details: {
          name: row.name,
          previousName: current.name,
          latitude: Number(row.latitude),
          longitude: Number(row.longitude),
        },
      });
      return toGate(row);
    });
  }

  /** `POST /v1/facility-gates/{id}/remove`: the gate and what was recorded through it. */
  async removeGate(
    principal: Principal,
    gateId: string,
    input: RemoveFacilityGateInput,
    correlationId?: string,
  ): Promise<GateRemoved> {
    const organizationId = organizationOf(principal);
    return this.uow.run(async ({ trx }) => {
      const current = await this.loadGate(trx, organizationId, gateId, true);
      await this.requireManage(principal, organizationId, current.facility_id);
      assertExpectedRevision(input.expectedRevision, current.revision);
      const links = await trx
        .deleteFrom('space_gates')
        .where('organization_id', '=', organizationId)
        .where('gate_id', '=', current.id)
        .returning('id')
        .execute();
      const walks = await trx
        .deleteFrom('walk_times')
        .where('organization_id', '=', organizationId)
        .where('from_gate_id', '=', current.id)
        .returning('id')
        .execute();
      await trx
        .deleteFrom('facility_gates')
        .where('organization_id', '=', organizationId)
        .where('id', '=', current.id)
        .execute();
      await this.record(trx, principal, organizationId, current.facility_id, {
        subject: 'gate',
        subjectId: current.id,
        change: 'removed',
        beforeRevision: current.revision,
        reason: input.reason,
        correlationId,
        details: {
          name: current.name,
          removedSpaceLinks: links.length,
          removedWalkTimes: walks.length,
        },
      });
      return {
        gateId: current.id,
        removedSpaceLinks: links.length,
        removedWalkTimes: walks.length,
      };
    });
  }

  /** `POST /v1/space-gates`: record, change or clear the gate a space is reached through. */
  async setSpaceGate(
    principal: Principal,
    input: SetSpaceGateInput,
    correlationId?: string,
  ): Promise<SpaceGateOutcome> {
    const organizationId = organizationOf(principal);
    return this.uow.run(async ({ trx }) => {
      const facility = await this.reader.loadFacility(trx, organizationId, input.facilityId);
      await this.requireManage(principal, organizationId, facility.id);
      const space = await this.requireSpace(organizationId, facility.id, input.resourceId);
      if (input.gateId) {
        const gate = await this.loadGate(trx, organizationId, input.gateId);
        if (gate.facility_id !== facility.id) throw errors.notFound('facility gate', input.gateId);
      }
      const current = await trx
        .selectFrom('space_gates')
        .selectAll()
        .where('organization_id', '=', organizationId)
        .where('resource_id', '=', space.id)
        .forUpdate()
        .executeTakeFirst();
      const actor = json(snapshotActor(principal));
      let gateId: string | null;
      let gateRevision: number | null;
      const subjectId = current?.id ?? newId();
      let change: 'recorded' | 'changed' | 'removed';
      if (current) {
        requireRevision(input.expectedRevision, current.revision, 'space gate');
        if (input.gateId) {
          await trx
            .updateTable('space_gates')
            .set({ gate_id: input.gateId, updated_by: actor, revision: current.revision + 1 })
            .where('organization_id', '=', organizationId)
            .where('id', '=', current.id)
            .where('revision', '=', current.revision)
            .execute();
          gateId = input.gateId;
          gateRevision = current.revision + 1;
          change = 'changed';
        } else {
          await trx
            .deleteFrom('space_gates')
            .where('organization_id', '=', organizationId)
            .where('id', '=', current.id)
            .execute();
          gateId = null;
          gateRevision = null;
          change = 'removed';
        }
      } else {
        if (input.expectedRevision !== undefined) {
          throw errors.staleRevision(input.expectedRevision, 0);
        }
        if (!input.gateId) {
          return {
            space: { resourceId: space.id, name: space.name, gateId: null, gateRevision: null },
          };
        }
        try {
          await trx
            .insertInto('space_gates')
            .values({
              id: subjectId,
              organization_id: organizationId,
              facility_id: facility.id,
              resource_id: space.id,
              gate_id: input.gateId,
              updated_by: actor,
            })
            .execute();
        } catch (error) {
          // A concurrent first record for the space committed meanwhile: read it and retry.
          if (isUniqueViolation(error)) throw errors.staleRevision(0, 1);
          throw error;
        }
        gateId = input.gateId;
        gateRevision = 1;
        change = 'recorded';
      }
      await this.record(trx, principal, organizationId, facility.id, {
        subject: 'space_gate',
        subjectId,
        change,
        beforeRevision: current?.revision ?? null,
        afterRevision: gateRevision,
        reason: input.reason,
        correlationId,
        details: { resourceId: space.id, gateId, previousGateId: current?.gate_id ?? null },
      });
      return { space: { resourceId: space.id, name: space.name, gateId, gateRevision } };
    });
  }

  /** `POST /v1/walk-times`: record, change or remove walking minutes. */
  async setWalkTime(
    principal: Principal,
    input: SetWalkTimeInput,
    correlationId?: string,
  ): Promise<WalkTimeOutcome> {
    const organizationId = organizationOf(principal);
    return this.uow.run(async ({ trx }) => {
      const facility = await this.reader.loadFacility(trx, organizationId, input.facilityId);
      await this.requireManage(principal, organizationId, facility.id);
      await this.requireSpace(organizationId, facility.id, input.toResourceId);
      let fromGateId: string | null = null;
      let fromResourceId: string | null = null;
      let toResourceId = input.toResourceId;
      if (input.fromGateId) {
        const gate = await this.loadGate(trx, organizationId, input.fromGateId);
        if (gate.facility_id !== facility.id) {
          throw errors.notFound('facility gate', input.fromGateId);
        }
        fromGateId = gate.id;
      } else if (input.fromResourceId) {
        await this.requireSpace(organizationId, facility.id, input.fromResourceId);
        // A pair of spaces is stored once, in id order: the walk is the same both ways.
        [fromResourceId, toResourceId] = [input.fromResourceId, input.toResourceId].sort() as [
          string,
          string,
        ];
      }
      let query = trx
        .selectFrom('walk_times')
        .selectAll()
        .where('organization_id', '=', organizationId)
        .where('to_resource_id', '=', toResourceId);
      query = fromGateId
        ? query.where('from_gate_id', '=', fromGateId)
        : query.where('from_resource_id', '=', fromResourceId);
      const current = await query.forUpdate().executeTakeFirst();
      const actor = json(snapshotActor(principal));
      let row: WalkRow | null;
      let change: 'recorded' | 'changed' | 'removed';
      if (current) {
        requireRevision(input.expectedRevision, current.revision, 'walk time');
        if (input.minutes === null) {
          await trx
            .deleteFrom('walk_times')
            .where('organization_id', '=', organizationId)
            .where('id', '=', current.id)
            .execute();
          row = null;
          change = 'removed';
        } else {
          await trx
            .updateTable('walk_times')
            .set({ minutes: input.minutes, updated_by: actor, revision: current.revision + 1 })
            .where('organization_id', '=', organizationId)
            .where('id', '=', current.id)
            .where('revision', '=', current.revision)
            .execute();
          row = await this.loadWalk(trx, organizationId, current.id);
          change = 'changed';
        }
      } else {
        if (input.expectedRevision !== undefined) {
          throw errors.staleRevision(input.expectedRevision, 0);
        }
        if (input.minutes === null) return { walkTime: null };
        const id = newId();
        try {
          await trx
            .insertInto('walk_times')
            .values({
              id,
              organization_id: organizationId,
              facility_id: facility.id,
              from_gate_id: fromGateId,
              from_resource_id: fromResourceId,
              to_resource_id: toResourceId,
              minutes: input.minutes,
              updated_by: actor,
            })
            .execute();
        } catch (error) {
          if (isUniqueViolation(error)) throw errors.staleRevision(0, 1);
          throw error;
        }
        row = await this.loadWalk(trx, organizationId, id);
        change = 'recorded';
      }
      await this.record(trx, principal, organizationId, facility.id, {
        subject: 'walk_time',
        subjectId: current?.id ?? (row as WalkRow).id,
        change,
        beforeRevision: current?.revision ?? null,
        afterRevision: row?.revision ?? null,
        reason: input.reason,
        correlationId,
        details: {
          fromGateId,
          fromResourceId,
          toResourceId,
          minutes: row?.minutes ?? null,
          previousMinutes: current?.minutes ?? null,
        },
      });
      return { walkTime: row ? toWalk(row) : null };
    });
  }

  // -------------------------------------------------------------------------------------------
  private async requireManage(principal: Principal, organizationId: string, facilityId: string) {
    await this.authorization.require(principal, FacilitiesActions.manageWayfinding, {
      type: 'facility',
      id: facilityId,
      organizationId,
      facilityId,
    });
  }

  /** The facility's spaces in service, from scheduling's own read (asked as the system, §4.2). */
  private async spacesOf(organizationId: string, facilityId: string) {
    const system = systemPrincipal(organizationId, 'facilities.wayfinding');
    return (await this.resources.listResources(system, facilityId)).filter(
      (resource) => resource.status === 'active',
    );
  }

  private async requireSpace(organizationId: string, facilityId: string, resourceId: string) {
    const space = (await this.spacesOf(organizationId, facilityId)).find(
      (resource) => resource.id === resourceId,
    );
    if (!space) throw errors.notFound('resource', resourceId);
    return space;
  }

  private async loadGate(
    db: DbHandle,
    organizationId: string,
    gateId: string,
    forUpdate = false,
  ): Promise<GateRow> {
    let query = db
      .selectFrom('facility_gates')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('id', '=', gateId);
    if (forUpdate) query = query.forUpdate();
    const row = await query.executeTakeFirst();
    if (!row) throw errors.notFound('facility gate', gateId);
    return row;
  }

  private async loadWalk(db: DbHandle, organizationId: string, id: string): Promise<WalkRow> {
    return db
      .selectFrom('walk_times')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
  }

  private async record(
    trx: Trx,
    principal: Principal,
    organizationId: string,
    facilityId: string,
    fact: {
      subject: 'gate' | 'space_gate' | 'walk_time';
      subjectId: string;
      change: 'recorded' | 'changed' | 'removed';
      beforeRevision?: number | null;
      afterRevision?: number | null;
      reason?: string;
      correlationId?: string;
      details: Record<string, unknown>;
    },
  ): Promise<void> {
    await this.audit.record(trx, {
      organizationId,
      actor: principal,
      action: FacilitiesActions.manageWayfinding.id,
      targetType: fact.subject === 'gate' ? 'facility_gate' : fact.subject,
      targetId: fact.subjectId,
      beforeRevision: fact.beforeRevision ?? null,
      afterRevision: fact.afterRevision ?? null,
      reason: fact.reason ?? null,
      correlationId: fact.correlationId ?? null,
      details: { facilityId, change: fact.change, ...fact.details },
    });
    await this.outbox.enqueue(trx, WayfindingChanged, {
      organizationId,
      aggregateType: 'facility',
      aggregateId: facilityId,
      payload: {
        facilityId,
        subject: fact.subject,
        subjectId: fact.subjectId,
        change: fact.change,
      },
      correlationId: fact.correlationId ?? null,
    });
  }
}

/** §4.9: a record that exists is changed only from the revision the caller saw. */
function requireRevision(expected: number | undefined, current: number, what: string): void {
  if (expected === undefined) {
    throw errors.validation(`expectedRevision is required once the ${what} is recorded.`, {
      code: 'expected_revision_required',
      revision: current,
    });
  }
  assertExpectedRevision(expected, current);
}

function gateNameTaken(name: string) {
  return errors.validation('This facility already has a gate with that name.', {
    code: 'gate_name_taken',
    name,
  });
}
