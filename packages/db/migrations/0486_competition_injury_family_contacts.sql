-- 0486_competition_injury_family_contacts.sql
-- SPK-DISC-001, SPK-COMMS-004, §4.14: a message in an app is not proof that a family knows their
-- child is hurt. This records the phone calls: who of the staff phoned, whom, when, and whether
-- somebody answered. Until one call was answered the injury stays on the front desk's list
-- ("Phone the family").
--
--   * Append-only (`forbid_mutation`): each call is a fact; another call is another row.
--   * `contacted_name` is the name the caller read on the contact list and asked for; it is shown to
--     the staff who follow the injury up, never in an event, an audit record or an exception.
create table incident_family_contacts (
  id uuid primary key,
  organization_id uuid not null references organizations(id),
  incident_id uuid not null,
  contacted_name text not null check (length(btrim(contacted_name)) between 1 and 120),
  relationship text check (length(btrim(relationship)) between 1 and 60),
  answered boolean not null,
  contacted_at timestamptz not null,
  recorded_by jsonb not null,
  recorded_by_person_id uuid,
  recorded_at timestamptz not null,
  unique (organization_id, id),
  foreign key (organization_id, incident_id) references incidents (organization_id, id),
  foreign key (organization_id, recorded_by_person_id) references persons (organization_id, id),
  constraint incident_family_contacts_not_ahead check (contacted_at <= recorded_at)
);
create index incident_family_contacts_incident_idx
  on incident_family_contacts (organization_id, incident_id, contacted_at);
create trigger incident_family_contacts_append_only
  before update or delete on incident_family_contacts
  for each row execute function forbid_mutation();
