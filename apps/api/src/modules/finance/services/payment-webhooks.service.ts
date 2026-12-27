import { Injectable, Logger } from '@nestjs/common';
import { OperationalExceptions, type InboundEvent, type Trx } from '../../../kernel';
import type { ProviderPaymentStatus } from '../finance.ports';
import {
  ProviderEventSchema,
  type ProviderPaymentEvent,
  type ProviderRefundEvent,
} from '../provider-events';
import { PaymentDisputesService } from './payment-disputes.service';
import { PaymentsService } from './payments.service';
import { RefundsService } from './refunds.service';

const PAYMENT_STATUS: Record<ProviderPaymentEvent['type'], ProviderPaymentStatus> = {
  'payment.succeeded': 'succeeded',
  'payment.failed': 'failed',
  'payment.canceled': 'canceled',
  'payment.processing': 'processing',
  'payment.requires_action': 'requires_action',
};

/** The payment an event is about. */
interface Subject {
  id: string;
  organization_id: string;
}

/**
 * Applies authenticated provider events recorded in the kernel inbox (§4.11 step 6). The inbox
 * gives one consumption per event (duplicates are no-ops); this handler tolerates reordering:
 * evidence is applied through the state machines, so an older event never overrides a newer
 * fact and a contradiction (for example `succeeded` after `failed`) raises an exception instead
 * of flipping the record. A provider that numbers its events may say so (`sequence`); one that does
 * not is ordered by the state machines alone.
 *
 * The payment is found by our own id, or by the provider's reference (its page or its payment);
 * the organization is always the stored payment's, never the event's.
 */
@Injectable()
export class PaymentWebhooksService {
  private readonly logger = new Logger(PaymentWebhooksService.name);

  constructor(
    private readonly payments: PaymentsService,
    private readonly refunds: RefundsService,
    private readonly disputes: PaymentDisputesService,
    private readonly exceptions: OperationalExceptions,
  ) {}

  async apply(trx: Trx, event: InboundEvent): Promise<void> {
    const body = ProviderEventSchema.parse({
      id: event.providerEventId,
      type: event.eventType,
      ...(event.payload as Record<string, unknown>),
    });
    if (body.type === 'dispute.changed') {
      const payment = await this.paymentOf(trx, event.provider, body.data.chargeReference);
      if (!payment || foreign(payment, body.data.organizationId)) {
        await this.unmatched(trx, event, body.data.organizationId, 'dispute');
        return;
      }
      await this.disputes.apply(
        trx,
        payment.organization_id,
        payment.id,
        event.provider,
        body.data,
        {
          inboxEventId: event.id,
          source: 'webhook',
        },
      );
      return;
    }
    if (body.type === 'refund.succeeded' || body.type === 'refund.failed') {
      await this.applyRefund(trx, event, body);
      return;
    }
    await this.applyPayment(trx, event, body as ProviderPaymentEvent);
  }

  private async applyPayment(
    trx: Trx,
    event: InboundEvent,
    body: ProviderPaymentEvent,
  ): Promise<void> {
    const { data } = body;
    const attempt = data.paymentAttemptId
      ? await trx
          .selectFrom('payment_attempts')
          .select(['id', 'organization_id'])
          .where('id', '=', data.paymentAttemptId)
          .where('provider', '=', event.provider)
          .executeTakeFirst()
      : await this.paymentOf(trx, event.provider, data.providerReference);
    if (!attempt || foreign(attempt, data.organizationId)) {
      await this.unmatched(trx, event, data.organizationId, 'payment');
      return;
    }
    await this.payments.applyEvidence(
      trx,
      attempt.organization_id,
      attempt.id,
      {
        status: PAYMENT_STATUS[body.type],
        providerReference: data.providerReference,
        chargeReference: data.chargeReference ?? null,
        amountMinor: data.amountMinor ?? null,
        currency: data.currency ?? null,
        feeMinor: data.feeMinor ?? null,
        failureReason: data.failureReason ?? null,
        source: 'webhook',
        inboxEventId: event.id,
        sequence: body.sequence ?? null,
      },
      null,
    );
  }

  private async applyRefund(
    trx: Trx,
    event: InboundEvent,
    body: ProviderRefundEvent,
  ): Promise<void> {
    const { data } = body;
    let q = trx
      .selectFrom('refund_attempts')
      .select(['id', 'organization_id'])
      .where('provider', '=', event.provider);
    q = data.refundAttemptId
      ? q.where('id', '=', data.refundAttemptId)
      : q.where('provider_reference', '=', data.providerReference);
    const refund = await q.executeTakeFirst();
    if (!refund || foreign(refund, data.organizationId)) {
      // Money given back by hand at the provider: the payment it belongs to names whose it is.
      const payment = data.chargeReference
        ? await this.paymentOf(trx, event.provider, data.chargeReference)
        : undefined;
      await this.unmatched(trx, event, payment?.organization_id ?? data.organizationId, 'refund', {
        ...(payment ? { paymentAttemptId: payment.id } : {}),
        // The provider tells of one refund several times; finance has one thing to do about it, and
        // another one when a refund that was made comes back.
        about: `${data.providerReference}:${body.type}`,
        ...(payment
          ? {
              title:
                body.type === 'refund.succeeded'
                  ? 'Money of a card payment was given back at the provider, not here; record it'
                  : 'A refund made at the provider, not here, did not go through; the money was not given back',
            }
          : {}),
      });
      return;
    }
    await this.refunds.applyEvidence(
      trx,
      refund.organization_id,
      refund.id,
      {
        status: body.type === 'refund.succeeded' ? 'succeeded' : 'failed',
        providerReference: data.providerReference,
        amountMinor: data.amountMinor ?? null,
        currency: data.currency ?? null,
        failureReason: data.failureReason ?? null,
        source: 'webhook',
        inboxEventId: event.id,
        sequence: body.sequence ?? null,
      },
      null,
    );
  }

  /** The payment a provider's id names: what was created there, or the payment behind its page. */
  private paymentOf(trx: Trx, provider: string, reference: string): Promise<Subject | undefined> {
    return trx
      .selectFrom('payment_attempts')
      .select(['id', 'organization_id'])
      .where('provider', '=', provider)
      .where((eb) =>
        eb.or([eb('provider_reference', '=', reference), eb('charge_reference', '=', reference)]),
      )
      .executeTakeFirst();
  }

  /**
   * Provider evidence that matches nothing recorded may be real money: make it visible to finance.
   * An event that names no organization belongs to the one this installation has.
   */
  private async unmatched(
    trx: Trx,
    event: InboundEvent,
    organizationId: string | undefined,
    kind: 'payment' | 'refund' | 'dispute',
    facts: { paymentAttemptId?: string; title?: string; about?: string } = {},
  ): Promise<void> {
    const known = organizationId
      ? await trx
          .selectFrom('organizations')
          .select('id')
          .where('id', '=', organizationId)
          .executeTakeFirst()
      : await soleOrganization(trx);
    if (!known) {
      this.logger.error(
        `${kind} event ${event.providerEventId} (inbox ${event.id}) names no organization known here`,
      );
      return;
    }
    this.logger.warn(
      `${kind} event ${event.providerEventId} matches no attempt; raised for review`,
    );
    await this.exceptions.raise(trx, {
      organizationId: known.id,
      category: 'finance.unmatched_provider_event',
      severity: 'high',
      title: facts.title ?? `A ${kind} event from the provider matches no recorded ${kind}`,
      affectedType: 'inbox_event',
      affectedId: event.id,
      ownerQueue: 'finance_operator',
      dedupeKey: facts.about
        ? `unmatched:${event.provider}:${facts.about}`
        : `unmatched:${event.id}`,
      details: {
        provider: event.provider,
        eventType: event.eventType,
        ...(facts.paymentAttemptId ? { paymentAttemptId: facts.paymentAttemptId } : {}),
      },
    });
  }
}

/** The event names another organization than the record it points at: not evidence about it. */
function foreign(row: Subject, organizationId: string | undefined): boolean {
  return organizationId !== undefined && organizationId !== row.organization_id;
}

async function soleOrganization(trx: Trx): Promise<{ id: string } | undefined> {
  const rows = await trx.selectFrom('organizations').select('id').limit(2).execute();
  return rows.length === 1 ? rows[0] : undefined;
}
