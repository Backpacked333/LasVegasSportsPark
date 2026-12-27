-- 0132_identity_privacy_requests.sql
-- §4.14, §5 "Account deletion/request handling": a person asks for their account to be deleted or
-- for a copy of what is kept about them, in the app or through staff. The request is its own
-- record with its own states, not a support case: it has a date it must be answered by, the people
-- it is about, and an outcome the person can read.
--
--   received -> in_progress -> completed
--   received | in_progress -> declined (with the reason the person reads) | withdrawn
create table privacy_requests (
  id uuid primary key,
  organization_id uuid not null references organizations(id),
  kind text not null check (kind in ('delete', 'export')),
  -- `account`: the person, their sign-in and the children only they look after. `child`: one child.
  scope text not null check (scope in ('account', 'child')),
  status text not null default 'received'
    check (status in ('received', 'in_progress', 'completed', 'declined', 'withdrawn')),
  source text not null check (source in ('app', 'staff')),
  requested_by_account_id uuid,
  requested_by_person_id uuid,
  requested_by jsonb not null,
  -- What the person added, in their own words.
  note text check (note is null or length(note) between 1 and 1000),
  requested_at timestamptz not null,
  due_at timestamptz not null,
  started_at timestamptz,
  started_by jsonb,
  closed_at timestamptz,
  closed_by jsonb,
  -- What the person is told: why it was declined, or how the copy was handed over.
  answer text check (answer is null or length(answer) between 1 and 1000),
  -- Set when a deletion is carried out, from the settings in force then: what stays, until when.
  payments_kept_until date,
  forms_kept_until date,
  revision integer not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  foreign key (organization_id, requested_by_account_id) references accounts (organization_id, id),
  foreign key (organization_id, requested_by_person_id) references persons (organization_id, id),
  check (num_nonnulls(requested_by_account_id, requested_by_person_id) >= 1),
  check (due_at > requested_at),
  check ((started_at is null) = (started_by is null)),
  check (status not in ('in_progress', 'completed') or started_at is not null),
  check ((closed_at is not null) = (status in ('completed', 'declined', 'withdrawn'))),
  check ((closed_at is null) = (closed_by is null)),
  check (status <> 'declined' or answer is not null),
  check (payments_kept_until is null or (kind = 'delete' and status = 'completed'))
);
-- One open request of a kind and scope per person: asking twice answers with the first.
create unique index privacy_requests_open_person_idx on privacy_requests
  (organization_id, requested_by_person_id, kind, scope)
  where status in ('received', 'in_progress') and requested_by_person_id is not null
    and scope = 'account';
create unique index privacy_requests_open_account_idx on privacy_requests
  (organization_id, requested_by_account_id, kind)
  where status in ('received', 'in_progress') and requested_by_person_id is null;
create index privacy_requests_work_idx on privacy_requests (organization_id, status, due_at);
create trigger privacy_requests_touch before update on privacy_requests
  for each row execute function touch_updated_at();

create or replace function privacy_requests_guard() returns trigger
language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'privacy request % cannot be deleted', old.id using errcode = 'restrict_violation';
  end if;
  if new.id <> old.id or new.organization_id <> old.organization_id or new.kind <> old.kind
     or new.scope <> old.scope or new.source <> old.source
     or new.requested_by_account_id is distinct from old.requested_by_account_id
     or new.requested_by_person_id is distinct from old.requested_by_person_id
     or new.requested_at <> old.requested_at or new.due_at <> old.due_at then
    raise exception 'privacy request % keeps what was asked', old.id
      using errcode = 'restrict_violation';
  end if;
  if new.status <> old.status and not (
       (old.status = 'received' and new.status in ('in_progress', 'declined', 'withdrawn'))
    or (old.status = 'in_progress' and new.status in ('completed', 'declined', 'withdrawn'))) then
    raise exception 'privacy request % cannot go from % to %', old.id, old.status, new.status
      using errcode = 'restrict_violation';
  end if;
  return new;
end
$$;
create trigger privacy_requests_guard before update or delete on privacy_requests
  for each row execute function privacy_requests_guard();

-- Who the request is about, fixed when it is made.
create table privacy_request_subjects (
  organization_id uuid not null references organizations(id),
  request_id uuid not null,
  person_id uuid not null,
  created_at timestamptz not null default now(),
  primary key (request_id, person_id),
  foreign key (organization_id, request_id) references privacy_requests (organization_id, id),
  foreign key (organization_id, person_id) references persons (organization_id, id)
);
create index privacy_request_subjects_person_idx on privacy_request_subjects
  (organization_id, person_id);
create trigger privacy_request_subjects_append_only before update or delete
  on privacy_request_subjects for each row execute function forbid_mutation();

-- The email that says a request is finished: sent once to the address the person had. It carries
-- no code, so it needs no placeholder; its address is removed as soon as the provider has answered.
alter table identity_code_mails drop constraint identity_code_mails_purpose_check;
alter table identity_code_mails add constraint identity_code_mails_purpose_check check (
  purpose in ('staff_invitation', 'claim', 'person_invitation', 'team_invitation',
              'booking_roster_invitation', 'privacy_request')
);
alter table identity_code_mails drop constraint identity_code_mails_check;
alter table identity_code_mails add constraint identity_code_mails_check check (
  purpose in ('team_invitation', 'privacy_request') or body like '%{{%}}%'
);
