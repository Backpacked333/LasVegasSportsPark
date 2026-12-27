-- SPK-PAY-007, §4.11 (ADR-010, PA-23 proposed): where a payment was started, so the way back from the
-- provider's page leads to the phone app or to the browser app. The two are a closed list: no
-- address is ever taken from a request. It says where the payer goes, never what became of the
-- payment, and it does not change afterwards.
alter table payment_attempts
  add column started_from text not null default 'app',
  add constraint payment_attempts_started_from_known check (started_from in ('app', 'browser'));

create or replace function payment_attempts_started_from_guard() returns trigger
language plpgsql as $$
begin
  if new.started_from <> old.started_from then
    raise exception 'payment attempt % keeps where it was started', old.id
      using errcode = 'check_violation', constraint = 'payment_attempts_started_from_immutable';
  end if;
  return new;
end
$$;
create trigger payment_attempts_started_from_guard before update on payment_attempts
  for each row execute function payment_attempts_started_from_guard();
