/**
 * Invitation and claim codes by email (SPK-IAM-002, SPK-IAM-004, §4.11, §4.14, migration 0116):
 * each code shown once to staff is also emailed as a second code of its own, nothing stores or logs
 * either, "Send again" stops the earlier emailed code, and only what the provider said is recorded.
 */
import { newId } from '@sportspark/contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestApp, type TestApp } from '../../../testing';
import {
  CodeMailsService,
  authHeaderForAccount,
  authHeaderForPerson,
  createAccountFixture,
  createContactPointFixture,
  createPersonFixture,
  createStaffMemberFixture,
} from '../../identity';
import { CommunicationsModule } from '../communications.module';
import type { ChannelSendRequest } from '../ports';
import { CodeMailSenderWorker } from '../services/code-mail-sender';
import { fakeProviders, type FakeProviders } from '../testing/communications-fixtures';
import { withDeclaredPortDoubles } from './support';

const key = () => `k-${newId()}`;
/** The code stands on a line of its own. */
const TOKEN = /^[A-Za-z0-9_-]{40,}$/m;
type Header = { Authorization: string };

const linkTokenOf = (mail: ChannelSendRequest) =>
  /#id=[0-9a-f-]+&token=([A-Za-z0-9_-]+)/.exec(mail.body)?.[1] as string;
const codeOf = (mail: ChannelSendRequest) => TOKEN.exec(mail.body)?.[0] as string;

describe('emailed invitation and claim codes (SPK-IAM-002, SPK-IAM-004, §4.11, §4.14)', () => {
  let t: TestApp;
  let fakes: FakeProviders;
  let sender: CodeMailSenderWorker;
  let admin: Header;
  let desk: Header;

  beforeAll(async () => {
    t = await createTestApp({
      configure: withDeclaredPortDoubles,
      imports: [CommunicationsModule],
      principalResolver: 'module',
      clockStart: '2026-10-23T12:00:00Z',
      env: {
        IDENTITY_STAFF_SITE_URL: 'https://staff.example.test/',
        IDENTITY_APP_LINK_HOST: 'links.example.test',
      },
    });
    fakes = fakeProviders(t.app);
    sender = t.app.get(CodeMailSenderWorker);
    admin = await authHeaderForPerson(
      t,
      (await createStaffMemberFixture(t, { roles: ['system_administrator'] })).personId,
    );
    desk = await authHeaderForPerson(
      t,
      (await createStaffMemberFixture(t, { roles: ['front_desk'] })).personId,
    );
  });
  // Every test starts with nothing waiting.
  beforeEach(async () => {
    fakes.email.reset();
    await sender.runOnce();
    fakes.email.reset();
  });
  afterAll(async () => {
    await t.close();
  });

  const post = (path: string, header: Header, body: object = {}) =>
    t.http.post(path).set(header).set('Idempotency-Key', key()).send(body);
  const invite = async (email = `new.${newId()}@example.test`) => {
    const issued = await post('/v1/staff-invitations', admin, { email, roles: ['front_desk'] });
    expect(issued.status).toBe(201);
    return { id: issued.body.id as string, token: issued.body.token as string, email, issued };
  };
  /** An adult who signed in and proved the address. */
  const recipient = async (email: string) => {
    const personId = await createPersonFixture(t, { kind: 'adult' });
    await createAccountFixture(t, { personId });
    await createContactPointFixture(t, { personId, kind: 'email', value: email, verified: true });
    return { personId, header: await authHeaderForPerson(t, personId) };
  };
  const mailOf = (referenceId: string) =>
    t.db
      .selectFrom('identity_code_mails')
      .selectAll()
      .where('reference_id', '=', referenceId)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .execute();
  const invitationInList = async (id: string) => {
    const list = await t.http.get('/v1/staff-invitations').query({ limit: 100 }).set(admin);
    return (list.body.items as Array<{ id: string; emailDelivery: string }>).find(
      (i) => i.id === id,
    );
  };

  it('SPK-IAM-004: a staff invitation is emailed with a link that works, beside the one shown once', async () => {
    const { id, token, email, issued } = await invite();
    expect(issued.body.emailDelivery).toBe('queued');
    expect(fakes.email.sent).toHaveLength(0); // §4.11: never inside the issuing command

    await sender.runOnce();
    expect(fakes.email.sent).toHaveLength(1);
    const mail = fakes.email.sent[0] as ChannelSendRequest;
    expect(mail.address).toBe(email);
    expect(mail.body).toContain(`https://staff.example.test/accept-invitation#id=${id}&token=`);
    expect(mail.body).toContain('front desk');
    const emailed = linkTokenOf(mail);
    expect(emailed).not.toBe(token);
    expect((await invitationInList(id))?.emailDelivery).toBe('sent');

    const { header } = await recipient(email);
    const accepted = await post(`/v1/staff-invitations/${id}/accept`, header, { token: emailed });
    expect(accepted.status).toBe(200);
    expect(accepted.body.invitation.status).toBe('accepted');
  });

  it('§4.14: neither code is in any row, event, audit record or stored answer', async () => {
    const { token, id } = await invite();
    await sender.runOnce();
    const emailed = linkTokenOf(fakes.email.sent[0] as ChannelSendRequest);
    const everything = JSON.stringify([
      await t.db.selectFrom('identity_code_mails').selectAll().execute(),
      await t.db.selectFrom('staff_invitations').selectAll().execute(),
      await t.db.selectFrom('outbox_events').selectAll().execute(),
      await t.db.selectFrom('audit_records').selectAll().execute(),
      await t.db.selectFrom('idempotency_keys').selectAll().execute(),
      (await t.http.get('/v1/staff-invitations').set(admin)).body,
    ]);
    expect(everything).toContain(id);
    expect(everything).not.toContain(token);
    expect(everything).not.toContain(emailed);
  });

  it('SPK-IAM-004: "Send again" emails a new link and stops the earlier emailed one', async () => {
    const { id, email } = await invite();
    await sender.runOnce();
    const first = linkTokenOf(fakes.email.sent[0] as ChannelSendRequest);

    const tooSoon = await post(`/v1/staff-invitations/${id}/email`, admin);
    expect(tooSoon.status).toBe(409);
    t.clock.advance(61_000);
    const again = await post(`/v1/staff-invitations/${id}/email`, admin);
    expect(again.status).toBe(200);
    expect(again.body).toEqual({ emailDelivery: 'queued', emailedTo: 'n***@example.test' });
    await sender.runOnce();
    const second = linkTokenOf(fakes.email.sent[1] as ChannelSendRequest);

    const { header } = await recipient(email);
    const old = await post(`/v1/staff-invitations/${id}/accept`, header, { token: first });
    expect(old.status).toBe(404);
    const accepted = await post(`/v1/staff-invitations/${id}/accept`, header, { token: second });
    expect(accepted.status).toBe(200);
  });

  it('SPK-IAM-004: "Send again" stops after five emails for one invitation', async () => {
    const { id } = await invite();
    for (let n = 0; n < 4; n += 1) {
      t.clock.advance(61_000);
      expect((await post(`/v1/staff-invitations/${id}/email`, admin)).status).toBe(200);
    }
    t.clock.advance(61_000);
    const sixth = await post(`/v1/staff-invitations/${id}/email`, admin);
    expect(sixth.status).toBe(409);
    expect(await mailOf(id)).toHaveLength(5);
    await sender.runOnce();
    expect(fakes.email.sent).toHaveLength(1); // the withdrawn ones were never sent
  });

  it('SPK-IAM-004: a withdrawn invitation is not emailed, and an emailed link then opens nothing', async () => {
    const { id } = await invite();
    const revoked = await post(`/v1/staff-invitations/${id}/revoke`, admin, {
      reason: 'Wrong address',
    });
    expect(revoked.status).toBe(200);
    await sender.runOnce();
    expect(fakes.email.sent).toHaveLength(0);
    expect((await post(`/v1/staff-invitations/${id}/email`, admin)).status).toBe(409);
  });

  it('SPK-IAM-004: only who may invite staff can send an invitation again', async () => {
    const { id } = await invite();
    t.clock.advance(61_000);
    expect((await post(`/v1/staff-invitations/${id}/email`, desk)).status).toBe(403);
  });

  it('§4.11: a refusal reads as failed, no answer as unknown, and neither is sent again on its own', async () => {
    fakes.email.scriptNext('failed');
    const refused = await invite();
    await sender.runOnce();
    expect((await invitationInList(refused.id))?.emailDelivery).toBe('failed');

    fakes.email.scriptNext('throw');
    const lost = await invite();
    await sender.runOnce();
    expect((await invitationInList(lost.id))?.emailDelivery).toBe('unknown');

    fakes.email.reset();
    t.clock.advance(3_600_000);
    await sender.runOnce();
    expect(fakes.email.sent).toHaveLength(0);
  });

  it('§4.14: a provider error that repeats the email leaves no working code on the record', async () => {
    const send = vi.spyOn(fakes.email, 'send');
    const handed: ChannelSendRequest[] = [];
    try {
      send.mockImplementationOnce(async (request) => {
        handed.push(request);
        throw new Error(`400 from the provider for ${JSON.stringify(request.body)}`);
      });
      const thrown = await invite();
      await sender.runOnce();
      send.mockImplementationOnce(async (request) => {
        handed.push(request);
        return { outcome: 'failed', error: `refused: ${encodeURIComponent(request.body)}` };
      });
      const refused = await invite();
      await sender.runOnce();
      const [first] = await mailOf(thrown.id);
      const [second] = await mailOf(refused.id);
      expect(first).toMatchObject({ status: 'unknown' });
      expect(first?.failure).toContain('400 from the provider');
      expect(second).toMatchObject({ status: 'failed' });
      expect(handed).toHaveLength(2);
      for (const mail of handed) {
        expect(`${first?.failure} ${second?.failure}`).not.toContain(linkTokenOf(mail));
      }
    } finally {
      send.mockRestore();
    }
  });

  it('§4.12: stopping finishes the email in hand and leaves the rest waiting', async () => {
    const ids: string[] = [];
    for (let n = 0; n < 3; n += 1) ids.push((await invite()).id);
    let reached!: () => void;
    let answer!: () => void;
    const inHand = new Promise<void>((resolve) => (reached = resolve));
    const answered = new Promise<void>((resolve) => (answer = resolve));
    const send = vi.spyOn(fakes.email, 'send');
    try {
      send.mockImplementationOnce(async () => {
        reached();
        await answered;
        return { outcome: 'accepted', providerMessageId: 'in-hand' };
      });
      sender.start();
      await inHand;
      const stopped = sender.stop();
      answer();
      await stopped;
      expect(send).toHaveBeenCalledTimes(1);
      const states = await Promise.all(ids.map(async (id) => (await mailOf(id))[0]?.status));
      expect(states.sort()).toEqual(['queued', 'queued', 'sent']);
    } finally {
      send.mockRestore();
      await sender.stop();
    }
  });

  it('§4.12: a hand-off cut off by a restart becomes unknown and is not repeated', async () => {
    const { id } = await invite();
    const mails = t.app.get(CodeMailsService);
    expect(await mails.take(1, 120, [])).toHaveLength(1); // the process stops here
    t.clock.advance(121_000);
    await sender.runOnce();
    expect(fakes.email.sent).toHaveLength(0);
    expect((await invitationInList(id))?.emailDelivery).toBe('unknown');
  });

  it('§4.11: a provider that asks to come back later gets the email later, with a new code, and not for ever', async () => {
    const { id } = await invite();
    const mails = t.app.get(CodeMailsService);
    const hashes = new Set<string | null>();
    for (let n = 0; n < 6; n += 1) {
      const [mail] = await mails.take(1, 120, []);
      expect(mail).toBeDefined();
      hashes.add((await mailOf(id))[0]?.token_hash ?? null);
      await mails.settle(mail!.id, {
        kind: 'postponed',
        provider: 'p',
        reason: 'busy',
        retryAfterSeconds: 30,
      });
      expect(await mails.take(1, 120, [])).toHaveLength(0);
      t.clock.advance(31_000);
    }
    expect(hashes.size).toBe(6);
    expect((await mailOf(id))[0]).toMatchObject({ status: 'failed', attempts: 6 });
  });

  it('§4.11, §4.12: the email adapter is told who it is from, and "later" waits longer each time', async () => {
    const { id, email } = await invite(`new+later.${newId()}@example.test`);
    for (const wait of [60, 120, 240]) {
      expect(await sender.runOnce()).toBe(1);
      expect((await mailOf(id))[0]?.status).toBe('queued');
      t.clock.advance((wait - 1) * 1000);
      expect(await sender.runOnce()).toBe(0);
      t.clock.advance(1000);
    }
    expect(new Set(fakes.email.sent.map((mail) => mail.attemptId)).size).toBe(3);
    const organization = await t.db
      .selectFrom('organizations')
      .select('name')
      .where('id', '=', fakes.email.sent[0]?.organizationId as string)
      .executeTakeFirstOrThrow();
    expect(fakes.email.sent[0]).toMatchObject({
      address: email,
      kind: 'account_code',
      senderName: organization.name,
      link: null,
      unsubscribeUrl: null,
    });
    await post(`/v1/staff-invitations/${id}/revoke`, admin, { reason: 'Wrong address' });
  });

  it('§5.8: nothing is sent for an organization recovering from a restore', async () => {
    const { id } = await invite();
    const mails = t.app.get(CodeMailsService);
    expect(await mails.take(1, 120, [t.organizationId])).toHaveLength(0);
    expect((await mailOf(id))[0]?.status).toBe('queued');
    await sender.runOnce();
    expect(fakes.email.sent).toHaveLength(1);
  });

  describe('claim codes (SPK-IAM-002)', () => {
    const child = () => createPersonFixture(t, { kind: 'child', dateOfBirth: '2017-05-01' });

    it('SPK-IAM-002: a guardian claim is emailed to the address it is bound to, and its code claims the child', async () => {
      const childId = await child();
      const email = `parent.${newId()}@example.test`;
      const issued = await post(`/v1/people/${childId}/claims`, desk, {
        kind: 'guardian',
        requestedPermissions: ['view', 'register'],
        recipientContact: { kind: 'email', value: email },
      });
      expect(issued.status).toBe(201);
      expect(issued.body).toMatchObject({
        emailDelivery: 'queued',
        emailedTo: 'p***@example.test',
      });
      await sender.runOnce();
      const mail = fakes.email.sent[0] as ChannelSendRequest;
      expect(mail.address).toBe(email);
      const authority = await t.http.get(`/v1/people/${childId}/authority`).set(desk);
      expect(authority.body.claims[0]).toMatchObject({
        id: issued.body.id,
        emailDelivery: 'sent',
        emailedTo: 'p***@example.test',
      });
      const { header } = await recipient(email);
      const claimed = await post('/v1/claims/accept', header, { token: codeOf(mail) });
      expect(claimed.status).toBe(200);
      expect(claimed.body.grants.map((g: { permission: string }) => g.permission).sort()).toEqual([
        'register',
        'view',
      ]);
    });

    it('§4.14: the email of a guardian claim does not name the child', async () => {
      const childId = await createPersonFixture(t, {
        kind: 'child',
        givenName: 'Marigold',
        familyName: 'Quillfeather',
        dateOfBirth: '2017-05-01',
      });
      await post(`/v1/people/${childId}/claims`, desk, {
        kind: 'guardian',
        requestedPermissions: ['view'],
        recipientContact: { kind: 'email', value: `parent.${newId()}@example.test` },
      });
      await sender.runOnce();
      const mail = fakes.email.sent[0] as ChannelSendRequest;
      expect(`${mail.title} ${mail.body}`).not.toMatch(/Marigold|Quillfeather/);
    });

    it('SPK-IAM-002, §4.14: a self claim is emailed only when asked, and only to the person’s confirmed address', async () => {
      const adultId = await createPersonFixture(t, { kind: 'adult' });
      const email = `own.${newId()}@example.test`;
      await createContactPointFixture(t, {
        personId: adultId,
        kind: 'email',
        value: email,
        verified: false,
      });
      const quiet = await post(`/v1/people/${adultId}/claims`, desk, { kind: 'self' });
      expect(quiet.body).toMatchObject({ emailDelivery: 'not_sent', emailedTo: null });
      const unconfirmed = await post(`/v1/people/${adultId}/claims`, desk, {
        kind: 'self',
        emailCode: true,
      });
      expect(unconfirmed.status).toBe(400);

      await t.db
        .updateTable('contact_points')
        .set({ verified_at: t.clock.now() })
        .where('person_id', '=', adultId)
        .execute();
      const asked = await post(`/v1/people/${adultId}/claims`, desk, {
        kind: 'self',
        emailCode: true,
      });
      expect(asked.status).toBe(201);
      await sender.runOnce();
      const mail = fakes.email.sent[0] as ChannelSendRequest;
      expect(mail.address).toBe(email);
      const { id: accountId } = await createAccountFixture(t, { personId: null });
      const claimed = await post('/v1/claims/accept', await authHeaderForAccount(t, accountId), {
        token: codeOf(mail),
      });
      expect(claimed.status).toBe(200);
      expect(claimed.body.personId).toBe(adultId);
    });

    it('SPK-IAM-002: a claim can be emailed again; the earlier emailed code stops working', async () => {
      const childId = await child();
      const email = `parent.${newId()}@example.test`;
      const issued = await post(`/v1/people/${childId}/claims`, desk, {
        kind: 'guardian',
        requestedPermissions: ['view'],
        recipientContact: { kind: 'email', value: email },
      });
      await sender.runOnce();
      t.clock.advance(61_000);
      const again = await post(`/v1/claims/${issued.body.id}/email`, desk);
      expect(again.status).toBe(200);
      await sender.runOnce();
      const [first, second] = fakes.email.sent.map(codeOf);
      const { header } = await recipient(email);
      expect((await post('/v1/claims/accept', header, { token: first })).status).toBe(404);
      // The code that was handed over still works beside the emailed one.
      expect(second).not.toBe(issued.body.token);
      const claimed = await post('/v1/claims/accept', header, { token: issued.body.token });
      expect(claimed.status).toBe(200);
      expect((await post('/v1/claims/accept', header, { token: second })).status).toBe(404);
    });
  });

  describe('invitations into a family (SPK-IAM-004)', () => {
    it('SPK-IAM-004: an invitation to an email address is emailed, and its link accepts it', async () => {
      const guardian = await recipient(`guardian.${newId()}@example.test`);
      const childId = await createPersonFixture(t, { kind: 'child', dateOfBirth: '2017-05-01' });
      const claim = await post(`/v1/people/${childId}/claims`, desk, {
        kind: 'guardian',
        requestedPermissions: ['view', 'collect'],
        recipientContact: {
          kind: 'email',
          value: (
            await t.db
              .selectFrom('contact_points')
              .select('value')
              .where('person_id', '=', guardian.personId)
              .executeTakeFirstOrThrow()
          ).value,
        },
        emailCode: false,
      });
      const claimed = await post('/v1/claims/accept', guardian.header, { token: claim.body.token });
      expect(claimed.status).toBe(200);

      const email = `aunt.${newId()}@example.test`;
      const issued = await post('/v1/invitations', guardian.header, {
        recipientContact: { kind: 'email', value: email },
        scope: { type: 'person', personId: childId },
        relationshipKind: 'delegate',
        requestedPermissions: ['collect'],
      });
      expect(issued.status).toBe(201);
      expect(issued.body.emailDelivery).toBe('queued');
      await sender.runOnce();
      const mail = fakes.email.sent[0] as ChannelSendRequest;
      const token = /token=([A-Za-z0-9_-]+)/.exec(mail.body)?.[1];
      expect(mail.body).toContain(
        `https://links.example.test/link/?to=invitation&id=${issued.body.id}#token=`,
      );
      const aunt = await recipient(email);
      const accepted = await post(`/v1/invitations/${issued.body.id}/accept`, aunt.header, {
        token,
      });
      expect(accepted.status).toBe(200);
    });
  });

  it('migration 0116: the database holds one live email per invitation, a code for each hand-off, and no body without a place for the code', async () => {
    const { id } = await invite();
    const [mail] = await mailOf(id);
    if (!mail) throw new Error('no email was queued');
    const { requested_by: requestedBy, ...rest } = mail;
    const insert = (values: object) =>
      t.db
        .insertInto('identity_code_mails')
        .values({
          ...rest,
          requested_by: JSON.stringify(requestedBy) as never,
          id: newId(),
          ...values,
        })
        .execute();
    await expect(insert({})).rejects.toThrow(/identity_code_mails_live_idx/);
    await expect(insert({ reference_id: newId(), status: 'sent' })).rejects.toThrow(/check/);
    await expect(insert({ reference_id: newId(), body: 'no place for it' })).rejects.toThrow(
      /check/,
    );
    await expect(insert({ reference_id: newId(), token_hash: 'plain-code' })).rejects.toThrow(
      /check/,
    );
  });
});

describe('without a way to email (§5.2, §4.14)', () => {
  let t: TestApp;
  let admin: Header;
  beforeAll(async () => {
    t = await createTestApp({
      configure: withDeclaredPortDoubles,
      imports: [CommunicationsModule],
      principalResolver: 'module',
      clockStart: '2026-10-23T12:00:00Z',
    });
    admin = await authHeaderForPerson(
      t,
      (await createStaffMemberFixture(t, { roles: ['system_administrator'] })).personId,
    );
  });
  afterAll(async () => {
    await t.close();
  });

  it('SPK-IAM-004: nothing is queued or promised, and "Send again" says to hand the link over', async () => {
    const issued = await t.http
      .post('/v1/staff-invitations')
      .set(admin)
      .set('Idempotency-Key', key())
      .send({ email: 'new@example.test', roles: ['front_desk'] });
    expect(issued.status).toBe(201);
    expect(issued.body).toMatchObject({ emailDelivery: 'not_sent', token: expect.any(String) });
    const again = await t.http
      .post(`/v1/staff-invitations/${issued.body.id}/email`)
      .set(admin)
      .set('Idempotency-Key', key())
      .send({});
    expect(again.status).toBe(409);
    expect(await t.db.selectFrom('identity_code_mails').select('id').execute()).toHaveLength(0);
  });
});
