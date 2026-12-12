-- "Not coming" recorded by the desk (PA-19 part 3, SPK-ENTRY-009, DEC-123; S 2a, S 2d). Proposed,
-- behind the `expected_absence` capability switch.
--
-- A family tells the desk a participant will not come to a session; staff note it so the row
-- leaves "Still expected" and the coach sees "Not coming". It is an expectation told to staff,
-- never an attendance observation: `attendance_observations` stay facts seen at the activity
-- ("Absent" is observed), and a person who turns up anyway is recorded present as usual.
--
--   * Append-only (`forbid_mutation`). A note is corrected by a new row: `withdrawn` (the
--     participant is coming after all) names the note it takes back, with the reason; a later
--     `not_coming` names that withdrawal. `corrects_id` is "the row this one follows".
--   * One chain per person and activity (one row without `corrects_id`), and each row is followed
--     at most once, so the chain is a line and its last row is the single current answer: there
--     can never be two live notes for one person in one activity.
--   * A following row is about the same person and activity (composite foreign key).
--   * Coarse codes only for the reason and for who told staff; no free text about the participant
--     (§4.14). The free text is the reason of a withdrawal, as attendance corrections have.

create table expected_absences (
  id uuid primary key,
  organization_id uuid not null references organizations(id),
  facility_id uuid not null,
  person_id uuid not null,
  activity_type text not null check (activity_type in ('session', 'event')),
  activity_id uuid not null,
  offering_id uuid,
  kind text not null check (kind in ('not_coming', 'withdrawn')),
  reason_code text check (reason_code in ('illness', 'family', 'travel', 'transport', 'other')),
  told_by text check (told_by in ('guardian', 'participant', 'coach', 'other')),
  told_by_person_id uuid,
  corrects_id uuid,
  correction_reason text check (correction_reason is null or length(correction_reason) between 1 and 500),
  recorded_at timestamptz not null,
  recorded_by_person_id uuid not null,
  recorded_by jsonb not null check (jsonb_typeof(recorded_by) = 'object'),
  created_at timestamptz not null default now(),
  unique (organization_id, id),
  unique (organization_id, id, person_id, activity_type, activity_id),
  foreign key (organization_id, facility_id) references facilities (organization_id, id),
  foreign key (organization_id, person_id) references persons (organization_id, id),
  foreign key (organization_id, told_by_person_id) references persons (organization_id, id),
  foreign key (organization_id, recorded_by_person_id) references persons (organization_id, id),
  constraint expected_absences_chain_same_subject
    foreign key (organization_id, corrects_id, person_id, activity_type, activity_id)
    references expected_absences (organization_id, id, person_id, activity_type, activity_id),
  constraint expected_absences_kind_shape check (
    (kind = 'not_coming' and reason_code is not null and told_by is not null
      and correction_reason is null)
    or (kind = 'withdrawn' and corrects_id is not null and correction_reason is not null
      and reason_code is null and told_by is null and told_by_person_id is null)
  ),
  check (corrects_id is null or corrects_id <> id)
);
-- One chain per person and activity; each row is followed at most once.
create unique index expected_absences_one_chain_idx
  on expected_absences (organization_id, person_id, activity_type, activity_id)
  where corrects_id is null;
create unique index expected_absences_linear_idx
  on expected_absences (organization_id, corrects_id) where corrects_id is not null;
create index expected_absences_activity_idx
  on expected_absences (organization_id, activity_type, activity_id);
create trigger expected_absences_append_only before update or delete on expected_absences
  for each row execute function forbid_mutation();
