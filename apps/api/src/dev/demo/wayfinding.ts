import { WayfindingService } from '../../modules/facilities';
import { ResourcesService } from '../../modules/scheduling';
import { optional, service, type DemoContext } from './context';
import type { DemoStaff } from './people';

/**
 * How a family reaches a space (parent-app redesign M 1b "North Complex · Gate B" and Directions,
 * M 1h "a 4 min walk", M 3d "Gate A"; ADR-007 synthetic data), recorded by the facilities operator
 * through the facilities module's own service:
 *
 * - two gates with map pins: "Gate A" by the indoor courts and "Gate B" by the fields;
 * - the gate each space of the family's week is reached through: the fields through Gate B (the
 *   family's game is on Field 2), the courts through Gate A (the futsal clinic is on Court 2);
 * - walking minutes between the spaces the family moves between on one day, so the Calendar's
 *   back-to-back sentence ends with a walk time, and from each gate to its nearest space.
 *
 * Runs after every stage that makes spaces. Idempotent: a gate is found by name, and a link or a
 * walk time that is already recorded is left as it is. The pins and minutes are invented.
 */
const GATES = [
  { name: 'Gate A', latitude: 36.115102, longitude: -115.170214 },
  { name: 'Gate B', latitude: 36.114647, longitude: -115.172813 },
] as const;

/** The gate each space is reached through (by the space's name). */
const SPACE_GATES: ReadonlyArray<readonly [space: string, gate: string]> = [
  ['Field 1', 'Gate B'],
  ['Field 1 north half', 'Gate B'],
  ['Field 1 south half', 'Gate B'],
  ['Field 2', 'Gate B'],
  ['Field 3', 'Gate B'],
  ['Field 5', 'Gate B'],
  ['Court', 'Gate A'],
  ['Court 2', 'Gate A'],
];

/** Walking minutes between two spaces (either order). */
const WALKS: ReadonlyArray<readonly [from: string, to: string, minutes: number]> = [
  ['Field 1 north half', 'Court', 4],
  ['Field 2', 'Court', 5],
  ['Field 2', 'Court 2', 4],
  ['Field 2', 'Field 1 north half', 3],
  ['Field 2', 'Field 3', 2],
];

/** Walking minutes from a gate to a space. */
const GATE_WALKS: ReadonlyArray<readonly [gate: string, space: string, minutes: number]> = [
  ['Gate B', 'Field 2', 2],
  ['Gate A', 'Court 2', 1],
];

export async function seedWayfinding(ctx: DemoContext, staff: DemoStaff): Promise<void> {
  const operator = staff.manager.principal;
  const wayfinding = service(ctx, WayfindingService);
  const facilityId = ctx.facilityId;
  await optional(ctx, 'the gates and walk times', async () => {
    const spaces = new Map(
      (await service(ctx, ResourcesService).listResources(operator, facilityId)).map((r) => [
        r.name,
        r.id,
      ]),
    );
    let read = await wayfinding.read(operator, facilityId);
    for (const gate of GATES) {
      if (read.gates.some((g) => g.name === gate.name)) continue;
      await wayfinding.createGate(operator, { facilityId, ...gate, policyReferences: [] });
    }
    read = await wayfinding.read(operator, facilityId);
    const gateId = (name: string) => read.gates.find((g) => g.name === name)?.id;

    for (const [space, gate] of SPACE_GATES) {
      const resourceId = spaces.get(space);
      const id = gateId(gate);
      const recorded = read.spaces.find((s) => s.resourceId === resourceId);
      // A space another stage did not make this run, or a gate already recorded: left as it is.
      if (!resourceId || !id || !recorded || recorded.gateId) continue;
      await wayfinding.setSpaceGate(operator, {
        facilityId,
        resourceId,
        gateId: id,
        policyReferences: [],
      });
    }
    const walked = (from: string | undefined, to: string | undefined, gate: boolean) =>
      read.walkTimes.some((w) =>
        gate
          ? w.fromGateId === from && w.toResourceId === to
          : (w.fromResourceId === from && w.toResourceId === to) ||
            (w.fromResourceId === to && w.toResourceId === from),
      );
    for (const [from, to, minutes] of WALKS) {
      const fromResourceId = spaces.get(from);
      const toResourceId = spaces.get(to);
      if (!fromResourceId || !toResourceId || walked(fromResourceId, toResourceId, false)) continue;
      await wayfinding.setWalkTime(operator, {
        facilityId,
        fromResourceId,
        toResourceId,
        minutes,
        policyReferences: [],
      });
    }
    for (const [gate, space, minutes] of GATE_WALKS) {
      const fromGateId = gateId(gate);
      const toResourceId = spaces.get(space);
      if (!fromGateId || !toResourceId || walked(fromGateId, toResourceId, true)) continue;
      await wayfinding.setWalkTime(operator, {
        facilityId,
        fromGateId,
        toResourceId,
        minutes,
        policyReferences: [],
      });
    }
  });
}
