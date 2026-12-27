-- 0619_finance_payment_disputes.sql
-- Disputes (chargebacks): a customer's bank questions a card payment, takes the money back while
-- it is argued about, and gives it back or not (SPK-PAY-008, SPK-PAY-010, SPK-PAY-011, §4.11
-- "provider money facts stay visible"; DEC-019 pending).
--
-- Integrity enforced here:
--   * one record per provider dispute, about one payment of the same organization and currency;
--   * the status follows PaymentDisputeMachine (packages/contracts/src/state-machines.ts);
--   * every movement of money the provider names is booked once (unique provider reference), and
--     so is every change of the amount written off as lost;
--   * no refund is reserved on a payment whose dispute is open: the bank already holds the money,
--     and a refund beside it would return it twice. What a lost dispute took is not refundable.

-- Money the bank holds during a dispute, and what lost disputes cost.
alter table journal_entries drop constraint journal_entries_account_code_check;
alter table journal_entries add constraint journal_entries_account_code_check check (account_code in (
  'customer_receivable', 'cash_processor', 'deferred_revenue', 'credits_payable',
  'processor_fees', 'refunds', 'cash_on_hand', 'overpayment_liability',
  'pos_revenue', 'taxes_payable', 'fees_payable',
  'disputed_funds', 'dispute_losses'
));
alter table accounting_mappings drop constraint accounting_mappings_ledger_account_check;
alter table accounting_mappings add constraint accounting_mappings_ledger_account_check check (ledger_account in (
  'customer_receivable', 'cash_processor', 'deferred_revenue', 'credits_payable',
  'processor_fees', 'refunds', 'cash_on_hand', 'overpayment_liability',
  'pos_revenue', 'taxes_payable', 'fees_payable',
  'disputed_funds', 'dispute_losses'
));

create table payment_disputes (
  id uuid primary key,
  organization_id uuid not null references organizations(id),
  payment_attempt_id uuid not null,
  provider text not null check (length(provider) between 1 and 60),
  provider_reference text not null check (length(provider_reference) between 1 and 200),
  status text not null check (status in (
    'inquiry', 'needs_response', 'under_review', 'appealed', 'won', 'lost', 'closed'
  )),
  amount_minor bigint not null check (amount_minor >= 0),
  currency text not null check (currency ~ '^[A-Z]{3}$'),
  -- The provider's word for the reason, as it is.
  reason text not null check (length(reason) between 1 and 100),
  reply_by timestamptz,
  opened_at timestamptz not null,
  resolved_at timestamptz,
  revision integer not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  unique (organization_id, id, currency),
  unique (provider, provider_reference),
  foreign key (organization_id, payment_attempt_id, currency)
    references payment_attempts (organization_id, id, currency),
  constraint payment_disputes_resolved_fact
    check ((status in ('won', 'lost', 'closed')) = (resolved_at is not null))
);
create index payment_disputes_payment_idx on payment_disputes (organization_id, payment_attempt_id);
create index payment_disputes_status_idx on payment_disputes (organization_id, status, reply_by);
create trigger payment_disputes_touch before update on payment_disputes
  for each row execute function touch_updated_at();
create trigger payment_disputes_no_delete before delete on payment_disputes
  for each row execute function forbid_mutation();

create or replace function payment_disputes_guard() returns trigger
language plpgsql as $$
begin
  if new.organization_id <> old.organization_id or new.payment_attempt_id <> old.payment_attempt_id
     or new.provider <> old.provider or new.provider_reference <> old.provider_reference
     or new.currency <> old.currency or new.opened_at <> old.opened_at then
    raise exception 'payment dispute % is about one payment and one provider record', old.id
      using errcode = 'check_violation', constraint = 'payment_disputes_basis_immutable';
  end if;
  if new.status = old.status then
    return new;
  end if;
  if (old.status = 'inquiry' and new.status in ('needs_response', 'under_review', 'won', 'lost', 'closed'))
     or (old.status = 'needs_response' and new.status in ('under_review', 'won', 'lost', 'closed'))
     or (old.status = 'under_review' and new.status in ('won', 'lost', 'closed'))
     or (old.status in ('won', 'lost') and new.status = 'appealed')
     or (old.status = 'appealed' and new.status in ('won', 'lost')) then
    return new;
  end if;
  raise exception 'payment dispute % cannot move from % to %', old.id, old.status, new.status
    using errcode = 'check_violation', constraint = 'payment_disputes_machine';
end
$$;
create trigger payment_disputes_guard before update on payment_disputes
  for each row execute function payment_disputes_guard();

-- Money facts of a dispute. `provider`: what the provider took (negative) or gave back (positive),
-- with its fee (positive) or a fee given back (negative). `loss`: the change of the amount written
-- off while the dispute stands lost (negative when a later appeal undoes it). Each row has one
-- journal (source_type `payment_dispute_movement`).
create table payment_dispute_movements (
  id uuid primary key,
  organization_id uuid not null references organizations(id),
  dispute_id uuid not null,
  kind text not null check (kind in ('provider', 'loss')),
  provider text not null check (length(provider) between 1 and 60),
  provider_reference text check (length(provider_reference) between 1 and 200),
  amount_minor bigint not null,
  fee_minor bigint not null default 0,
  currency text not null check (currency ~ '^[A-Z]{3}$'),
  recorded_at timestamptz not null,
  created_at timestamptz not null default now(),
  unique (organization_id, id),
  unique (provider, provider_reference),
  foreign key (organization_id, dispute_id, currency)
    references payment_disputes (organization_id, id, currency),
  constraint payment_dispute_movements_source
    check ((kind = 'provider') = (provider_reference is not null)),
  constraint payment_dispute_movements_loss_fee check (kind = 'provider' or fee_minor = 0),
  constraint payment_dispute_movements_money check (amount_minor <> 0 or fee_minor <> 0)
);
create index payment_dispute_movements_dispute_idx on payment_dispute_movements (organization_id, dispute_id);
create index payment_dispute_movements_recorded_idx on payment_dispute_movements (organization_id, recorded_at);
create trigger payment_dispute_movements_append_only before update or delete on payment_dispute_movements
  for each row execute function forbid_mutation();

-- The refund side: serialised with the disputes of the same payment by the refundable-funds row,
-- which both lock first (RefundsService.reserveInTrx, PaymentDisputesService.apply).
create or replace function refund_attempts_dispute_guard() returns trigger
language plpgsql as $$
declare
  lost bigint;
  funds record;
begin
  if exists (
       select 1 from payment_disputes d
        where d.organization_id = new.organization_id
          and d.payment_attempt_id = new.payment_attempt_id
          and d.status in ('needs_response', 'under_review', 'appealed')
     ) then
    raise exception 'payment % is disputed; no refund is made while the dispute is open', new.payment_attempt_id
      using errcode = 'check_violation', constraint = 'refund_attempts_payment_disputed';
  end if;
  select coalesce(sum(d.amount_minor), 0) into lost
    from payment_disputes d
   where d.organization_id = new.organization_id
     and d.payment_attempt_id = new.payment_attempt_id
     and d.status = 'lost';
  if lost > 0 then
    -- The reservation of this refund is already on the row (it is taken before the refund is
    -- written), so what is left must still cover what the bank gave back.
    -- (`reversed_minor` is 0681's: a refund that came back returned nothing.)
    select captured_minor, refunded_minor, reversed_minor, reserved_minor, compensated_minor into funds
      from payment_refundables
     where organization_id = new.organization_id and payment_attempt_id = new.payment_attempt_id;
    if funds.captured_minor - (funds.refunded_minor - funds.reversed_minor)
         - funds.reserved_minor - funds.compensated_minor < lost then
      raise exception 'payment %: a lost dispute already returned % of it', new.payment_attempt_id, lost
        using errcode = 'check_violation', constraint = 'refund_attempts_lost_dispute';
    end if;
  end if;
  return new;
end
$$;
create trigger refund_attempts_dispute_guard before insert on refund_attempts
  for each row execute function refund_attempts_dispute_guard();
