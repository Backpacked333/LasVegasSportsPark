import { newId } from '@sportspark/contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ChannelSendRequest } from '../ports';
import { StubService } from '../testing/stub-service';
import { ExpoPushProvider } from './expo-push.provider';

const PHONE = 'ExponentPushToken[phone]';
const TABLET = 'ExponentPushToken[tablet]';

/** The push service on 127.0.0.1: the adapter speaks real HTTP, never to the real service. */
describe('Expo push adapter (SPK-COMMS-004, SPK-UX-001, §5.2)', () => {
  let stub: StubService;
  let provider: ExpoPushProvider;
  const signal = () => new AbortController().signal;

  beforeAll(async () => {
    stub = await StubService.start(() => ({ status: 200, body: { data: [] } }));
    provider = new ExpoPushProvider({ accessToken: 'push-token', apiUrl: stub.url });
  });
  beforeEach(() => stub.reset());
  afterAll(async () => stub.stop());

  const request = (addresses: string[]): ChannelSendRequest => ({
    attemptId: newId(),
    organizationId: newId(),
    notificationId: newId(),
    channel: 'push',
    personId: newId(),
    address: addresses[0] ?? '',
    addresses,
    title: 'Game moved',
    body: 'Your game is on Field 2 today.',
    category: 'operational',
    correlationId: null,
    kind: 'schedule_changed',
    senderName: 'Desert Sky Fields',
    replyTo: null,
    link: 'https://app.fields.example.test/v1/open?to=inbox',
    appLink: 'sportspark://link?to=inbox',
    unsubscribeUrl: null,
    postalAddress: null,
  });
  const gone = (message = 'not registered') => ({
    status: 'error',
    message,
    details: { error: 'DeviceNotRegistered' },
  });

  it('SPK-UX-001: one notice goes to every device, and an accepted ticket is only "accepted"', async () => {
    stub.next({
      status: 200,
      body: {
        data: [
          { status: 'ok', id: 'r-1' },
          { status: 'ok', id: 'r-2' },
        ],
      },
    });
    const req = request([PHONE, TABLET]);
    expect(await provider.send(req, signal())).toMatchObject({
      outcome: 'accepted',
      providerMessageId: 'r-1',
      receiptIds: [
        { address: PHONE, receiptId: 'r-1' },
        { address: TABLET, receiptId: 'r-2' },
      ],
    });
    expect(stub.requests).toHaveLength(1);
    expect(stub.requests[0]).toMatchObject({
      method: 'POST',
      path: '/push/send',
      headers: { authorization: 'Bearer push-token' },
      body: [
        {
          to: PHONE,
          title: 'Game moved',
          body: 'Your game is on Field 2 today.',
          data: {
            notificationId: req.notificationId,
            kind: 'schedule_changed',
            link: 'sportspark://link?to=inbox',
          },
        },
        { to: TABLET },
      ],
    });
  });

  it('SPK-UX-001: a dead device is named, and the notice stands when another device took it', async () => {
    stub.next({ status: 200, body: { data: [gone(), { status: 'ok', id: 'r-2' }] } });
    expect(await provider.send(request([PHONE, TABLET]), signal())).toMatchObject({
      outcome: 'accepted',
      providerMessageId: 'r-2',
      invalidAddresses: [PHONE],
    });
    stub.next({ status: 200, body: { data: [gone()] } });
    expect(await provider.send(request([PHONE]), signal())).toMatchObject({
      outcome: 'failed',
      reason: 'address',
      invalidAddresses: [PHONE],
    });
  });

  it('a token of another kind is never sent, because one would refuse the whole request', async () => {
    expect(await provider.send(request(['raw-device-token']), signal())).toMatchObject({
      outcome: 'failed',
      reason: 'address',
      invalidAddresses: ['raw-device-token'],
    });
    expect(stub.requests).toHaveLength(0);
  });

  it('§4.12: 429, 5xx and a rate-limited device took nothing; a refused request is final', async () => {
    stub.next({ status: 429, headers: { 'retry-after': '3' }, body: { errors: [] } });
    expect(await provider.send(request([PHONE]), signal())).toMatchObject({
      outcome: 'retry_later',
      retryAfterSeconds: 3,
    });
    stub.next({ status: 502, raw: '<html>bad gateway</html>' });
    expect(await provider.send(request([PHONE]), signal())).toMatchObject({
      outcome: 'retry_later',
    });
    stub.next({
      status: 200,
      body: {
        data: [
          { status: 'error', message: 'slow down', details: { error: 'MessageRateExceeded' } },
        ],
      },
    });
    expect(await provider.send(request([PHONE]), signal())).toMatchObject({
      outcome: 'retry_later',
    });
    stub.next({
      status: 400,
      body: { errors: [{ code: 'PUSH_TOO_MANY_EXPERIENCE_IDS', message: 'Mixed projects.' }] },
    });
    expect(await provider.send(request([PHONE]), signal())).toMatchObject({
      outcome: 'failed',
      reason: 'message',
    });
    stub.next({ status: 401, body: { errors: [{ code: 'UNAUTHORIZED', message: 'No.' }] } });
    expect(await provider.send(request([PHONE]), signal())).toMatchObject({
      outcome: 'failed',
      reason: 'access',
    });
  });

  it('SPK-COMMS-004: no answer, or fewer tickets than devices, is an unknown outcome', async () => {
    const giveUp = new AbortController();
    stub.next('hang');
    const pending = provider.send(request([PHONE]), giveUp.signal);
    while (stub.requests.length === 0) await new Promise((r) => setTimeout(r, 5));
    giveUp.abort();
    expect(await pending).toMatchObject({ outcome: 'unknown' });
    stub.next({ status: 200, body: { data: [{ status: 'ok', id: 'r-1' }] } });
    expect(await provider.send(request([PHONE, TABLET]), signal())).toMatchObject({
      outcome: 'unknown',
    });
  });

  it('SPK-COMMS-004: later receipts name the dead device; an id without an answer stays open', async () => {
    stub.next({
      status: 200,
      body: { data: { 'r-1': { status: 'ok' }, 'r-2': gone('gone since') } },
    });
    expect(await provider.readReceipts(['r-1', 'r-2', 'r-3'], signal())).toEqual({
      outcome: 'answered',
      receipts: [
        { receiptId: 'r-1', status: 'accepted' },
        { receiptId: 'r-2', status: 'rejected', problem: 'DeviceNotRegistered', deadAddress: true },
      ],
    });
    expect(stub.requests[0]).toMatchObject({
      path: '/push/getReceipts',
      body: { ids: ['r-1', 'r-2', 'r-3'] },
    });
    stub.next({ status: 503 });
    expect(await provider.readReceipts(['r-1'], signal())).toMatchObject({
      outcome: 'retry_later',
    });
  });
});
