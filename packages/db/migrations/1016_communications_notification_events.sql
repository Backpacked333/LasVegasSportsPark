-- 1016_communications_notification_events.sql
-- Communications module (SPK-COMMS-002, SPK-COMMS-005, SPK-READY-001): the events one notice is
-- about when it is about several. A published draft or a changed series tells each person once, so
-- the notice's own subject is the publication or the group, and each event it told about is a row
-- here with what the notice said of it. A notice about one event keeps that event as its subject
-- and has no rows.
--
-- What reads it: fixture readiness (were the teams told of the current time of this game?), the
-- replacement of older unsent notices and reminders about a moved or canceled event, and the
-- impact of a closure (messages not sent yet). What was said is a fact: rows never change.

create table notification_events (
  organization_id uuid not null references organizations(id),
  notification_id uuid not null,
  event_id uuid not null,
  -- What the notice said of this event; the same words as a notice of its own would have.
  kind text not null check (kind in ('schedule_published', 'schedule_changed', 'cancellation')),
  details_before jsonb,
  details_after jsonb,
  created_at timestamptz not null default now(),
  primary key (organization_id, notification_id, event_id),
  foreign key (organization_id, notification_id) references notifications (organization_id, id),
  foreign key (organization_id, event_id) references events (organization_id, id),
  check (details_before is not null or details_after is not null)
);
create index notification_events_event_idx on notification_events (organization_id, event_id);
create trigger notification_events_append_only before update or delete on notification_events
  for each row execute function forbid_mutation();
