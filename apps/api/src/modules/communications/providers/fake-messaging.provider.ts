import { createHmac, timingSafeEqual } from 'node:crypto';
import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  MessagingWebhookBody,
  type DeliveryReceipt,
  type DeliveryReceiptStatus,
  type MessagingWebhookInput,
} from '@sportspark/contracts';
import { MODULE_SETTINGS, ZodValidationPipe } from '../../../kernel';
import type { CommunicationsSettingsValue } from '../services/activity-reminders';
import type {
  ChannelProviderPort,
  ChannelSendRequest,
  ChannelSendResult,
  ExternalChannel,
  ProviderWebhookEvent,
  ProviderWebhookRequest,
  PushReceiptAnswer,
  PushReceiptsResult,
} from '../ports';

const webhookBody = new ZodValidationPipe(MessagingWebhookBody);

/**
 * Deterministic fake channel providers (specification §5.2, DEC-020): what runs outside production
 * unless a real adapter is selected. One class per channel so each can be scripted independently.
 * Scenarios:
 *   - success (default): accepted with a deterministic provider message id;
 *   - failure: an address containing `+fail` (or a scripted `failed`) is rejected;
 *   - timeout/unknown: an address containing `+unknown` (or scripted `unknown`) yields no
 *     trustworthy outcome; scripted `throw` makes the adapter itself blow up (the worker records
 *     `unknown`);
 *   - try again later: an address containing `+later` (or a scripted `retry_later`) takes nothing
 *     and asks for a later hand-off of the same attempt;
 *   - hanging: a scripted `hang` answers nothing until the worker gives the call up;
 *   - dead device: a push token containing `+gone` is reported as no longer registered; with
 *     `scriptReceipt` the push fake says so later instead, when its receipts are read;
 *   - duplicate: a second hand-off of an attempt the provider already accepted is answered with
 *     the same provider message id and sends nothing again (provider-side idempotency keyed on the
 *     attempt id), and `receipt()` with a repeated event id is the duplicate webhook the kernel
 *     inbox records once.
 * The push fake fans out per device (COM-01): each of the request's `addresses` is one device,
 * with its own outcome by address; the message is accepted when any device accepted it, unknown
 * when none accepted and any is unknown, and failed only when every device rejected it.
 * Receipts are produced with `receipt()` as the signed webhook a real provider would post.
 */
export type FakeOutcome =
  'accepted' | 'failed' | 'unknown' | 'throw' | 'retry_later' | 'hang' | 'gone';
export type FakeDeviceOutcome = Exclude<FakeOutcome, 'throw' | 'hang'>;

/** One device a push hand-off reached (the fake push provider's per-device fan-out). */
export interface FakeDeviceSend {
  attemptId: string;
  address: string;
  outcome: FakeDeviceOutcome;
}

export const FAKE_MESSAGING_PROVIDER = 'fake-messaging';
/**
 * Published test constant for webhook signatures, the default on developer machines and in tests.
 * A host reachable from the internet overrides it with `COMMUNICATIONS_FAKE_WEBHOOK_SECRET`
 * (§4.14, §5.2): the providers sign and the receipt route verifies with the configured secret, so
 * a receipt signed with this constant is refused there.
 */
export const FAKE_MESSAGING_WEBHOOK_SECRET = 'fake-messaging-webhook-secret';
export const FAKE_MESSAGING_SIGNATURE_HEADER = 'x-messaging-signature';

export class FakeMessagingProvider implements ChannelProviderPort {
  readonly name = FAKE_MESSAGING_PROVIDER;
  /** Every request handed to the provider, in order (tests assert on it). */
  readonly sent: ChannelSendRequest[] = [];
  /** Every device or address a send reached, with its outcome (the fan-out of `sent`). */
  readonly deviceSends: FakeDeviceSend[] = [];
  private readonly scripted: FakeOutcome[] = [];
  private readonly byAddress = new Map<string, FakeOutcome>();
  /** Receipts the push fake gives later, by device token (none: it never answers for it). */
  private readonly laterAnswers = new Map<string, Omit<PushReceiptAnswer, 'receiptId'>>();
  /** What the next retry-later answers ask the worker to wait. */
  retryAfterSeconds: number | null = null;
  /** Attempts the provider accepted (duplicate scenario: a second hand-off sends nothing). */
  private readonly accepted = new Set<string>();
  private receiptCounter = 0;
  /** Receipt ids handed out, and the device each is about. */
  private readonly receiptAddresses = new Map<string, string>();

  constructor(
    readonly channel: ExternalChannel,
    /** The webhook signing secret in force: configured per host, else the published constant. */
    private readonly webhookSecret: string = FAKE_MESSAGING_WEBHOOK_SECRET,
  ) {}

  /** The next calls, in order, produce these outcomes regardless of address. */
  scriptNext(...outcomes: FakeOutcome[]): void {
    this.scripted.push(...outcomes);
  }

  scriptAddress(address: string, outcome: FakeOutcome): void {
    this.byAddress.set(address, outcome);
  }

  /**
   * Push: this device's hand-offs get a receipt id, and `readReceipts` answers this about them.
   */
  scriptReceipt(address: string, answer: Omit<PushReceiptAnswer, 'receiptId'> | null): void {
    if (answer) this.laterAnswers.set(address, answer);
    else this.laterAnswers.delete(address);
  }

  reset(): void {
    this.sent.length = 0;
    this.deviceSends.length = 0;
    this.scripted.length = 0;
    this.byAddress.clear();
    this.accepted.clear();
    this.laterAnswers.clear();
    this.receiptAddresses.clear();
    this.retryAfterSeconds = null;
  }

  async send(request: ChannelSendRequest, signal?: AbortSignal): Promise<ChannelSendResult> {
    this.sent.push(request);
    const providerMessageId = FakeMessagingProvider.messageIdFor(this.channel, request.attemptId);
    if (this.accepted.has(request.attemptId)) {
      // Duplicate hand-off of an accepted attempt: the provider deduplicates on the attempt id.
      return {
        outcome: 'accepted',
        providerMessageId,
        response: { provider: this.name, channel: this.channel, accepted: true, duplicate: true },
      };
    }
    const addresses = request.addresses.length > 0 ? request.addresses : [request.address];
    const scripted = this.scripted.shift();
    if (scripted === 'throw') throw new Error('fake provider transport failure');
    if (scripted === 'hang') await untilAborted(signal);
    const devices = addresses.map((address) => {
      const outcome = scripted ?? this.byAddress.get(address) ?? outcomeFor(address);
      // a per-address `throw` is a transport failure of that device's call: no trustworthy outcome
      const device: FakeDeviceOutcome =
        outcome === 'throw' || outcome === 'hang' ? 'unknown' : outcome;
      this.deviceSends.push({ attemptId: request.attemptId, address, outcome: device });
      return device;
    });
    const count = (outcome: FakeDeviceOutcome): number =>
      devices.filter((d) => d === outcome).length;
    const summary = {
      accepted: count('accepted'),
      failed: count('failed') + count('gone'),
      unknown: count('unknown'),
    };
    const gone = addresses.filter((_, index) => devices[index] === 'gone');
    const invalid = gone.length > 0 ? { invalidAddresses: gone } : {};
    if (summary.accepted > 0) {
      this.accepted.add(request.attemptId);
      const receiptIds = addresses
        .filter((address, index) => devices[index] === 'accepted' && this.laterAnswers.has(address))
        .map((address, index) => {
          const receiptId = `${providerMessageId}-${index + 1}`;
          this.receiptAddresses.set(receiptId, address);
          return { address, receiptId };
        });
      return {
        outcome: 'accepted',
        providerMessageId,
        response: { provider: this.name, channel: this.channel, accepted: true, devices: summary },
        ...(receiptIds.length > 0 ? { receiptIds } : {}),
        ...invalid,
      };
    }
    if (count('retry_later') > 0) {
      return {
        outcome: 'retry_later',
        error: 'the provider asked to try again later (fake scenario)',
        retryAfterSeconds: this.retryAfterSeconds,
        response: { provider: this.name, channel: this.channel, retryLater: true },
        ...invalid,
      };
    }
    if (summary.unknown > 0) {
      return {
        outcome: 'unknown',
        error: 'provider call timed out before an outcome was known (fake scenario)',
        response: { provider: this.name, channel: this.channel, devices: summary },
      };
    }
    return {
      outcome: 'failed',
      error: 'provider rejected the message (fake scenario)',
      ...(gone.length === addresses.length ? { reason: 'address' as const } : {}),
      response: { provider: this.name, channel: this.channel, accepted: false, devices: summary },
      ...invalid,
    };
  }

  async readReceipts(receiptIds: string[]): Promise<PushReceiptsResult> {
    const receipts: PushReceiptAnswer[] = [];
    for (const receiptId of receiptIds) {
      const answer = this.laterAnswers.get(this.receiptAddresses.get(receiptId) ?? '');
      if (answer) receipts.push({ receiptId, ...answer });
    }
    return { outcome: 'answered', receipts };
  }

  /** §4.11: the signature covers the bytes that arrived, never a re-serialized copy of them. */
  readWebhook(request: ProviderWebhookRequest): ProviderWebhookEvent {
    const given = request.headers[FAKE_MESSAGING_SIGNATURE_HEADER];
    const signature = Array.isArray(given) ? given[0] : given;
    if (!FakeMessagingProvider.verify(request.rawBody, signature, this.webhookSecret)) {
      return { verified: false };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(request.rawBody.toString('utf8'));
    } catch {
      parsed = null;
    }
    const body = webhookBody.transform(parsed);
    return { verified: true, eventId: body.id, eventType: body.type, receipt: body.data };
  }

  static messageIdFor(channel: ExternalChannel, attemptId: string): string {
    return `${channel}-${attemptId}`;
  }

  /** The signed webhook a provider would post about an attempt (deterministic event ids). */
  receipt(
    request: Pick<ChannelSendRequest, 'attemptId' | 'organizationId'>,
    status: DeliveryReceiptStatus,
    options: {
      error?: string | null;
      eventId?: string;
      occurredAt?: string;
      addressProblem?: DeliveryReceipt['addressProblem'];
    } = {},
  ): { body: MessagingWebhookInput; signature: string } {
    this.receiptCounter += 1;
    const body: MessagingWebhookInput = {
      id:
        options.eventId ?? `${this.channel}-${request.attemptId}-${status}-${this.receiptCounter}`,
      type: 'delivery.receipt',
      data: {
        attemptId: request.attemptId,
        organizationId: request.organizationId,
        providerMessageId: FakeMessagingProvider.messageIdFor(this.channel, request.attemptId),
        status,
        error: options.error ?? null,
        ...(options.occurredAt ? { occurredAt: options.occurredAt } : {}),
        ...(options.addressProblem ? { addressProblem: options.addressProblem } : {}),
      },
    };
    return { body, signature: this.sign(body) };
  }

  /** Signs a receipt body with the secret in force (what this host's provider would post). */
  sign(body: unknown): string {
    return FakeMessagingProvider.sign(body, this.webhookSecret);
  }

  /**
   * Signs with the published constant unless a secret is given (tests and scenario drivers). Raw
   * bytes are signed as they are; an object is signed as the JSON a client would send for it.
   */
  static sign(body: unknown, secret: string = FAKE_MESSAGING_WEBHOOK_SECRET): string {
    const bytes = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body), 'utf8');
    return createHmac('sha256', secret).update(bytes).digest('hex');
  }

  static verify(
    body: unknown,
    signature: string | undefined,
    secret: string = FAKE_MESSAGING_WEBHOOK_SECRET,
  ): boolean {
    if (!signature) return false;
    const expected = Buffer.from(FakeMessagingProvider.sign(body, secret), 'utf8');
    const given = Buffer.from(signature, 'utf8');
    return expected.length === given.length && timingSafeEqual(expected, given);
  }
}

function outcomeFor(address: string): FakeOutcome {
  if (address.includes('+fail')) return 'failed';
  if (address.includes('+unknown')) return 'unknown';
  if (address.includes('+later')) return 'retry_later';
  if (address.includes('+gone')) return 'gone';
  return 'accepted';
}

/** A call the other side never answers: ends only when the caller gives it up. */
function untilAborted(signal: AbortSignal | undefined): Promise<never> {
  return new Promise((_, reject) => {
    const give = () => reject(new Error('the call was given up'));
    if (!signal || signal.aborted) give();
    else signal.addEventListener('abort', give, { once: true });
  });
}

/** Key-order independent JSON, for comparing stored content. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`);
  return `{${entries.join(',')}}`;
}

@Injectable()
export class FakePushProvider extends FakeMessagingProvider {
  constructor(
    @Optional() @Inject(MODULE_SETTINGS('communications')) settings?: CommunicationsSettingsValue,
  ) {
    super('push', settings?.FAKE_WEBHOOK_SECRET);
  }
}

@Injectable()
export class FakeEmailProvider extends FakeMessagingProvider {
  constructor(
    @Optional() @Inject(MODULE_SETTINGS('communications')) settings?: CommunicationsSettingsValue,
  ) {
    super('email', settings?.FAKE_WEBHOOK_SECRET);
  }
}

@Injectable()
export class FakeSmsProvider extends FakeMessagingProvider {
  constructor(
    @Optional() @Inject(MODULE_SETTINGS('communications')) settings?: CommunicationsSettingsValue,
  ) {
    super('sms', settings?.FAKE_WEBHOOK_SECRET);
  }
}
