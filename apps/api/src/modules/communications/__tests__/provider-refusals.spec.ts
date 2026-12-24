import { newId, systemPrincipal, type Principal } from '@sportspark/contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { metricsProblems } from '../../../../../../scripts/watch.mjs';
import { createTestApp, type TestApp } from '../../../testing';
import {
  authHeaderForPerson,
  createAccountFixture,
  createContactPointFixture,
  createPersonFixture,
  createStaffMemberFixture,
} from '../../identity';
import { CommunicationsModule } from '../communications.module';
import { CodeMailSenderWorker } from '../services/code-mail-sender';
import { CHECK_PUSH_RECEIPTS_JOB } from '../services/push-receipt-check';
import {
  attemptsOf,
  composeAndDispatch,
  deliverQueued,
  registerPushDeviceFixture,
} from '../testing/communications-fixtures';
import { StubService } from '../testing/stub-service';
import { withDeclaredPortDoubles } from './support';

const METRICS_TOKEN = 'metrics-token-for-tests-only-0123456789';
const WRONG_KEY = { status: 401, body: { name: 'restricted_api_key', message: 'No.' } };

/**
 * §5.11 "operational issues must have owners": what a wrong key, a missing push credential or an
 * email nobody sends looks like to the health watch, from the provider's answer to the alert.
 */
describe('messages the provider refuses reach a person through the health watch (§5.11)', () => {
  let t: TestApp;
  let system: Principal;
  let email: StubService;
  let push: StubService;
  let counter = 0;

  beforeAll(async () => {
    email = await StubService.start(() => ({
      status: 200,
      body: { id: `mail-${(counter += 1)}` },
    }));
    push = await StubService.start((request) => ({
      status: 200,
      body: {
        data: request.path.endsWith('/send')
          ? (request.body as unknown[]).map(() => ({
              status: 'ok',
              id: `ticket-${(counter += 1)}`,
            }))
          : {},
      },
    }));
    t = await createTestApp({
      configure: withDeclaredPortDoubles,
      imports: [CommunicationsModule],
      principalResolver: 'module',
      clockStart: '2026-11-02T18:00:00Z',
      env: {
        METRICS_TOKEN,
        IDENTITY_STAFF_SITE_URL: 'https://staff.example.test/',
        MESSAGING_EMAIL_PROVIDER: 'resend',
        MESSAGING_EMAIL_API_KEY: 're_test_key',
        MESSAGING_EMAIL_FROM: 'notices@fields.example.test',
        MESSAGING_EMAIL_REPLY_TO: 'desk@fields.example.test',
        MESSAGING_EMAIL_WEBHOOK_SECRET: `whsec_${Buffer.from('a-test-signing-key').toString('base64')}`,
        MESSAGING_EMAIL_API_URL: email.url,
        MESSAGING_PUSH_PROVIDER: 'expo',
        MESSAGING_PUSH_ACCESS_TOKEN: 'push-access-token',
        MESSAGING_PUSH_API_URL: push.url,
        MESSAGING_SMS_PROVIDER: 'none',
        PUBLIC_LINK_BASE_URL: 'https://api.fields.example.test',
        PUBLIC_LINK_SECRET: 'l'.repeat(40),
        PROVIDER_DECISIONS: 'messaging=DEC-020',
      },
    });
    system = systemPrincipal(t.organizationId, 'test');
  });
  beforeEach(() => {
    email.reset();
    push.reset();
    // Each test starts later than the last one ended.
    t.clock.advance(60_000);
  });
  afterAll(async () => {
    await t?.close();
    await email?.stop();
    await push?.stop();
  });

  const metrics = async () =>
    (await t.http.get('/v1/metrics').set('X-Metrics-Token', METRICS_TOKEN)).text;
  const alerts = async () =>
    metricsProblems(await metrics())
      .filter((p) => ['messages_refused', 'code_emails'].includes(p.id))
      .map((p) => `${p.id}: ${p.what}`);
  const reader = async (address = `reader.${newId()}@example.test`) => {
    const personId = await createPersonFixture(t, { kind: 'adult', givenName: 'Marigold' });
    await createAccountFixture(t, { personId });
    await createContactPointFixture(t, { personId, kind: 'email', value: address, verified: true });
    return personId;
  };
  const notify = async (personId: string) => {
    t.clock.advance(1_000);
    const n = await composeAndDispatch(t.app, system, {
      kind: 'placement',
      audience: { subjectPersonIds: [personId] },
      title: 'Practice moved',
      body: 'Practice is on Field 2 today.',
      facilityId: t.facilityId,
    });
    await deliverQueued(t.app);
    return n;
  };
  const NONE_SINCE = 'messages_refused: the service refuses our messages, none got through since';

  it('SPK-COMMS-004, §5.11: a wrong email key is an alert until a message goes through, and a bad address or message is none', async () => {
    const personId = await reader('marigold@example.test');
    // Not ours: this message, and an address that is not there.
    email.next({ status: 422, body: { name: 'validation_error', message: 'No.' } });
    await notify(personId);
    await notify(await createPersonFixture(t, { kind: 'adult' }));
    expect(await alerts()).toEqual([]);

    email.next(WRONG_KEY, WRONG_KEY);
    await notify(personId);
    expect(await alerts()).toEqual([`${NONE_SINCE} (email notices: 1)`]);
    const refused = await notify(personId);
    expect(await alerts()).toEqual([`${NONE_SINCE} (email notices: 2)`]);
    // §4.14: counts only, on the way to the watch and in what it says.
    const everything = `${await metrics()}${JSON.stringify(metricsProblems(await metrics()))}`;
    expect(everything).not.toMatch(/marigold|example\.test|Practice|restricted_api_key/i);
    expect(everything).not.toContain(refused.id);

    await notify(personId);
    expect(await alerts()).toEqual([]);
  });

  it('§5.11: what staff recorded as not delivered is not a refusal by the provider', async () => {
    email.next({ status: 200, body: {} });
    const n = await notify(await reader());
    const unknown = (await attemptsOf(t.db, t.organizationId, n.id)).find(
      (a) => a.channel === 'email',
    )!;
    expect(unknown.status).toBe('unknown');
    const desk = await createStaffMemberFixture(t, { roles: ['front_desk'] });
    const recorded = await t.http
      .post(`/v1/delivery-attempts/${unknown.id}/reconcile`)
      .set(await authHeaderForPerson(t, desk.personId))
      .set('Idempotency-Key', newId())
      .send({ outcome: 'failed', evidence: 'The family did not get it.' });
    expect(recorded.body).toMatchObject({ status: 'failed', failureCode: 'PROVIDER_ERROR' });
    expect(await alerts()).toEqual([]);
  });

  it('SPK-COMMS-004, §5.11: an older message staff recorded as arrived does not end the alert about a wrong key', async () => {
    // An outage often begins with a call that gets no usable answer, before the refusals.
    email.next({ status: 200, body: {} });
    const n = await notify(await reader());
    const unknown = (await attemptsOf(t.db, t.organizationId, n.id)).find(
      (a) => a.channel === 'email',
    )!;
    email.next(WRONG_KEY);
    await notify(await reader());
    expect(await alerts()).toEqual([`${NONE_SINCE} (email notices: 1)`]);

    t.clock.advance(60_000);
    const desk = await createStaffMemberFixture(t, { roles: ['front_desk'] });
    const recorded = await t.http
      .post(`/v1/delivery-attempts/${unknown.id}/reconcile`)
      .set(await authHeaderForPerson(t, desk.personId))
      .set('Idempotency-Key', newId())
      .send({ outcome: 'delivered', evidence: 'The family showed the email at the desk.' });
    expect(recorded.body).toMatchObject({ status: 'delivered' });
    // The key is as wrong as before: the service has taken nothing since.
    expect(await alerts()).toEqual([`${NONE_SINCE} (email notices: 1)`]);

    await notify(await reader());
    expect(await alerts()).toEqual([]);
  });

  it('SPK-UX-001, §5.11: missing Apple or Google credentials are an alert, although the push service takes the notices', async () => {
    const withPhone = async (platform: 'ios' | 'android') => {
      const personId = await createPersonFixture(t, { kind: 'adult' });
      await createAccountFixture(t, { personId });
      await registerPushDeviceFixture(t, {
        personId,
        platform,
        token: `ExponentPushToken[${newId()}]`,
      });
      return personId;
    };
    const ticketOf = async (notificationId: string) =>
      (await attemptsOf(t.db, t.organizationId, notificationId)).find((a) => a.channel === 'push')!
        .provider_message_id!;
    const [android, ios] = [await withPhone('android'), await withPhone('ios')];
    const refused = { status: 'error', details: { error: 'InvalidCredentials' } };
    const answers = async (forAndroid: object) => {
      const [a, b] = [await notify(android), await notify(ios)];
      t.clock.advance(15 * 60_000);
      push.next({
        status: 200,
        body: {
          data: { [await ticketOf(a.id)]: forAndroid, [await ticketOf(b.id)]: { status: 'ok' } },
        },
      });
      await t.runPeriodicJobs([CHECK_PUSH_RECEIPTS_JOB]);
    };
    await answers(refused);
    expect(await alerts()).toEqual([
      `${NONE_SINCE} (notices on Android phones (Google credentials): 1)`,
    ]);
    await answers({ status: 'ok' });
    expect(await alerts()).toEqual([]);

    // The same said at once, for the only device: the notice failed for our key, not for itself.
    push.next({ status: 200, body: { data: [refused] } });
    await notify(android);
    expect(await alerts()).toEqual([`${NONE_SINCE} (notices on phones: 1)`]);
    await notify(android);
    expect(await alerts()).toEqual([]);
  });

  it('SPK-IAM-004, §5.11: invitation emails that wait or are refused are an alert without address or code', async () => {
    const sender = t.app.get(CodeMailSenderWorker);
    const admin = await createStaffMemberFixture(t, { roles: ['system_administrator'] });
    const invite = async () => {
      const issued = await t.http
        .post('/v1/staff-invitations')
        .set(await authHeaderForPerson(t, admin.personId))
        .set('Idempotency-Key', newId())
        .send({ email: `new.${newId()}@example.test`, roles: ['front_desk'] });
      expect(issued.body.emailDelivery).toBe('queued');
    };
    await invite();
    t.clock.advance(14 * 60_000);
    expect(await alerts()).toEqual([]);
    t.clock.advance(6 * 60_000);
    expect(await alerts()).toEqual([
      'code_emails: an email with an invitation code has waited 20 minutes',
    ]);
    // The key is wrong as well: the email no longer waits, it failed.
    email.next(WRONG_KEY);
    await sender.runOnce();
    expect(await alerts()).toEqual([`${NONE_SINCE} (emails with a code: 1)`]);
    expect(await metrics()).not.toMatch(/example\.test/);

    // An address the service does not like is that one invitation's problem.
    t.clock.advance(1_000);
    await invite();
    await sender.runOnce();
    expect(await alerts()).toEqual([]);
    t.clock.advance(1_000);
    email.next({ status: 422, body: { name: 'validation_error', message: 'No.' } });
    await invite();
    await sender.runOnce();
    expect(await alerts()).toEqual([]);

    // Nobody waits for an invitation that has ended.
    await invite();
    t.clock.advance(60 * 86_400_000);
    expect(await alerts()).toEqual([]);
  });

  it('§5.11: a channel that is not set up has no count, so turning it off ends its alert', async () => {
    const text = await metrics();
    expect(text).toContain('sportspark_deliveries_refused_in_a_row{channel="email"} 0');
    expect(text).toContain('sportspark_deliveries_refused_in_a_row{channel="push"} 0');
    expect(text).not.toContain('channel="sms"');
  });

  it('SPK-IAM-004, §5.11: switching email off ends the alert about refused invitation emails too', async () => {
    const admin = await createStaffMemberFixture(t, { roles: ['system_administrator'] });
    t.clock.advance(1_000);
    const issued = await t.http
      .post('/v1/staff-invitations')
      .set(await authHeaderForPerson(t, admin.personId))
      .set('Idempotency-Key', newId())
      .send({ email: `new.${newId()}@example.test`, roles: ['front_desk'] });
    expect(issued.body.emailDelivery).toBe('queued');
    email.next(WRONG_KEY);
    // The first pass only closes the email of the test before, whose invitation has ended.
    await t.app.get(CodeMailSenderWorker).runOnce();
    await t.app.get(CodeMailSenderWorker).runOnce();
    expect(await alerts()).toEqual([`${NONE_SINCE} (emails with a code: 1)`]);
    // As after a restart with MESSAGING_EMAIL_PROVIDER=none: codes are handed over by staff.
    const sending = vi.spyOn(t.app.get(CodeMailSenderWorker), 'available').mockReturnValue(false);
    try {
      expect(await alerts()).toEqual([]);
    } finally {
      sending.mockRestore();
    }
  });
});
