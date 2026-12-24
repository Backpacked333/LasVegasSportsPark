import type {
  ChannelProviderPort,
  ChannelSendRequest,
  ChannelSendResult,
  PushReceiptAnswer,
  PushReceiptsResult,
} from '../ports';
import { postJson, providerText, type HttpAnswer } from './http-call';

export const EXPO_PUSH_PROVIDER = 'expo';

export interface ExpoPushOptions {
  accessToken: string;
  apiUrl: string;
}

/** Limits of the service: messages per send request, ids per receipts request. */
const MAX_MESSAGES = 100;
export const MAX_RECEIPT_IDS = 1000;
/** The whole message must stay under 4096 bytes; these leave room for the rest of it. */
const MAX_TITLE = 180;
const MAX_BODY = 1000;

/** Our own push credentials at Apple or Google are missing or wrong: no phone's fault. */
export const PUSH_CREDENTIAL_PROBLEMS: readonly string[] = [
  'InvalidCredentials',
  'MismatchSenderId',
];

const TOKEN = /^Expo(?:nent)?PushToken\[[^\]\s]{1,200}\]$/;

/**
 * Push through the Expo push service over plain HTTPS (§5.2, DEC-020;
 * MESSAGING_PUSH_PROVIDER=expo), written from
 * https://docs.expo.dev/push-notifications/sending-notifications/:
 *
 * - `POST /push/send` takes up to 100 messages and answers one "ticket" per message, in order. An
 *   `ok` ticket means the service has the message, nothing more, so the attempt is only accepted.
 * - `POST /push/getReceipts` says later, per ticket, whether Apple or Google took the message. The
 *   page recommends asking about 15 minutes after sending; receipts are gone after a day. `ok` is
 *   still not proof the phone showed it, so an attempt never becomes "delivered" here.
 * - `DeviceNotRegistered` means the app was removed or notices were switched off: the token is
 *   dead and is not used again.
 * - The service has no idempotency key: a send without an answer stays unknown and is never
 *   repeated. A 429 or 5xx answer means nothing was taken, and may be repeated after a wait.
 */
export class ExpoPushProvider implements ChannelProviderPort {
  readonly name = EXPO_PUSH_PROVIDER;
  readonly channel = 'push' as const;
  private readonly baseUrl: string;

  constructor(private readonly options: ExpoPushOptions) {
    this.baseUrl = options.apiUrl.replace(/\/+$/, '');
  }

  async send(request: ChannelSendRequest, signal: AbortSignal): Promise<ChannelSendResult> {
    // One malformed token makes the service refuse the whole request, so it never goes out.
    const usable = request.addresses.filter((token) => TOKEN.test(token)).slice(0, MAX_MESSAGES);
    const malformed = request.addresses.filter((token) => !TOKEN.test(token));
    if (usable.length === 0) {
      return {
        outcome: 'failed',
        reason: 'address',
        error: 'no registered device has a push token this service can use',
        invalidAddresses: malformed,
      };
    }
    const answer = await this.post('/push/send', signal, messagesFor(request, usable));
    if (answer.kind === 'not_sent') return { outcome: 'retry_later', error: answer.error };
    if (answer.kind === 'no_answer') return { outcome: 'unknown', error: answer.error };
    if (answer.status !== 200) return refusal(answer);

    const tickets = list(record(answer.body)['data']);
    if (tickets.length !== usable.length) {
      return {
        outcome: 'unknown',
        error: 'the push service did not answer for every device',
        response: { status: answer.status, devices: usable.length, tickets: tickets.length },
      };
    }
    const receiptIds: Array<{ address: string; receiptId: string }> = [];
    const dead: string[] = [...malformed];
    const problems: string[] = [];
    let slowDown = false;
    tickets.forEach((ticket, index) => {
      const address = usable[index] as string;
      const fields = record(ticket);
      const id = fields['id'];
      if (fields['status'] === 'ok' && typeof id === 'string' && id !== '') {
        receiptIds.push({ address, receiptId: id.slice(0, 200) });
        return;
      }
      const code = problemOf(fields);
      if (code === 'DeviceNotRegistered') dead.push(address);
      else {
        if (code === 'MessageRateExceeded') slowDown = true;
        problems.push(code);
      }
    });
    const response = {
      status: answer.status,
      devices: usable.length,
      accepted: receiptIds.length,
      dead: dead.length,
      ...(problems.length > 0 ? { problems: [...new Set(problems)] } : {}),
    };
    const invalid = dead.length > 0 ? { invalidAddresses: dead } : {};
    const first = receiptIds[0];
    if (first) {
      return {
        outcome: 'accepted',
        providerMessageId: first.receiptId,
        receiptIds,
        response,
        ...invalid,
      };
    }
    if (slowDown) {
      return {
        outcome: 'retry_later',
        error: 'MessageRateExceeded: too many notices to these devices at once',
        response,
        ...invalid,
      };
    }
    return problems.length > 0
      ? {
          outcome: 'failed',
          reason: problems.every((p) => PUSH_CREDENTIAL_PROBLEMS.includes(p))
            ? 'access'
            : 'message',
          error: `the push service refused the notice (${[...new Set(problems)].join(', ')})`,
          response,
          ...invalid,
        }
      : {
          outcome: 'failed',
          reason: 'address',
          error: 'the app is no longer installed or allowed to notify on any registered device',
          response,
          ...invalid,
        };
  }

  async readReceipts(receiptIds: string[], signal: AbortSignal): Promise<PushReceiptsResult> {
    const answer = await this.post('/push/getReceipts', signal, {
      ids: receiptIds.slice(0, MAX_RECEIPT_IDS),
    });
    if (answer.kind !== 'answered') return { outcome: 'retry_later', error: answer.error };
    if (answer.status !== 200) {
      return { outcome: 'retry_later', error: requestError(answer.body, answer.status) };
    }
    const data = record(record(answer.body)['data']);
    const receipts: PushReceiptAnswer[] = [];
    for (const receiptId of receiptIds) {
      if (!(receiptId in data)) continue;
      const fields = record(data[receiptId]);
      if (fields['status'] === 'ok') receipts.push({ receiptId, status: 'accepted' });
      else if (fields['status'] === 'error') {
        const problem = problemOf(fields);
        receipts.push({
          receiptId,
          status: 'rejected',
          problem,
          ...(problem === 'DeviceNotRegistered' ? { deadAddress: true } : {}),
        });
      }
    }
    return { outcome: 'answered', receipts };
  }

  private post(path: string, signal: AbortSignal, body: unknown): Promise<HttpAnswer> {
    return postJson(`${this.baseUrl}${path}`, {
      signal,
      headers: {
        authorization: `Bearer ${this.options.accessToken}`,
        'user-agent': 'sportspark-api',
      },
      body,
    });
  }
}

function messagesFor(request: ChannelSendRequest, tokens: string[]) {
  return tokens.map((to) => ({
    to,
    title: shorten(request.title, MAX_TITLE),
    body: shorten(request.body, MAX_BODY),
    sound: 'default',
    data: {
      notificationId: request.notificationId,
      kind: request.kind,
      ...(request.appLink ? { link: request.appLink } : {}),
    },
  }));
}

function refusal(answer: Extract<HttpAnswer, { kind: 'answered' }>): ChannelSendResult {
  const error = requestError(answer.body, answer.status);
  const response = { status: answer.status };
  if (answer.status === 429 || answer.status >= 500) {
    return {
      outcome: 'retry_later',
      error,
      retryAfterSeconds: answer.retryAfterSeconds,
      response,
    };
  }
  const ours = answer.status < 400 || answer.status === 401 || answer.status === 403;
  return { outcome: 'failed', error, reason: ours ? 'access' : 'message', response };
}

/** `{ "errors": [{ "code", "message" }] }`: the whole request was refused. */
function requestError(body: unknown, status: number): string {
  const first = record(list(record(body)['errors'])[0]);
  const code = providerText(first['code'], 100) || `http_${status}`;
  return `${code}: ${providerText(first['message']) || `HTTP ${status}`}`;
}

function problemOf(fields: Record<string, unknown>): string {
  return (
    providerText(record(fields['details'])['error'], 100) ||
    providerText(fields['message'], 100) ||
    'unspecified problem'
  );
}

function shorten(value: string, max: number): string {
  const characters = [...value];
  return characters.length <= max ? value : `${characters.slice(0, max - 1).join('')}…`;
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
