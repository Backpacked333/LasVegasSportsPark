/**
 * §4.14, DEC-091, SPK-IAM-006: a role that needs the second sign-in step does nothing without it,
 * the inbox included. A protected notice addressed to that role is served only to a sign-in that
 * carries the role; the person's own notices stay where they are.
 */
import { newId } from '@sportspark/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, type TestApp } from '../../../testing';
import { createStaffMemberFixture } from '../../identity';
import { CommunicationsModule } from '../communications.module';
import { dispatchOutbox } from '../testing/communications-fixtures';
import { withDeclaredPortDoubles } from './support';

const PASSWORD_ONLY = { aal: 'aal1', amr: [{ method: 'password', timestamp: 1798079201 }] };
const SECOND_STEP = { aal: 'aal2', amr: [{ method: 'totp', timestamp: 1798079201 }] };

describe('§4.14, DEC-091, SPK-IAM-006: notices addressed to a role that needs the second step', () => {
  let t: TestApp;
  let composer: { Authorization: string };

  beforeAll(async () => {
    t = await createTestApp({
      configure: withDeclaredPortDoubles,
      imports: [CommunicationsModule],
      principalResolver: 'module',
      env: { AUTH_SECOND_STEP_CLAIMS: 'aal=aal2,amr=mfa' },
    });
    const staff = await createStaffMemberFixture(t, { roles: ['program_manager'] });
    composer = await signIn(staff.accountId, PASSWORD_ONLY);
  });
  afterAll(async () => {
    await t?.close();
  });

  async function signIn(accountId: string, claims: Record<string, unknown>) {
    const { subject } = await t.db
      .selectFrom('accounts')
      .select('subject')
      .where('id', '=', accountId)
      .executeTakeFirstOrThrow();
    const token = await t.identityProvider.mint({ subject, sessionId: newId(), extra: claims });
    return { Authorization: `Bearer ${token}` };
  }

  /** Composes and sends a protected notice over the API, and has it delivered. */
  async function tell(audience: Record<string, unknown>, title: string): Promise<void> {
    const created = await t.http
      .post('/v1/notifications')
      .set(composer)
      .set('Idempotency-Key', newId())
      .send({
        kind: 'staff_broadcast',
        category: 'operational',
        audience,
        title,
        body: 'Read this before the shift.',
        protected: true,
      });
    expect(created.status).toBe(201);
    const sent = await t.http
      .post(`/v1/notifications/${created.body.id}/send`)
      .set(composer)
      .set('Idempotency-Key', newId())
      .send({ expectedRevision: created.body.revision });
    expect(sent.status).toBeLessThan(300);
    await dispatchOutbox(t.app);
  }

  it('is not in the inbox, the badge or a read command of a password-only sign-in, and is with the second step', async () => {
    const manager = await createStaffMemberFixture(t, { roles: ['general_manager'] });
    const passwordOnly = await signIn(manager.accountId, PASSWORD_ONLY);
    const whole = await signIn(manager.accountId, SECOND_STEP);
    await tell({ staffRoles: ['general_manager'] }, 'For the general manager');
    await tell({ subjectPersonIds: [manager.personId] }, 'For you');

    const titles = async (auth: { Authorization: string }) =>
      (await t.http.get('/v1/me/inbox').set(auth)).body.items.map(
        (i: { title: string }) => i.title,
      );
    const unread = async (auth: { Authorization: string }) =>
      (await t.http.get('/v1/me/inbox/unread-count').set(auth)).body.unread;
    expect(await titles(passwordOnly)).toEqual(['For you']);
    expect(await unread(passwordOnly)).toBe(1);
    expect((await titles(whole)).sort()).toEqual(['For the general manager', 'For you']);
    expect(await unread(whole)).toBe(2);

    const item = (await t.http.get('/v1/me/inbox').set(whole)).body.items.find(
      (i: { title: string }) => i.title === 'For the general manager',
    );
    const act = (verb: 'read' | 'acknowledge', auth: { Authorization: string }) =>
      t.http
        .post(`/v1/me/inbox/${item.attemptId}/${verb}`)
        .set(auth)
        .set('Idempotency-Key', newId())
        .send({ expectedRevision: item.revision });
    for (const verb of ['read', 'acknowledge'] as const) {
      expect((await act(verb, passwordOnly)).status).toBe(404);
    }
    expect((await act('read', whole)).status).toBe(200);
  });

  it('a notice for several roles is served to a sign-in that carries one of them', async () => {
    const both = await createStaffMemberFixture(t, { roles: ['general_manager'] });
    await createStaffMemberFixture(t, { personId: both.personId, roles: ['coach'] });
    const passwordOnly = await signIn(both.accountId, PASSWORD_ONLY);
    await tell({ staffRoles: ['general_manager', 'coach'] }, 'For managers and coaches');
    await tell({ staffRoles: ['general_manager'] }, 'For managers alone');
    const inbox = await t.http.get('/v1/me/inbox').set(passwordOnly);
    expect(inbox.body.items.map((i: { title: string }) => i.title)).toEqual([
      'For managers and coaches',
    ]);
  });

  it('a role that needs no second step reads its notices with a password alone', async () => {
    const coach = await createStaffMemberFixture(t, { roles: ['coach'] });
    await tell({ staffRoles: ['coach'] }, 'For the coaches');
    const inbox = await t.http
      .get('/v1/me/inbox')
      .set(await signIn(coach.accountId, PASSWORD_ONLY));
    expect(inbox.body.items.map((i: { title: string }) => i.title)).toEqual(['For the coaches']);
  });
});
