import { createHmac, timingSafeEqual } from 'node:crypto';
import { errors, type DeliveryReceipt } from '@sportspark/contracts';
import type {
  ChannelProviderPort,
  ChannelSendRequest,
  ChannelSendResult,
  ProviderWebhookEvent,
  ProviderWebhookRequest,
} from '../ports';
import { emailContent, fromHeader } from './email-content';
import { postJson, providerText } from './http-call';

export const RESEND_EMAIL_PROVIDER = 'resend';

/** A signed webhook older or newer than this is refused, so a captured one cannot be replayed. */
export const WEBHOOK_TOLERANCE_SECONDS = 5 * 60;

export interface ResendEmailOptions {
  apiKey: string;
  /** The sending address, on a domain verified with the service. */
  from: string;
  webhookSecret: string;
  apiUrl: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Tag names on every email; the service hands them back with each webhook about it. */
const ATTEMPT_TAG = 'delivery_attempt';
const ORGANIZATION_TAG = 'organization';

/**
 * Email through the Resend API over plain HTTPS (§5.2, DEC-020; MESSAGING_EMAIL_PROVIDER=resend).
 *
 * Sending (https://resend.com/docs/api-reference/emails/send-email): `POST /emails` answers with the
 * message id. The attempt id travels as `Idempotency-Key`, which the service keeps for 24 hours: the
 * same key with the same content returns the first answer and sends nothing again
 * (https://resend.com/docs/dashboard/emails/idempotency-keys). Every request needs a `User-Agent`
 * (https://resend.com/docs/api-reference/introduction). Which refusals pass by themselves follows
 * https://resend.com/docs/api-reference/errors and https://resend.com/docs/api-reference/rate-limit.
 *
 * Webhooks (https://resend.com/docs/webhooks/verify-webhooks-requests) are signed over the raw bytes
 * with the scheme of https://docs.svix.com/receiving/verifying-payloads/how-manual. Event meanings:
 * https://resend.com/docs/webhooks/event-types.
 *
 * Unsubscribe headers for promotional mail:
 * https://resend.com/docs/dashboard/emails/add-unsubscribe-to-transactional-emails and RFC 8058.
 */
export class ResendEmailProvider implements ChannelProviderPort {
  readonly name = RESEND_EMAIL_PROVIDER;
  readonly channel = 'email' as const;
  private readonly signingKey: Buffer;
  private readonly sendUrl: string;

  constructor(private readonly options: ResendEmailOptions) {
    this.signingKey = Buffer.from(options.webhookSecret.replace(/^whsec_/, ''), 'base64');
    this.sendUrl = `${options.apiUrl.replace(/\/+$/, '')}/emails`;
  }

  async send(request: ChannelSendRequest, signal: AbortSignal): Promise<ChannelSendResult> {
    const { subject, text, html } = emailContent(request);
    const answer = await postJson(this.sendUrl, {
      signal,
      headers: {
        authorization: `Bearer ${this.options.apiKey}`,
        'user-agent': 'sportspark-api',
        'idempotency-key': request.attemptId,
      },
      body: {
        from: fromHeader(request.senderName, this.options.from),
        to: [request.address],
        subject,
        text,
        html,
        ...(request.replyTo ? { reply_to: request.replyTo } : {}),
        ...(request.category === 'promotional' && request.unsubscribeUrl
          ? {
              headers: {
                'List-Unsubscribe': `<${request.unsubscribeUrl}>`,
                'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
              },
            }
          : {}),
        tags: [
          { name: ATTEMPT_TAG, value: request.attemptId },
          { name: ORGANIZATION_TAG, value: request.organizationId },
        ],
      },
    });
    if (answer.kind === 'not_sent') return { outcome: 'retry_later', error: answer.error };
    if (answer.kind === 'no_answer') return { outcome: 'unknown', error: answer.error };

    const body = record(answer.body);
    if (answer.status >= 200 && answer.status < 300) {
      const id = body['id'];
      return typeof id === 'string' && id !== '' && id.length <= 200
        ? { outcome: 'accepted', providerMessageId: id, response: { status: answer.status } }
        : {
            outcome: 'unknown',
            error: 'the service answered without a message id',
            response: { status: answer.status },
          };
    }
    const code = providerText(body['name'], 100) || `http_${answer.status}`;
    const error = `${code}: ${providerText(body['message']) || `HTTP ${answer.status}`}`;
    const response = { status: answer.status, code };
    // The same key was used with other content: the first hand-off reached the service and we do
    // not know what became of it. Sending under a new key could be a second email.
    if (code === 'invalid_idempotent_request') return { outcome: 'unknown', error, response };
    const passes =
      answer.status === 429 ||
      answer.status >= 500 ||
      (answer.status === 409 &&
        (code === 'concurrent_idempotent_requests' || code === 'resource_locked'));
    if (passes) {
      return {
        outcome: 'retry_later',
        error,
        retryAfterSeconds: answer.retryAfterSeconds,
        response,
      };
    }
    // The key is refused with 400 as well as with 401 and 403; that is not the message's fault.
    const ours =
      answer.status < 400 ||
      [401, 403, 404, 405].includes(answer.status) ||
      /\bAPI key\b/i.test(providerText(body['message']));
    return { outcome: 'failed', error, reason: ours ? 'access' : 'message', response };
  }

  readWebhook(request: ProviderWebhookRequest): ProviderWebhookEvent {
    const id = header(request.headers, 'svix-id');
    const timestamp = header(request.headers, 'svix-timestamp');
    const signatures = header(request.headers, 'svix-signature');
    if (!id || !timestamp || !signatures || !/^\d{1,12}$/.test(timestamp)) {
      return { verified: false };
    }
    const age = Math.abs(Math.floor(request.now.getTime() / 1000) - Number(timestamp));
    if (age > WEBHOOK_TOLERANCE_SECONDS) return { verified: false };
    const expected = createHmac('sha256', this.signingKey)
      .update(`${id}.${timestamp}.`)
      .update(request.rawBody)
      .digest();
    // The header lists one signature per active secret: `v1,<base64> v1,<base64>`.
    const matches = signatures.split(' ').some((entry) => {
      const [version, signature] = entry.split(',', 2);
      if (version !== 'v1' || !signature) return false;
      const given = Buffer.from(signature, 'base64');
      return given.length === expected.length && timingSafeEqual(given, expected);
    });
    if (!matches) return { verified: false };

    let body: Record<string, unknown>;
    try {
      body = record(JSON.parse(request.rawBody.toString('utf8')));
    } catch {
      throw errors.validation('The webhook body is not JSON.', { code: 'webhook_not_json' });
    }
    const eventType = typeof body['type'] === 'string' ? body['type'].slice(0, 100) : '';
    if (eventType === '') {
      throw errors.validation('The webhook body names no event type.', { code: 'webhook_no_type' });
    }
    return { verified: true, eventId: id.slice(0, 200), eventType, receipt: receiptOf(body) };
  }
}

/** What one event says about one of our attempts; null when it says nothing about one. */
function receiptOf(body: Record<string, unknown>): DeliveryReceipt | null {
  const data = record(body['data']);
  const attemptId = tag(data['tags'], ATTEMPT_TAG);
  const organizationId = tag(data['tags'], ORGANIZATION_TAG);
  const messageId = data['email_id'];
  if (!attemptId || !organizationId || typeof messageId !== 'string' || messageId === '') {
    return null;
  }
  const occurred = typeof body['created_at'] === 'string' ? new Date(body['created_at']) : null;
  const facts = {
    attemptId,
    organizationId,
    providerMessageId: messageId.slice(0, 200),
    error: null,
    ...(occurred && !Number.isNaN(occurred.getTime())
      ? { occurredAt: occurred.toISOString() }
      : {}),
  };
  switch (body['type']) {
    case 'email.sent':
      return { ...facts, status: 'accepted' };
    case 'email.delivered':
      return { ...facts, status: 'delivered' };
    case 'email.bounced': {
      // https://resend.com/docs/webhooks/emails/bounced. Only a permanent one says the address is
      // dead (https://resend.com/docs/dashboard/emails/email-bounces): a passing one ("Transient" on
      // one page, "Temporary" on the other) and one without a known cause ("Undetermined") do not.
      const bounce = record(data['bounce']);
      const permanent = providerText(bounce['type'], 50).toLowerCase() === 'permanent';
      const detail = [providerText(bounce['subType'], 50), providerText(bounce['message'])]
        .filter(Boolean)
        .join(': ');
      return {
        ...facts,
        status: 'failed',
        error: `the email came back${detail ? ` (${detail})` : ''}`,
        ...(permanent ? { addressProblem: 'bounced' as const } : {}),
      };
    }
    case 'email.suppressed': {
      // https://resend.com/docs/webhooks/emails/suppressed
      const detail = providerText(record(data['suppressed'])['message']);
      return {
        ...facts,
        status: 'failed',
        error: `the email service no longer sends to this address${detail ? ` (${detail})` : ''}`,
        addressProblem: 'suppressed',
      };
    }
    case 'email.failed': {
      const detail = providerText(record(data['failed'])['reason']);
      return {
        ...facts,
        status: 'failed',
        error: `the email service could not send it${detail ? ` (${detail})` : ''}`,
      };
    }
    case 'email.complained':
      // The email arrived, and its reader reported it as spam:
      // https://resend.com/docs/webhooks/emails/complained
      return { ...facts, status: 'delivered', addressProblem: 'complained' };
    default:
      // Delayed, opened, clicked, scheduled, received, and events about domains or contacts.
      return null;
  }
}

/** Tags are sent as a list and come back as an object; both are read. */
function tag(tags: unknown, name: string): string | null {
  const value = Array.isArray(tags)
    ? record(tags.find((t) => record(t)['name'] === name))['value']
    : record(tags)[name];
  return typeof value === 'string' && UUID.test(value) ? value.toLowerCase() : null;
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function header(headers: ProviderWebhookRequest['headers'], name: string): string | undefined {
  const value = headers[name];
  return Array.isArray(value) ? value[0] : value;
}
