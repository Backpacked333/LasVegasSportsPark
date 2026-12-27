-- 0976_facilities_wayfinding.sql
-- Facilities module: how a visitor reaches a space (parent-app redesign M 1b "North Complex · Gate
-- B" and Directions, M 1h "a 4 min walk"; SPK-UX-004, SPK-SCHED-008). Recorded facts that staff
-- maintain, never estimates:
--   facility_gates  the gates of a facility: a name and a map pin (WGS 84 decimal degrees);
--   space_gates     the gate a space (a scheduling resource) is reached through, at most one;
--   walk_times      walking minutes from a gate to a space, or between two spaces. A pair of
--                   spaces is stored once, in id order (the walk is the same both ways).
-- A gate, a space and a walk time always belong to one facility (facility-scoped keys, as 0301).
-- Nothing here changes availability or scheduling; no capability gates a fact (ADR-009 item 3).

create table facility_gates (
  id uuid primary key,
  organization_id uuid not null references organizations(id),
  facility_id uuid not null,
  name text not null check (length(btrim(name)) between 1 and 80),
  latitude numeric(9, 6) not null check (latitude between -90 and 90),
  longitude numeric(9, 6) not null check (longitude between -180 and 180),
  created_by jsonb not null,
  updated_by jsonb not null,
  revision integer not null default 1 check (revision >= 1),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  unique (organization_id, facility_id, id),
  foreign key (organization_id, facility_id) references facilities (organization_id, id)
);
-- one gate per name at a facility ("Gate B" and "gate b " are the same gate)
create unique index facility_gates_name_idx
  on facility_gates (organization_id, facility_id, lower(btrim(name)));

create trigger facility_gates_touch before update on facility_gates
  for each row execute function touch_updated_at();

create table space_gates (
  id uuid primary key,
  organization_id uuid not null references organizations(id),
  facility_id uuid not null,
  resource_id uuid not null,
  gate_id uuid not null,
  updated_by jsonb not null,
  revision integer not null default 1 check (revision >= 1),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  -- a space is reached through at most one gate
  unique (organization_id, resource_id),
  -- the space and the gate are of the record's facility
  foreign key (organization_id, facility_id, resource_id)
    references resources (organization_id, facility_id, id),
  foreign key (organization_id, facility_id, gate_id)
    references facility_gates (organization_id, facility_id, id)
);
create index space_gates_gate_idx on space_gates (organization_id, gate_id);

create trigger space_gates_touch before update on space_gates
  for each row execute function touch_updated_at();

create table walk_times (
  id uuid primary key,
  organization_id uuid not null references organizations(id),
  facility_id uuid not null,
  from_gate_id uuid,
  from_resource_id uuid,
  to_resource_id uuid not null,
  minutes integer not null check (minutes between 1 and 120),
  updated_by jsonb not null,
  revision integer not null default 1 check (revision >= 1),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  -- from a gate or from a space, never both and never neither
  constraint walk_times_one_origin
    check ((from_gate_id is null) <> (from_resource_id is null)),
  -- two different spaces, stored once in id order
  constraint walk_times_ordered_spaces
    check (from_resource_id is null or from_resource_id < to_resource_id),
  foreign key (organization_id, facility_id, from_gate_id)
    references facility_gates (organization_id, facility_id, id),
  foreign key (organization_id, facility_id, from_resource_id)
    references resources (organization_id, facility_id, id),
  foreign key (organization_id, facility_id, to_resource_id)
    references resources (organization_id, facility_id, id)
);
-- one walk time per pair of spaces, and per gate and space
create unique index walk_times_spaces_idx
  on walk_times (organization_id, from_resource_id, to_resource_id)
  where from_resource_id is not null;
create unique index walk_times_gate_idx
  on walk_times (organization_id, from_gate_id, to_resource_id)
  where from_gate_id is not null;
create index walk_times_facility_idx on walk_times (organization_id, facility_id);

create trigger walk_times_touch before update on walk_times
  for each row execute function touch_updated_at();
