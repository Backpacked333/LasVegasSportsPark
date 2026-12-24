-- 1046_communications_notification_event_facts.sql
-- Communications module (SPK-COMMS-002, SPK-COMMS-005): what a grouped notice needs to be told
-- again. When one event of an unsent group changes once more, the message that replaces the group
-- repeats what it said of the other events, so each row keeps the reason that was given for its
-- change and the record behind the event (a league game waits for a new date instead of being
-- canceled, SPK-FIX-002). Rows written before this migration have neither: the replacing message
-- then gives no reason and calls the game canceled, as an ordinary event.
--
-- The rows stay append-only (migration 1016): the columns are filled when the notice is written.

alter table notification_events
  add column reason text check (reason is null or length(reason) > 0),
  add column source_type text,
  add column source_id uuid;
