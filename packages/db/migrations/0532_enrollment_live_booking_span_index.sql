-- 0532_enrollment_live_booking_span_index.sql
-- SPK-ENTRY-003, SPK-YOUTH-007, §5.9, §5.10.
--
-- Check-in and the family calendar read a person's pending and confirmed session bookings that
-- overlap a window. The participant btree on scheduled_start walks every earlier booking of that
-- person. The live set is the partial predicate; the GiST answers the window.
create index session_bookings_live_span_idx on session_bookings using gist (
  organization_id,
  participant_person_id,
  tstzrange(scheduled_start, scheduled_end, '[)')
)
where status in ('pending', 'confirmed');
