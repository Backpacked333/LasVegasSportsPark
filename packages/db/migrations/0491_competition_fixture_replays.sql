-- 0491_competition_fixture_replays.sql
-- A game that is played again (SPK-RESULT-001, SPK-RESULT-005): the replay names the game it
-- replays, so the table counts one of the two and staff see both. The first game keeps its result
-- and its history. An abandoned game needs no second one: it is given a new date (FixtureMachine).

alter table fixtures add constraint fixtures_season_id_key unique (organization_id, season_id, id);

alter table fixtures add column replay_of_fixture_id uuid;
alter table fixtures
  add constraint fixtures_replay_of_fkey foreign key (organization_id, season_id, replay_of_fixture_id)
  references fixtures (organization_id, season_id, id);
alter table fixtures
  add constraint fixtures_replay_not_itself
  check (replay_of_fixture_id is null or replay_of_fixture_id <> id);

-- One replay per game. A replay that was called off does not count, so another one can be added.
create unique index fixtures_one_replay_idx on fixtures (organization_id, replay_of_fixture_id)
  where replay_of_fixture_id is not null and status <> 'canceled';

-- A replay is between the same two teams (either may be at home), and stays the replay of that game.
create function fixtures_replay_guard() returns trigger language plpgsql as $$
begin
  if tg_op = 'UPDATE' and new.replay_of_fixture_id is distinct from old.replay_of_fixture_id then
    raise exception 'the game a fixture replays cannot be changed (SPK-RESULT-005)'
      using errcode = 'restrict_violation';
  end if;
  if new.replay_of_fixture_id is not null and not exists (
    select 1 from fixtures o
     where o.organization_id = new.organization_id
       and o.id = new.replay_of_fixture_id
       and least(o.home_entry_id, o.away_entry_id) = least(new.home_entry_id, new.away_entry_id)
       and greatest(o.home_entry_id, o.away_entry_id) = greatest(new.home_entry_id, new.away_entry_id)
       and o.away_entry_id is not null
       and new.away_entry_id is not null
  ) then
    raise exception 'a replay is played by the same two teams (SPK-RESULT-005)'
      using errcode = 'check_violation';
  end if;
  return new;
end;
$$;
create trigger fixtures_replay_guard
  before insert or update of replay_of_fixture_id, home_entry_id, away_entry_id on fixtures
  for each row execute function fixtures_replay_guard();
