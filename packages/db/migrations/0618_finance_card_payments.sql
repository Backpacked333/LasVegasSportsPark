-- 0618_finance_card_payments.sql
-- What a real card processor needs from the payment records (SPK-PAY-007, SPK-PAY-011,
-- SPK-PAY-017, §4.11, §5.2; DEC-019 pending). Numbered before 0698, which creates
-- `payment_methods`, so `payment_method_setup_pages` names that table's id without a foreign key.

-- ---------------------------------------------------------------------------------------------
-- Payment attempts. A card entered on the provider's own page has two objects there: the page
-- (`provider_reference`) and the payment behind it (`charge_reference`), which refunds and disputes
-- name. `action_closes_at` is when the page must stop taking money (the held place is released
-- then); the worker asks the provider to close it.
-- ---------------------------------------------------------------------------------------------
alter table payment_attempts
  add column charge_reference text,
  add column action_closes_at timestamptz,
  add constraint payment_attempts_charge_reference_key unique (provider, charge_reference);
create index payment_attempts_action_closes_idx on payment_attempts (action_closes_at)
  where status = 'action_required' and action_closes_at is not null;

create or replace function payment_attempts_card_facts_guard() returns trigger
language plpgsql as $$
begin
  if old.charge_reference is not null and new.charge_reference is distinct from old.charge_reference then
    raise exception 'payment attempt % charge reference is immutable once known', old.id
      using errcode = 'check_violation', constraint = 'payment_attempts_charge_reference_immutable';
  end if;
  -- SPK-PAY-011: a fee may arrive after the capture, once; it is never changed afterwards.
  if old.processor_fee_minor is not null and new.processor_fee_minor is distinct from old.processor_fee_minor then
    raise exception 'payment attempt % processor fee is recorded once', old.id
      using errcode = 'check_violation', constraint = 'payment_attempts_fee_recorded_once';
  end if;
  return new;
end
$$;
create trigger payment_attempts_card_facts_guard before update on payment_attempts
  for each row execute function payment_attempts_card_facts_guard();

-- ---------------------------------------------------------------------------------------------
-- A processor fee that became known after the capture was recorded (SPK-PAY-011). The receipt and
-- its journal are append-only, so the fee is its own fact with its own journal: at most one per
-- payment, and only for a payment whose capture recorded none.
-- ---------------------------------------------------------------------------------------------
create table payment_processor_fees (
  id uuid primary key,
  organization_id uuid not null references organizations(id),
  payment_attempt_id uuid not null,
  amount_minor bigint not null check (amount_minor >= 0),
  currency text not null check (currency ~ '^[A-Z]{3}$'),
  evidence_source text not null check (evidence_source in ('webhook', 'reconciliation')),
  recorded_at timestamptz not null,
  created_at timestamptz not null default now(),
  unique (organization_id, id),
  unique (payment_attempt_id),
  foreign key (organization_id, payment_attempt_id, currency)
    references payment_attempts (organization_id, id, currency)
);
create index payment_processor_fees_recorded_idx on payment_processor_fees (organization_id, recorded_at);
create trigger payment_processor_fees_append_only before update or delete on payment_processor_fees
  for each row execute function forbid_mutation();

-- ---------------------------------------------------------------------------------------------
-- The customer record a processor keeps a person's cards under (SPK-PAY-017). It holds no name or
-- contact point, only the pair of ids; one per person and provider.
-- ---------------------------------------------------------------------------------------------
create table payment_provider_customers (
  id uuid primary key,
  organization_id uuid not null references organizations(id),
  person_id uuid not null,
  provider text not null check (length(provider) between 1 and 60),
  customer_ref text not null check (length(customer_ref) between 1 and 200),
  created_at timestamptz not null default now(),
  unique (organization_id, id),
  unique (organization_id, person_id, provider),
  unique (provider, customer_ref),
  foreign key (organization_id, person_id) references persons (organization_id, id)
);
create trigger payment_provider_customers_append_only before update or delete on payment_provider_customers
  for each row execute function forbid_mutation();

-- ---------------------------------------------------------------------------------------------
-- The provider page a person saves a card on (SPK-PAY-017): which page belongs to which set-up, so
-- its outcome can be asked for. The page's address is never stored.
-- ---------------------------------------------------------------------------------------------
create table payment_method_setup_pages (
  -- payment_methods.id (0698)
  payment_method_id uuid primary key,
  organization_id uuid not null references organizations(id),
  person_id uuid not null,
  provider text not null check (length(provider) between 1 and 60),
  provider_reference text not null check (length(provider_reference) between 1 and 200),
  opened_at timestamptz not null,
  -- The person asked for this card to become their default.
  make_default boolean not null default false,
  created_at timestamptz not null default now(),
  unique (organization_id, payment_method_id),
  unique (provider, provider_reference),
  foreign key (organization_id, person_id) references persons (organization_id, id)
);
create trigger payment_method_setup_pages_append_only before update or delete on payment_method_setup_pages
  for each row execute function forbid_mutation();
