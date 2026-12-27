-- 0693_finance_desk_report_views.sql
-- SPK-REPORT-002, SPK-PAY-011, SPK-PAY-012: what the money reports need to know about 0688 and 0689,
-- as read-only views (no evidence, reason or person): desk payments taken back or handed back, and
-- desk counts that were counted again. Without them a payment entered twice and voided once would
-- be reported as money received twice, and a miscount that was put right as a lasting difference.
create view finance_desk_reversals_v as
  select r.id as reversal_id, r.organization_id, r.facility_id, r.kind, r.amount_minor, r.currency,
         r.reversed_at
  from cash_tender_reversals r;

create view finance_recounted_counts_v as
  select s.supersedes_id as settlement_id, s.organization_id, s.id as recounted_by_id
  from settlement_reconciliations s
  where s.supersedes_id is not null;
