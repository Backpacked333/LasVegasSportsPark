-- Scheduling module: slot holds kept by the server (SPK-SCHED-011, proposed amendment PA-18;
-- DEC-120; staff screens S 2b "Hold" and S 5a; §4.7 invariant 4).
--
-- A slot hold is a staff member's short claim on one space and time range while a booking is
-- taken. It must be refused when it overlaps a booking, an event or another live hold, and a
-- booking must be refused while somebody else's hold is live. Both rules are the one the module
-- already has for reservations, so a hold takes the same rows: one `reservation_units` row per
-- conflict unit of the space, under the existing exclusion constraint
-- `reservation_units_no_overlap`. A whole pitch held therefore blocks its halves, exactly as a
-- booked one does, and two staff holding the same slot at once are decided by the database.
--
-- Migration 0300 is applied and immutable; this file adds:
-- 1. `slot_holds`: the record (space, range, purpose, who, expiry, extensions, lifecycle).
-- 2. `reservation_units` may belong to a slot hold instead of an event's reservation: exactly one
--    owner per row. `hold_expires_at` copies the hold's expiry so reads can ignore a hold whose
--    time has passed without joining; writers release such rows before they insert (the constraint
--    itself cannot see the clock).

create table slot_holds (
  id uuid primary key,
  organization_id uuid not null references organizations(id),
  facility_id uuid not null,
  resource_id uuid not null,
  held tstzrange not null check (not isempty(held) and not lower_inf(held) and not upper_inf(held)),
  -- What the hold is for, in the staff member's words ("Chen party").
  purpose text not null check (char_length(purpose) between 1 and 120),
  held_by_person_id uuid not null,
  held_by jsonb not null,
  placed_at timestamptz not null,
  expires_at timestamptz not null,
  extensions integer not null default 0 check (extensions >= 0),
  status text not null default 'active' check (status in ('active', 'released', 'expired', 'consumed')),
  ended_at timestamptz,
  end_reason text,
  -- The record that took the slot (a booking), when the hold was consumed.
  consumed_by_type text,
  consumed_by_id uuid,
  revision integer not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  foreign key (organization_id, facility_id) references facilities (organization_id, id),
  constraint slot_holds_resource_same_facility
    foreign key (organization_id, facility_id, resource_id)
    references resources (organization_id, facility_id, id),
  constraint slot_holds_held_by_person_fk
    foreign key (organization_id, held_by_person_id) references persons (organization_id, id),
  constraint slot_holds_expiry_after_placing check (expires_at > placed_at),
  constraint slot_holds_end_fact check ((status = 'active') = (ended_at is null)),
  constraint slot_holds_consumed_names_record check (
    (status = 'consumed') = (consumed_by_type is not null and consumed_by_id is not null)
  )
);
create index slot_holds_facility_live_idx on slot_holds using gist (organization_id, facility_id, held)
  where status = 'active';
create index slot_holds_due_idx on slot_holds (expires_at) where status = 'active';
create index slot_holds_holder_live_idx on slot_holds (organization_id, held_by_person_id)
  where status = 'active';
create trigger slot_holds_touch before update on slot_holds
  for each row execute function touch_updated_at();

alter table reservation_units
  alter column reservation_id drop not null,
  alter column event_id drop not null,
  add column slot_hold_id uuid,
  add column hold_expires_at timestamptz,
  add constraint reservation_units_slot_hold_fk
    foreign key (organization_id, slot_hold_id) references slot_holds (organization_id, id),
  add constraint reservation_units_one_owner check (
    (slot_hold_id is null and event_id is not null and reservation_id is not null
      and hold_expires_at is null)
    or (slot_hold_id is not null and event_id is null and reservation_id is null
      and hold_expires_at is not null)
  );
create index reservation_units_slot_hold_idx on reservation_units (organization_id, slot_hold_id)
  where slot_hold_id is not null;
