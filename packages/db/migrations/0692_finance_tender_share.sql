-- 0692_finance_tender_share.sql
-- SPK-PAY-004, SPK-PAY-012: a desk payment may name the share of a team fee it pays, whoever hands
-- the money over. The tender keeps that name (payment_attempts already does, 0600), so money given
-- for one player's share is never counted again toward the share of the person who paid.
alter table cash_tenders
  add column contribution_request_id uuid,
  add constraint cash_tenders_share_fk foreign key (organization_id, contribution_request_id)
    references contribution_requests (organization_id, id),
  add constraint cash_tenders_share_of_fee check (contribution_request_id is null or obligation_id is not null);

-- 0600's rule, with the named share among the immutable facts.
create or replace function cash_tenders_guard() returns trigger
language plpgsql as $$
begin
  if new.amount_minor <> old.amount_minor or new.currency <> old.currency
     or new.evidence <> old.evidence or new.payer_person_id <> old.payer_person_id
     or new.contribution_request_id is distinct from old.contribution_request_id
     or new.recorded_by_person_id <> old.recorded_by_person_id or new.recorded_at <> old.recorded_at then
    raise exception 'cash tender % facts are immutable', old.id
      using errcode = 'check_violation', constraint = 'cash_tenders_immutable';
  end if;
  if old.status = 'reconciled' and new.status <> 'reconciled' then
    raise exception 'cash tender % is already reconciled', old.id
      using errcode = 'check_violation', constraint = 'cash_tenders_machine';
  end if;
  return new;
end
$$;
