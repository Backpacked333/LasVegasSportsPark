import { newId } from '@sportspark/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, customerPrincipal, staffPrincipal, type TestApp } from '../../../testing';
import { SchedulingModule } from '../scheduling.module';
import { ClosuresService } from '../services/closures.service';
import { EventsService } from '../services/events.service';
import { SpaceOccupancyService } from '../services/space-occupancy.service';
import {
  at,
  createAppliedClosure,
  createScheduledEvent,
  seedPitchWithHalves,
  seedResource,
  type PitchFixture,
} from '../testing/scheduling-fixtures';

describe('what the calendar holds on a set of spaces (SPK-SCHED-002, SPK-SCHED-003, SPK-SCHED-009)', () => {
  let t: TestApp;
  let pitch: PitchFixture;
  let occupancy: SpaceOccupancyService;

  beforeAll(async () => {
    t = await createTestApp({ imports: [SchedulingModule] });
    pitch = await seedPitchWithHalves(t.db, {
      organizationId: t.organizationId,
      facilityId: t.facilityId,
      name: 'Pitch 1',
    });
    occupancy = t.app.get(SpaceOccupancyService);
  });
  afterAll(async () => {
    await t.close();
  });

  const scheduler = () => staffPrincipal(t.organizationId, ['scheduler']);
  const window = { start: at('2027-03-01', '00:00'), end: at('2027-03-08', '00:00') };
  const read = (resourceIds: string[], interval = window) =>
    occupancy.occupiedIntervals(scheduler(), { facilityId: t.facilityId, resourceIds, interval });

  it('SPK-SCHED-002 / SPK-SCHED-003: a booking on half a field occupies that half only, turnover included, and names its owner', async () => {
    const bookingId = newId();
    await createScheduledEvent(t.app.get(EventsService), {
      organizationId: t.organizationId,
      facilityId: t.facilityId,
      resourceIds: [pitch.northHalfId],
      start: at('2027-03-02', '18:00'),
      end: at('2027-03-02', '19:00'),
      kind: 'rental',
      sourceType: 'enrollment.booking',
      sourceId: bookingId,
    });
    expect(await read([pitch.pitchId])).toEqual([
      {
        conflictUnitId: pitch.units.north,
        start: new Date(at('2027-03-02', '18:00')),
        end: new Date(at('2027-03-02', '19:10')),
        heldBy: 'event',
        sourceType: 'enrollment.booking',
        sourceId: bookingId,
      },
    ]);
    expect(await read([pitch.southHalfId])).toEqual([]);
    expect(
      await read([pitch.pitchId], {
        start: at('2027-03-03', '00:00'),
        end: at('2027-03-04', '00:00'),
      }),
    ).toEqual([]);
  });

  it('SPK-SCHED-009: a closure of one field occupies that field; a closure of the facility occupies every space asked for', async () => {
    const room = await seedResource(t.db, {
      organizationId: t.organizationId,
      facilityId: t.facilityId,
      name: 'Futsal court',
    });
    const closures = t.app.get(ClosuresService);
    const shared = { organizationId: t.organizationId, facilityId: t.facilityId };
    await createAppliedClosure(closures, {
      ...shared,
      resourceId: room.resourceId,
      start: at('2027-03-05', '08:00'),
      end: at('2027-03-05', '12:00'),
    });
    await createAppliedClosure(closures, {
      ...shared,
      start: at('2027-03-06', '08:00'),
      end: at('2027-03-06', '12:00'),
    });
    const held = await read([room.resourceId, pitch.southHalfId]);
    expect(held.map((h) => [h.conflictUnitId, h.start.toISOString(), h.heldBy])).toEqual([
      [room.unitId, new Date(at('2027-03-05', '08:00')).toISOString(), 'closure'],
      ...[room.unitId, pitch.units.south]
        .sort()
        .map((unit) => [unit, new Date(at('2027-03-06', '08:00')).toISOString(), 'closure']),
    ]);
  });

  it('§5.3: only a person who may read the schedule of the facility may ask', async () => {
    await expect(
      occupancy.occupiedIntervals(customerPrincipal(t.organizationId), {
        facilityId: t.facilityId,
        resourceIds: [pitch.pitchId],
        interval: window,
      }),
    ).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  });
});
