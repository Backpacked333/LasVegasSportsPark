-- 0468_competition_fixture_first_schedule.sql
-- The first time a fixture was ever given (SPK-FIX-002, SPK-FIX-005, SPK-SCHED-010). A fixture made
-- by the generator is an obligation, not a game anybody was told about, until its game is
-- published. `first_scheduled_start` is null exactly while no time was ever set, whatever the
-- fixture's state is now: only such fixtures may be replaced by a new generation run, and a
-- canceled one that never had a time is not shown to the public as a canceled game.

alter table fixtures add column first_scheduled_start timestamptz;

update fixtures f
   set first_scheduled_start = coalesce(
     f.scheduled_start,
     -- a postponed or canceled fixture keeps no link to its game: the game itself still does
     (select min(e.scheduled_start)
        from events e
       where e.organization_id = f.organization_id
         and e.source_type = 'fixture'
         and e.source_id = f.id
         and e.published_revision is not null)
   );

-- The database keeps the fact, whichever writer schedules the fixture: set with the first time,
-- never moved and never cleared.
create function fixtures_first_scheduled_start() returns trigger language plpgsql as $$
begin
  if tg_op = 'UPDATE' and old.first_scheduled_start is not null then
    new.first_scheduled_start := old.first_scheduled_start;
  else
    new.first_scheduled_start := new.scheduled_start;
  end if;
  return new;
end;
$$;
create trigger fixtures_first_scheduled_start before insert or update on fixtures
  for each row execute function fixtures_first_scheduled_start();
