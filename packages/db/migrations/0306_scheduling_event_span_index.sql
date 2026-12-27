-- 0306_scheduling_event_span_index.sql
-- SPK-SCHED-010, §5.9 published-schedule visibility, §5.10 workload envelope.
--
-- Staff and public day views ask which events overlap a window (`scheduled_start < window end
-- AND scheduled_end > window start`). The btree on (organization, facility, scheduled_start)
-- answers the first comparison by walking every event that started before the window ends,
-- which is the facility's history. A GiST on the same half-open span the queries compare
-- returns the window. btree_gist (migration 0001) supplies the uuid operator class.
create index events_facility_span_idx on events using gist (
  organization_id,
  facility_id,
  tstzrange(scheduled_start, scheduled_end, '[)')
);
