-- 1312_reporting_charges.sql
-- Reporting module (SPK-REPORT-004, SPK-PAY-004, SPK-PAY-011, metrics MET-109 / MET-110): what was
-- charged without an order, for the sales report. A team fee and a charge staff entered are
-- obligations of their own, so a league whose fees are paid at the desk read as no sales at all.
-- Read-only, as every reporting view (1300).
--
--   * reporting_charges_v: every charge that belongs to no order (an order's obligation is the order
--     line, already in reporting_order_lines_v), dated by when it was charged (its first posting).
--     A canceled charge counts what had been paid of it, so a fee entered wrong and charged again
--     counts once. A fee the payer split into installments is counted by its installments, on the
--     day of the fee. An opening balance brought over by an import was sold in the system before
--     this one and is left out;
--   * reporting_charge_refunds_v: money given back of such a charge (at the desk, or by card once
--     the provider made the refund), when it was given back. Shown beside the sales, never netted.
--     An extra payment the desk kept as a credit and handed back was never a sale and is left out.
--
-- The facility is the one of the season's registration offering, else of the team's division, else
-- of the class the charge belongs to, else the organization's only facility; null when none is known.
-- No person, team, description or reference is exposed.

create view reporting_charges_v as
  select o.id as obligation_id, o.organization_id,
         coalesce(so.facility_id, d.facility_id, eo.facility_id,
                  (select min(f.id::text)::uuid from facilities f
                    where f.organization_id = o.organization_id and f.status <> 'archived'
                   having count(*) = 1)) as facility_id,
         coalesce(src.source_kind, o.source_kind) as charge_kind, o.currency,
         case when o.status = 'canceled' then o.allocated_minor else o.amount_minor end as amount_minor,
         coalesce(j.posted_at, src.created_at, o.created_at) as charged_at
  from obligations o
  left join installment_plans ip on ip.organization_id = o.organization_id and ip.id = o.installment_plan_id
  left join obligations src on src.organization_id = o.organization_id and src.id = ip.source_obligation_id
  left join journals j on j.organization_id = o.organization_id and j.source_type = 'obligation'
                      and j.source_id = coalesce(src.id, o.id) and j.purpose = 'obligation_created'
  left join team_entries te on te.organization_id = o.organization_id and te.id = o.debtor_team_entry_id
  left join seasons s on s.organization_id = o.organization_id and s.id = te.season_id
  left join offerings so on so.organization_id = o.organization_id and so.id::text = s.registration_offering_ref
  left join divisions d on d.organization_id = o.organization_id and d.id = te.division_id
  left join enrollments e on e.organization_id = o.organization_id and e.id = coalesce(src.source_id, o.source_id)
  left join offerings eo on eo.organization_id = o.organization_id and eo.id = e.offering_id
  where o.order_id is null
    and (o.status <> 'canceled' or o.allocated_minor > 0)
    and not exists (select 1 from external_mappings m
                     where m.organization_id = o.organization_id and m.entity_type = 'open_obligation'
                       and m.internal_id = coalesce(src.id, o.id));

create trigger reporting_charges_v_read_only
  instead of insert or update or delete on reporting_charges_v
  for each row execute function reporting_view_read_only();

create view reporting_charge_refunds_v as
  select r.id as refund_id, r.organization_id, c.facility_id, c.charge_kind, r.currency,
         r.amount_minor, r.reversed_at as refunded_at
  from cash_tender_reversals r
  join cash_tenders t on t.organization_id = r.organization_id and t.id = r.cash_tender_id
  join reporting_charges_v c on c.organization_id = t.organization_id and c.obligation_id = t.obligation_id
  where r.kind = 'refund' and r.credit_minor = 0
  union all
  select ra.id as refund_id, ra.organization_id, c.facility_id, c.charge_kind, ra.currency,
         ra.amount_minor, ra.resolved_at as refunded_at
  from refund_attempts ra
  join payment_attempts pa on pa.organization_id = ra.organization_id and pa.id = ra.payment_attempt_id
  join reporting_charges_v c on c.organization_id = pa.organization_id and c.obligation_id = pa.obligation_id
  where ra.status = 'succeeded' and ra.reversed_at is null;

create trigger reporting_charge_refunds_v_read_only
  instead of insert or update or delete on reporting_charge_refunds_v
  for each row execute function reporting_view_read_only();
