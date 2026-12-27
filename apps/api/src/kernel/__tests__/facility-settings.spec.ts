import { newId } from '@sportspark/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { customerPrincipal, staffPrincipal } from '../../testing/principals';
import { createTestApp, type TestApp } from '../../testing/test-app';

/** §2.1, §4.3, §4.9, SPK-SCHED-008: correcting a facility's name and street address. */
describe('facility name and address (core.manage_facility)', () => {
  let t: TestApp;
  let admin: { Authorization: string };

  beforeAll(async () => {
    t = await createTestApp();
    admin = await t.authHeader(staffPrincipal(t.organizationId, ['system_administrator']));
  });
  afterAll(async () => {
    await t?.close();
  });

  const update = (header: Record<string, string>, body: Record<string, unknown>, id?: string) =>
    t.http
      .patch(`/v1/facilities/${id ?? t.facilityId}`)
      .set(header)
      .set('Idempotency-Key', `fac-${newId()}`)
      .send(body);
  const audits = () =>
    t.db
      .selectFrom('audit_records')
      .select(['reason', 'before_revision', 'after_revision', 'details'])
      .where('action', '=', 'core.manage_facility')
      .orderBy('occurred_at')
      .execute();

  it('§4.3 / §4.9: the system administrator sets the address customers find the park by, with the revision, a reason and an audit record', async () => {
    const customer = await t.authHeader(customerPrincipal(t.organizationId, { personId: newId() }));
    const read = async () =>
      (await t.http.get(`/v1/facilities/${t.facilityId}`).set(customer)).body as {
        name: string;
        address: Record<string, string> | null;
        timezone: string;
      };
    const settings = await t.http.get('/v1/admin/settings').set(admin);
    const facility = settings.body.facilities[0] as { revision: number; name: string };
    const before = await read();

    const saved = await update(admin, {
      addressLines: ['1 Park Way', 'Example City, NV 89000'],
      expectedRevision: facility.revision,
      reason: 'Address confirmed',
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body).toMatchObject({
      name: facility.name,
      address: { line1: '1 Park Way', line2: 'Example City, NV 89000' },
      revision: facility.revision + 1,
    });
    expect(await read()).toMatchObject({
      name: before.name,
      timezone: before.timezone,
      address: { line1: '1 Park Way', line2: 'Example City, NV 89000' },
    });
    expect(await audits()).toEqual([
      expect.objectContaining({
        reason: 'Address confirmed',
        before_revision: facility.revision,
        after_revision: facility.revision + 1,
        details: expect.objectContaining({
          before: { name: facility.name, address: before.address },
        }),
      }),
    ]);

    const stale = await update(admin, {
      name: 'Another name',
      expectedRevision: facility.revision,
      reason: 'Old page',
    });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('STALE_REVISION');
    // the same values again are no change, so nothing is recorded
    const same = await update(admin, {
      name: facility.name,
      expectedRevision: facility.revision + 1,
      reason: 'Pressed twice',
    });
    expect(same.body.revision).toBe(facility.revision + 1);
    // no lines: the address is removed
    const removed = await update(admin, {
      addressLines: [],
      expectedRevision: facility.revision + 1,
      reason: 'Wrong site',
    });
    expect(removed.body.address).toBeNull();
    expect(await audits()).toHaveLength(2);
  });

  it('SPK-SCHED-008 / §2.1 / §4.10: the time zone is not accepted, other roles are refused and an unknown facility is not found', async () => {
    const zone = await update(admin, {
      name: 'Main park',
      timezone: 'America/New_York',
      expectedRevision: 1,
      reason: 'Moved',
    });
    expect(zone.status).toBe(400);
    const empty = await update(admin, { expectedRevision: 1, reason: 'Nothing' });
    expect(empty.status).toBe(400);
    const manager = await t.authHeader(staffPrincipal(t.organizationId, ['program_manager']));
    const denied = await update(manager, { name: 'Mine', expectedRevision: 1, reason: 'Mine' });
    expect(denied.status).toBe(403);
    const unknown = await update(
      admin,
      { name: 'Nowhere', expectedRevision: 1, reason: 'Typo' },
      newId(),
    );
    expect(unknown.status).toBe(404);
  });
});
