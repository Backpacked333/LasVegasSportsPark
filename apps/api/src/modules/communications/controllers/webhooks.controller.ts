import { Controller, HttpCode, Inject, Param, Post, Req } from '@nestjs/common';
import { DeliveryReceiptSchema, errors } from '@sportspark/contracts';
import type { Request } from 'express';
import {
  APP_CONFIG,
  CLOCK,
  Inbox,
  Public,
  RawBody,
  UnitOfWork,
  type AppConfig,
  type Clock,
} from '../../../kernel';
import { CHANNEL_PROVIDERS, type ChannelProviderPort } from '../ports';
import { FAKE_MESSAGING_PROVIDER } from '../providers/fake-messaging.provider';

/**
 * Provider delivery receipts (§4.11): authenticate the event over the exact bytes received, record
 * it durably and idempotently in the kernel inbox, and let a worker apply it. Nothing about an
 * attempt changes in this request.
 *
 * Only an adapter this process sends with can be spoken for: the name in the path is looked up
 * among the selected adapters, so with every channel `none`, or for a service that is not the one
 * selected, the endpoint answers NOT_FOUND. The fakes sign with a published test constant unless
 * `COMMUNICATIONS_FAKE_WEBHOOK_SECRET` is set, so they are refused in production twice over: the
 * configuration does not select them there, and this route does not answer for them (§4.14, §5.2).
 *
 * What is stored is the receipt read from the event (which attempt, what happened), never the
 * event itself, which names the person's address and the subject line.
 */
@Controller('webhooks/messaging')
export class MessagingWebhooksController {
  constructor(
    private readonly inbox: Inbox,
    private readonly uow: UnitOfWork,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(CHANNEL_PROVIDERS) private readonly providers: ChannelProviderPort[],
  ) {}

  @Public()
  @Post(':provider')
  @HttpCode(202)
  async receive(
    @Param('provider') name: string,
    @Req() request: Request,
    @RawBody() rawBody: Buffer | undefined,
  ): Promise<{ inboxEventId: string | null; duplicate: boolean }> {
    const provider = this.providers.find((p) => p.name === name && p.readWebhook !== undefined);
    if (
      !provider?.readWebhook ||
      (name === FAKE_MESSAGING_PROVIDER && this.config.NODE_ENV === 'production')
    ) {
      throw errors.notFound('messaging provider', name);
    }
    const event = provider.readWebhook({
      headers: request.headers,
      rawBody: rawBody ?? Buffer.alloc(0),
      now: this.clock.now(),
    });
    if (!event.verified) {
      throw errors.authenticationRequired('The webhook signature is invalid.');
    }
    // Signed, but not about a message of ours: acknowledged, so the service does not repeat it.
    if (event.receipt === null) return { inboxEventId: null, duplicate: false };
    const receipt = DeliveryReceiptSchema.parse(event.receipt);
    // Two installations (a rehearsal and the real one) may share one account at the service, and
    // each hears about the other's messages. Refusing those would make the service repeat them and
    // in the end switch the webhook off.
    const ours = await this.uow
      .reader()
      .selectFrom('delivery_attempts')
      .select('id')
      .where('organization_id', '=', receipt.organizationId)
      .where('id', '=', receipt.attemptId)
      .executeTakeFirst();
    if (!ours) return { inboxEventId: null, duplicate: false };
    const recorded = await this.inbox.record({
      provider: provider.name,
      providerEventId: event.eventId,
      eventType: event.eventType,
      payload: receipt,
      organizationId: receipt.organizationId,
      signatureVerified: true,
    });
    return { inboxEventId: recorded.id, duplicate: recorded.duplicate };
  }
}
