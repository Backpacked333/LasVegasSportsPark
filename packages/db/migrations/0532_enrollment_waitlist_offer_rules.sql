-- Waitlist offer rules (PA-19 part 1, SPK-REG-013, DEC-121; S 2c). Proposed, behind the
-- `waitlist_offer_rules` capability switch.
--
--   * An offer in flight can be given more time by staff ("Extend +12 h / +24 h"). The offer keeps
--     its place: the holds that reserve it move to the new expiry (services/capacity.service.ts
--     `reassignHold`), so the pool's `committed + held <= capacity` check still counts the place
--     once, and `waitlist_offers_hold_idx` still ties the hold to this one offer. How many times
--     and how far is policy (enrollment.policy.ts `waitlistOfferExtension`); the row keeps the
--     count and the minutes added so the bound is checked against the record, not a client.
--   * A per-organization setting says whether a freed place is offered to the next family by
--     itself. No row means "yes": that is what offer generation has always done
--     (`enrollment.capacity_released` -> `enrollment.offer_waitlist`). A row with
--     `auto_offer_next = false` pauses generation while the capability is on; staff then hand each
--     place on with the offer command (`POST /v1/waitlist-entries/{id}/offer`).
--
-- Never two live offers for one place is the existing constraints' job and is unchanged:
-- `capacity_pools_within_capacity`, `waitlist_offers_hold_idx` (one offer per hold) and
-- `waitlist_offers_open_idx` (one open offer per entry).

alter table waitlist_offers
  add column extension_count integer not null default 0,
  add column extended_minutes integer not null default 0,
  add constraint waitlist_offers_extension_shape check (
    extension_count >= 0 and extended_minutes >= 0 and (extension_count = 0) = (extended_minutes = 0)
  );

create table waitlist_settings (
  organization_id uuid primary key references organizations(id),
  auto_offer_next boolean not null default true,
  changed_at timestamptz not null,
  revision integer not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create trigger waitlist_settings_touch before update on waitlist_settings
  for each row execute function touch_updated_at();
