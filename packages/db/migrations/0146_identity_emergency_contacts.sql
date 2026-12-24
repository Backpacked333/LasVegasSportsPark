-- 0146_identity_emergency_contacts.sql
-- Identity: who to phone when a child is hurt or nobody comes for them (SPK-IAM-001 people exist
-- without accounts, SPK-ENTRY-004 actionable arrival information, §4.14 child information
-- minimized). A guardian names up to two people, first one first. They need no account and no
-- relationship record, and being on this list gives them no permission: collecting a child stays
-- with `access_grants` (SPK-ENTRY-007).
--
-- The list is replaced as a whole under its own revision (§4.9), so two guardians never overwrite
-- each other without seeing it. An empty list keeps its row and its revision.

create table person_emergency_contact_lists (
  organization_id uuid not null references organizations(id),
  person_id uuid not null,
  revision integer not null default 1 check (revision > 0),
  updated_by jsonb not null,
  updated_by_person_id uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null,
  primary key (organization_id, person_id),
  foreign key (organization_id, person_id) references persons (organization_id, id),
  foreign key (organization_id, updated_by_person_id) references persons (organization_id, id)
);

create table person_emergency_contacts (
  id uuid primary key,
  organization_id uuid not null references organizations(id),
  person_id uuid not null,
  -- at most two per child: two positions, each used once
  position smallint not null check (position in (1, 2)),
  name text not null check (length(btrim(name)) between 1 and 120),
  phone text not null check (
    phone ~ '^\+?[0-9 ().-]{7,32}$'
    and length(regexp_replace(phone, '[^0-9]', '', 'g')) between 7 and 20
  ),
  relationship text not null check (length(btrim(relationship)) between 1 and 60),
  created_at timestamptz not null default now(),
  unique (organization_id, id),
  constraint person_emergency_contacts_position_key unique (organization_id, person_id, position),
  foreign key (organization_id, person_id)
    references person_emergency_contact_lists (organization_id, person_id)
);
