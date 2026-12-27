-- 1047_communications_event_reason_erasable.sql
-- §4.14: the reason a grouped notice keeps for each event (migration 1046) is a sentence staff
-- typed, so a reviewed deletion may take a person's name out of it, as from the notice itself
-- (migration 0133). The rows refuse every other change.

insert into privacy_erasable_columns (table_name, column_name)
values ('notification_events', 'reason');
