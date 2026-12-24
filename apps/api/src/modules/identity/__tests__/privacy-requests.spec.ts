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
});
