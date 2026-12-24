import { newId, type PrivacyRequestDetail, type StaffRole } from '@sportspark/contracts';
import { json } from '@sportspark/db';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, type TestApp } from '../../../testing/test-app';
import { IdentityModule } from '../identity.module';
import { CodeMailsService } from '../services/code-mails.service';
import {
  authHeaderForAccount,
  authHeaderForPerson,
  createAccountFixture,
  createContactPointFixture,
  createPersonFixture,
  createRelationshipFixture,
  createStaffMemberFixture,
} from '../testing/identity-fixtures';

type Header = { Authorization: string };

/**
 * §4.14, §5 "Account deletion/request handling" (migrations 0132, 0133): a person asks for their
 * data to be deleted or copied and reads where it stands; staff answer. The whole deletion, on the
 * assembled application, is in `src/__tests__/journeys/privacy-erasure.spec.ts`.
 */
describe('requests to delete or copy data (§4.14)', () => {
  let t: TestApp;
  let manager: Header;
  let admin: Header;
  let desk: Header;

  const as = async (role: StaffRole) => {
    const member = await createStaffMemberFixture(t, { roles: [role] });
    return authHeaderForPerson(t, member.personId);
  };
  beforeAll(async () => {
    t = await createTestApp({
      imports: [IdentityModule],
      principalResolver: 'module',
      clockStart: '2026-11-06T15:00:00Z',
      env: { IDENTITY_PRIVACY_REQUEST_DAYS: '20' },
    });
    // As the communications module does when an email provider is configured.
    t.app.get(CodeMailsService).connect({ available: () => true, kick: () => undefined });
    manager = await as('general_manager');
    admin = await as('system_administrator');
    desk = await as('front_desk');
  });
  afterAll(async () => {
    await t.close();
  });

  const post = (path: string, header: Header, body: object = {}) =>
    t.http.post(`/v1${path}`).set(header).set('Idempotency-Key', `k-${newId()}`).send(body);
  const get = (path: string, header: Header) => t.http.get(`/v1${path}`).set(header);

  /** A parent with an account and an email, and their child; optionally a second parent. */
  async function family(options: { secondParent?: boolean } = {}) {
    const parentId = await createPersonFixture(t, { kind: 'adult' });
    const childId = await createPersonFixture(t, { kind: 'child' });
    await createAccountFixture(t, { personId: parentId });
    const email = `parent-${parentId}@example.test`;
    await createContactPointFixture(t, { personId: parentId, kind: 'email', value: email });
    await createRelationshipFixture(t, { actorPersonId: parentId, subjectPersonId: childId });
    let otherId: string | null = null;
    if (options.secondParent) {
      otherId = await createPersonFixture(t, { kind: 'adult' });
      await createAccountFixture(t, { personId: otherId });
      await createRelationshipFixture(t, { actorPersonId: otherId, subjectPersonId: childId });
    }
    return { parentId, childId, otherId, email, header: await authHeaderForPerson(t, parentId) };
  }

  it('§4.14: asking twice makes one request; the person reads its status and may take it back', async () => {
    const { header, parentId, childId } = await family();
    const first = await post('/me/privacy-requests', header, { kind: 'export' });
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({
      kind: 'export',
      scope: 'account',
      status: 'received',
      dueAt: '2026-11-26T15:00:00.000Z',
      revision: 1,
    });
    expect(first.body.people.map((p: { personId: string }) => p.personId).sort()).toEqual(
      [parentId, childId].sort(),
    );
    const again = await post('/me/privacy-requests', header, { kind: 'export' });
    expect(again.body.id).toBe(first.body.id);
    // The other kind is another request.
    const other = await post('/me/privacy-requests', header, { kind: 'delete' });
    expect(other.body.id).not.toBe(first.body.id);

    const withdrawn = await post(`/me/privacy-requests/${first.body.id}/withdraw`, header, {
      expectedRevision: 1,
    });
    expect(withdrawn.status).toBe(200);
    const mine = await get('/me/privacy-requests', header);
    expect(
      Object.fromEntries(
        mine.body.requests.map((r: { id: string; status: string }) => [r.id, r.status]),
      ),
    ).toEqual({ [first.body.id]: 'withdrawn', [other.body.id]: 'received' });
    // A finished request takes no further step, and nobody else can see or touch it.
    const twice = await post(`/me/privacy-requests/${first.body.id}/withdraw`, header, {
      expectedRevision: 2,
    });
    expect(twice.status).toBe(409);
    const stranger = await family();
    expect(
      (await post(`/me/privacy-requests/${other.body.id}/withdraw`, stranger.header, {})).status,
    ).toBe(404);
    // The withdrawn one is off the manager's Today.
    const cards = await t.db
      .selectFrom('operational_exceptions')
      .select(['affected_id', 'status'])
      .where('category', '=', 'identity.privacy_request')
      .where('affected_id', 'in', [first.body.id, other.body.id])
      .execute();
    expect(Object.fromEntries(cards.map((c) => [c.affected_id, c.status]))).toEqual({
      [first.body.id]: 'resolved',
      [other.body.id]: 'open',
    });
  });

  it('§4.14: a sign-in without a record can ask for itself to be deleted', async () => {
    const account = await createAccountFixture(t, { personId: null });
    const header = await authHeaderForAccount(t, account.id);
    const asked = await post('/me/privacy-requests', header, { kind: 'delete' });
    expect(asked.status).toBe(201);
    expect(asked.body.people).toEqual([]);
    const started = await post(`/privacy-requests/${asked.body.id}/start`, manager, {});
    expect(started.body.blockers).toEqual([]);
    const erased = await post(`/privacy-requests/${asked.body.id}/erase`, admin, {
      reason: 'Asked in the app',
    });
    expect(erased.status).toBe(200);
    expect(erased.body).toMatchObject({
      confirmation: 'not_sent',
      signIns: [{ subject: account.subject }],
    });
    expect((await get('/me/privacy-requests', header)).status).toBe(401);
  });

  it('SPK-IAM-002: a child another parent also looks after stays with that parent', async () => {
    const { header, parentId, childId, otherId } = await family({ secondParent: true });
    const options = (await get('/me/privacy-requests', header)).body.options;
    expect(options.children).toEqual([
      expect.objectContaining({ personId: childId, deletedWithAccount: false }),
    ]);
    // Not on one parent's word.
    const child = await post('/me/privacy-requests', header, {
      kind: 'delete',
      childPersonId: childId,
    });
    expect(child.status).toBe(409);
    expect(child.body.details).toMatchObject({ code: 'ANOTHER_GUARDIAN' });
    const account = await post('/me/privacy-requests', header, { kind: 'delete' });
    expect(account.body.people.map((p: { personId: string }) => p.personId)).toEqual([parentId]);
    // Somebody who only collects the child cannot ask about the child at all.
    const helper = await createPersonFixture(t, { kind: 'adult' });
    await createAccountFixture(t, { personId: helper });
    await createRelationshipFixture(t, {
      actorPersonId: helper,
      subjectPersonId: childId,
      kind: 'delegate',
      permissions: ['collect'],
    });
    const asked = await post('/me/privacy-requests', await authHeaderForPerson(t, helper), {
      kind: 'export',
      childPersonId: childId,
    });
    expect(asked.status).toBe(404);

    // Carried out: the parent is gone, the child and the other parent's access are untouched.
    await post(`/privacy-requests/${account.body.id}/start`, manager, {});
    const erased = await post(`/privacy-requests/${account.body.id}/erase`, admin, {
      reason: 'Asked in the app',
    });
    expect(erased.status).toBe(200);
    const left = await t.db
      .selectFrom('persons')
      .select(['id', 'erased_at'])
      .where('id', 'in', [parentId, childId, otherId as string])
      .execute();
    expect(
      Object.fromEntries(left.map((p) => [p.id === parentId ? 'parent' : p.id, !!p.erased_at])),
    ).toEqual({ parent: true, [childId]: false, [otherId as string]: false });
    const live = await t.db
      .selectFrom('access_grants')
      .select('actor_person_id')
      .distinct()
      .where('subject_person_id', '=', childId)
      .where('revoked_at', 'is', null)
      .execute();
    expect(live.map((g) => g.actor_person_id).sort()).toEqual([helper, otherId].sort());
  });

  it('§4.14: only a manager or administrator handles a request; the desk can write one down', async () => {
    const { parentId, header, email } = await family();
    const written = await post('/privacy-requests', desk, {
      personId: parentId,
      kind: 'delete',
      reason: 'Asked at the desk and showed an identity card',
    });
    expect(written.status).toBe(201);
    expect(written.body).toMatchObject({
      source: 'staff',
      requestedBy: { personId: parentId },
      status: 'received',
    });
    const id = written.body.id as string;
    expect((await get(`/privacy-requests/${id}`, desk)).status).toBe(404);
    expect((await get('/privacy-requests', desk)).status).toBe(404);
    expect((await get(`/privacy-requests/${id}`, header)).status).toBe(404);
    expect((await post(`/privacy-requests/${id}/start`, desk, {})).status).toBe(404);
    // The person sees the request the desk wrote down, and its answer.
    const mine = await get('/me/privacy-requests', header);
    expect(mine.body.requests.map((r: { id: string }) => r.id)).toEqual([id]);

    const declined = await post(`/privacy-requests/${id}/decline`, manager, {
      expectedRevision: 1,
      answer: 'You asked us to keep the account after all.',
    });
    expect(declined.status).toBe(200);
    expect(declined.body).toMatchObject({
      status: 'declined',
      answer: 'You asked us to keep the account after all.',
    });
    expect((await get('/me/privacy-requests', header)).body.requests[0]).toMatchObject({
      status: 'declined',
      answer: 'You asked us to keep the account after all.',
    });
    // It is also emailed, once (sending itself belongs to communications).
    const mails = await t.db
      .selectFrom('identity_code_mails')
      .select(['recipient_email', 'body'])
      .where('purpose', '=', 'privacy_request')
      .where('reference_id', '=', id)
      .execute();
    expect(mails).toEqual([
      { recipient_email: email, body: expect.stringContaining('keep the account after all') },
    ]);
    const events = await t.db
      .selectFrom('outbox_events')
      .select('payload')
      .where('event_type', '=', 'identity.privacy_request_changed')
      .where('aggregate_id', '=', id)
      .orderBy('id')
      .execute();
    expect(events.map((e) => (e.payload as { status: string }).status)).toEqual([
      'received',
      'declined',
    ]);
  });

  it('§4.14: the copy is made only for a request that is being handled, holds their data, and is audited', async () => {
    const { header, parentId, childId, email } = await family();
    const asked = await post('/me/privacy-requests', header, { kind: 'export' });
    const id = asked.body.id as string;
    expect((await get(`/privacy-requests/${id}/data`, manager)).status).toBe(409);
    await post(`/privacy-requests/${id}/start`, manager, { expectedRevision: 1 });
    const copy = await get(`/privacy-requests/${id}/data`, manager);
    expect(copy.status).toBe(200);
    expect(copy.body.people.map((p: { personId: string }) => p.personId).sort()).toEqual(
      [parentId, childId].sort(),
    );
    expect(JSON.stringify(copy.body.sections)).toContain(email);
    const reads = await t.db
      .selectFrom('audit_records')
      .select('details')
      .where('target_id', '=', id)
      .where(sql<string>`details ->> 'operation'`, '=', 'copy')
      .execute();
    expect(reads).toHaveLength(1);
    expect(JSON.stringify(reads)).not.toContain(email);
    // A copy is not a deletion: the erasure command refuses it.
    const erase = await post(`/privacy-requests/${id}/erase`, admin, { reason: 'By mistake' });
    expect(erase.body.details).toMatchObject({ code: 'NOT_A_DELETION' });
    const done = await post(`/privacy-requests/${id}/complete`, manager, {
      expectedRevision: 2,
      answer: 'Handed over at the desk.',
    });
    expect(done.body).toMatchObject({ status: 'completed' });
    // §4.14: the answer reaches the person, who may never open that page of the app again.
    const mails = await t.db
      .selectFrom('identity_code_mails')
      .select(['recipient_email', 'body'])
      .where('purpose', '=', 'privacy_request')
      .where('reference_id', '=', id)
      .execute();
    expect(mails).toEqual([
      { recipient_email: email, body: expect.stringContaining('Handed over at the desk.') },
    ]);
    expect(mails[0]!.body).toContain('a copy of your data');
    expect(mails[0]!.body).not.toContain('could not');
  });

  it('§4.7: a deletion is refused before the review, while an access review is open, and without the right role', async () => {
    const { header, parentId } = await family();
    const asked = await post('/me/privacy-requests', header, { kind: 'delete' });
    const id = asked.body.id as string;
    const early = await post(`/privacy-requests/${id}/erase`, admin, { reason: 'Too early' });
    expect(early.status).toBe(409);
    expect(early.body.code).toBe('INVALID_TRANSITION');
    expect(
      (await post(`/privacy-requests/${id}/complete`, manager, { answer: 'Done' })).body.details,
    ).toMatchObject({ code: 'DELETION_NOT_CARRIED_OUT' });
    await post(`/privacy-requests/${id}/start`, manager, {});
    await t.db
      .insertInto('access_reviews')
      .values({
        id: newId(),
        organization_id: t.organizationId,
        subject_person_id: parentId,
        opened_by: json({ kind: 'system' }),
        reason: 'A question about who this account belongs to',
        owner_role: 'general_manager',
        effective_from: t.clock.now(),
      })
      .execute();
    const held = await post(`/privacy-requests/${id}/erase`, admin, { reason: 'Reviewed' });
    expect(held.status).toBe(409);
    expect(held.body.details.blockers.map((b: { code: string }) => b.code)).toEqual([
      'ACCESS_REVIEW_OPEN',
    ]);
    expect((await post(`/privacy-requests/${id}/erase`, manager, { reason: 'x' })).status).toBe(
      404,
    );
    const detail = (await get(`/privacy-requests/${id}`, manager)).body as PrivacyRequestDetail;
    expect(detail.blockers).toEqual([
      expect.objectContaining({ code: 'ACCESS_REVIEW_OPEN', text: expect.any(String) }),
    ]);
  });

  it('§4.10: a deletion that waited too long for a record in use removes nothing, says so and can be tried again', async () => {
    const { header, parentId } = await family();
    const id = (await post('/me/privacy-requests', header, { kind: 'delete' })).body.id as string;
    await post(`/privacy-requests/${id}/start`, manager, {});
    // What the database answers when another transaction holds the row for longer than the limit.
    await sql`create function test_row_in_use() returns trigger language plpgsql as
      $$ begin raise exception 'canceling statement due to lock timeout' using errcode = '55P03'; end $$`.execute(
      t.db,
    );
    await sql`create trigger zz_test_row_in_use before update on persons
      for each row execute function test_row_in_use()`.execute(t.db);
    const busy = await post(`/privacy-requests/${id}/erase`, admin, { reason: 'Reviewed' });
    await sql`drop trigger zz_test_row_in_use on persons`.execute(t.db);
    await sql`drop function test_row_in_use()`.execute(t.db);
    expect(busy.status).toBe(409);
    expect(busy.body).toMatchObject({
      code: 'RESOURCE_CONFLICT',
      details: { code: 'ERASURE_BUSY' },
      message: expect.stringContaining('Nothing was deleted'),
    });
    const person = await t.db
      .selectFrom('persons')
      .select('given_name')
      .where('id', '=', parentId)
      .executeTakeFirstOrThrow();
    expect(person.given_name).not.toBe('Removed');
    expect(
      await t.db
        .selectFrom('privacy_erasures')
        .select('id')
        .where('request_id', '=', id)
        .executeTakeFirst(),
    ).toBeUndefined();
    const again = await post(`/privacy-requests/${id}/erase`, admin, { reason: 'Reviewed' });
    expect(again.status).toBe(200);
    expect(again.body.request.status).toBe('completed');
  });

  it('§4.7: the database keeps what was asked, refuses a step the states do not allow, and removes nothing outside a reviewed deletion', async () => {
    const { header, parentId, childId } = await family();
    const asked = await post('/me/privacy-requests', header, { kind: 'delete' });
    const id = asked.body.id as string;
    const update = (set: object) =>
      t.db
        .updateTable('privacy_requests')
        .set(set as never)
        .where('id', '=', id)
        .execute();
    await expect(update({ kind: 'export' })).rejects.toThrow(/keeps what was asked/);
    await expect(
      update({ status: 'completed', started_at: t.clock.now(), started_by: json({}) }),
    ).rejects.toThrow(/cannot go from received to completed/);
    await expect(
      t.db.deleteFrom('privacy_requests').where('id', '=', id).execute(),
    ).rejects.toThrow(/cannot be deleted/);
    await expect(
      t.db.deleteFrom('privacy_request_subjects').where('request_id', '=', id).execute(),
    ).rejects.toThrow(/append-only/);

    // An erasure cannot be opened for a request nobody reviewed.
    const open = (requestId: string) =>
      sql`insert into privacy_erasures
            (id, organization_id, request_id, person_ids, account_ids, actor, started_at)
          values (${newId()}, ${t.organizationId}, ${requestId}, ${[parentId]}, '{}', '{}'::jsonb, now())`;
    await expect(open(id).execute(t.db)).rejects.toThrow(/has been reviewed/);
    // Without one, the function that removes text refuses.
    await expect(
      sql`select privacy_erase_text(${t.organizationId}::uuid, 'audit_records', null, '{}'::uuid[],
            '{}'::uuid[], '{}'::text[], '{reason}'::text[], '[]'::jsonb, '{}'::text[], 'x', false)`.execute(
        t.db,
      ),
    ).rejects.toThrow(/while a reviewed deletion/);
    // With one, an append-only row still takes nothing but the removal of a listed column's words.
    await post(`/privacy-requests/${id}/start`, manager, {});
    await expect(
      t.db.transaction().execute(async (trx) => {
        await open(id).execute(trx);
        await sql`update audit_records set reason = 'rewritten' where target_id = ${id}`.execute(
          trx,
        );
      }),
    ).rejects.toThrow(/append-only/);
    await expect(
      t.db.transaction().execute(async (trx) => {
        await open(id).execute(trx);
        await sql`update audit_records set action = '[removed]' where target_id = ${id}`.execute(
          trx,
        );
      }),
    ).rejects.toThrow(/append-only/);

    // A deleted record stays deleted, and cannot be read or found.
    expect(
      (await post(`/privacy-requests/${id}/erase`, admin, { reason: 'Reviewed' })).status,
    ).toBe(200);
    await expect(
      t.db.updateTable('persons').set({ given_name: 'Back' }).where('id', '=', childId).execute(),
    ).rejects.toThrow(/was deleted on request/);
    expect((await get(`/people/${childId}`, manager)).status).toBe(404);
  });

  it('§4.14: whoever asked is named first, also when the child has the older record', async () => {
    const childId = await createPersonFixture(t, { kind: 'child' });
    const parentId = await createPersonFixture(t, { kind: 'adult' });
    await createAccountFixture(t, { personId: parentId });
    await createRelationshipFixture(t, { actorPersonId: parentId, subjectPersonId: childId });
    const header = await authHeaderForPerson(t, parentId);
    const asked = await post('/me/privacy-requests', header, { kind: 'export' });
    expect(asked.body.people.map((p: { personId: string }) => p.personId)).toEqual([
      parentId,
      childId,
    ]);
  });

  it('§4.10: the desk that writes a request down is not told what has to be settled first', async () => {
    const { parentId, childId } = await family();
    await post('/access-reviews', manager, {
      subjectPersonId: childId,
      reason: 'Two adults disagree about who picks the child up',
      ownerRole: 'general_manager',
      parties: [],
    });
    const written = await post('/privacy-requests', desk, {
      personId: parentId,
      kind: 'delete',
      reason: 'Asked at the desk and showed an identity card',
    });
    expect(written.status).toBe(201);
    expect(written.body).not.toHaveProperty('blockers');
    expect(JSON.stringify(written.body)).not.toMatch(/review/i);
    // The person who handles it is told.
    const detail = await get(`/privacy-requests/${written.body.id}`, manager);
    expect(detail.body.blockers.map((b: { code: string }) => b.code)).toEqual([
      'ACCESS_REVIEW_OPEN',
    ]);
  });

  it("SPK-IAM-002: a request is written down for the adult who asks, about one child if they say so, never under the child's own record", async () => {
    const { parentId, childId } = await family();
    const reason = 'Asked by phone, called back on the number we have';
    const underTheChild = await post('/privacy-requests', desk, {
      personId: childId,
      kind: 'delete',
      reason,
    });
    expect(underTheChild.status).toBe(400);
    expect(underTheChild.body.details).toMatchObject({ code: 'ASKED_BY_AN_ADULT' });
    const aboutTheChild = await post('/privacy-requests', desk, {
      personId: parentId,
      childPersonId: childId,
      kind: 'delete',
      reason,
    });
    expect(aboutTheChild.status).toBe(201);
    expect(aboutTheChild.body).toMatchObject({
      scope: 'child',
      requestedBy: { personId: parentId },
      people: [{ personId: childId }],
    });
  });

  it('SPK-IAM-005: a parent whose access is paused gets no copy of the child; whoever handles it is told', async () => {
    const { header, parentId, childId } = await family();
    const before = await post('/me/privacy-requests', header, { kind: 'export' });
    expect(before.body.people).toHaveLength(2);
    const review = await post('/access-reviews', manager, {
      subjectPersonId: childId,
      reason: 'A court order was handed in',
      ownerRole: 'general_manager',
      parties: [],
    });
    const paused = await post(`/access-reviews/${review.body.id}/decisions`, manager, {
      kind: 'restrict',
      actorPersonId: parentId,
      note: 'Until the order is read',
      expectedRevision: review.body.revision,
    });
    expect(paused.status).toBe(201);
    expect((await get(`/people/${childId}`, header)).status).toBe(404);

    // A request made before the pause: the copy leaves the child out, and says so to staff.
    const id = before.body.id as string;
    const started = await post(`/privacy-requests/${id}/start`, manager, {});
    expect(started.body.leftOut.map((p: { personId: string }) => p.personId)).toEqual([childId]);
    const copy = await get(`/privacy-requests/${id}/data`, manager);
    expect(copy.status).toBe(200);
    expect(copy.body.people.map((p: { personId: string }) => p.personId)).toEqual([parentId]);
    const child = await t.db
      .selectFrom('persons')
      .select(['given_name', 'family_name'])
      .where('id', '=', childId)
      .executeTakeFirstOrThrow();
    expect(JSON.stringify(copy.body)).not.toContain(`"${child.given_name}"`);
    // Nothing about the child is offered while it lasts.
    expect((await get('/me/privacy-requests', header)).body.options.children).toEqual([]);
    for (const kind of ['export', 'delete']) {
      const asked = await post('/me/privacy-requests', header, { kind, childPersonId: childId });
      expect(asked.status).toBe(404);
    }
    // Deleting the account would leave the child without anybody: that still has to be settled.
    const account = await post('/me/privacy-requests', header, { kind: 'delete' });
    expect(account.body.people.map((p: { personId: string }) => p.personId)).toEqual([parentId]);
    const detail = await get(`/privacy-requests/${account.body.id}`, manager);
    expect(detail.body.blockers.map((b: { code: string }) => b.code)).toContain('CHILD_LEFT_ALONE');
  });

  it("§4.14: deleting one child's record leaves nothing of the child, and leaves the parent's own account and address alone", async () => {
    const { header, parentId, childId, email } = await family();
    await t.db
      .updateTable('persons')
      .set({ given_name: 'Wrenley', family_name: 'Ostrander' })
      .where('id', '=', childId)
      .execute();
    // The desk typed the parent's own address on the child's record as well.
    await createContactPointFixture(t, { personId: childId, kind: 'email', value: email });
    const elsewhere = await post('/people', desk, {
      kind: 'adult',
      givenName: 'Robin',
      familyName: 'Quartermain',
      reason: `Asked for by ${email}`,
    });
    // An invitation about the child whose email has not left yet.
    const invited = await post('/invitations', header, {
      recipientContact: { kind: 'email', value: 'helper@example.test' },
      scope: { type: 'person', personId: childId },
      relationshipKind: 'caregiver',
      requestedPermissions: ['collect'],
    });
    expect(invited.status).toBe(201);
    const asked = await post('/me/privacy-requests', header, {
      kind: 'delete',
      childPersonId: childId,
      note: 'Wrenley no longer plays here',
    });
    const id = asked.body.id as string;
    await post(`/privacy-requests/${id}/start`, manager, {});
    const erased = await post(`/privacy-requests/${id}/erase`, admin, { reason: 'Reviewed' });
    expect(erased.status).toBe(200);
    expect(erased.body.request.note).toBe('[removed]');

    const request = await t.db
      .selectFrom('privacy_requests')
      .select('note')
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    expect(request.note).toBe('[removed]');
    // The parent still has the address, and what is written about them still says it.
    expect(
      await t.db
        .selectFrom('contact_points')
        .select('value')
        .where('person_id', 'in', [parentId, childId])
        .execute(),
    ).toEqual([{ value: email }]);
    const written = await t.db
      .selectFrom('audit_records')
      .select('reason')
      .where('target_id', '=', elsewhere.body.id)
      .execute();
    expect(written.map((r) => r.reason)).toContain(`Asked for by ${email}`);
    // The invitation cannot be used any more, so its email is not sent.
    const mails = await t.db
      .selectFrom('identity_code_mails')
      .select(['purpose', 'status', 'subject', 'body'])
      .where('reference_id', 'in', [invited.body.id, id])
      .orderBy('purpose')
      .execute();
    expect(mails.map((m) => [m.purpose, m.status])).toEqual([
      ['person_invitation', 'withdrawn'],
      ['privacy_request', 'queued'],
    ]);
    // What the parent is told is true for them: they can still sign in.
    const told = mails[1]!;
    expect(told.body).toContain('Your own account stays');
    expect(`${told.subject} ${told.body}`).not.toMatch(/no longer sign in|This email address|Wren/);
    expect((await get('/me/privacy-requests', header)).status).toBe(200);
  });

  it("SPK-ENTRY-004, §4.14: a deleted child's emergency contacts go with it, and nobody adds one afterwards", async () => {
    const { header, childId } = await family();
    const save = (expectedRevision: number) =>
      t.http
        .put(`/v1/people/${childId}/emergency-contacts`)
        .set(header)
        .set('Idempotency-Key', `k-${newId()}`)
        .send({
          expectedRevision,
          contacts: [{ name: 'Imogen Fairweather', phone: '702-555-0171', relationship: 'aunt' }],
        });
    expect((await save(0)).status).toBe(200);
    const copy = (
      await post('/me/privacy-requests', header, { kind: 'export', childPersonId: childId })
    ).body.id as string;
    await post(`/privacy-requests/${copy}/start`, manager, {});
    expect(JSON.stringify((await get(`/privacy-requests/${copy}/data`, manager)).body)).toContain(
      'Imogen Fairweather',
    );
    const id = (
      await post('/me/privacy-requests', header, { kind: 'delete', childPersonId: childId })
    ).body.id as string;
    await post(`/privacy-requests/${id}/start`, manager, {});
    const erased = await post(`/privacy-requests/${id}/erase`, admin, { reason: 'Reviewed' });
    expect(erased.status, JSON.stringify(erased.body)).toBe(200);
    expect(erased.body.removed).toMatchObject({ person_emergency_contacts: 1 });
    const left = () =>
      t.db
        .selectFrom('person_emergency_contacts')
        .select('id')
        .where('person_id', '=', childId)
        .execute();
    expect(await left()).toEqual([]);
    expect((await save(1)).status).toBeGreaterThanOrEqual(400);
    // The database refuses it too, whichever command forgets to look.
    await expect(
      t.db
        .insertInto('person_emergency_contacts')
        .values({
          id: newId(),
          organization_id: t.organizationId,
          person_id: childId,
          position: 1,
          name: 'Too Late',
          phone: '702-555-0172',
          relationship: 'uncle',
        })
        .execute(),
    ).rejects.toThrow(/was deleted on request/);
    expect(await left()).toEqual([]);
  });

  it("SPK-ENTRY-004, §4.14: somebody on another child's emergency list is taken off it by that family first", async () => {
    const leaving = await family();
    await createContactPointFixture(t, {
      personId: leaving.parentId,
      kind: 'phone',
      value: '+17025550173',
    });
    const staying = await family();
    const save = (expectedRevision: number, phone: string) =>
      t.http
        .put(`/v1/people/${staying.childId}/emergency-contacts`)
        .set(staying.header)
        .set('Idempotency-Key', `k-${newId()}`)
        .send({
          expectedRevision,
          contacts: [{ name: 'A friend', phone, relationship: 'friend' }],
        });
    expect((await save(0, '(702) 555-0173')).status).toBe(200);
    const id = (await post('/me/privacy-requests', leaving.header, { kind: 'delete' })).body
      .id as string;
    const started = await post(`/privacy-requests/${id}/start`, manager, {});
    expect(started.body.blockers).toMatchObject([
      { code: 'EMERGENCY_CONTACT', person: { personId: staying.childId } },
    ]);
    const refused = await post(`/privacy-requests/${id}/erase`, admin, { reason: 'Reviewed' });
    expect(refused.status).toBe(409);
    expect((await save(1, '702-555-0174')).status).toBe(200);
    const erased = await post(`/privacy-requests/${id}/erase`, admin, { reason: 'Reviewed' });
    expect(erased.status, JSON.stringify(erased.body)).toBe(200);
  });

  it('§4.7: nothing is attached to a deleted record, whoever asks', async () => {
    const { header, parentId } = await family();
    const id = (await post('/me/privacy-requests', header, { kind: 'delete' })).body.id as string;
    await post(`/privacy-requests/${id}/start`, manager, {});
    await post(`/privacy-requests/${id}/erase`, admin, { reason: 'Reviewed' });
    const review = await post('/access-reviews', manager, {
      subjectPersonId: parentId,
      reason: 'Too late',
      ownerRole: 'general_manager',
      parties: [],
    });
    expect(review.status).toBe(404);
    const request = await post('/privacy-requests', desk, {
      personId: parentId,
      kind: 'export',
      reason: 'Asked at the desk',
    });
    expect(request.status).toBe(404);
    // The database refuses it too, whichever command forgets to look.
    const by = json({ kind: 'system' });
    await expect(
      t.db
        .insertInto('contact_points')
        .values({
          id: newId(),
          organization_id: t.organizationId,
          person_id: parentId,
          kind: 'phone',
          value: '+17025550166',
        } as never)
        .execute(),
    ).rejects.toThrow(/was deleted on request/);
    const other = await createPersonFixture(t, { kind: 'adult' });
    for (const [actor, subject] of [
      [parentId, other],
      [other, parentId],
    ] as const) {
      await expect(
        t.db
          .insertInto('relationships')
          .values({
            id: newId(),
            organization_id: t.organizationId,
            actor_person_id: actor,
            subject_person_id: subject,
            kind: 'delegate',
            effective_from: t.clock.now(),
            created_by: by,
          } as never)
          .execute(),
      ).rejects.toThrow(/was deleted on request/);
    }
  });

  it('§4.14: a copy about several people says whose each record is, in the order it is read', async () => {
    const { header, parentId, childId } = await family();
    const second = await createPersonFixture(t, { kind: 'child', givenName: 'Ione' });
    await createRelationshipFixture(t, { actorPersonId: parentId, subjectPersonId: second });
    for (const [person, body] of [
      [childId, 'Nuts'],
      [second, 'Bee stings'],
    ] as const) {
      expect(
        (await post(`/people/${person}/care-notes`, header, { kind: 'allergy', body })).status,
      ).toBe(201);
    }
    const id = (await post('/me/privacy-requests', header, { kind: 'export' })).body.id as string;
    await post(`/privacy-requests/${id}/start`, manager, {});
    const copy = (await get(`/privacy-requests/${id}/data`, manager)).body;
    const nameOf = (personId: string) =>
      copy.people.find((p: { personId: string }) => p.personId === personId).name;
    const notes = copy.sections.find((s: { title: string }) => s.title === 'Care notes').rows;
    expect(notes.map((r: { person: string; body: string }) => [r.person, r.body])).toEqual([
      [nameOf(childId), 'Nuts'],
      [nameOf(second), 'Bee stings'],
    ]);
    expect(Object.keys(notes[0])).toEqual(['person', 'kind', 'body', 'recordedAt', 'status']);
  });

  it('§4.14: a copy too long for one page holds the latest records and says that it is not all', async () => {
    const { header, parentId } = await family();
    await sql`insert into contact_points (id, organization_id, person_id, kind, value, is_primary)
      select ('ffffffff-0000-7000-8000-' || lpad(to_hex(i), 12, '0'))::uuid, ${t.organizationId},
             ${parentId}, 'email', 'copy-' || i || '@example.test', false
        from generate_series(1, 2050) i`.execute(t.db);
    const id = (await post('/me/privacy-requests', header, { kind: 'export' })).body.id as string;
    await post(`/privacy-requests/${id}/start`, manager, {});
    const copy = await get(`/privacy-requests/${id}/data`, manager);
    const contacts = copy.body.sections.find((s: { title: string }) =>
      s.title.startsWith('Email addresses'),
    );
    expect(contacts.title).toBe(
      'Email addresses and phone numbers (the latest 2000, there are more)',
    );
    expect(contacts.rows).toHaveLength(2000);
    const text = JSON.stringify(contacts.rows);
    expect(text).toContain('copy-2050@example.test');
    expect(text).not.toContain('copy-1@example.test');
  });

  it('SPK-IAM-007: a record merged after the request is copied and deleted with it, and the email still goes out', async () => {
    const { header, parentId, email } = await family();
    const survivor = await createPersonFixture(t, { kind: 'adult' });
    const id = (await post('/me/privacy-requests', header, { kind: 'delete' })).body.id as string;
    const flagged = await post('/duplicate-candidates', admin, {
      personAId: parentId,
      personBId: survivor,
      reasons: ['desk'],
    });
    const merged = await post(`/duplicate-candidates/${flagged.body.id}/merge`, admin, {
      survivorPersonId: survivor,
      reason: 'The same person twice',
    });
    expect(merged.status).toBe(201);
    await post(`/privacy-requests/${id}/start`, manager, {});
    const erased = await post(`/privacy-requests/${id}/erase`, admin, { reason: 'Reviewed' });
    expect(erased.status).toBe(200);
    expect(erased.body.confirmation).toBe('queued');
    const mail = await t.db
      .selectFrom('identity_code_mails')
      .select('recipient_email')
      .where('reference_id', '=', id)
      .execute();
    expect(mail).toEqual([{ recipient_email: email }]);
    const people = await t.db
      .selectFrom('persons')
      .select('given_name')
      .where('id', 'in', [parentId, survivor])
      .execute();
    expect(people).toEqual([{ given_name: 'Removed' }, { given_name: 'Removed' }]);
  });

  it('§4.9: what somebody saves while the deletion runs is refused, not left on the deleted record', async () => {
    for (let round = 0; round < 4; round += 1) {
      const { header, parentId } = await family();
      const id = (await post('/me/privacy-requests', header, { kind: 'delete' })).body.id as string;
      await post(`/privacy-requests/${id}/start`, manager, {});
      const during = (path: string, as: Header, body: object) =>
        new Promise<number>((resolve, reject) => {
          setTimeout(() => {
            post(path, as, body).then((r) => resolve(r.status), reject);
          }, round * 25);
        });
      const [erased, ...saved] = await Promise.all([
        post(`/privacy-requests/${id}/erase`, admin, { reason: 'Reviewed' }).then((r) => r.status),
        during(`/people/${parentId}/contact-points`, desk, {
          kind: 'phone',
          value: `+1702555017${round}`,
          reason: 'Called about a change',
        }),
        during(`/people/${parentId}/care-notes`, header, {
          kind: 'allergy',
          body: 'Written while the deletion ran',
        }),
        during('/households', header, { name: 'Written while the deletion ran' }),
        during('/invitations', manager, {
          recipientContact: { kind: 'email', value: 'late@example.test' },
          scope: { type: 'person', personId: parentId },
          relationshipKind: 'delegate',
          requestedPermissions: ['view'],
        }),
      ]);
      expect(erased).toBe(200);
      // Saved first and then deleted with the rest, or refused.
      for (const status of saved) expect([201, 401, 404, 409]).toContain(status);
      const left = {
        contacts: await t.db
          .selectFrom('contact_points')
          .select('value')
          .where('person_id', '=', parentId)
          .execute(),
        notes: await t.db
          .selectFrom('person_care_notes')
          .select('body')
          .where('person_id', '=', parentId)
          .where('body', 'like', '%while the deletion%')
          .execute(),
        households: await t.db
          .selectFrom('household_memberships')
          .select('id')
          .where('person_id', '=', parentId)
          .execute(),
        invitations: await t.db
          .selectFrom('invitations')
          .select('id')
          .where('scope_person_id', '=', parentId)
          .where('status', '=', 'pending')
          .execute(),
      };
      expect(left).toEqual({ contacts: [], notes: [], households: [], invitations: [] });
    }
  });
});
