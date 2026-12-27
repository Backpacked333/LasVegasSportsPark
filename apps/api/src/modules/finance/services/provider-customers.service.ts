import { Inject, Injectable } from '@nestjs/common';
import { errors, newId } from '@sportspark/contracts';
import type { Db } from '@sportspark/db';
import { DATABASE, UnitOfWork } from '../../../kernel';
import {
  PAYMENT_PROVIDER_PORT,
  type PaymentProviderPort,
  type ProviderCustomer,
} from '../finance.ports';

/**
 * Whose cards they are at the payment provider (SPK-PAY-017, 0618 `payment_provider_customers`).
 * A provider that keeps cards under a customer record gets one per person; it carries this
 * system's ids only, never a name or a contact point.
 */
@Injectable()
export class ProviderCustomersService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(PAYMENT_PROVIDER_PORT) private readonly provider: PaymentProviderPort,
    private readonly uow: UnitOfWork,
  ) {}

  /** The customer as it is known now; `customerReference` is null when the provider needs none. */
  async known(organizationId: string, personId: string): Promise<ProviderCustomer> {
    const row = await this.db
      .selectFrom('payment_provider_customers')
      .select('customer_ref')
      .where('organization_id', '=', organizationId)
      .where('person_id', '=', personId)
      .where('provider', '=', this.provider.name)
      .executeTakeFirst();
    return { customerKey: personId, customerReference: row?.customer_ref ?? null };
  }

  /**
   * The customer, opened at the provider when there is none yet. Outside any transaction (§4.11).
   * The idempotency key is made of the ids, so two requests at once, or one after a lost answer,
   * get the same customer. Throws when the provider does not answer.
   */
  async ensure(organizationId: string, personId: string): Promise<ProviderCustomer> {
    if (this.uow.current()) {
      throw errors.internal('a provider call must never run inside a database transaction (§4.11)');
    }
    const known = await this.known(organizationId, personId);
    if (known.customerReference || !this.provider.createCustomer) return known;
    const { customerReference } = await this.provider.createCustomer({
      idempotencyKey: `customer:${organizationId}:${personId}`,
      metadata: { organizationId, personId },
    });
    await this.uow.run(async ({ trx }) => {
      await trx
        .insertInto('payment_provider_customers')
        .values({
          id: newId(),
          organization_id: organizationId,
          person_id: personId,
          provider: this.provider.name,
          customer_ref: customerReference,
        })
        // No target: two requests at once save the same row, and PostgreSQL may report either of the
        // table's two rules, one customer per person or one person per customer.
        .onConflict((oc) => oc.doNothing())
        .execute();
    });
    const kept = await this.known(organizationId, personId);
    if (!kept.customerReference) {
      throw errors.internal('the payment provider named a customer that belongs to another person');
    }
    return kept;
  }
}
