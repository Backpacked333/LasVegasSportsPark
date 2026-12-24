-- 0492_competition_no_officials.sql
-- SPK-STAFF-002, SPK-READY-001: a schedule plan can say that its games need no official (0).
-- Null still means that the plan does not say.
alter table fixture_specifications
  drop constraint fixture_specifications_officials_per_game_check,
  add constraint fixture_specifications_officials_per_game_check
    check (officials_per_game is null or officials_per_game >= 0);
