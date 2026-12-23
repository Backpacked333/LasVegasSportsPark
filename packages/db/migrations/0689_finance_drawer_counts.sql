-- 0689_finance_drawer_counts.sql
-- SPK-PAY-011, SPK-PAY-012, §4.11 (do not net unrelated discrepancies): a desk count compares cash,
-- checks and card-terminal slips each with what was taken, and a wrong count can be done again.
--
-- Before this, the first count marked every tender reconciled even when it did not match, so a
-- recount expected nothing. Now a count holds its tenders only when it balances or its difference
-- was accepted with a reason; any other count is superseded by the recount that names it.
alter table settlement_reconciliations
  add column supersedes_id uuid,
  add column accepted_reason text,
  add constraint settlement_reconciliations_supersedes_fk
    foreign key (organization_id, supersedes_id) references settlement_reconciliations (organization_id, id),
  add constraint settlement_reconciliations_supersedes_other check (supersedes_id <> id),
  add constraint settlement_reconciliations_supersedes_drawer check (supersedes_id is null or kind = 'cash_drawer'),
  add constraint settlement_reconciliations_accepted check (
    accepted_reason is null
    or (kind = 'cash_drawer' and status = 'discrepancy' and length(btrim(accepted_reason)) > 0)
  );
-- Each count is superseded at most once.
create unique index settlement_reconciliations_supersedes_idx
  on settlement_reconciliations (organization_id, supersedes_id) where supersedes_id is not null;

-- A drawer whose kinds are off in opposite directions does not balance although the total does.
alter table settlement_reconciliations
  drop constraint settlement_reconciliations_status,
  add constraint settlement_reconciliations_status check (
    case when kind = 'cash_drawer' then status <> 'balanced' or difference_minor = 0
         else (status = 'balanced') = (difference_minor = 0) end
  );

create or replace function settlement_reconciliations_supersedes_guard() returns trigger
language plpgsql as $$
declare
  first record;
begin
  select kind, facility_id, currency, status, accepted_reason into first
    from settlement_reconciliations
   where organization_id = new.organization_id and id = new.supersedes_id;
  if found and (first.kind <> new.kind or first.facility_id is distinct from new.facility_id
     or first.currency <> new.currency or first.status <> 'discrepancy'
     or first.accepted_reason is not null) then
    raise exception 'count % cannot be superseded by a recount', new.supersedes_id
      using errcode = 'check_violation', constraint = 'settlement_reconciliations_supersedes_open';
  end if;
  return new;
end
$$;
create trigger settlement_reconciliations_supersedes_guard before insert on settlement_reconciliations
  for each row when (new.supersedes_id is not null)
  execute function settlement_reconciliations_supersedes_guard();

-- A tender is held only by a count that settles it.
create or replace function cash_tenders_reconciled_by_settled_count() returns trigger
language plpgsql as $$
begin
  if not exists (
    select 1 from settlement_reconciliations
     where organization_id = new.organization_id and id = new.reconciliation_id
       and kind = 'cash_drawer' and (status = 'balanced' or accepted_reason is not null)
  ) then
    raise exception 'count % neither balances nor was its difference accepted', new.reconciliation_id
      using errcode = 'check_violation', constraint = 'cash_tenders_reconciled_by_settled_count';
  end if;
  return new;
end
$$;
create trigger cash_tenders_reconciled_by_settled_count before update of reconciliation_id on cash_tenders
  for each row when (new.reconciliation_id is not null and old.reconciliation_id is distinct from new.reconciliation_id)
  execute function cash_tenders_reconciled_by_settled_count();

-- Money handed back on its own day is counted once, by the count that settles that day.
create table drawer_count_reversals (
  cash_tender_reversal_id uuid primary key,
  organization_id uuid not null references organizations(id),
  reconciliation_id uuid not null,
  created_at timestamptz not null default now(),
  foreign key (organization_id, cash_tender_reversal_id) references cash_tender_reversals (organization_id, id),
  foreign key (organization_id, reconciliation_id) references settlement_reconciliations (organization_id, id)
);
create index drawer_count_reversals_count_idx on drawer_count_reversals (organization_id, reconciliation_id);
create trigger drawer_count_reversals_append_only before update or delete on drawer_count_reversals
  for each row execute function forbid_mutation();
create or replace function drawer_count_reversals_guard() returns trigger
language plpgsql as $$
begin
  if not exists (
    select 1 from cash_tender_reversals
     where organization_id = new.organization_id and id = new.cash_tender_reversal_id
       and drawer_effect = 'own_day'
  ) or not exists (
    select 1 from settlement_reconciliations
     where organization_id = new.organization_id and id = new.reconciliation_id
       and kind = 'cash_drawer' and (status = 'balanced' or accepted_reason is not null)
  ) then
    raise exception 'reversal % is not counted on its own by count %', new.cash_tender_reversal_id, new.reconciliation_id
      using errcode = 'check_violation', constraint = 'drawer_count_reversals_settled_count';
  end if;
  return new;
end
$$;
create trigger drawer_count_reversals_guard before insert on drawer_count_reversals
  for each row execute function drawer_count_reversals_guard();
