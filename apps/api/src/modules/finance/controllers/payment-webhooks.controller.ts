import { Controller, HttpCode, Inject, Param, Post, Req } from '@nestjs/common';
import { errors } from '@sportspark/contracts';
import type { Request } from 'express';
import { CLOCK, Inbox, Public, RawBody, UnitOfWork, type Clock } from '../../../kernel';
import {
  PAYMENT_PROVIDER_PORT,
  PaymentOutcomeUnknownError,
  type PaymentProviderPort,
  type PaymentWebhookReading,
  type PaymentWebhookRequest,
} from '../finance.ports';
import { ProviderEventSchema } from '../provider-events';

/**
 * Payment provider webhooks (§4.11): authenticate the event over the exact bytes received, record
 * it durably and idempotently in the kernel inbox, and let the inbox worker apply it. Nothing about
 * a payment changes in this request.
 *
 * Only the selected adapter is spoken for: with `PAYMENT_PROVIDER=none`, or for a service that is
 * not the one selected, the endpoint answers NOT_FOUND. What is stored is the event in this
 * module's own words (`ProviderEventSchema`), never the provider's message, which can name the
 * customer and the card.
 *
 * A correctly signed event about something else is acknowledged: refusing it would make the
 * provider repeat it and in the end switch the webhook off.
 */
@Controller('webhooks/payments')
export class PaymentWebhooksController {
  constructor(
    private readonly inbox: Inbox,
    private readonly uow: UnitOfWork,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(PAYMENT_PROVIDER_PORT) private readonly provider: PaymentProviderPort,
  ) {}

  @Public()
  @Post(':provider')
  @HttpCode(202)
  async receive(
    @Param('provider') name: string,
    @Req() request: Request,
    @RawBody() rawBody: Buffer | undefined,
  ): Promise<{ inboxEventId: string | null; duplicate: boolean }> {
    if (name !== this.provider.name || name === 'none') {
      throw errors.notFound('payment provider', name);
    }
    const reading = this.read({
      headers: request.headers,
      rawBody: rawBody ?? Buffer.alloc(0),
      now: this.clock.now(),
    });
    if (reading.outcome === 'invalid_signature') {
      throw errors.authenticationRequired('The webhook signature is invalid.');
    }
    if (reading.outcome === 'ignored') return { inboxEventId: null, duplicate: false };
    const parsed = ProviderEventSchema.safeParse(reading.event);
    if (!parsed.success) {
      throw errors.validation('The event cannot be read.', {
        issues: parsed.error.issues.map((issue) => ({
          path: issue.path.join('.'),
          message: issue.message,
        })),
      });
    }
    const { id, type, sequence, data } = parsed.data;
    // Two installations (a rehearsal and a test system) may share one account at the provider, and
    // each hears about the other's payments: an event our own adapter marked with an organization
    // that is not here is the other one's.
    if (data.organizationId !== undefined) {
      const ours = await this.uow
        .reader()
        .selectFrom('organizations')
        .select('id')
        .where('id', '=', data.organizationId)
        .executeTakeFirst();
      if (!ours) return { inboxEventId: null, duplicate: false };
    }
    const recorded = await this.inbox.record({
      provider: this.provider.name,
      providerEventId: id,
      eventType: type,
      payload: { sequence, data },
      organizationId: data.organizationId ?? null,
      signatureVerified: true,
    });
    return { inboxEventId: recorded.id, duplicate: recorded.duplicate };
  }

  /** A correctly signed event the adapter cannot read is refused, so the provider repeats it. */
  private read(request: PaymentWebhookRequest): PaymentWebhookReading {
    try {
      return this.provider.readWebhook(request);
    } catch (error) {
      if (!(error instanceof PaymentOutcomeUnknownError)) throw error;
      throw errors.validation('The event cannot be read.');
    }
  }
}
