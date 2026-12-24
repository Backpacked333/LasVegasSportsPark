-- 0688_finance_cash_tender_reversals.sql
-- SPK-PAY-012 (cash and external tenders: procedures, evidence, reconciliation), SPK-PAY-010
-- (corrections are reversing entries), SPK-PAY-008 (never return more than was taken), §4.7.
--
-- A recorded tender is immutable (0600) and nothing could take one back: a mistyped amount, a
-- returned check and money handed back were all unrecordable. A reversal is a new append-only
-- fact that names its tender:
--   * void            the tender was recorded by mistake (whole tender; the balance reopens);
--   * returned_check  the bank returned the check (whole tender; the balance reopens);
--   * refund          money handed back the way it came (any part; the balance stays paid).
-- The database keeps the sum of a tender's reversals within the tender, whatever writes them: the
-- insert locks the tender row, so concurrent reversals are serialized.
create table cash_tender_reversals (
  id uuid primary key,
  organization_id uuid not null references organizations(id),
  cash_tender_id uuid not null,
  kind text not null check (kind in ('void', 'returned_check', 'refund')),
  amount_minor bigint not null check (amount_minor > 0),
  -- What the reversal makes owed again on the obligation the tender paid (void, returned check).
  obligation_id uuid,
  reopened_minor bigint not null default 0 check (reopened_minor >= 0),
  -- What it takes back from the credit the tender's excess was held as (SPK-PAY-005).
  credit_minor bigint not null default 0 check (credit_minor >= 0),
  currency text not null check (currency ~ '^[A-Z]{3}$'),
  facility_id uuid not null,
  -- How a drawer count sees it: with the tender it takes back (not counted yet), on the day it
  -- happened (the tender was counted before; money handed back today), or not at all (a check the
  -- bank returned after it was counted; a check written by the complex).
  drawer_effect text not null check (drawer_effect in ('with_tender', 'own_day', 'none')),
  evidence jsonb not null default '{}'::jsonb check (jsonb_typeof(evidence) = 'object'),
  reason text not null check (length(btrim(reason)) > 0),
  reversed_by jsonb not null,
  reversed_by_person_id uuid not null,
  reversed_at timestamptz not null,
  journal_id uuid not null,
  created_at timestamptz not null default now(),
  unique (organization_id, id),
  foreign key (organization_id, cash_tender_id) references cash_tenders (organization_id, id),
  foreign key (organization_id, obligation_id) references obligations (organization_id, id),
  foreign key (organization_id, facility_id) references facilities (organization_id, id),
  foreign key (organization_id, reversed_by_person_id) references persons (organization_id, id),
  foreign key (organization_id, journal_id) references journals (organization_id, id),
  constraint cash_tender_reversals_split check (
    (kind = 'refund' and reopened_minor = 0 and credit_minor in (0, amount_minor))
    or (kind <> 'refund' and amount_minor = reopened_minor + credit_minor)
  ),
  constraint cash_tender_reversals_reopens check (reopened_minor = 0 or obligation_id is not null),
  constraint cash_tender_reversals_refund_evidence check (kind <> 'refund' or evidence ? 'reference')
);
create index cash_tender_reversals_tender_idx on cash_tender_reversals (organization_id, cash_tender_id);
create index cash_tender_reversals_obligation_idx on cash_tender_reversals (organization_id, obligation_id)
  where obligation_id is not null;
create index cash_tender_reversals_day_idx on cash_tender_reversals (organization_id, facility_id, reversed_at)
  where drawer_effect = 'own_day';
create trigger cash_tender_reversals_append_only before update or delete on cash_tender_reversals
  for each row execute function forbid_mutation();

create or replace function cash_tender_reversals_guard() returns trigger
language plpgsql as $$
declare
  tender record;
  taken bigint;
begin
  select amount_minor, currency, tender_kind, status into tender
    from cash_tenders
   where organization_id = new.organization_id and id = new.cash_tender_id
     for update;
  if not found then
    return new; -- the foreign key reports the missing tender
  end if;
  if new.currency <> tender.currency then
    raise exception 'a reversal of cash tender % is in % but the tender is in %',
        new.cash_tender_id, new.currency, tender.currency
      using errcode = 'check_violation', constraint = 'cash_tender_reversals_currency';
  end if;
  select coalesce(sum(amount_minor), 0)::bigint into taken
    from cash_tender_reversals
   where organization_id = new.organization_id and cash_tender_id = new.cash_tender_id;
  if taken + new.amount_minor > tender.amount_minor then
    raise exception 'reversals of cash tender % (% already, % more) exceed what was taken (%)',
        new.cash_tender_id, taken, new.amount_minor, tender.amount_minor
      using errcode = 'check_violation', constraint = 'cash_tender_reversals_within_tender';
  end if;
  if new.kind in ('void', 'returned_check') and new.amount_minor <> tender.amount_minor then
    raise exception 'a void or a returned check takes back the whole tender %', new.cash_tender_id
      using errcode = 'check_violation', constraint = 'cash_tender_reversals_whole';
  end if;
  if new.kind = 'returned_check' and tender.tender_kind <> 'check' then
    raise exception 'cash tender % is not a check', new.cash_tender_id
      using errcode = 'check_violation', constraint = 'cash_tender_reversals_check_only';
  end if;
  -- A void or returned check of a tender no count holds yet leaves with it; one of a counted
  -- tender is a later event. Money handed back always belongs to the day it left (a check the
  -- complex writes is in no drawer).
  if new.drawer_effect <> (case
       when new.kind = 'refund' then case when tender.tender_kind = 'check' then 'none' else 'own_day' end
       when tender.status = 'recorded' then 'with_tender'
       when new.kind = 'void' then 'own_day'
       else 'none' end) then
    raise exception 'drawer effect % of a % does not follow from cash tender % (%, %)',
        new.drawer_effect, new.kind, new.cash_tender_id, tender.tender_kind, tender.status
      using errcode = 'check_violation', constraint = 'cash_tender_reversals_drawer_effect';
  end if;
  return new;
end
$$;
create trigger cash_tender_reversals_guard before insert on cash_tender_reversals
  for each row execute function cash_tender_reversals_guard();

-- An obligation's allocated amount equals its allocations less what reversals made owed again
-- (0600's rule, with the new fact). Allocations and receipts themselves stay append-only.
create or replace function obligation_allocated_total(oid uuid) returns bigint
language sql stable as $$
  select coalesce((select sum(amount_minor) from payment_allocations where obligation_id = oid), 0)::bigint
       - coalesce((select sum(reopened_minor) from cash_tender_reversals where obligation_id = oid), 0)::bigint
$$;

create or replace function obligation_allocations_consistent() returns trigger
language plpgsql as $$
declare
  oid uuid;
  allocated bigint;
  expected bigint;
  ocurrency text;
  foreign_currency integer;
begin
  if tg_table_name = 'obligations' then
    oid := new.id;
  else
    oid := new.obligation_id;
  end if;
  select allocated_minor, currency into allocated, ocurrency from obligations where id = oid;
  select count(*) filter (where currency <> ocurrency) into foreign_currency
    from payment_allocations where obligation_id = oid;
  expected := obligation_allocated_total(oid);
  if allocated <> expected or foreign_currency > 0 then
    raise exception 'obligation % allocated % does not match its allocations %', oid, allocated, expected
      using errcode = 'check_violation', constraint = 'obligations_allocations_consistent';
  end if;
  return null;
end
$$;
create constraint trigger cash_tender_reversals_reopen_consistent after insert on cash_tender_reversals
  deferrable initially deferred for each row when (new.obligation_id is not null)
  execute function obligation_allocations_consistent();

-- 0600 lets an obligation's allocations only accumulate and makes `settled` final. The one
-- exception: a recorded reversal reopens it, to exactly what is left allocated.
create or replace function obligations_guard() returns trigger
language plpgsql as $$
declare
  reopened boolean := false;
begin
  if new.amount_minor <> old.amount_minor or new.currency <> old.currency
     or new.debtor_kind <> old.debtor_kind
     or new.debtor_person_id is distinct from old.debtor_person_id
     or new.debtor_team_entry_id is distinct from old.debtor_team_entry_id
     or new.mode <> old.mode then
    raise exception 'obligation % amount and debtor are immutable', old.id
      using errcode = 'check_violation', constraint = 'obligations_basis_immutable';
  end if;
  if new.allocated_minor < old.allocated_minor then
    reopened := old.status in ('open', 'settled') and new.status = 'open'
      and new.allocated_minor = obligation_allocated_total(old.id);
    if not reopened then
      raise exception 'obligation % allocations only accumulate (corrections are new records)', old.id
        using errcode = 'check_violation', constraint = 'obligations_allocations_accumulate';
    end if;
  end if;
  if new.status <> old.status
     and not (old.status = 'open' and new.status in ('settled', 'written_off', 'canceled'))
     and not (reopened and old.status = 'settled' and new.status = 'open') then
    raise exception 'obligation % cannot move from % to %', old.id, old.status, new.status
      using errcode = 'check_violation', constraint = 'obligations_machine';
  end if;
  return new;
end
$$;

-- An installment paid by a tender that was taken back is unpaid again: `paid` -> `failed`, only
-- while its obligation is open again.
create or replace function installments_transition_guard() returns trigger
language plpgsql as $$
begin
  if new.status = old.status then
    return new;
  end if;
  if (old.status = 'scheduled' and new.status in ('paid', 'failed', 'canceled'))
     or (old.status = 'failed' and new.status in ('scheduled', 'paid', 'canceled')) then
    return new;
  end if;
  if old.status = 'paid' and new.status = 'failed' and exists (
    select 1 from obligations
     where organization_id = old.organization_id and id = old.obligation_id and status = 'open'
  ) then
    return new;
  end if;
  raise exception 'installment % cannot move from % to %', old.id, old.status, new.status
    using errcode = 'check_violation', constraint = 'installments_machine';
end
$$;
