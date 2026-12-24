-- 0476_competition_answered_for_start.sql
-- The time a player's answer was about (SPK-CAP-003, SPK-SCHED-010): "available" for Tuesday says
-- nothing about Wednesday. An answer is kept, never deleted, when the game moves; readers count it
-- only while the game still starts at the time it was given for.
--
-- `answered_for_start`: the game's start when the answer was given. `answered_without_date`: it was
-- given while the game had no date, so it stops counting once the game gets one. Answers from
-- before this migration carry neither and stay valid: what they were about is not known.

alter table availability_responses add column answered_for_start timestamptz;
alter table availability_responses
  add column answered_without_date boolean not null default false;
alter table availability_responses
  add constraint availability_responses_one_subject
  check (not (answered_without_date and answered_for_start is not null));
