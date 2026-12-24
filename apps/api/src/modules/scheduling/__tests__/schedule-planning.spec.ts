import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, customerPrincipal, staffPrincipal, type TestApp } from '../../../testing';
import { SchedulingModule } from '../scheduling.module';
import { ScheduleDraftsService } from '../services/schedule-drafts.service';
import { SchedulePlanningService } from '../services/schedule-planning.service';
import { at, seedPitchWithHalves, type PitchFixture } from '../testing/scheduling-fixtures';

describe('what a planner reads before it proposes times (SPK-SCHED-004, SPK-SCHED-005)', () => {
  let t: TestApp;
  let planning: SchedulePlanningService;
  let drafts: ScheduleDraftsService;
  let pitch: PitchFixture;
  let scheduler: ReturnType<typeof staffPrincipal>;
  const window = { start: at('2027-03-01', '00:00'), end: at('2027-03-08', '00:00') };

  beforeAll(async () => {
    t = await createTestApp({ imports: [SchedulingModule] });
    planning = t.app.get(SchedulePlanningService);
    drafts = t.app.get(ScheduleDraftsService);
    scheduler = staffPrincipal(t.organizationId, ['scheduler']);
    pitch = await seedPitchWithHalves(t.db, {
      organizationId: t.organizationId,
      facilityId: t.facilityId,
      name: 'Planned pitch',
    });
  });
  afterAll(async () => {
    await t.close();
  });

  const read = (resourceIds: string[]) =>
    planning.draftedIntervals(scheduler, {
      facilityId: t.facilityId,
      resourceIds,
      interval: window,
    });

  it('SPK-SCHED-005: an open draft shows its planned times with their turnover on every shared unit; a discarded one shows nothing', async () => {
    const draft = await drafts.create(scheduler, {
      facilityId: t.facilityId,
      name: 'Tuesday plan',
      changes: [
        {
          kind: 'create',
          proposed: {
            kind: 'practice',
            title: 'Practice',
            scheduledStart: at('2027-03-02', '18:00'),
            scheduledEnd: at('2027-03-02', '19:00'),
          },
          resourceIds: [pitch.pitchId],
        },
        {
          kind: 'create',
          proposed: {
            kind: 'practice',
            title: 'Outside the window',
            scheduledStart: at('2027-04-02', '18:00'),
            scheduledEnd: at('2027-04-02', '19:00'),
          },
          resourceIds: [pitch.pitchId],
        },
      ],
    });
    expect(await read([pitch.northHalfId])).toEqual([
      {
        conflictUnitId: pitch.units.north,
        start: new Date(at('2027-03-02', '18:00')),
        end: new Date(at('2027-03-02', '19:10')),
        draftId: draft.id,
        draftName: 'Tuesday plan',
        sourceType: null,
        sourceId: null,
      },
    ]);
    await drafts.discard(scheduler, draft.id, {
      expectedRevision: draft.revision,
      reason: 'not needed',
    });
    expect(await read([pitch.northHalfId])).toEqual([]);
  });

  it('SPK-SCHED-004: the team rest is the facility’s own when it sets one, else the default', async () => {
    expect(await planning.limits(scheduler, t.facilityId)).toEqual({
      facilityId: t.facilityId,
      teamRestMinutes: 60,
    });
    const { settings } = await t.db
      .selectFrom('facilities')
      .select('settings')
      .where('id', '=', t.facilityId)
      .executeTakeFirstOrThrow();
    await t.db
      .updateTable('facilities')
      .set({
        settings: JSON.stringify({
          ...(settings as object),
          scheduling: { requiredRestMinutes: { team: 90 } },
        }) as never,
      })
      .where('id', '=', t.facilityId)
      .execute();
    expect((await planning.limits(scheduler, t.facilityId)).teamRestMinutes).toBe(90);
    await t.db
      .updateTable('facilities')
      .set({ settings: JSON.stringify(settings) as never })
      .where('id', '=', t.facilityId)
      .execute();
  });

  it('§5.3: only a person who may read the schedule of the facility may ask', async () => {
    const customer = customerPrincipal(t.organizationId);
    await expect(planning.limits(customer, t.facilityId)).rejects.toMatchObject({
      code: 'ACCESS_DENIED',
    });
    await expect(
      planning.draftedIntervals(customer, {
        facilityId: t.facilityId,
        resourceIds: [pitch.pitchId],
        interval: window,
      }),
    ).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  });
});
