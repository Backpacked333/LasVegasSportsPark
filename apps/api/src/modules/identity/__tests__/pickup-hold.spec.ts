import { newId } from '@sportspark/contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createTestApp,
  DEFAULT_TEST_CAPABILITIES,
  setCapability,
  type TestApp,
} from '../../../testing';
import { IdentityModule } from '../identity.module';
import { RelationshipAuthority } from '../services/relationship-authority.service';
import {
  authHeaderForPerson,
  createOrganizationPeople,
  createPersonFixture,
  createRelationshipFixture,
  createStaffMemberFixture,
} from '../testing/identity-fixtures';

const key = () => `k-${newId()}`;
type Header = { Authorization: string };

/**
 * SPK-IAM-005 with SPK-ENTRY-007: a dispute about a child reaches a manager the moment it is
 * opened, the front desk can stop a named adult from collecting until the manager decides, and a
 * restriction cannot be walked around with a new grant. A review alone never stops anybody.
 */
describe('disputes that hold pickup (SPK-IAM-005)', () => {
  let t: TestApp;
  let authority: RelationshipAuthority;
  let desk: Header;
  let manager: Header;
  let support: Header;
  let childId: string;
  let mother: string;
  let father: string;

  beforeAll(async () => {
    t = await createTestApp({
      imports: [IdentityModule],
      principalResolver: 'module',
      clockStart: '2027-01-16T17:00:00Z',
      capabilities: [...DEFAULT_TEST_CAPABILITIES, 'supervised_pickup'],
    });
    authority = t.app.get(RelationshipAuthority);
    const staff = async (role: 'front_desk' | 'general_manager' | 'support_operator') =>
      authHeaderForPerson(t, (await createStaffMemberFixture(t, { roles: [role] })).personId);
    desk = await staff('front_desk');
    manager = await staff('general_manager');
    support = await staff('support_operator');
  });
  afterAll(async () => {
    await t.close();
  });

  beforeEach(async () => {
    const people = await createOrganizationPeople(t, {
      guardianPermissions: ['view', 'register', 'collect'],
    });
    childId = people.child.personId;
    mother = people.adult.personId;
    father = await createPersonFixture(t, { kind: 'adult' });
    await createRelationshipFixture(t, {
      actorPersonId: father,
      subjectPersonId: childId,
      permissions: ['view', 'collect'],
    });
  });

  const post = (path: string, header: Header, body: object) =>
    t.http.post(path).set(header).set('Idempotency-Key', key()).send(body);
  const collects = (personId: string) =>
    authority.hasPermission(t.organizationId, personId, childId, 'collect');
  const open = async (header: Header) => {
    const res = await post('/v1/access-reviews', header, {
      subjectPersonId: childId,
      reason: 'The parents disagree about who collects',
      ownerRole: 'support_operator',
      parties: [],
      evidence: [],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body as { id: string; revision: number; allowedDecisions: string[] };
  };
  const hold = (reviewId: string, body: object, header: Header = desk) =>
    post(`/v1/access-reviews/${reviewId}/pickup-hold`, header, body);
  const card = (reviewId: string) =>
    t.db
      .selectFrom('operational_exceptions')
      .select(['status', 'severity', 'owner_queue', 'title', 'details'])
      .where('category', '=', 'identity.access_review_opened')
      .where('affected_id', '=', reviewId)
      .execute();

  it("SPK-IAM-005: an opened review is on the general manager's list until it is decided", async () => {
    const review = await open(desk);
    const [raised, ...others] = await card(review.id);
    expect(others).toEqual([]);
    expect(raised).toMatchObject({
      status: 'open',
      severity: 'high',
      owner_queue: 'general_manager',
    });
    // §4.14: the card names nobody and quotes no reason.
    expect(JSON.stringify(raised)).not.toContain('disagree');
    const decided = await post(`/v1/access-reviews/${review.id}/decisions`, support, {
      kind: 'decide',
      outcome: { decision: 'both_may_collect' },
    });
    expect(decided.status, JSON.stringify(decided.body)).toBe(201);
    expect((await card(review.id)).map((c) => c.status)).toEqual(['resolved']);
  });

  it('SPK-IAM-005: a review a family opens stops nobody from collecting', async () => {
    const review = await open(await authHeaderForPerson(t, mother));
    expect(await collects(mother)).toBe(true);
    expect(await collects(father)).toBe(true);
    expect(
      await t.db
        .selectFrom('access_grant_suspensions')
        .select('id')
        .where('review_id', '=', review.id)
        .execute(),
    ).toEqual([]);
  });

  it('SPK-IAM-005: the answer to opening a review offers decisions only to somebody who may decide', async () => {
    expect((await open(desk)).allowedDecisions).toEqual([]);
    expect((await open(manager)).allowedDecisions).toContain('restrict');
  });

  it('SPK-IAM-005, SPK-ENTRY-007: the desk holds pickup for a named adult; the other parent still collects, and the hold ends by itself', async () => {
    const review = await open(desk);
    const placed = await hold(review.id, {
      personIds: [father],
      reason: 'Order shown at the desk',
    });
    expect(placed.status, JSON.stringify(placed.body)).toBe(200);
    expect(placed.body).toMatchObject({
      reviewId: review.id,
      subjectPersonId: childId,
      heldPersonIds: [father],
      heldUntil: new Date(t.clock.now().getTime() + 24 * 3_600_000).toISOString(),
    });
    expect(await collects(father)).toBe(false);
    expect(await collects(mother)).toBe(true);
    // Only collecting stops: the father still sees the child's schedule.
    expect(await authority.hasPermission(t.organizationId, father, childId, 'view')).toBe(true);
    const again = await hold(review.id, { personIds: [father], reason: 'Twice' });
    expect(again.status).toBe(409);
    expect(again.body.details).toMatchObject({ code: 'already_held' });
    const audit = await t.db
      .selectFrom('audit_records')
      .select(['reason', 'details'])
      .where('action', '=', 'identity.place_pickup_hold')
      .where('target_id', '=', review.id)
      .execute();
    expect(audit).toHaveLength(1);
    expect(audit[0]?.reason).toBe('Order shown at the desk');
    t.clock.advance(24 * 3_600_000);
    expect(await collects(father)).toBe(true);
  });

  it('SPK-IAM-005: a desk hold lasts 24 hours at most and names only adults who may collect', async () => {
    const review = await open(desk);
    const tooLong = await hold(review.id, {
      personIds: [father],
      reason: 'Longer',
      effectiveTo: new Date(t.clock.now().getTime() + 25 * 3_600_000).toISOString(),
    });
    expect(tooLong.status).toBe(400);
    expect(tooLong.body.details).toMatchObject({ code: 'hold_too_long' });
    const stranger = await createPersonFixture(t, { kind: 'adult' });
    const nobody = await hold(review.id, { personIds: [father, stranger], reason: 'Wrong person' });
    expect(nobody.status).toBe(400);
    expect(nobody.body.details).toMatchObject({ code: 'not_a_collector', personIds: [stranger] });
    expect(await collects(father)).toBe(true);
    const noReason = await hold(review.id, { personIds: [father], reason: ' ' });
    expect(noReason.status).toBe(400);
  });

  it('SPK-IAM-005, §4.10: a guardian or a coach cannot place a hold', async () => {
    const review = await open(await authHeaderForPerson(t, mother));
    const coach = await createStaffMemberFixture(t, { roles: ['coach'] });
    for (const header of [
      await authHeaderForPerson(t, mother),
      await authHeaderForPerson(t, coach.personId),
    ]) {
      const refused = await hold(review.id, { personIds: [father], reason: 'Not mine' }, header);
      expect(refused.status).toBe(404);
    }
    expect(await collects(father)).toBe(true);
  });

  it("SPK-IAM-005: the desk never overrides a manager's decision, and a manager's restriction outlasts the hold", async () => {
    const review = await open(desk);
    expect((await hold(review.id, { personIds: [father], reason: 'For now' })).status).toBe(200);
    const restricted = await post(`/v1/access-reviews/${review.id}/decisions`, manager, {
      kind: 'restrict',
      actorPersonId: father,
      note: 'Until the hearing',
    });
    expect(restricted.status, JSON.stringify(restricted.body)).toBe(201);
    t.clock.advance(30 * 3_600_000);
    expect(await collects(father)).toBe(false);
    const lifted = await post(`/v1/access-reviews/${review.id}/decisions`, manager, {
      kind: 'lift',
      actorPersonId: father,
    });
    expect(lifted.status, JSON.stringify(lifted.body)).toBe(201);
    expect(await collects(father)).toBe(true);
    const after = await hold(review.id, { personIds: [father], reason: 'Again' });
    expect(after.status).toBe(409);
    expect(after.body.details).toMatchObject({ code: 'review_already_decided' });
    expect(await collects(father)).toBe(true);
  });

  it('DEC-075: while staff do not check who collects a child, a hold is refused instead of protecting nobody', async () => {
    const review = await open(desk);
    await setCapability(t.db, t.organizationId, 'supervised_pickup', false);
    try {
      const refused = await hold(review.id, { personIds: [father], reason: 'Off' });
      expect(refused.status).toBe(403);
      expect(refused.body.details).toMatchObject({ code: 'CAPABILITY_DISABLED' });
    } finally {
      await setCapability(t.db, t.organizationId, 'supervised_pickup', true);
    }
  });

  const grantAgain = async (permissions: string[]) => {
    const res = await post('/v1/relationships', desk, {
      actorPersonId: father,
      subjectPersonId: childId,
      kind: 'caregiver',
      permissions,
      reason: 'Added again at the desk',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return (res.body.grants as { id: string; permission: string }[]).sort((a, b) =>
      a.permission.localeCompare(b.permission),
    );
  };
  const stored = (grantId: string) =>
    t.db
      .selectFrom('access_grants')
      .select(['suspended_by_review_id', 'suspended_until', 'revoked_at'])
      .where('id', '=', grantId)
      .executeTakeFirstOrThrow();

  it('SPK-IAM-005: a new pickup grant to a held adult is stored suspended until the hold ends', async () => {
    const review = await open(desk);
    const placed = await hold(review.id, { personIds: [father], reason: 'For now' });
    expect(placed.status).toBe(200);
    const [collect, register] = await grantAgain(['collect', 'register']);
    expect(await stored(collect!.id)).toMatchObject({
      suspended_by_review_id: review.id,
      suspended_until: new Date(placed.body.heldUntil),
      revoked_at: null,
    });
    // The hold is about collecting only.
    expect((await stored(register!.id)).suspended_by_review_id).toBeNull();
    expect(await collects(father)).toBe(false);
    t.clock.advance(24 * 3_600_000);
    expect(await collects(father)).toBe(true);
  });

  it("SPK-IAM-005: a manager's restriction of an adult covers every grant given to them while it lasts, and a lift frees them all", async () => {
    const review = await open(manager);
    const restrict = await post(`/v1/access-reviews/${review.id}/decisions`, manager, {
      kind: 'restrict',
      actorPersonId: father,
      note: 'Until the hearing',
    });
    expect(restrict.status).toBe(201);
    const [collect, register] = await grantAgain(['collect', 'register']);
    for (const grant of [collect!, register!]) {
      expect((await stored(grant.id)).suspended_by_review_id).toBe(review.id);
    }
    expect(await collects(father)).toBe(false);
    // The mother's new grant is not touched.
    const mothers = await post('/v1/relationships', desk, {
      actorPersonId: mother,
      subjectPersonId: childId,
      kind: 'caregiver',
      permissions: ['pay'],
      reason: 'Pays now',
    });
    expect(mothers.status).toBe(201);
    expect((await stored(mothers.body.grants[0].id)).suspended_by_review_id).toBeNull();
    const lifted = await post(`/v1/access-reviews/${review.id}/decisions`, manager, {
      kind: 'lift',
      actorPersonId: father,
    });
    expect(lifted.status).toBe(201);
    expect(await collects(father)).toBe(true);
    expect((await stored(register!.id)).suspended_by_review_id).toBeNull();
  });
});
