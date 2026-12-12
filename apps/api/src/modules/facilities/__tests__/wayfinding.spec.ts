import { newId } from '@sportspark/contracts';
import { isCheckViolation, isForeignKeyViolation, isUniqueViolation, json } from '@sportspark/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, customerPrincipal, staffPrincipal, type TestApp } from '../../../testing';
import { seedResource } from '../../scheduling';
import { FacilitiesModule } from '../facilities.module';
import { keepFakePrincipals } from './support';

/**
 * How a visitor reaches a space (migration 0976; SPK-UX-004, SPK-SCHED-008; parent-app redesign
 * M 1b "Gate B" and Directions, M 1h "a 4 min walk"): gates with a map pin, the gate a space is
 * reached through and walking minutes, recorded by staff and read by everyone signed in.
 */
describe('wayfinding: gates, space gates and walk times (SPK-UX-004, migration 0976)', () => {
  let t: TestApp;
  let org: string;
  let facility: string;
  let field2: string;
  let court: string;
  let field5: string;
  let operator: { Authorization: string };
  let desk: { Authorization: string };
  let parent: { Authorization: string };

  const key = () => `key-${newId()}`;
  const send = (method: 'post' | 'patch', path: string, body: object, headers = operator) =>
    t.http[method](`/v1${path}`).set(headers).set('Idempotency-Key', key()).send(body);
  const post = (path: string, body: object, headers = operator) =>
    send('post', path, body, headers);
  const read = async (headers = operator) => {
    const res = await t.http.get(`/v1/facilities/${facility}/wayfinding`).set(headers);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body;
  };

  beforeAll(async () => {
    t = await createTestApp({
      imports: [FacilitiesModule],
      clockStart: '2026-12-12T15:00:00Z',
      configure: keepFakePrincipals(() => t),
    });
    org = t.organizationId;
    facility = t.facilityId;
    const space = (name: string) =>
      seedResource(t.db, { organizationId: org, facilityId: facility, name, kind: 'pitch' });
    field2 = (await space('Field 2')).resourceId;
    court = (await space('Court 2')).resourceId;
    field5 = (await space('Field 5')).resourceId;
    operator = await t.authHeader(staffPrincipal(org, ['facilities_operator']));
    desk = await t.authHeader(staffPrincipal(org, ['front_desk']));
    parent = await t.authHeader(customerPrincipal(org));
  });
  afterAll(async () => {
    await t.close();
  });

  let gateB: { id: string; revision: number };
  let gateA: { id: string; revision: number };

  it('SPK-UX-004: the facilities operator records gates with a map pin; the name is one per facility', async () => {
    const created = await post('/facility-gates', {
      facilityId: facility,
      name: 'Gate B',
      latitude: 36.118121,
      longitude: -115.151824,
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body).toMatchObject({
      facilityId: facility,
      name: 'Gate B',
      latitude: 36.118121,
      longitude: -115.151824,
      revision: 1,
    });
    gateB = created.body;
    const again = await post('/facility-gates', {
      facilityId: facility,
      name: ' gate b ',
      latitude: 36.1,
      longitude: -115.1,
    });
    expect(again.status).toBe(400);
    expect(again.body.details.code).toBe('gate_name_taken');
    gateA = (
      await post('/facility-gates', {
        facilityId: facility,
        name: 'Gate A',
        latitude: 36.1175,
        longitude: -115.1502,
      })
    ).body;
    // A pin outside the globe is refused before anything is written.
    const off = await post('/facility-gates', {
      facilityId: facility,
      name: 'Gate Z',
      latitude: 136,
      longitude: -115,
    });
    expect(off.status).toBe(400);
    const audited = await t.db
      .selectFrom('audit_records')
      .select(['action', 'target_type'])
      .where('target_id', '=', gateB.id)
      .execute();
    expect(audited).toEqual([
      { action: 'facilities.manage_wayfinding', target_type: 'facility_gate' },
    ]);
  });

  it('§4.9: a gate is renamed or moved only from the revision read', async () => {
    const stale = await send('patch', `/facility-gates/${gateA.id}`, {
      name: 'Gate A · Indoor',
      expectedRevision: 7,
    });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('STALE_REVISION');
    const renamed = await send('patch', `/facility-gates/${gateA.id}`, {
      name: 'Gate A · Indoor',
      expectedRevision: 1,
    });
    expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);
    expect(renamed.body).toMatchObject({ name: 'Gate A · Indoor', latitude: 36.1175, revision: 2 });
    gateA = renamed.body;
  });

  it('SPK-UX-004: a space is reached through one gate; changing or clearing it needs the revision', async () => {
    const set = await post('/space-gates', {
      facilityId: facility,
      resourceId: field2,
      gateId: gateB.id,
    });
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    expect(set.body.space).toEqual({
      resourceId: field2,
      name: 'Field 2',
      gateId: gateB.id,
      gateRevision: 1,
    });
    const blind = await post('/space-gates', {
      facilityId: facility,
      resourceId: field2,
      gateId: gateA.id,
    });
    expect(blind.status).toBe(400);
    expect(blind.body.details.code).toBe('expected_revision_required');
    const moved = await post('/space-gates', {
      facilityId: facility,
      resourceId: field2,
      gateId: gateA.id,
      expectedRevision: 1,
    });
    expect(moved.body.space).toMatchObject({ gateId: gateA.id, gateRevision: 2 });
    const cleared = await post('/space-gates', {
      facilityId: facility,
      resourceId: field2,
      gateId: null,
      expectedRevision: 2,
    });
    expect(cleared.body.space).toMatchObject({ gateId: null, gateRevision: null });
    await post('/space-gates', { facilityId: facility, resourceId: field2, gateId: gateB.id });
    await post('/space-gates', { facilityId: facility, resourceId: court, gateId: gateA.id });
    // A space of no facility of the organization is not found.
    const unknown = await post('/space-gates', {
      facilityId: facility,
      resourceId: newId(),
      gateId: gateB.id,
    });
    expect(unknown.status).toBe(404);
  });

  it('M 1h: walking minutes between two spaces are recorded once and read the same both ways; a gate to a space is its own fact', async () => {
    const walk = await post('/walk-times', {
      facilityId: facility,
      fromResourceId: field2,
      toResourceId: court,
      minutes: 4,
    });
    expect(walk.status, JSON.stringify(walk.body)).toBe(200);
    expect(walk.body.walkTime).toMatchObject({ minutes: 4, fromGateId: null, revision: 1 });
    const [low, high] = [field2, court].sort();
    expect(walk.body.walkTime).toMatchObject({ fromResourceId: low, toResourceId: high });
    // The other direction is the same record: it needs that record's revision.
    const reverse = await post('/walk-times', {
      facilityId: facility,
      fromResourceId: court,
      toResourceId: field2,
      minutes: 5,
    });
    expect(reverse.status).toBe(400);
    expect(reverse.body.details.code).toBe('expected_revision_required');
    const changed = await post('/walk-times', {
      facilityId: facility,
      fromResourceId: court,
      toResourceId: field2,
      minutes: 5,
      expectedRevision: 1,
    });
    expect(changed.body.walkTime).toMatchObject({
      id: walk.body.walkTime.id,
      minutes: 5,
      revision: 2,
    });
    const fromGate = await post('/walk-times', {
      facilityId: facility,
      fromGateId: gateB.id,
      toResourceId: field2,
      minutes: 2,
    });
    expect(fromGate.body.walkTime).toMatchObject({
      fromGateId: gateB.id,
      fromResourceId: null,
      toResourceId: field2,
      minutes: 2,
    });
    // Minutes are whole and between 1 and 120; one origin, two different spaces.
    for (const body of [
      { fromResourceId: field2, toResourceId: field5, minutes: 0 },
      { fromResourceId: field2, toResourceId: field5, minutes: 2.5 },
      { fromResourceId: field2, toResourceId: field2, minutes: 3 },
      { toResourceId: field5, minutes: 3 },
      { fromGateId: gateB.id, fromResourceId: field2, toResourceId: field5, minutes: 3 },
    ]) {
      expect((await post('/walk-times', { facilityId: facility, ...body })).status).toBe(400);
    }
    const removed = await post('/walk-times', {
      facilityId: facility,
      fromGateId: gateB.id,
      toResourceId: field2,
      minutes: null,
      expectedRevision: 1,
    });
    expect(removed.body).toEqual({ walkTime: null });
  });

  it('every signed-in person of the organization reads the facts; only the facilities roles may change them', async () => {
    const mine = await read(parent);
    expect(mine.availableActions).toEqual([]);
    expect(mine.gates.map((g: { name: string }) => g.name)).toEqual(['Gate A · Indoor', 'Gate B']);
    // Only the spaces something is recorded for: the whole inventory is not a customer's to list.
    const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);
    expect([...mine.spaces].sort(byName)).toEqual([
      { resourceId: court, name: 'Court 2', gateId: gateA.id, gateRevision: 1 },
      { resourceId: field2, name: 'Field 2', gateId: gateB.id, gateRevision: 1 },
    ]);
    expect((await read(operator)).spaces).toEqual(
      expect.arrayContaining([
        { resourceId: field5, name: 'Field 5', gateId: null, gateRevision: null },
      ]),
    );
    expect(mine.walkTimes).toHaveLength(1);
    expect(mine.walkTimes[0]).toMatchObject({ minutes: 5 });
    expect((await read(operator)).availableActions).toEqual(['manage']);
    expect((await read(desk)).availableActions).toEqual([]);
    expect((await t.http.get(`/v1/facilities/${facility}/wayfinding`)).status).toBe(401);
    expect((await t.http.get(`/v1/facilities/${newId()}/wayfinding`).set(parent)).status).toBe(404);
    for (const headers of [parent, desk]) {
      const refused = await post(
        '/facility-gates',
        { facilityId: facility, name: 'Gate C', latitude: 36.1, longitude: -115.1 },
        headers,
      );
      expect(refused.status).toBe(403);
      expect(
        (
          await post(
            '/walk-times',
            { facilityId: facility, fromResourceId: field2, toResourceId: field5, minutes: 3 },
            headers,
          )
        ).status,
      ).toBe(403);
    }
  });

  it('removing a gate removes what was recorded through it, in one audited step', async () => {
    await post('/walk-times', {
      facilityId: facility,
      fromGateId: gateA.id,
      toResourceId: court,
      minutes: 1,
    });
    const removed = await post(`/facility-gates/${gateA.id}/remove`, { expectedRevision: 2 });
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    expect(removed.body).toEqual({ gateId: gateA.id, removedSpaceLinks: 1, removedWalkTimes: 1 });
    const after = await read();
    expect(after.gates.map((g: { name: string }) => g.name)).toEqual(['Gate B']);
    expect(
      after.spaces.find((s: { resourceId: string }) => s.resourceId === court).gateId,
    ).toBeNull();
  });

  describe('the database is the guarantee (§4.4)', () => {
    const actor = json({ kind: 'system' });
    const gateRow = (over: Record<string, unknown> = {}) => ({
      id: newId(),
      organization_id: org,
      facility_id: facility,
      name: `Gate ${newId()}`,
      latitude: 36.1,
      longitude: -115.1,
      created_by: actor,
      updated_by: actor,
      ...over,
    });
    const walkRow = (over: Record<string, unknown> = {}) => {
      const [low, high] = [field2, field5].sort() as [string, string];
      return {
        id: newId(),
        organization_id: org,
        facility_id: facility,
        from_gate_id: null,
        from_resource_id: low,
        to_resource_id: high,
        minutes: 3,
        updated_by: actor,
        ...over,
      };
    };
    const insertGate = (over: Record<string, unknown> = {}) =>
      t.db.insertInto('facility_gates').values(gateRow(over)).execute();
    const insertWalk = (over: Record<string, unknown> = {}) =>
      t.db.insertInto('walk_times').values(walkRow(over)).execute();

    it('refuses a second gate of the same name, a pin off the globe and an empty name', async () => {
      await expect(insertGate({ name: 'GATE B' })).rejects.toSatisfy(isUniqueViolation);
      await expect(insertGate({ latitude: 91 })).rejects.toSatisfy(isCheckViolation);
      await expect(insertGate({ longitude: -181 })).rejects.toSatisfy(isCheckViolation);
      await expect(insertGate({ name: '  ' })).rejects.toSatisfy(isCheckViolation);
    });

    it('refuses a second gate for a space, and a gate or a space of another facility', async () => {
      const link = (over: Record<string, unknown> = {}) =>
        t.db
          .insertInto('space_gates')
          .values({
            id: newId(),
            organization_id: org,
            facility_id: facility,
            resource_id: field2,
            gate_id: gateB.id,
            updated_by: actor,
            ...over,
          })
          .execute();
      await expect(link()).rejects.toSatisfy(isUniqueViolation);
      await expect(link({ resource_id: field5, gate_id: newId() })).rejects.toSatisfy(
        isForeignKeyViolation,
      );
      await expect(link({ resource_id: newId() })).rejects.toSatisfy(isForeignKeyViolation);
    });

    it('refuses a walk time with no origin, two origins, unordered or equal spaces, minutes out of range and a duplicate pair', async () => {
      const [low, high] = [field2, field5].sort() as [string, string];
      await expect(insertWalk({ from_resource_id: null })).rejects.toSatisfy(isCheckViolation);
      await expect(insertWalk({ from_gate_id: gateB.id })).rejects.toSatisfy(isCheckViolation);
      await expect(insertWalk({ from_resource_id: high, to_resource_id: low })).rejects.toSatisfy(
        isCheckViolation,
      );
      await expect(insertWalk({ to_resource_id: low })).rejects.toSatisfy(isCheckViolation);
      await expect(insertWalk({ minutes: 0 })).rejects.toSatisfy(isCheckViolation);
      await expect(insertWalk({ minutes: 121 })).rejects.toSatisfy(isCheckViolation);
      await insertWalk();
      await expect(insertWalk()).rejects.toSatisfy(isUniqueViolation);
      const gateWalk = { from_resource_id: null, from_gate_id: gateB.id, to_resource_id: field5 };
      await insertWalk(gateWalk);
      await expect(insertWalk(gateWalk)).rejects.toSatisfy(isUniqueViolation);
      await expect(
        insertWalk({ from_resource_id: null, from_gate_id: newId(), to_resource_id: field2 }),
      ).rejects.toSatisfy(isForeignKeyViolation);
    });
  });
});
