-- Emails that carry an invitation or claim code (SPK-IAM-002, SPK-IAM-004, §4.11, §4.14).
--
-- The code staff or a guardian hand over themselves is shown once and only its hash is kept. The
-- emailed code is a second one: the sender makes it immediately before the provider call and
-- stores its hash here first, so no table, event, log or audit record ever holds a code that works.
-- "Send again" withdraws the earlier row, whose code stops working, and queues a new one.
--
-- The invitation is named by purpose and id, without a foreign key: invitations live in several
-- tables (staff_invitations is created by a later migration number, and other modules own theirs).
create table identity_code_mails (
  id uuid primary key,
  organization_id uuid not null references organizations(id),
  purpose text not null check (
    purpose in ('staff_invitation', 'claim', 'person_invitation', 'team_invitation',
                'booking_roster_invitation')
  ),
  reference_id uuid not null,
  recipient_email text not null check (
    length(recipient_email) between 3 and 320 and recipient_email = lower(btrim(recipient_email))
  ),
  subject text not null check (length(subject) between 1 and 200),
  -- The text with {{code}} (and {{link}}) in place of the code: never the code itself. A team
  -- invitation needs none: whoever proves the address by signing in finds it in the app.
  body text not null check (length(body) between 1 and 4000),
  -- Where {{link}} leads, with {{code}} in place of the code.
  link_template text check (link_template is null or link_template like '%{{code}}%'),
  status text not null default 'queued'
    check (status in ('queued', 'sending', 'sent', 'failed', 'unknown', 'withdrawn')),
  token_hash text check (token_hash is null or token_hash ~ '^[0-9a-f]{64}$'),
  attempts integer not null default 0 check (attempts >= 0),
  not_before timestamptz not null,
  lease_until timestamptz,
  expires_at timestamptz not null,
  provider text,
  provider_message_id text,
  failure text check (failure is null or length(failure) <= 500),
  sent_at timestamptz,
  requested_by jsonb not null,
  correlation_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  check (purpose = 'team_invitation' or body like '%{{%}}%'),
  check (expires_at > created_at),
  -- Handed to a provider only with a code of its own; waiting rows have none.
  check (status not in ('sending', 'sent', 'unknown') or token_hash is not null),
  check (status <> 'queued' or token_hash is null),
  check (status <> 'sending' or lease_until is not null),
  check (status <> 'sent' or sent_at is not null)
);
-- One live email per invitation or claim: only its code works.
create unique index identity_code_mails_live_idx
  on identity_code_mails (organization_id, purpose, reference_id) where status <> 'withdrawn';
create unique index identity_code_mails_token_idx
  on identity_code_mails (token_hash) where token_hash is not null;
create index identity_code_mails_due_idx
  on identity_code_mails (not_before) where status in ('queued', 'sending');
create trigger identity_code_mails_touch before update on identity_code_mails
  for each row execute function touch_updated_at();
