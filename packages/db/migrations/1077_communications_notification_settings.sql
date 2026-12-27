-- 1077_communications_notification_settings.sql
-- Communications module: notice topics, a mute per participant and quiet hours (SPK-COMMS-011,
-- proposed amendment PA-20; capability `notification_topics`, DEC-124; redesign handoff M 4c).
--
-- SPK-COMMS-007 keeps one switch per channel and category (migration 1000). This adds what a
-- person chooses by what a notice is about, and when it may interrupt them:
--
-- 1. notification_topic_preferences: one row per person and topic the person has switched. Only
--    the topics a person may switch are storable: changes and cancellations have no row and can
--    never be switched off; "new programs" is the promotional category of SPK-COMMS-007 and stays
--    in communication_preferences (one fact, not two).
-- 2. notification_participant_mutes: the account's person mutes the notices about one participant
--    they receive notices for. Nobody mutes themselves.
-- 3. notification_quiet_hours: at most one window per person, as minutes of the day on the clock
--    of one facility (SPK-SCHED-008); the facility is stored so the hours never depend on a
--    device's zone.
-- 4. delivery_preference_decisions: the fact that delivery followed one of these choices: a
--    channel a notice was not sent on (`not_sent`), or an attempt held until the end of the quiet
--    hours (`held`, with the instant it is released at). Append-only.
--
-- The operational in-app notice stays mandatory (migration 1000's check): none of these tables
-- can express switching it off.

create table notification_topic_preferences (
  id uuid primary key,
  organization_id uuid not null references organizations(id),
  person_id uuid not null,
  topic text not null check (topic in ('reminders', 'coach_requests', 'results')),
  enabled boolean not null,
  updated_by jsonb not null,
  revision integer not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  unique (organization_id, person_id, topic),
  foreign key (organization_id, person_id) references persons (organization_id, id)
);
create trigger notification_topic_preferences_touch before update on notification_topic_preferences
  for each row execute function touch_updated_at();

create table notification_participant_mutes (
  id uuid primary key,
  organization_id uuid not null references organizations(id),
  person_id uuid not null,
  participant_person_id uuid not null,
  muted boolean not null,
  updated_by jsonb not null,
  revision integer not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  unique (organization_id, person_id, participant_person_id),
  foreign key (organization_id, person_id) references persons (organization_id, id),
  foreign key (organization_id, participant_person_id) references persons (organization_id, id),
  constraint notification_participant_mutes_not_self check (person_id <> participant_person_id)
);
create trigger notification_participant_mutes_touch before update on notification_participant_mutes
  for each row execute function touch_updated_at();

create table notification_quiet_hours (
  id uuid primary key,
  organization_id uuid not null references organizations(id),
  person_id uuid not null,
  facility_id uuid not null,
  enabled boolean not null,
  -- Minutes since local midnight on the facility's clock; a window may cross midnight.
  start_minute integer not null check (start_minute between 0 and 1439),
  end_minute integer not null check (end_minute between 0 and 1439),
  updated_by jsonb not null,
  revision integer not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  unique (organization_id, person_id),
  foreign key (organization_id, person_id) references persons (organization_id, id),
  foreign key (organization_id, facility_id) references facilities (organization_id, id),
  constraint notification_quiet_hours_window check (start_minute <> end_minute)
);
create trigger notification_quiet_hours_touch before update on notification_quiet_hours
  for each row execute function touch_updated_at();

create table delivery_preference_decisions (
  id uuid primary key,
  organization_id uuid not null references organizations(id),
  notification_id uuid not null,
  recipient_id uuid not null,
  person_id uuid not null,
  channel text not null check (channel in ('in_app', 'push', 'email', 'sms')),
  decision text not null check (decision in ('not_sent', 'held')),
  reason text not null check (reason in ('topic_off', 'participant_muted', 'quiet_hours')),
  topic text not null check (topic in ('reminders', 'coach_requests', 'results', 'new_programs')),
  -- The attempt the decision is about: always for a hold; for `not_sent` only when the attempt
  -- already existed (the choice was made after dispatch and found at the hand-off).
  delivery_attempt_id uuid,
  held_until timestamptz,
  decided_at timestamptz not null,
  created_at timestamptz not null default now(),
  unique (organization_id, id),
  foreign key (organization_id, notification_id) references notifications (organization_id, id),
  foreign key (organization_id, recipient_id) references notification_recipients (organization_id, id),
  foreign key (organization_id, person_id) references persons (organization_id, id),
  foreign key (organization_id, delivery_attempt_id) references delivery_attempts (organization_id, id),
  constraint delivery_preference_decisions_hold_reason check (
    (decision = 'held') = (reason = 'quiet_hours')
  ),
  constraint delivery_preference_decisions_hold_facts check (
    (decision = 'held') = (held_until is not null)
    and (decision <> 'held' or delivery_attempt_id is not null)
  ),
  -- The in-app notice is the platform's own record: it is written at once, never held.
  constraint delivery_preference_decisions_hold_channel check (
    decision <> 'held' or channel <> 'in_app'
  ),
  constraint delivery_preference_decisions_hold_ahead check (
    held_until is null or held_until > decided_at
  )
);
-- Replays write each fact once: a hold per attempt and release instant; a channel not sent on per
-- recipient (decided at dispatch) or per attempt (decided at the hand-off).
create unique index delivery_preference_decisions_hold_once
  on delivery_preference_decisions (organization_id, delivery_attempt_id, held_until)
  where decision = 'held';
create unique index delivery_preference_decisions_not_sent_recipient_once
  on delivery_preference_decisions (organization_id, recipient_id, channel)
  where decision = 'not_sent' and delivery_attempt_id is null;
create unique index delivery_preference_decisions_not_sent_attempt_once
  on delivery_preference_decisions (organization_id, delivery_attempt_id)
  where decision = 'not_sent' and delivery_attempt_id is not null;
create index delivery_preference_decisions_notification_idx
  on delivery_preference_decisions (organization_id, notification_id);
create index delivery_preference_decisions_person_idx
  on delivery_preference_decisions (organization_id, person_id, decided_at desc);
create trigger delivery_preference_decisions_append_only before update or delete on delivery_preference_decisions
  for each row execute function forbid_mutation();
