import { createHmac } from 'node:crypto';
import { newId } from '@sportspark/contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ChannelSendRequest } from '../ports';
import { StubService } from '../testing/stub-service';
import { ResendEmailProvider } from './resend-email.provider';

const SECRET_KEY = Buffer.from('a-test-signing-key-0123456789abcdef');
const SECRET = `whsec_${SECRET_KEY.toString('base64')}`;
const NOW = new Date('2026-11-02T18:00:00.000Z');

/** The email service on 127.0.0.1: the adapter speaks real HTTP, never to the real service. */
describe('Resend email adapter (SPK-COMMS-001, SPK-COMMS-004, §5.2)', () => {
  let stub: StubService;
  let provider: ResendEmailProvider;

  beforeAll(async () => {
    stub = await StubService.start(() => ({ status: 200, body: { id: 'message-1' } }));
    provider = new ResendEmailProvider({
      apiKey: 're_test_key',
      from: 'notices@fields.example.test',
      webhookSecret: SECRET,
      apiUrl: `${stub.url}/`,
    });
  });
  beforeEach(() => stub.reset());
  afterAll(async () => stub.stop());

  const request = (overrides: Partial<ChannelSendRequest> = {}): ChannelSendRequest => ({
    attemptId: newId(),
    organizationId: newId(),
    notificationId: newId(),
    channel: 'email',
    personId: newId(),
    address: 'parent@example.test',
    addresses: ['parent@example.test'],
    title: 'Practice moved',
    body: 'Practice is on Field 2 today.',
    category: 'operational',
    correlationId: null,
    kind: 'schedule_changed',
    senderName: 'Desert Sky Fields',
    replyTo: 'desk@fields.example.test',
    link: 'https://app.fields.example.test/v1/open?to=inbox',
    appLink: 'sportspark://link?to=inbox',
    unsubscribeUrl: null,
    postalAddress: null,
    ...overrides,
  });
  const send = (
    overrides: Partial<ChannelSendRequest> = {},
    signal = new AbortController().signal,
  ) => provider.send(request(overrides), signal);

  it('SPK-COMMS-001: sends one readable email, from the facility, with the attempt id as the key', async () => {
    const req = request();
    const result = await provider.send(req, new AbortController().signal);
    expect(result).toMatchObject({ outcome: 'accepted', providerMessageId: 'message-1' });
    expect(stub.requests).toHaveLength(1);
    const [sent] = stub.requests;
    expect(sent).toMatchObject({ method: 'POST', path: '/emails' });
    expect(sent!.headers).toMatchObject({
      authorization: 'Bearer re_test_key',
      'idempotency-key': req.attemptId,
      'content-type': 'application/json',
    });
    // The service refuses a request without one, and it names no person or project.
    expect(sent!.headers['user-agent']).toBe('sportspark-api');
    const body = sent!.body as Record<string, unknown>;
    expect(body).toMatchObject({
      from: 'Desert Sky Fields <notices@fields.example.test>',
      to: ['parent@example.test'],
      reply_to: 'desk@fields.example.test',
      subject: 'Practice moved',
      tags: [
        { name: 'delivery_attempt', value: req.attemptId },
        { name: 'organization', value: req.organizationId },
      ],
    });
    expect(body['text']).toContain('Practice is on Field 2 today.');
    expect(body['text']).toContain('https://app.fields.example.test/v1/open?to=inbox');
    expect(body['html']).toContain('Desert Sky Fields');
    // An essential notice cannot be unsubscribed from, so it does not say it can (SPK-COMMS-007).
    expect(body).not.toHaveProperty('headers');
  });

  it('SPK-COMMS-007: promotional email carries the one-click unsubscribe headers and the postal address', async () => {
    const unsubscribeUrl = 'https://app.fields.example.test/v1/unsubscribe?t=abc.def';
    await send({
      category: 'promotional',
      unsubscribeUrl,
      postalAddress: '1 Field Road, Las Vegas, NV 89101',
    });
    const body = stub.requests[0]!.body as Record<string, unknown>;
    expect(body['headers']).toEqual({
      'List-Unsubscribe': `<${unsubscribeUrl}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    });
    expect(body['text']).toContain(unsubscribeUrl);
    expect(body['text']).toContain('1 Field Road, Las Vegas, NV 89101');
  });

  it.each([
    [429, 'rate_limit_exceeded', { 'retry-after': '7' }, 7],
    [500, 'internal_server_error', {}, null],
    [503, 'service_unavailable', {}, null],
    [409, 'concurrent_idempotent_requests', {}, null],
  ])(
    '§4.12: HTTP %i %s takes nothing, so the same attempt may be handed over later',
    async (status, name, headers, retryAfterSeconds) => {
      stub.next({ status, body: { name, message: 'Try later.' }, headers: headers as never });
      expect(await send()).toMatchObject({ outcome: 'retry_later', retryAfterSeconds });
    },
  );

  it('§4.12: a service that cannot be reached took nothing either', async () => {
    const gone = await StubService.start(() => ({ status: 200 }));
    const url = gone.url;
    await gone.stop();
    const unreachable = new ResendEmailProvider({
      apiKey: 'k',
      from: 'a@b.example.test',
      webhookSecret: SECRET,
      apiUrl: url,
    });
    expect(await unreachable.send(request(), new AbortController().signal)).toMatchObject({
      outcome: 'retry_later',
    });
  });

  it('SPK-COMMS-004: no answer is an unknown outcome, never a failure or a success', async () => {
    const giveUp = new AbortController();
    stub.next('hang');
    const pending = send({}, giveUp.signal);
    while (stub.requests.length === 0) await new Promise((r) => setTimeout(r, 5));
    giveUp.abort();
    expect(await pending).toMatchObject({ outcome: 'unknown' });

    stub.next('drop');
    expect(await send()).toMatchObject({ outcome: 'unknown' });
    stub.next({ status: 200, raw: 'not json' });
    expect(await send()).toMatchObject({ outcome: 'unknown' });
    // The key was used before with other content: what became of that one is not known.
    stub.next({ status: 409, body: { name: 'invalid_idempotent_request', message: 'Differs.' } });
    expect(await send()).toMatchObject({ outcome: 'unknown' });
  });

  it('SPK-COMMS-004: a permanent refusal says whose fault it is and stores no address', async () => {
    stub.next({
      status: 422,
      body: { name: 'validation_error', message: 'Invalid `to`: parent@example.test' },
    });
    const refused = await send();
    expect(refused).toMatchObject({ outcome: 'failed', reason: 'message' });
    expect(JSON.stringify(refused)).not.toContain('parent@example.test');
    stub.next({ status: 401, body: { name: 'missing_api_key', message: 'Missing API key.' } });
    expect(await send()).toMatchObject({ outcome: 'failed', reason: 'access' });
    stub.next({ status: 400, body: { name: 'validation_error', message: 'API key is invalid' } });
    expect(await send()).toMatchObject({ outcome: 'failed', reason: 'access' });
    // A redirect is not followed: the key and the message go to the configured host only.
    stub.next({ status: 302, headers: { location: `${stub.url}/elsewhere` } });
    stub.requests.length = 0;
    expect(await send()).toMatchObject({ outcome: 'failed', reason: 'access' });
    expect(stub.requests).toHaveLength(1);
  });

  describe('webhooks (§4.11)', () => {
    const attemptId = newId();
    const organizationId = newId();
    const event = (type: string, data: Record<string, unknown> = {}) =>
      Buffer.from(
        JSON.stringify({
          type,
          created_at: '2026-11-02T17:59:58.000Z',
          data: {
            email_id: 'message-1',
            to: ['parent@example.test'],
            subject: 'Practice moved',
            tags: { delivery_attempt: attemptId, organization: organizationId },
            ...data,
          },
        }),
      );
    const signed = (
      rawBody: Buffer,
      options: { at?: Date; key?: Buffer; id?: string; prefix?: string } = {},
    ) => {
      const id = options.id ?? 'msg_1';
      const timestamp = String(Math.floor((options.at ?? NOW).getTime() / 1000));
      const signature = createHmac('sha256', options.key ?? SECRET_KEY)
        .update(`${id}.${timestamp}.`)
        .update(rawBody)
        .digest('base64');
      return {
        headers: {
          'svix-id': id,
          'svix-timestamp': timestamp,
          'svix-signature': `${options.prefix ?? ''}v1,${signature}`,
        },
        rawBody,
        now: NOW,
      };
    };

    it('verifies the published example of the signing scheme', () => {
      // https://docs.svix.com/receiving/verifying-payloads/how-manual
      const example = new ResendEmailProvider({
        apiKey: 'k',
        from: 'a@b.example.test',
        webhookSecret: 'whsec_plJ3nmyCDGBKInavdOK15jsl',
        apiUrl: stub.url,
      });
      const read = (rawBody: string) =>
        example.readWebhook({
          headers: {
            'svix-id': 'msg_loFOjxBNrRLzqYUf',
            'svix-timestamp': '1731705121',
            'svix-signature': 'v1,rAvfW3dJ/X/qxhsaXPOyyCGmRKsaKWcsNccKXlIktD0=',
          },
          rawBody: Buffer.from(rawBody),
          now: new Date(1731705121 * 1000),
        });
      // The signature holds; only then is the body read, which is not an event of this service.
      expect(() => read('{"event_type":"ping","data":{"success":true}}')).toThrow(/event type/);
      expect(read('{"event_type":"ping","data":{"success":false}}')).toEqual({ verified: false });
    });

    it('accepts a signed event and any one of several signatures', () => {
      expect(provider.readWebhook(signed(event('email.delivered')))).toEqual({
        verified: true,
        eventId: 'msg_1',
        eventType: 'email.delivered',
        receipt: {
          attemptId,
          organizationId,
          providerMessageId: 'message-1',
          status: 'delivered',
          error: null,
          occurredAt: '2026-11-02T17:59:58.000Z',
        },
      });
      expect(
        provider.readWebhook(signed(event('email.sent'), { prefix: 'v1,AAAA v2,BBBB ' })),
      ).toMatchObject({ verified: true, receipt: { status: 'accepted' } });
    });

    it('refuses a changed body, another key, a missing header and an old or future event', () => {
      const good = signed(event('email.delivered'));
      expect(
        provider.readWebhook({ ...good, rawBody: Buffer.concat([good.rawBody, Buffer.from(' ')]) }),
      ).toEqual({ verified: false });
      expect(
        provider.readWebhook(signed(event('email.delivered'), { key: Buffer.from('other key') })),
      ).toEqual({ verified: false });
      for (const missing of ['svix-id', 'svix-timestamp', 'svix-signature'] as const) {
        expect(
          provider.readWebhook({ ...good, headers: { ...good.headers, [missing]: undefined } }),
        ).toEqual({ verified: false });
      }
      for (const minutes of [-6, 6]) {
        const at = new Date(NOW.getTime() + minutes * 60_000);
        expect(provider.readWebhook(signed(event('email.delivered'), { at }))).toEqual({
          verified: false,
        });
      }
    });

    it('SPK-COMMS-004: a permanent bounce, a suppression and a spam report name the address as dead', () => {
      const read = (type: string, data: Record<string, unknown>) => {
        const result = provider.readWebhook(signed(event(type, data)));
        if (!result.verified) throw new Error('not verified');
        return result.receipt;
      };
      const bounced = read('email.bounced', {
        bounce: {
          type: 'Permanent',
          subType: 'General',
          message: 'No such user parent@example.test',
        },
      });
      expect(bounced).toMatchObject({ status: 'failed', addressProblem: 'bounced' });
      expect(JSON.stringify(bounced)).not.toContain('parent@example.test');
      // A full mailbox passes, and a bounce without a known cause says nothing about the address:
      // it stays usable. The service's pages name the passing kind in two ways.
      for (const bounce of [
        { type: 'Transient', subType: 'MailboxFull' },
        { type: 'Temporary', subType: 'MailboxFull' },
        { type: 'Undetermined', subType: 'Undetermined' },
        undefined,
      ]) {
        const passing = read('email.bounced', { bounce });
        expect(passing).toMatchObject({ status: 'failed' });
        expect(passing, bounce?.type).not.toHaveProperty('addressProblem');
      }
      expect(read('email.suppressed', { suppressed: { message: 'On the list' } })).toMatchObject({
        status: 'failed',
        addressProblem: 'suppressed',
      });
      // It arrived, and was reported as spam.
      expect(read('email.complained', {})).toMatchObject({
        status: 'delivered',
        addressProblem: 'complained',
      });
      expect(read('email.failed', { failed: { reason: 'domain_not_verified' } })).toMatchObject({
        status: 'failed',
      });
    });

    it('says nothing about an attempt for other events and for email that is not ours', () => {
      for (const type of ['email.opened', 'email.delivery_delayed', 'domain.updated']) {
        expect(provider.readWebhook(signed(event(type)))).toMatchObject({
          verified: true,
          receipt: null,
        });
      }
      expect(
        provider.readWebhook(signed(event('email.delivered', { tags: undefined }))),
      ).toMatchObject({ verified: true, receipt: null });
    });
  });
});
