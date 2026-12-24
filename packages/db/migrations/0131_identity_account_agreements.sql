-- 0131_identity_account_agreements.sql
-- SPK-IAM-001, §4.7, §4.14: what an account agreed to, and which wording of it.
--
-- The privacy notice and the terms are the owner's documents: their addresses and their version are
-- settings (IDENTITY_PRIVACY_NOTICE_URL, IDENTITY_TERMS_URL, IDENTITY_AGREEMENTS_VERSION), never
-- text in this database. A row says that this account accepted this version at this time, from
-- which app. A new version is a new row; nothing here is ever changed. The third kind is the line a
-- parent ticks when they add a child ("I am this child's parent or guardian"): plain wording kept
-- by version in the contracts, recorded for the child it was said about.
create table account_agreements (
  id uuid primary key,
  organization_id uuid not null references organizations(id),
  account_id uuid not null,
  -- The person the account belonged to when it was accepted; null before the account has one.
  person_id uuid,
  document text not null check (document in ('privacy', 'terms', 'guardian_statement')),
  version text not null check (length(version) between 1 and 60),
  child_person_id uuid,
  client text not null check (client in ('ios', 'android', 'web')),
  accepted_at timestamptz not null,
  created_at timestamptz not null default now(),
  unique (organization_id, id),
  foreign key (organization_id, account_id) references accounts (organization_id, id),
  foreign key (organization_id, person_id) references persons (organization_id, id),
  foreign key (organization_id, child_person_id) references persons (organization_id, id),
  -- The parent's statement is about one child; the documents are about none.
  check ((document = 'guardian_statement') = (child_person_id is not null)),
  check (document <> 'guardian_statement' or person_id is not null)
);
-- One acceptance per account, document and version (and child): a repeat answers with the first.
create unique index account_agreements_once_idx on account_agreements
  (organization_id, account_id, document, version,
   coalesce(child_person_id, '00000000-0000-0000-0000-000000000000'::uuid));
create index account_agreements_child_idx on account_agreements (organization_id, child_person_id)
  where child_person_id is not null;
create trigger account_agreements_append_only before update or delete on account_agreements
  for each row execute function forbid_mutation();
