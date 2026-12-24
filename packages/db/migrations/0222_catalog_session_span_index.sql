-- 0222_catalog_session_span_index.sql
-- SPK-CAT-002, SPK-ENTRY-003, SPK-YOUTH-007, §5.9 check-in and family calendar, §5.10.
--
-- A pass scan, the desk's sessions for a day, and a family calendar ask which sessions overlap
-- a window. Listing every session of an offering and filtering in the application walks canceled
-- and completed history. These indexes match `tstzrange(scheduled_start, scheduled_end, '[)') &&
-- window`: one for a facility's day (organization + span, then the offering's facility), one for
-- a single offering's window.
create index offering_sessions_span_idx on offering_sessions using gist (
  organization_id,
  tstzrange(scheduled_start, scheduled_end, '[)')
);

create index offering_sessions_offering_span_idx on offering_sessions using gist (
  organization_id,
  offering_id,
  tstzrange(scheduled_start, scheduled_end, '[)')
);
