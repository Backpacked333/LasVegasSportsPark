-- 0811_entry_live_presence_indexes.sql
-- SPK-ENTRY-008, SPK-ENTRY-003, §5.9 online check-in and occupancy, §5.10.
--
-- Occupancy sums who is still on site and the latest arrival, void or departure. The facility
-- time index includes every historical visit, so those reads walked the facility's history.
-- On-site visits are the live set. The received and voided indexes make the freshness instant
-- an index max. Voiding a visit looks up its live check-ins by visit, which the person index
-- cannot serve.
create index visits_on_site_arrived_idx
  on visits (organization_id, facility_id, arrived_at)
  include (party_size)
  where status = 'on_site';

create index visits_facility_received_idx
  on visits (organization_id, facility_id, received_at desc);

create index visits_facility_voided_idx
  on visits (organization_id, facility_id, voided_at desc)
  where voided_at is not null;

create index departures_facility_received_idx
  on departures (organization_id, facility_id, received_at desc);

create index session_checkins_live_visit_idx
  on session_checkins (organization_id, visit_id)
  where status in ('held', 'admitted') and visit_id is not null;
