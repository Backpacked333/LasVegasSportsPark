import type { Generated } from 'kysely';
import type { GeneratedTimestamp, Json, NullableTimestamp } from './core';

/**
 * Saved payment methods (migration 0698; SPK-PAY-017, proposed amendment PA-16; capability
 * `saved_payment_methods`, DEC-116). A row holds the provider's own reference of a vaulted method
 * and the display facts a customer recognises it by. A card number never exists here (§4.14).
 */
export type SavedPaymentMethodStatusValue = 'pending' | 'active' | 'failed' | 'unknown' | 'removed';

export interface PaymentMethodsTable {
  id: string;
  organization_id: string;
  owner_person_id: string;
  provider: string;
  provider_method_ref: string | null;
  brand: string | null;
  last4: string | null;
  exp_month: number | null;
  exp_year: number | null;
  status: Generated<SavedPaymentMethodStatusValue>;
  is_default: Generated<boolean>;
  failure_reason: string | null;
  unknown_since: NullableTimestamp;
  activated_at: NullableTimestamp;
  removed_at: NullableTimestamp;
  provider_removed_at: NullableTimestamp;
  created_by: Json<Record<string, unknown>>;
  revision: Generated<number>;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
}

export interface FinancePaymentMethodsTables {
  payment_methods: PaymentMethodsTable;
}
