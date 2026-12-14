-- Money documents (SPK-PAY-019, proposed amendment PA-17; capability `money_documents`, DEC-118;
-- handoff M 4b "Download PDF" and M 4a "Tax summary").
--
-- A document (the receipt of one payment, or one person's payments of a calendar year) is rendered
-- from the recorded facts each time it is opened; nothing of it is stored. What is stored is the
-- link a signed-in person asked for after passing the same authorization as the read it is made
-- from: which document, who asked, until when, and the SHA-256 of the link's secret. The secret
-- itself is returned once and never stored (§4.14), so this table cannot open a document.
--
-- A link is a fact: it is never changed or removed (`forbid_mutation`); it stops working at
-- `expires_at`, a few minutes after it was made.

create table money_document_links (
  id uuid primary key,
  organization_id uuid not null references organizations(id),
  kind text not null check (kind in ('receipt', 'year_summary')),
  -- receipt: the payment it is the receipt of.
  payment_attempt_id uuid,
  -- year_summary: whose payments, and the calendar year on the facility's clock.
  subject_person_id uuid,
  summary_year integer check (summary_year between 2000 and 2999),
  token_hash text not null check (token_hash ~ '^[0-9a-f]{64}$'),
  requested_by_person_id uuid not null,
  requested_by jsonb not null,
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  unique (organization_id, id),
  unique (token_hash),
  foreign key (organization_id, payment_attempt_id) references payment_attempts (organization_id, id),
  foreign key (organization_id, subject_person_id) references persons (organization_id, id),
  foreign key (organization_id, requested_by_person_id) references persons (organization_id, id),
  constraint money_document_links_receipt check (
    (kind = 'receipt') = (payment_attempt_id is not null)
  ),
  constraint money_document_links_year_summary check (
    (kind = 'year_summary') = (subject_person_id is not null)
    and (kind = 'year_summary') = (summary_year is not null)
  )
);
create index money_document_links_payment_idx on money_document_links (organization_id, payment_attempt_id)
  where payment_attempt_id is not null;
create index money_document_links_subject_idx on money_document_links (organization_id, subject_person_id)
  where subject_person_id is not null;

create trigger money_document_links_forbid_mutation before update or delete on money_document_links
  for each row execute function forbid_mutation();
