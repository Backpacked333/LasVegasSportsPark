-- 0694_finance_take_back_after_cancel.sql
-- SPK-PAY-012 (a returned check, a payment recorded by mistake), SPK-PAY-010 (corrections are
-- reversing entries), §4.7.
--
-- A fee staff recorded can be canceled while part of it is paid; what was paid stays allocated. The
-- check that paid it can still come back from the bank, and a payment recorded for the wrong fee is
-- still a mistake. 0688 lets allocations fall only while the fee becomes open again, so such a
-- payment could not be taken back at all. Now a canceled fee may lose them too, to exactly what the
-- recorded reversals leave, and stays canceled: nobody owes it again.
create or replace function obligations_guard() returns trigger
language plpgsql as $$
declare
  reopened boolean := false;
  taken_back boolean := false;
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
    taken_back := old.status = 'canceled' and new.status = 'canceled'
      and new.allocated_minor = obligation_allocated_total(old.id);
    if not reopened and not taken_back then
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
