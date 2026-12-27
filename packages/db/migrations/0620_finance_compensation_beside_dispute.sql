-- SPK-PAY-008, SPK-PAY-011, §4.7 invariant 6: a compensation credit gives captured money back just as
-- a refund does, so it follows the same two rules (0619): nothing is given back while the
-- customer's bank holds the money, and what a lost dispute returned is not given back again.
-- Serialised with the disputes of the payment by this row, which both lock first.
create or replace function payment_refundables_dispute_guard() returns trigger
language plpgsql as $$
declare
  lost bigint;
begin
  if exists (
       select 1 from payment_disputes d
        where d.organization_id = new.organization_id
          and d.payment_attempt_id = new.payment_attempt_id
          and d.status in ('needs_response', 'under_review', 'appealed')
     ) then
    raise exception 'payment % is disputed; no credit is given for it while the dispute is open', new.payment_attempt_id
      using errcode = 'check_violation', constraint = 'payment_refundables_payment_disputed';
  end if;
  select coalesce(sum(d.amount_minor), 0) into lost
    from payment_disputes d
   where d.organization_id = new.organization_id
     and d.payment_attempt_id = new.payment_attempt_id
     and d.status = 'lost';
  -- (`reversed_minor` is 0681's: a refund that came back returned nothing.)
  if lost > 0 and new.captured_minor - (new.refunded_minor - new.reversed_minor)
       - new.reserved_minor - new.compensated_minor < lost then
    raise exception 'payment %: a lost dispute already returned % of it', new.payment_attempt_id, lost
      using errcode = 'check_violation', constraint = 'payment_refundables_lost_dispute';
  end if;
  return new;
end
$$;
create trigger payment_refundables_dispute_guard before update on payment_refundables
  for each row when (new.compensated_minor > old.compensated_minor)
  execute function payment_refundables_dispute_guard();
