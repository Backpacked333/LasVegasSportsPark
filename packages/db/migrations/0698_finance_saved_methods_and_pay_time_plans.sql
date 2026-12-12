-- Saved payment methods and an installment plan chosen when paying a fee (SPK-PAY-017 and
-- SPK-PAY-018, proposed amendment PA-16; capabilities `saved_payment_methods` DEC-116 and
-- `pay_time_installments` DEC-117; handoff M 2b, M 3b, M 4a).
--
-- A saved method is the provider's own reference of a method vaulted through the provider's hosted
-- fields, plus what a customer needs to recognise it (brand, last four digits, expiry). A card
-- number never reaches this database (§4.14): the reference is refused when it could hold one, as
-- `payment_attempts.payment_method_ref` already is.

create table payment_methods (
  id uuid primary key,
  organization_id uuid not null references organizations(id),
  owner_person_id uuid not null,
  provider text not null,
  -- The provider's reference of the vaulted method; null until the provider confirmed the set-up.
  provider_method_ref text,
  brand text,
  last4 text,
  exp_month integer,
  exp_year integer,
  status text not null default 'pending'
    check (status in ('pending', 'active', 'failed', 'unknown', 'removed')),
  is_default boolean not null default false,
  failure_reason text,
  unknown_since timestamptz,
  activated_at timestamptz,
  removed_at timestamptz,
  -- When the provider confirmed it deleted the method from its vault (after `removed`).
  provider_removed_at timestamptz,
  created_by jsonb not null,
  revision integer not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  -- Referenced with the owner, so a charge or a plan can only name its payer's own method.
  unique (organization_id, id, owner_person_id),
  unique (provider, provider_method_ref),
  foreign key (organization_id, owner_person_id) references persons (organization_id, id),
  constraint payment_methods_no_card_data
    check (provider_method_ref is null or provider_method_ref !~ '[0-9]{12,19}'),
  constraint payment_methods_last4 check (last4 is null or last4 ~ '^[0-9]{4}$'),
  constraint payment_methods_brand check (brand is null or brand ~ '^[a-z][a-z0-9_]{1,29}$'),
  constraint payment_methods_expiry check (
    (exp_month is null) = (exp_year is null)
    and (exp_month is null or (exp_month between 1 and 12 and exp_year between 2000 and 2199))
  ),
  constraint payment_methods_saved_fact
    check ((status in ('active', 'removed')) = (provider_method_ref is not null)),
  constraint payment_methods_display_fact check (
    provider_method_ref is null
    or (brand is not null and last4 is not null and exp_month is not null)
  ),
  constraint payment_methods_activated_fact
    check ((status in ('active', 'removed')) = (activated_at is not null)),
  constraint payment_methods_removed_fact check ((status = 'removed') = (removed_at is not null)),
  constraint payment_methods_unknown_fact check (status <> 'unknown' or unknown_since is not null),
  constraint payment_methods_failed_fact check ((status = 'failed') = (failure_reason is not null)),
  constraint payment_methods_default_active check (not is_default or status = 'active'),
  constraint payment_methods_provider_removed check (provider_removed_at is null or status = 'removed')
);
-- One default method per owner.
create unique index payment_methods_one_default_idx on payment_methods (organization_id, owner_person_id)
  where is_default;
create index payment_methods_owner_idx on payment_methods (organization_id, owner_person_id, status);
-- The sweep: set-ups still without an answer, and removals the provider has not confirmed.
create index payment_methods_unsettled_idx on payment_methods (status, updated_at)
  where status in ('pending', 'unknown') or (status = 'removed' and provider_removed_at is null);
create trigger payment_methods_touch before update on payment_methods
  for each row execute function touch_updated_at();

alter table installment_plans
  add column payment_method_id uuid,
  add column source_obligation_id uuid;

create or replace function payment_methods_guard() returns trigger
language plpgsql as $$
begin
  if new.organization_id <> old.organization_id or new.owner_person_id <> old.owner_person_id
     or new.provider <> old.provider then
    raise exception 'payment method % owner and provider are immutable', old.id
      using errcode = 'check_violation', constraint = 'payment_methods_basis_immutable';
  end if;
  if old.provider_method_ref is not null and (
       new.provider_method_ref is distinct from old.provider_method_ref
       or new.brand is distinct from old.brand or new.last4 is distinct from old.last4
       or new.exp_month is distinct from old.exp_month or new.exp_year is distinct from old.exp_year
     ) then
    raise exception 'payment method % reference and display facts are recorded once', old.id
      using errcode = 'check_violation', constraint = 'payment_methods_reference_immutable';
  end if;
  if new.status <> old.status and not (
       (old.status = 'pending' and new.status in ('active', 'failed', 'unknown'))
       or (old.status = 'unknown' and new.status in ('active', 'failed'))
       or (old.status = 'active' and new.status = 'removed')
     ) then
    raise exception 'payment method % cannot move from % to %', old.id, old.status, new.status
      using errcode = 'check_violation', constraint = 'payment_methods_machine';
  end if;
  -- A method an active installment plan is authorized to charge stays until the plan names another.
  if new.status = 'removed' and old.status <> 'removed' and exists (
       select 1 from installment_plans p
        where p.organization_id = old.organization_id
          and p.payment_method_id = old.id
          and p.status = 'active'
     ) then
    raise exception 'payment method % is charged by an active installment plan', old.id
      using errcode = 'check_violation', constraint = 'payment_methods_in_use_by_plan';
  end if;
  return new;
end
$$;
create trigger payment_methods_guard before update on payment_methods
  for each row execute function payment_methods_guard();
-- A method is a fact for the attempts and plans that name it: it is removed, never deleted.
create trigger payment_methods_no_delete before delete on payment_methods
  for each row execute function forbid_mutation();

-- ---------------------------------------------------------------------------------------------
-- A payment attempt may name the saved method it charges. The composite key carries the payer, so
-- an attempt can only ever charge a method its own payer saved (SPK-PAY-017 "a customer only ever
-- uses their own methods"), whoever started it.
-- ---------------------------------------------------------------------------------------------
alter table payment_attempts
  add column payment_method_id uuid,
  add constraint payment_attempts_saved_method_owner
    foreign key (organization_id, payment_method_id, payer_person_id)
    references payment_methods (organization_id, id, owner_person_id);
create index payment_attempts_method_idx on payment_attempts (organization_id, payment_method_id)
  where payment_method_id is not null;

create or replace function payment_attempts_saved_method_guard() returns trigger
language plpgsql as $$
declare
  method record;
begin
  if tg_op = 'UPDATE' then
    if new.payment_method_id is distinct from old.payment_method_id
       or new.payment_method_ref <> old.payment_method_ref then
      raise exception 'payment attempt % payment method is immutable', old.id
        using errcode = 'check_violation', constraint = 'payment_attempts_method_immutable';
    end if;
    return new;
  end if;
  if new.payment_method_id is null then
    return new;
  end if;
  select status, provider, provider_method_ref into method
    from payment_methods
   where organization_id = new.organization_id and id = new.payment_method_id
     for share;
  if method.status is distinct from 'active'
     or method.provider is distinct from new.provider
     or method.provider_method_ref is distinct from new.payment_method_ref then
    raise exception 'payment attempt % names a saved method that is not active or not this reference', new.id
      using errcode = 'check_violation', constraint = 'payment_attempts_saved_method_active';
  end if;
  return new;
end
$$;
create trigger payment_attempts_saved_method_guard before insert or update on payment_attempts
  for each row execute function payment_attempts_saved_method_guard();

-- ---------------------------------------------------------------------------------------------
-- Installment plans: the saved method a plan charges, and a plan chosen by the payer of a fee when
-- paying it (SPK-PAY-018; the fee is a person's, the payer's own or a child's they may pay for).
-- Such a plan has no order: it replaces one open obligation (canceled with its posting reversed)
-- by one obligation per installment.
-- ---------------------------------------------------------------------------------------------
alter table installment_plans
  alter column order_id drop not null,
  add constraint installment_plans_saved_method_owner
    foreign key (organization_id, payment_method_id, payer_person_id)
    references payment_methods (organization_id, id, owner_person_id),
  add constraint installment_plans_source_obligation_fk
    foreign key (organization_id, source_obligation_id) references obligations (organization_id, id),
  add constraint installment_plans_one_source
    check ((order_id is not null) <> (source_obligation_id is not null)),
  -- A plan chosen at pay time always charges a saved method (there is no checkout token to keep).
  add constraint installment_plans_pay_time_method
    check (source_obligation_id is null or payment_method_id is not null);
-- One plan per replaced fee (a replayed choice never plans the same fee twice).
create unique index installment_plans_source_obligation_idx
  on installment_plans (organization_id, source_obligation_id)
  where source_obligation_id is not null;

create or replace function installment_plans_source_obligation_guard() returns trigger
language plpgsql as $$
declare
  source record;
begin
  if tg_op = 'UPDATE' then
    if new.source_obligation_id is distinct from old.source_obligation_id
       or new.order_id is distinct from old.order_id then
      raise exception 'installment plan % source is immutable', old.id
        using errcode = 'check_violation', constraint = 'installment_plans_source_immutable';
    end if;
    return new;
  end if;
  if new.source_obligation_id is null then
    return new;
  end if;
  select debtor_kind, debtor_person_id, currency, amount_minor, installment_plan_id into source
    from obligations
   where organization_id = new.organization_id and id = new.source_obligation_id;
  if source.debtor_kind is distinct from 'person'
     or source.currency is distinct from new.currency
     or source.amount_minor is distinct from new.total_minor
     or source.installment_plan_id is not null then
    raise exception 'installment plan % does not match the fee it replaces', new.id
      using errcode = 'check_violation', constraint = 'installment_plans_source_matches_fee';
  end if;
  return new;
end
$$;
create trigger installment_plans_source_obligation_guard before insert or update on installment_plans
  for each row execute function installment_plans_source_obligation_guard();

-- An installment obligation belongs to its plan; only an order's own obligation needs the order.
alter table obligations
  drop constraint obligations_order_source,
  add constraint obligations_order_source check (source_kind <> 'order' or order_id is not null),
  add constraint obligations_installment_source
    check (source_kind <> 'installment' or installment_plan_id is not null);
