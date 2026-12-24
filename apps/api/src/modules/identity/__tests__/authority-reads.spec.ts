import { newId } from '@sportspark/contracts';
import { json } from '@sportspark/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, type TestApp } from '../../../testing/test-app';
import { IdentityModule } from '../identity.module';
import { RelationshipAuthority } from '../services/relationship-authority.service';
import {
  authHeaderForPerson,
  createAccountFixture,
  createOrganizationPeople,
  createPersonFixture,
  createRelationshipFixture,
  createStaffMemberFixture,
} from '../testing/identity-fixtures';

const key = () => `k-${newId()}`;

interface GrantViewBody {
  grantId: string;
  permission: string;
  status: string;
  underReview: boolean;
  source: string;
  revision: number;
  effectiveFrom: string;
  effectiveTo: string | null;
}

describe('authority reads (ID-04; SPK-IAM-001, SPK-IAM-003, SPK-IAM-005, SPK-IAM-006)', () => {
  let t: TestApp;
  let authority: RelationshipAuthority;

  beforeAll(async () => {
    t = await createTestApp({
      imports: [IdentityModule],
      principalResolver: 'module',
      clockStart: '2026-10-23T12:00:00Z',
    });
    authority = t.app.get(RelationshipAuthority);
  });
  afterAll(async () => {
    await t.close();
  });

  it('SPK-IAM-006: a holder sees each grant id, source, dates and state and revokes it by id', async () => {
    const family = await createOrganizationPeople(t, { guardianPermissions: ['view', 'pay'] });
    const parent = await authHeaderForPerson(t, family.adult.personId);
    const now = t.clock.now();
    const scheduledChild = await createPersonFixture(t, { kind: 'child' });
    await createRelationshipFixture(t, {
      actorPersonId: family.adult.personId,
      subjectPersonId: scheduledChild,
      permissions: ['view'],
      effectiveFrom: new Date(now.getTime() + 86_400_000),
    });
    const held = await t.http.get('/v1/me/access-grants').set(parent);
    expect(held.status).toBe(200);
    const byId = new Map<string, GrantViewBody>(
      held.body.items.map((g: GrantViewBody) => [g.grantId, g]),
    );
    expect(byId.get(family.guardianGrants.pay as string)).toMatchObject({
      permission: 'pay',
      source: 'staff',
      status: 'effective',
      underReview: false,
      effectiveFrom: now.toISOString(),
      effectiveTo: null,
      revision: 1,
    });
    expect(
      held.body.items
        .filter((g: GrantViewBody) => g.status === 'scheduled')
        .map((g: GrantViewBody) => g.permission),
    ).toEqual(['view']);
    // effective in the list is exactly what the authority port answers
    for (const grant of held.body.items as Array<GrantViewBody & { subjectPersonId: string }>) {
      expect(grant.status === 'effective').toBe(
        await authority.hasPermission(
          t.organizationId,
          family.adult.personId,
          grant.subjectPersonId,
          grant.permission as 'view',
        ),
      );
    }
    const pay = byId.get(family.guardianGrants.pay as string) as GrantViewBody;
    const revoked = await t.http
      .post(`/v1/access-grants/${pay.grantId}/revoke`)
      .set(parent)
      .set('Idempotency-Key', key())
      .send({ reason: 'the other parent pays now', expectedRevision: pay.revision });
    expect(revoked.status).toBe(200);
    const after = await t.http.get('/v1/me/access-grants?direction=held').set(parent);
    const revokedView = after.body.items.find((g: GrantViewBody) => g.grantId === pay.grantId);
    expect(revokedView).toMatchObject({ status: 'revoked', revision: 2 });
    expect(revokedView.revokedAt).toBe(t.clock.now().toISOString());
    // the child sees the grants held over them (over_me); the parent holds none over themselves
    const child = await createAccountFixture(t, { personId: family.child.personId });
    const childHeader = {
      Authorization: `Bearer ${await t.identityProvider.mint({ subject: child.subject, sessionId: newId() })}`,
    };
    const overMe = await t.http.get('/v1/me/access-grants?direction=over_me').set(childHeader);
    expect(overMe.body.items.map((g: GrantViewBody) => g.grantId).sort()).toEqual(
      [family.guardianGrants.view, family.guardianGrants.pay].sort(),
    );
    expect(
      (await t.http.get('/v1/me/access-grants?direction=over_me').set(parent)).body.items,
    ).toEqual([]);
    // paging
    const first = await t.http.get('/v1/me/access-grants?limit=1').set(parent);
    expect(first.body.items).toHaveLength(1);
    expect(first.body.nextCursor).toEqual(expect.any(String));
  });

  describe('SPK-IAM-003: what other adults may do for my children (direction over_my_children)', () => {
    interface ChildGrantBody extends GrantViewBody {
      actorPersonId: string;
      actorDisplayName: string;
      subjectPersonId: string;
      relationshipKind: string;
      invitedBy: { personId: string; displayName: string } | null;
      mayRevoke: boolean;
    }
    const overMyChildren = async (header: { Authorization: string }) => {
      const res = await t.http.get('/v1/me/access-grants?direction=over_my_children').set(header);
      expect(res.status).toBe(200);
      return res.body.items as ChildGrantBody[];
    };
    const revoke = (header: { Authorization: string }, grant: ChildGrantBody, revision?: number) =>
      t.http
        .post(`/v1/access-grants/${grant.grantId}/revoke`)
        .set(header)
        .set('Idempotency-Key', key())
        .send({ reason: 'Not any more', expectedRevision: revision ?? grant.revision });

    /** A child a parent added themselves, the other parent (by the desk) and an invited sitter. */
    async function family() {
      const parent = await createPersonFixture(t, { kind: 'adult' });
      await createAccountFixture(t, { personId: parent });
      const parentHeader = await authHeaderForPerson(t, parent);
      const child = await t.http
        .post('/v1/people')
        .set(parentHeader)
        .set('Idempotency-Key', key())
        .send({
          kind: 'child',
          givenName: 'Robin',
          familyName: 'Example',
          dateOfBirth: '2018-05-05',
        });
      expect(child.status).toBe(201);
      const childId = child.body.id as string;
      const own = await t.http
        .post('/v1/relationships')
        .set(parentHeader)
        .set('Idempotency-Key', key())
        .send({
          actorPersonId: parent,
          subjectPersonId: childId,
          kind: 'guardian',
          permissions: ['view', 'collect'],
        });
      expect(own.status).toBe(201);
      const other = await createPersonFixture(t, { kind: 'adult' });
      await createAccountFixture(t, { personId: other });
      await createRelationshipFixture(t, {
        actorPersonId: other,
        subjectPersonId: childId,
        kind: 'guardian',
        permissions: ['view', 'collect'],
      });
      const sitter = await createPersonFixture(t, { kind: 'adult' });
      await createAccountFixture(t, { personId: sitter });
      const sitterHeader = await authHeaderForPerson(t, sitter);
      const invitation = await t.http
        .post('/v1/invitations')
        .set(parentHeader)
        .set('Idempotency-Key', key())
        .send({
          recipientPersonId: sitter,
          scope: { type: 'person', personId: childId },
          relationshipKind: 'delegate',
          requestedPermissions: ['view', 'collect'],
        });
      expect(invitation.status).toBe(201);
      const accepted = await t.http
        .post(`/v1/invitations/${invitation.body.id}/accept`)
        .set(sitterHeader)
        .set('Idempotency-Key', key())
        .send({ token: invitation.body.token });
      expect(accepted.status).toBe(200);
      return {
        childId,
        parent,
        parentHeader,
        other,
        otherHeader: await authHeaderForPerson(t, other),
        sitter,
        sitterHeader,
      };
    }
    const holders = (grants: readonly ChildGrantBody[]) =>
      [...new Set(grants.map((g) => g.actorPersonId))].sort();

    it('a parent sees the other parent and the sitter, by name, with what each may do; the sitter sees nobody', async () => {
      const f = await family();
      const mine = await overMyChildren(f.parentHeader);
      expect(holders(mine)).toEqual([f.other, f.sitter].sort());
      expect(mine.every((g) => g.subjectPersonId === f.childId && g.actorDisplayName)).toBe(true);
      const bySitter = mine.filter((g) => g.actorPersonId === f.sitter);
      expect(bySitter.map((g) => g.permission).sort()).toEqual(['collect', 'view']);
      expect(bySitter[0]).toMatchObject({
        relationshipKind: 'delegate',
        source: 'invitation',
        status: 'effective',
        invitedBy: { personId: f.parent },
        mayRevoke: true,
      });
      const byOther = mine.filter((g) => g.actorPersonId === f.other);
      expect(byOther[0]).toMatchObject({
        relationshipKind: 'guardian',
        invitedBy: null,
        mayRevoke: false,
      });
      // The other parent sees the same adults, and that only whoever invited the sitter removes them.
      const theirs = await overMyChildren(f.otherHeader);
      expect(holders(theirs)).toEqual([f.parent, f.sitter].sort());
      expect(theirs.some((g) => g.mayRevoke)).toBe(false);
      expect(theirs.find((g) => g.actorPersonId === f.sitter)?.invitedBy?.personId).toBe(f.parent);
      // An adult who only helps out learns nothing about the other adults.
      expect(await overMyChildren(f.sitterHeader)).toEqual([]);
      // `held` answers as before, without the two fields that say who else.
      const held = await t.http.get('/v1/me/access-grants').set(f.sitterHeader);
      expect(held.body.items).toHaveLength(2);
      expect(held.body.items[0]).not.toHaveProperty('mayRevoke');
      expect(held.body.items[0]).not.toHaveProperty('invitedBy');
    });

    it('SPK-IAM-006: a parent removes the adult they invited but not the other parent, and a stale revision is refused', async () => {
      const f = await family();
      const mine = await overMyChildren(f.parentHeader);
      const otherGrant = mine.find((g) => g.actorPersonId === f.other) as ChildGrantBody;
      expect((await revoke(f.parentHeader, otherGrant)).status).toBe(404);
      const collect = mine.find(
        (g) => g.actorPersonId === f.sitter && g.permission === 'collect',
      ) as ChildGrantBody;
      const stale = await revoke(f.parentHeader, collect, collect.revision + 1);
      expect(stale.status).toBe(409);
      expect(stale.body.code).toBe('STALE_REVISION');
      expect(await authority.hasPermission(t.organizationId, f.sitter, f.childId, 'collect')).toBe(
        true,
      );
      expect((await revoke(f.parentHeader, collect)).status).toBe(200);
      expect(await authority.hasPermission(t.organizationId, f.sitter, f.childId, 'collect')).toBe(
        false,
      );
      // What was ended is no longer in the list; what is left still is.
      const left = (await overMyChildren(f.parentHeader)).filter(
        (g) => g.actorPersonId === f.sitter,
      );
      expect(left.map((g) => g.permission)).toEqual(['view']);
    });

    it('SPK-IAM-005: what a review pauses reads as under review, and a parent whose own access is paused sees no list', async () => {
      const f = await family();
      const support = await createStaffMemberFixture(t, { roles: ['support_operator'] });
      const supportHeader = await authHeaderForPerson(t, support.personId);
      const opened = await t.http
        .post('/v1/access-reviews')
        .set(supportHeader)
        .set('Idempotency-Key', key())
        .send({ subjectPersonId: f.childId, reason: 'custody order pending' });
      expect(opened.status).toBe(201);
      const restricted = await t.http
        .post(`/v1/access-reviews/${opened.body.id}/decisions`)
        .set(supportHeader)
        .set('Idempotency-Key', key())
        .send({ kind: 'restrict', actorPersonId: f.other });
      expect(restricted.status).toBe(201);
      const mine = await overMyChildren(f.parentHeader);
      expect(
        mine.filter((g) => g.actorPersonId === f.other).map((g) => [g.status, g.underReview]),
      ).toEqual([
        ['suspended', true],
        ['suspended', true],
      ]);
      expect(await overMyChildren(f.otherHeader)).toEqual([]);
    });

    it('SPK-IAM-005, SPK-UX-006: an opened review is one item on the general manager’s list until it is decided, whoever opened it', async () => {
      const f = await family();
      const items = (reviewId: string) =>
        t.db
          .selectFrom('operational_exceptions')
          .select(['status', 'owner_queue', 'affected_type', 'title'])
          .where('category', 'like', 'identity.access_review_%')
          .where('affected_id', '=', reviewId)
          .execute();
      const asked = await t.http
        .post('/v1/access-reviews')
        .set(f.parentHeader)
        .set('Idempotency-Key', key())
        .send({
          subjectPersonId: f.childId,
          reason: 'Only I should collect them.',
          parties: [{ personId: f.other, description: 'The adult this is about' }],
          ownerRole: 'general_manager',
        });
      expect(asked.status).toBe(201);
      expect(await items(asked.body.id)).toEqual([
        {
          status: 'open',
          owner_queue: 'general_manager',
          affected_type: 'access_review',
          title: 'A parent asks us to look at who has access to their child',
        },
      ]);
      const manager = await createStaffMemberFixture(t, { roles: ['general_manager'] });
      const managerHeader = await authHeaderForPerson(t, manager.personId);
      const decide = (id: string, body: Record<string, unknown>) =>
        t.http
          .post(`/v1/access-reviews/${id}/decisions`)
          .set(managerHeader)
          .set('Idempotency-Key', key())
          .send(body);
      expect((await decide(asked.body.id, { kind: 'note', note: 'Called both.' })).status).toBe(
        201,
      );
      expect((await items(asked.body.id))[0]?.status).toBe('open');
      expect(
        (await decide(asked.body.id, { kind: 'decide', outcome: { summary: 'Nothing changes' } }))
          .status,
      ).toBe(201);
      expect((await items(asked.body.id))[0]?.status).toBe('resolved');
      const byStaff = await t.http
        .post('/v1/access-reviews')
        .set(managerHeader)
        .set('Idempotency-Key', key())
        .send({ subjectPersonId: f.childId, reason: 'Raised at the desk' });
      expect(byStaff.status).toBe(201);
      expect(await items(byStaff.body.id)).toMatchObject([
        { status: 'open', title: 'Somebody disputes who may act for a child' },
      ]);
    });
  });

  it('SPK-IAM-005: a grant suspended by an access review reads as under review', async () => {
    const family = await createOrganizationPeople(t, { guardianPermissions: ['view', 'collect'] });
    const parent = await authHeaderForPerson(t, family.adult.personId);
    const support = await createStaffMemberFixture(t, { roles: ['support_operator'] });
    const supportHeader = await authHeaderForPerson(t, support.personId);
    const opened = await t.http
      .post('/v1/access-reviews')
      .set(supportHeader)
      .set('Idempotency-Key', key())
      .send({ subjectPersonId: family.child.personId, reason: 'custody order pending' });
    expect(opened.status).toBe(201);
    const restricted = await t.http
      .post(`/v1/access-reviews/${opened.body.id}/decisions`)
      .set(supportHeader)
      .set('Idempotency-Key', key())
      .send({ kind: 'restrict', grantIds: [family.guardianGrants.collect] });
    expect(restricted.status).toBe(201);
    const held = await t.http.get('/v1/me/access-grants').set(parent);
    const collect = held.body.items.find(
      (g: GrantViewBody) => g.grantId === family.guardianGrants.collect,
    );
    const view = held.body.items.find(
      (g: GrantViewBody) => g.grantId === family.guardianGrants.view,
    );
    expect(collect).toMatchObject({ status: 'suspended', underReview: true });
    expect(view).toMatchObject({ status: 'effective', underReview: false });
    // staff read the same state on the person's authority
    const desk = await authHeaderForPerson(t, family.staff.personId);
    const staffView = await t.http.get(`/v1/people/${family.child.personId}/authority`).set(desk);
    expect(
      staffView.body.grants.find((g: GrantViewBody) => g.grantId === family.guardianGrants.collect),
    ).toMatchObject({ status: 'suspended', underReview: true });
  });

  it("staff read a person's relationships, grants, households, pending invitations and claim status; customers cannot", async () => {
    const family = await createOrganizationPeople(t, { guardianPermissions: ['view'] });
    const desk = await authHeaderForPerson(t, family.staff.personId);
    const household = await t.http
      .post('/v1/households')
      .set(desk)
      .set('Idempotency-Key', key())
      .send({ name: 'Rivera household' });
    expect(household.status).toBe(201);
    for (const personId of [family.adult.personId, family.child.personId]) {
      const added = await t.http
        .post(`/v1/households/${household.body.id}/members`)
        .set(desk)
        .set('Idempotency-Key', key())
        .send({ personId });
      expect(added.status).toBe(201);
    }
    const claim = await t.http
      .post(`/v1/people/${family.child.personId}/claims`)
      .set(desk)
      .set('Idempotency-Key', key())
      .send({
        kind: 'guardian',
        requestedPermissions: ['view'],
        recipientContact: { kind: 'email', value: 'second.parent@example.test' },
      });
    expect(claim.status).toBe(201);
    const sitter = await createPersonFixture(t, { kind: 'adult' });
    const invitation = await t.http
      .post('/v1/invitations')
      .set(desk)
      .set('Idempotency-Key', key())
      .send({
        recipientPersonId: sitter,
        scope: { type: 'person', personId: family.child.personId },
        relationshipKind: 'caregiver',
        requestedPermissions: ['view'],
        expiresInHours: 48,
      });
    expect(invitation.status).toBe(201);
    const res = await t.http.get(`/v1/people/${family.child.personId}/authority`).set(desk);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      personId: family.child.personId,
      accountLinked: false,
      households: [{ id: household.body.id, name: 'Rivera household', memberCount: 2 }],
      relationships: [{ id: family.relationshipId, kind: 'guardian', status: 'active' }],
      grants: [{ grantId: family.guardianGrants.view, status: 'effective' }],
      pendingInvitations: [
        {
          id: invitation.body.id,
          effectiveStatus: 'pending',
          subjects: [{ personId: family.child.personId }],
        },
      ],
      claims: [
        {
          id: claim.body.id,
          kind: 'guardian',
          status: 'pending',
          effectiveStatus: 'pending',
          recipientHint: 's***@example.test',
        },
      ],
    });
    expect(JSON.stringify(res.body)).not.toContain(claim.body.token);
    expect(JSON.stringify(res.body)).not.toContain(invitation.body.token);
    expect(JSON.stringify(res.body)).not.toContain('second.parent');
    const adult = await t.http.get(`/v1/people/${family.adult.personId}/authority`).set(desk);
    expect(adult.body.accountLinked).toBe(true);
    // SPK-AT-025: the front desk may not recover accounts, so it is not told which one it is; the
    // support staff who may are given what the re-link needs, never the sign-in's identifier.
    expect(adult.body).not.toHaveProperty('account');
    const support = await createStaffMemberFixture(t, { roles: ['support_operator'] });
    const recoverable = await t.http
      .get(`/v1/people/${family.adult.personId}/authority`)
      .set(await authHeaderForPerson(t, support.personId));
    expect(recoverable.body.account).toEqual({
      id: family.adult.accountId,
      issuer: t.config.AUTH_ISSUER,
      revision: 1,
    });
    // §4.14: a staff member's login is recovered only with the authority that assigns staff roles,
    // so support is not offered a re-link the command would refuse; an administrator is.
    const colleague = await createStaffMemberFixture(t, { roles: ['coach'] });
    const authorityReadBy = async (personId: string) =>
      (
        await t.http
          .get(`/v1/people/${colleague.personId}/authority`)
          .set(await authHeaderForPerson(t, personId))
      ).body;
    expect(await authorityReadBy(support.personId)).toMatchObject({ accountLinked: true });
    expect(await authorityReadBy(support.personId)).not.toHaveProperty('account');
    const admin = await createStaffMemberFixture(t, { roles: ['system_administrator'] });
    expect(await authorityReadBy(admin.personId)).toHaveProperty('account.revision', 1);
    // a guardian holding view, a coach and an unknown id all read as not found (§4.10)
    const parent = await authHeaderForPerson(t, family.adult.personId);
    expect(
      (await t.http.get(`/v1/people/${family.child.personId}/authority`).set(parent)).status,
    ).toBe(404);
    const coach = await createStaffMemberFixture(t, { roles: ['coach'] });
    expect(
      (
        await t.http
          .get(`/v1/people/${family.child.personId}/authority`)
          .set(await authHeaderForPerson(t, coach.personId))
      ).status,
    ).toBe(404);
    expect((await t.http.get(`/v1/people/${newId()}/authority`).set(desk)).status).toBe(404);

    // S 4c household record: staff who read authority read the household and its members; a
    // customer, a coach and an unknown id all read as not found (§4.10).
    const read = await t.http.get(`/v1/households/${household.body.id}`).set(desk);
    expect(read.status, JSON.stringify(read.body)).toBe(200);
    expect(read.body).toMatchObject({ id: household.body.id, name: 'Rivera household' });
    expect(read.body.members.map((m: { personId: string }) => m.personId).sort()).toEqual(
      [family.adult.personId, family.child.personId].sort(),
    );
    expect((await t.http.get(`/v1/households/${household.body.id}`).set(parent)).status).toBe(404);
    expect(
      (
        await t.http
          .get(`/v1/households/${household.body.id}`)
          .set(await authHeaderForPerson(t, coach.personId))
      ).status,
    ).toBe(404);
    expect((await t.http.get(`/v1/households/${newId()}`).set(desk)).status).toBe(404);
  });

  it('my households list myself and the members I hold view over, and only count the others', async () => {
    const family = await createOrganizationPeople(t, { guardianPermissions: ['view'] });
    const parent = await authHeaderForPerson(t, family.adult.personId);
    const created = await t.http
      .post('/v1/households')
      .set(parent)
      .set('Idempotency-Key', key())
      .send({ name: 'Home' });
    expect(created.status).toBe(201);
    const added = await t.http
      .post(`/v1/households/${created.body.id}/members`)
      .set(parent)
      .set('Idempotency-Key', key())
      .send({ personId: family.child.personId, label: 'daughter' });
    expect(added.status).toBe(201);
    // another adult in the household whom the parent holds no grant over
    const roommate = await createPersonFixture(t, { kind: 'adult', givenName: 'Roommate' });
    await t.db
      .insertInto('household_memberships')
      .values({
        id: newId(),
        organization_id: t.organizationId,
        household_id: created.body.id,
        person_id: roommate,
        label: null,
        added_by: json({ kind: 'system' }),
      })
      .execute();
    const res = await t.http.get('/v1/me/households').set(parent);
    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0]).toMatchObject({
      id: created.body.id,
      name: 'Home',
      otherMemberCount: 1,
    });
    expect(
      res.body.items[0].members.map(
        (m: { personId: string; isSelf: boolean; label: string | null }) => [
          m.personId,
          m.isSelf,
          m.label,
        ],
      ),
    ).toEqual([
      [family.adult.personId, true, null],
      [family.child.personId, false, 'daughter'],
    ]);
    expect(JSON.stringify(res.body)).not.toContain('Roommate');
  });
});
