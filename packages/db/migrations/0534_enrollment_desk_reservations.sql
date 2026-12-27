-- 0534_enrollment_desk_reservations.sql
-- SPK-REG-006, SPK-PAY-002, SPK-PAY-012, §4.7 invariant 3, §4.11.
--
-- A registration reserved without payment, to be paid at the front desk. The place itself is still
-- held by the basket's capacity holds (0500): reserving moves their server-owned expiry to the
-- pay-by time, so capacity is never counted twice and the existing expiry timer releases the
-- place. This table keeps the facts the desk and the family need: the short code, the deadline,
-- where to pay, who reserved, and how the reservation ended.
create table desk_reservations (
  id uuid primary key,
  organization_id uuid not null references organizations(id),
  basket_id uuid not null,
  facility_id uuid not null,                          -- the front desk the family pays at
  code text not null check (code ~ '^[2-9A-HJ-NP-Z]{6}$'),  -- no 0/O or 1/I to misread
  status text not null default 'waiting' check (status in ('waiting', 'paid', 'released', 'expired')),
  reserved_at timestamptz not null,
  pay_by timestamptz not null,
  reserved_by jsonb not null,                         -- actor snapshot
  reserved_by_person_id uuid,
  closed_at timestamptz,
  closed_by text check (closed_by in ('customer', 'staff', 'system')),
  close_reason text,
  revision integer not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  foreign key (organization_id, basket_id) references baskets (organization_id, id),
  foreign key (organization_id, facility_id) references facilities (organization_id, id),
  foreign key (organization_id, reserved_by_person_id) references persons (organization_id, id),
  constraint desk_reservations_pay_by_after_reserved check (pay_by > reserved_at),
  constraint desk_reservations_closed_facts check (
    (status = 'waiting' and closed_at is null and closed_by is null and close_reason is null)
    or (status <> 'waiting' and closed_at is not null and closed_by is not null)
  )
);
-- One live reservation per basket, and a live code names one reservation in the organization.
create unique index desk_reservations_live_basket_idx
  on desk_reservations (organization_id, basket_id) where status = 'waiting';
create unique index desk_reservations_live_code_idx
  on desk_reservations (organization_id, code) where status = 'waiting';
-- The desk's list: who is waiting at this facility, soonest deadline first.
create index desk_reservations_waiting_idx
  on desk_reservations (organization_id, facility_id, pay_by, id) where status = 'waiting';
create index desk_reservations_basket_idx on desk_reservations (organization_id, basket_id, reserved_at desc);

create trigger desk_reservations_touch before update on desk_reservations
  for each row execute function touch_updated_at();

-- What was promised to the family never changes, and a reservation ends once.
create function desk_reservations_guard() returns trigger language plpgsql as $$
begin
  if new.organization_id <> old.organization_id or new.basket_id <> old.basket_id
     or new.facility_id <> old.facility_id or new.code <> old.code
     or new.reserved_at <> old.reserved_at or new.pay_by <> old.pay_by
     or new.reserved_by <> old.reserved_by
     or new.reserved_by_person_id is distinct from old.reserved_by_person_id then
    raise exception 'desk reservation facts are immutable'
      using errcode = '23514', constraint = 'desk_reservations_facts_immutable';
  end if;
  if old.status <> 'waiting' then
    raise exception 'a desk reservation that ended cannot change'
      using errcode = '23514', constraint = 'desk_reservations_ends_once';
  end if;
  return new;
end;
$$;
create trigger desk_reservations_guard before update on desk_reservations
  for each row execute function desk_reservations_guard();

create function desk_reservations_no_delete() returns trigger language plpgsql as $$
begin
  raise exception 'desk reservations are not deleted; release them instead'
    using errcode = '23514', constraint = 'desk_reservations_no_delete';
end;
$$;
create trigger desk_reservations_no_delete before delete on desk_reservations
  for each row execute function desk_reservations_no_delete();
