-- Contact log (PA-19 part 2, SPK-SUPPORT-004, DEC-122; S 2c "Call family", S 4c). Proposed, behind
-- the `contact_log` capability switch.
--
-- A staff member notes that they contacted a person, or tried to: who, when, by which channel,
-- how it went and what it was about (a waitlist offer, an expected arrival). There is no free
-- text: the log says that a contact happened, never what was said (§4.14 minimization).
--
--   * Append-only (`forbid_mutation`). An entry logged in error is corrected by a new row of kind
--     `retraction` that names it and carries the reason; an entry is retracted at most once.
--   * `subject_type`/`subject_id` name a record of another module. It is a reference only: support
--     never reads or writes that record through this table, and no foreign key crosses modules.
--   * Staff-only. Reads and writes are authorized like reading the person's contact details
--     (identity's own read of the person, with the operator's principal).

create table contact_log_entries (
  id uuid primary key,
  organization_id uuid not null references organizations(id),
  person_id uuid not null,
  kind text not null default 'contact' check (kind in ('contact', 'retraction')),
  channel text check (channel in ('phone', 'text', 'email', 'in_person')),
  outcome text check (outcome in ('reached', 'no_answer', 'left_message')),
  subject_type text check (subject_type in
    ('waitlist_offer', 'expected_arrival', 'enrollment', 'booking', 'support_case')),
  subject_id uuid,
  facility_id uuid,
  corrects_id uuid,
  reason text check (reason is null or length(reason) between 1 and 500),
  contacted_at timestamptz not null,
  recorded_by_person_id uuid not null,
  recorded_by jsonb not null check (jsonb_typeof(recorded_by) = 'object'),
  recorded_at timestamptz not null default now(),
  unique (organization_id, id),
  foreign key (organization_id, person_id) references persons (organization_id, id),
  foreign key (organization_id, recorded_by_person_id) references persons (organization_id, id),
  foreign key (organization_id, facility_id) references facilities (organization_id, id),
  foreign key (organization_id, corrects_id) references contact_log_entries (organization_id, id),
  constraint contact_log_subject_whole check ((subject_type is null) = (subject_id is null)),
  constraint contact_log_kind_shape check (
    (kind = 'contact' and channel is not null and corrects_id is null and reason is null)
    or (kind = 'retraction' and corrects_id is not null and reason is not null
        and channel is null and outcome is null)
  )
);
-- An entry is retracted at most once.
create unique index contact_log_one_retraction_idx
  on contact_log_entries (organization_id, corrects_id) where corrects_id is not null;
create index contact_log_person_idx
  on contact_log_entries (organization_id, person_id, contacted_at desc, id desc);
create index contact_log_subject_idx
  on contact_log_entries (organization_id, subject_type, subject_id) where subject_id is not null;
create trigger contact_log_entries_append_only before update or delete on contact_log_entries
  for each row execute function forbid_mutation();
