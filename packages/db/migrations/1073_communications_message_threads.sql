-- 1073_communications_message_threads.sql
-- Communications module: messages between a family and a coach through the park, and the team
-- thread (SPK-COMMS-010, proposed amendment PA-12; Proposed until DEC-108 is answered; capability
-- `coach_messaging`). Handoff screens M 4d "Message the coach", M 1i "Team chat" and the staff
-- "Coach · Team messages".
--
--   * message_threads: one `team` thread per team entry (the coach posts to every family of the
--     team) and one `direct` thread per team entry, adult customer and participant (the adult
--     writes for themselves or for a child they may act for; the coach side is whoever coaches the
--     team at the clock, so it is never stored). `context_id` is the competition module's team
--     entry: a reference without a cross-module key.
--   * thread_messages: append-only. `seq` orders a thread's messages without gaps; `thread_kind`
--     repeats the thread's kind so the database itself refuses a family member's message in a
--     team thread. A message may be about an event (a fixture) and may answer a team post
--     (`reply_to_message_id`): that answer lives in the family's direct thread, so only the coach
--     and that family ever see it.
--   * thread_message_withdrawals: append-only correction rows. A withdrawn message is never
--     changed or removed; participants stop seeing its text, and the audited safeguarding review
--     still reads it.
--   * thread_read_cursors: how far each person has read each thread, per participant they act
--     for (a coach acts for themselves), for unread counts and "Read by 7 of 9".
-- No contact detail of either side is stored here or returned by any read of these tables.

create table message_threads (
  id uuid primary key,
  organization_id uuid not null references organizations(id),
  kind text not null check (kind in ('direct', 'team')),
  context_type text not null check (context_type in ('team_entry')),
  context_id uuid not null,
  -- Direct threads only: the adult who writes, and the participant the thread is about (the adult
  -- themselves, or a child they hold receive_messages over; re-checked on every read and write).
  customer_person_id uuid,
  subject_person_id uuid,
  last_seq integer not null default 0 check (last_seq >= 0),
  last_message_at timestamptz,
  opened_by jsonb not null,
  revision integer not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  -- Referenced by thread_messages so a message can never claim another kind than its thread's.
  unique (organization_id, id, kind),
  foreign key (organization_id, customer_person_id) references persons (organization_id, id),
  foreign key (organization_id, subject_person_id) references persons (organization_id, id),
  constraint message_threads_parties_check check (
    (kind = 'direct' and customer_person_id is not null and subject_person_id is not null)
    or (kind = 'team' and customer_person_id is null and subject_person_id is null)
  )
);
-- One team thread per team; one direct thread per team, adult and participant.
create unique index message_threads_team_once_idx
  on message_threads (organization_id, context_type, context_id) where kind = 'team';
create unique index message_threads_direct_once_idx
  on message_threads (organization_id, context_type, context_id, customer_person_id, subject_person_id)
  where kind = 'direct';
create index message_threads_customer_idx
  on message_threads (organization_id, customer_person_id) where kind = 'direct';
create trigger message_threads_touch before update on message_threads
  for each row execute function touch_updated_at();

-- A thread never changes what it is or who it is between; only its message counter moves.
create or replace function message_threads_guard() returns trigger
language plpgsql as $$
begin
  if new.id <> old.id
     or new.organization_id <> old.organization_id
     or new.kind <> old.kind
     or new.context_type <> old.context_type
     or new.context_id <> old.context_id
     or new.customer_person_id is distinct from old.customer_person_id
     or new.subject_person_id is distinct from old.subject_person_id then
    raise exception 'message thread % cannot change its kind, context or parties', old.id
      using errcode = 'restrict_violation';
  end if;
  if new.last_seq < old.last_seq then
    raise exception 'message thread % cannot move its message counter back', old.id
      using errcode = 'restrict_violation';
  end if;
  return new;
end
$$;
create trigger message_threads_guard before update on message_threads
  for each row execute function message_threads_guard();
create trigger message_threads_no_delete before delete on message_threads
  for each row execute function forbid_mutation();

create table thread_messages (
  id uuid primary key,
  organization_id uuid not null references organizations(id),
  thread_id uuid not null,
  thread_kind text not null,
  seq integer not null check (seq > 0),
  author_person_id uuid not null,
  author_side text not null check (author_side in ('family', 'coach')),
  -- The ceiling of what can be stored; the limit people meet is policy content (DEC-110).
  body text not null check (char_length(body) between 1 and 4000),
  about_type text check (about_type in ('fixture')),
  about_id uuid,
  reply_to_message_id uuid,
  correlation_id text,
  created_at timestamptz not null,
  unique (organization_id, id),
  unique (organization_id, thread_id, seq),
  foreign key (organization_id, thread_id, thread_kind)
    references message_threads (organization_id, id, kind),
  foreign key (organization_id, author_person_id) references persons (organization_id, id),
  foreign key (organization_id, reply_to_message_id) references thread_messages (organization_id, id),
  constraint thread_messages_about_check check ((about_type is null) = (about_id is null)),
  -- Only the coach side posts to a whole team; a family's words always stay in its direct thread.
  constraint thread_messages_team_author_check check (thread_kind <> 'team' or author_side = 'coach'),
  -- An answer to a team post is private: it is never itself a team post.
  constraint thread_messages_reply_private_check check (reply_to_message_id is null or thread_kind = 'direct')
);
create index thread_messages_reply_idx
  on thread_messages (organization_id, reply_to_message_id) where reply_to_message_id is not null;
-- The rate limit counts an author's recent messages (SPK-COMMS-010).
create index thread_messages_author_recent_idx
  on thread_messages (organization_id, author_person_id, created_at);
create trigger thread_messages_append_only before update or delete on thread_messages
  for each row execute function forbid_mutation();

create table thread_message_withdrawals (
  id uuid primary key,
  organization_id uuid not null references organizations(id),
  message_id uuid not null,
  withdrawn_by_person_id uuid not null,
  withdrawn_by jsonb not null,
  reason text check (reason is null or char_length(reason) between 1 and 2000),
  created_at timestamptz not null,
  unique (organization_id, id),
  -- A message is withdrawn at most once.
  unique (organization_id, message_id),
  foreign key (organization_id, message_id) references thread_messages (organization_id, id),
  foreign key (organization_id, withdrawn_by_person_id) references persons (organization_id, id)
);
create trigger thread_message_withdrawals_append_only
  before update or delete on thread_message_withdrawals
  for each row execute function forbid_mutation();

create table thread_read_cursors (
  id uuid primary key,
  organization_id uuid not null references organizations(id),
  thread_id uuid not null,
  reader_person_id uuid not null,
  -- The participant the reader read for: a child or themselves on the family side, themselves on
  -- the coach side.
  acting_for_person_id uuid not null,
  side text not null check (side in ('family', 'coach')),
  read_through_seq integer not null check (read_through_seq >= 0),
  read_at timestamptz not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  unique (organization_id, thread_id, reader_person_id, acting_for_person_id),
  foreign key (organization_id, thread_id) references message_threads (organization_id, id),
  foreign key (organization_id, reader_person_id) references persons (organization_id, id),
  foreign key (organization_id, acting_for_person_id) references persons (organization_id, id),
  constraint thread_read_cursors_coach_self_check
    check (side <> 'coach' or acting_for_person_id = reader_person_id)
);
create trigger thread_read_cursors_touch before update on thread_read_cursors
  for each row execute function touch_updated_at();

-- A read position only moves forward.
create or replace function thread_read_cursors_guard() returns trigger
language plpgsql as $$
begin
  if new.read_through_seq < old.read_through_seq then
    raise exception 'read position of thread % cannot move back', old.thread_id
      using errcode = 'restrict_violation';
  end if;
  return new;
end
$$;
create trigger thread_read_cursors_guard before update on thread_read_cursors
  for each row execute function thread_read_cursors_guard();
