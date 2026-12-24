-- 0535_enrollment_one_makeup_per_missed_session.sql
-- Enrollment module, SPK-YOUTH-004, §4.7 (integrity in the database): one missed session is made up
-- once. Until now only the issue command's advisory lock stopped a second makeup for the same
-- participant and session; the rule is now the database's. A revoked makeup does not count, so it
-- may be given again, as before.
--
-- A database that already holds two makeups for one participant and session keeps them all: they
-- were promised to a family, may already be redeemed, and which one is wrong is a person's call.
-- The first one given stands; every later one is marked with the makeup it repeats
-- (`duplicate_of_makeup_id`) and is otherwise unchanged: it stays redeemable and staff can revoke
-- it. While one of them stands the session is made up, so no new makeup is given for it, even when
-- the first one was revoked. The mark exists only for those rows; no writer can set, move or clear
-- it afterwards.

alter table makeup_entitlements add column duplicate_of_makeup_id uuid;
alter table makeup_entitlements
  add constraint makeup_entitlements_duplicate_of_fkey
  foreign key (organization_id, duplicate_of_makeup_id) references makeup_entitlements (organization_id, id);

update makeup_entitlements m
   set duplicate_of_makeup_id = f.first_id
  from (
    select id,
           first_value(id) over (
             partition by organization_id, participant_person_id, originating_session_id
             order by created_at, id
           ) as first_id
      from makeup_entitlements
     where originating_session_id is not null
       and status <> 'revoked'
  ) f
 where f.id = m.id
   and f.first_id <> m.id;

create unique index makeup_entitlements_one_per_session_idx
  on makeup_entitlements (organization_id, participant_person_id, originating_session_id)
  where originating_session_id is not null
    and status <> 'revoked'
    and duplicate_of_makeup_id is null;

create function makeup_entitlements_duplicate_mark_guard() returns trigger language plpgsql as $$
begin
  if tg_op = 'INSERT' then
    if new.duplicate_of_makeup_id is not null then
      raise exception 'a makeup is never given as a duplicate of another (SPK-YOUTH-004)'
        using errcode = 'check_violation', constraint = 'makeup_entitlements_one_per_session_idx';
    end if;
    -- The index does not see a marked row. None is ever added, so this check needs no lock.
    if new.originating_session_id is not null and new.status <> 'revoked' and exists (
      select 1 from makeup_entitlements d
       where d.organization_id = new.organization_id
         and d.participant_person_id = new.participant_person_id
         and d.originating_session_id = new.originating_session_id
         and d.duplicate_of_makeup_id is not null
         and d.status <> 'revoked'
    ) then
      raise exception 'a makeup for this session still stands (SPK-YOUTH-004)'
        using errcode = 'unique_violation', constraint = 'makeup_entitlements_one_per_session_idx';
    end if;
  elsif new.duplicate_of_makeup_id is distinct from old.duplicate_of_makeup_id then
    raise exception 'the duplicate mark of a makeup never changes (SPK-YOUTH-004)'
      using errcode = 'restrict_violation';
  end if;
  return new;
end;
$$;
create trigger makeup_entitlements_duplicate_mark_guard
  before insert or update of duplicate_of_makeup_id on makeup_entitlements
  for each row execute function makeup_entitlements_duplicate_mark_guard();
