-- 0816_entry_release_once_per_visit.sql
-- SPK-ENTRY-007, §4.9: a child leaves an arrival once. Two members of staff releasing the same child
-- at the same moment used to store two releases to two adults. The service refuses the second; this
-- is the guarantee behind it: an online release of a visit that already has one is refused.
--
--   * The visit row is locked first, so two transactions that insert at once are one after the
--     other whatever the caller locked.
--   * Offline releases are facts that already happened during an outage: they are always recorded,
--     and a second one opens an exception for the desk (§4.15), so they are not refused here.
--   * A trigger rather than a unique index: releases stored before this migration are append-only
--     and are not judged.
create function release_records_once_per_visit() returns trigger language plpgsql as $$
begin
  if new.outcome <> 'released' or new.source <> 'online' or new.visit_id is null then
    return new;
  end if;
  perform 1 from visits
    where organization_id = new.organization_id and id = new.visit_id
    for update;
  if exists (
    select 1 from release_records
      where organization_id = new.organization_id
        and visit_id = new.visit_id
        and outcome = 'released'
  ) then
    raise exception 'visit % already has a release', new.visit_id
      using errcode = 'unique_violation', constraint = 'release_records_once_per_visit';
  end if;
  return new;
end
$$;
create trigger release_records_once_per_visit before insert on release_records
  for each row execute function release_records_once_per_visit();
create index release_records_visit_idx on release_records (organization_id, visit_id)
  where visit_id is not null;
