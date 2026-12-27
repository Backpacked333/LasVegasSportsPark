import { newId } from '@sportspark/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TestApp } from '../../../testing';
import { setCapability } from '../../../testing';
import {
  enroll,
  entryTestApp,
  exceptionsOf,
  family,
  post,
  program,
  sessionRef,
  staffMember,
  type Actor,
  type Family,
  type Program,
} from './support';

/**
 * DEC-016, DEC-075 (SPK-ENTRY-007, SPK-COND-004): whether staff check who collects a child is the
 * organization's `supervised_pickup` switch. Off (the starting state): no release can be prepared
 * or recorded and a child leaves by a plain departure. On: a child participant leaves only through
 * a release.
 */
describe('the supervised pickup switch (DEC-075, SPK-ENTRY-007)', () => {
  let t: TestApp;
  let desk: Actor;
  let fam: Family;
  let p: Program;

  beforeAll(async () => {
    t = await entryTestApp({ supervisedPickup: false });
    desk = await staffMember(t, ['front_desk']);
    fam = await family(t, desk);
    p = await program(t, await staffMember(t, ['program_manager']));
    await enroll(t, p, fam.childA, fam.guardian.personId);
    await enroll(t, p, fam.childB, fam.guardian.personId);
  });
  afterAll(async () => {
    await t.close();
  });

  const arrive = async (personId: string) => {
    const res = await post(t, '/v1/visits', desk, {
      facilityId: t.facilityId,
      arrivals: [{ personId, visitorCategory: 'participant' }],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.visits[0] as { id: string; revision: number };
  };
  const releaseBody = (childPersonId: string) => ({
    facilityId: t.facilityId,
    childPersonId,
    collector: { personId: fam.guardian.personId },
    activity: sessionRef(p),
  });
  const switchOf = async () =>
    (await t.http.get('/v1/me/permissions').set(desk.header)).body.capabilities.find(
      (c: { id: string }) => c.id === 'supervised_pickup',
    ) as { enabled: boolean; enforcement: string };

  it('off: no release is recorded, prepared or offered, and the refusal names the switch', async () => {
    await arrive(fam.childA);
    const refused = await post(t, '/v1/releases', desk, releaseBody(fam.childA));
    expect(refused.status, JSON.stringify(refused.body)).toBe(403);
    expect(refused.body).toMatchObject({
      code: 'ACCESS_DENIED',
      details: { code: 'CAPABILITY_DISABLED', capability: 'supervised_pickup' },
    });
    const who = await t.http
      .get('/v1/releases/authorized-collectors')
      .query({
        activityType: 'session',
        activityId: p.sessionId,
        offeringId: p.offering.offeringId,
        participantPersonId: fam.childA,
      })
      .set(desk.header);
    expect(who.status).toBe(403);
    expect(JSON.stringify(who.body)).not.toContain(fam.guardian.personId);
    const check = await t.http
      .post('/v1/releases/collector-checks')
      .set(desk.header)
      .send({
        activity: sessionRef(p),
        participantPersonId: fam.childA,
        passReference: 'x'.repeat(24),
      });
    expect(check.status).toBe(403);
    // What the screens read to hide the check.
    expect(await switchOf()).toMatchObject({ enabled: false, enforcement: 'commands' });
    const stored = await t.db.selectFrom('release_records').select('id').execute();
    expect(stored).toHaveLength(0);
  });

  it('off: a child participant leaves by a plain departure, and voiding their arrival asks nobody about a pickup', async () => {
    const left = await post(t, '/v1/departures', desk, {
      facilityId: t.facilityId,
      personId: fam.childA,
    });
    expect(left.status, JSON.stringify(left.body)).toBe(201);
    expect(left.body).toMatchObject({ personId: fam.childA, releaseRecordId: null });

    const mistaken = await arrive(fam.childB);
    const voided = await post(t, `/v1/visits/${mistaken.id}/void`, desk, {
      expectedRevision: mistaken.revision,
      reason: 'Wrong child',
    });
    expect(voided.status, JSON.stringify(voided.body)).toBe(200);
    expect(await exceptionsOf(t, 'entry.supervised_visit_voided')).toHaveLength(0);
  });

  it('off: a release queued on a device is not recorded, and someone is asked where the child is', async () => {
    const observedAt = t.clock.now().toISOString();
    const res = await post(t, '/v1/offline-sync', desk, {
      deviceId: 'tablet-1',
      clientBatchId: newId(),
      facilityId: t.facilityId,
      snapshot: { reference: 'r1', takenAt: observedAt },
      items: [
        {
          kind: 'release',
          clientObservationId: newId(),
          observedAt,
          childPersonId: fam.childA,
          collector: { personId: fam.guardian.personId },
          manualProcedureReference: 'paper-form',
        },
      ],
    });
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
    expect(res.body.items[0]).toMatchObject({
      outcome: 'rejected',
      reason: 'supervised_pickup_off',
      recordId: null,
    });
    expect(await exceptionsOf(t, 'entry.offline_release_unrecorded')).toHaveLength(1);
  });

  it('on: the same child leaves only through a release, and the desk is offered it', async () => {
    await setCapability(t.db, t.organizationId, 'supervised_pickup', true);
    await arrive(fam.childA);
    const plain = await post(t, '/v1/departures', desk, {
      facilityId: t.facilityId,
      personId: fam.childA,
    });
    expect(plain.status).toBe(409);
    expect(plain.body.details).toMatchObject({ code: 'release_required' });
    expect(await switchOf()).toMatchObject({ enabled: true });
    const released = await post(t, '/v1/releases', desk, releaseBody(fam.childA));
    expect(released.status, JSON.stringify(released.body)).toBe(201);
    expect(released.body.release.outcome).toBe('released');
    expect(released.body.departure).not.toBeNull();
  });
});
