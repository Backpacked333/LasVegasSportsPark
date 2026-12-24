-- 0133_identity_personal_data_erasure.sql
-- §4.14, §4.7 (append-only evidence): carrying out a reviewed deletion request.
--
-- Some of what a family wrote sits in rows the database never lets anyone change: a care note, a
-- message, a case note, a reason in the audit record. This migration adds one narrow way to remove
-- text from them, and nothing else:
--
--   1. `privacy_erasures` holds one row per carried-out deletion. It can only be opened for a
--      deletion request that a manager has reviewed (in progress), and it belongs to the one
--      database transaction that opened it.
--   2. While that transaction runs, and only in it, `forbid_mutation()` lets an UPDATE through when
--      every changed column is listed in `privacy_erasable_columns` for that table and every new
--      value is a removal (null, the marker, or text with the marker). Every other update, and
--      every delete, is refused as before, in that transaction too.
--   3. `privacy_erase_text()` removes text from the rows a module names. Tables that keep a guard
--      of their own (a decided application, a finished booking) have that guard set aside for this
--      one statement, and only for listed columns; the guards themselves are not changed.
--
-- Amounts, dates, states, ids and who did what stay: only words go.

alter table persons add column erased_at timestamptz;
alter table persons add constraint persons_erased_check check (
  erased_at is null or (status in ('inactive', 'merged') and date_of_birth is null)
);

-- A deleted record stays deleted: nobody types a name back into it. A person who returns gets a new
-- record.
create or replace function persons_erased_guard() returns trigger
language plpgsql as $$
begin
  raise exception 'person % was deleted on request and cannot be changed', old.id
    using errcode = 'restrict_violation';
end
$$;
create trigger persons_erased_guard before update on persons
  for each row when (old.erased_at is not null) execute function persons_erased_guard();

-- Nor does anybody attach a contact, a sign-in or access to it. A command that was already running
-- when the deletion began waits here for the deletion to finish, reads the record again and is
-- refused; without the lock it would see the record as it was and leave a phone number behind (§4.9).
create or replace function persons_erased_attach_guard() returns trigger
language plpgsql as $$
declare
  col text;
  person uuid;
  erased timestamptz;
begin
  foreach col in array tg_argv loop
    person := (to_jsonb(new) ->> col)::uuid;
    if person is not null then
      select p.erased_at into erased from persons p
       where p.organization_id = new.organization_id and p.id = person
         for key share;
      if erased is not null then
        raise exception 'person % was deleted on request and nothing can be added to it', person
          using errcode = 'restrict_violation';
      end if;
    end if;
  end loop;
  return new;
end
$$;
create trigger contact_points_erased_guard before insert on contact_points
  for each row execute function persons_erased_attach_guard('person_id');
create trigger accounts_erased_guard before insert on accounts
  for each row execute function persons_erased_attach_guard('person_id');
create trigger household_memberships_erased_guard before insert on household_memberships
  for each row execute function persons_erased_attach_guard('person_id');
create trigger relationships_erased_guard before insert on relationships
  for each row execute function persons_erased_attach_guard('actor_person_id', 'subject_person_id');
create trigger access_grants_erased_guard before insert on access_grants
  for each row execute function persons_erased_attach_guard('actor_person_id', 'subject_person_id');
create trigger claims_erased_guard before insert on claims
  for each row execute function persons_erased_attach_guard('subject_person_id');
create trigger invitations_erased_guard before insert on invitations
  for each row execute function persons_erased_attach_guard(
    'invited_by_person_id', 'recipient_person_id', 'scope_person_id');
create trigger access_reviews_erased_guard before insert on access_reviews
  for each row execute function persons_erased_attach_guard('subject_person_id');
create trigger privacy_requests_erased_guard before insert on privacy_requests
  for each row execute function persons_erased_attach_guard('requested_by_person_id');
create trigger privacy_request_subjects_erased_guard before insert on privacy_request_subjects
  for each row execute function persons_erased_attach_guard('person_id');

create table privacy_erasures (
  id uuid primary key,
  organization_id uuid not null references organizations(id),
  request_id uuid not null,
  person_ids uuid[] not null,
  account_ids uuid[] not null,
  actor jsonb not null,
  started_at timestamptz not null,
  finished_at timestamptz,
  -- How many rows changed in each table, for the record. Never a name.
  counts jsonb not null default '{}'::jsonb check (jsonb_typeof(counts) = 'object'),
  transaction_id xid8 not null default pg_current_xact_id(),
  created_at timestamptz not null default now(),
  unique (organization_id, id),
  unique (organization_id, request_id),
  foreign key (organization_id, request_id) references privacy_requests (organization_id, id)
);

create or replace function privacy_erasures_guard() returns trigger
language plpgsql as $$
begin
  if tg_op = 'INSERT' then
    if new.finished_at is not null or new.transaction_id <> pg_current_xact_id() then
      raise exception 'an erasure is opened by the transaction that carries it out'
        using errcode = 'restrict_violation';
    end if;
    if not exists (
      select 1 from privacy_requests r
      where r.organization_id = new.organization_id and r.id = new.request_id
        and r.kind = 'delete' and r.status = 'in_progress'
    ) then
      raise exception 'an erasure needs a deletion request that has been reviewed'
        using errcode = 'restrict_violation';
    end if;
    return new;
  end if;
  if tg_op = 'UPDATE' and old.finished_at is null and new.finished_at is not null
     and old.transaction_id = pg_current_xact_id()
     and to_jsonb(new) - 'finished_at' - 'counts' = to_jsonb(old) - 'finished_at' - 'counts' then
    return new;
  end if;
  raise exception 'erasure % is a record and cannot be changed', old.id
    using errcode = 'restrict_violation';
end
$$;
create trigger privacy_erasures_guard before insert or update or delete on privacy_erasures
  for each row execute function privacy_erasures_guard();

-- The columns that hold words, in tables that otherwise refuse a change. A migration that adds
-- such a column adds its line here.
create table privacy_erasable_columns (
  table_name text not null,
  column_name text not null,
  primary key (table_name, column_name)
);

create or replace function privacy_erasure_open(p_organization_id uuid) returns boolean
language sql stable as $$
  select exists (
    select 1 from privacy_erasures e
    where e.organization_id = p_organization_id
      and e.finished_at is null
      and e.transaction_id = pg_current_xact_id_if_assigned()
  )
$$;

-- What a removed value looks like: nothing, the marker, or text in which the marker replaced a name.
create or replace function privacy_is_removed(value jsonb) returns boolean
language sql immutable as $$
  select value is null or value in ('null'::jsonb, '{}'::jsonb, '[]'::jsonb)
      or position('[removed]' in value::text) > 0
$$;

create or replace function privacy_erasure_covers(p_table text, p_old jsonb, p_new jsonb)
returns boolean
language plpgsql stable as $$
begin
  if p_old ->> 'organization_id' is null
     or not privacy_erasure_open((p_old ->> 'organization_id')::uuid) then
    return false;
  end if;
  return not exists (
    select 1 from jsonb_each(p_new) n
    where n.value is distinct from p_old -> n.key
      and not (
        privacy_is_removed(n.value)
        and exists (
          select 1 from privacy_erasable_columns c
          where c.table_name = p_table and c.column_name = n.key
        )
      )
  );
end
$$;

create or replace function forbid_mutation() returns trigger
language plpgsql as $$
begin
  if tg_op = 'UPDATE' then
    if privacy_erasure_covers(tg_table_name::text, to_jsonb(old), to_jsonb(new)) then
      return new;
    end if;
  end if;
  raise exception 'table % is append-only', tg_table_name using errcode = 'restrict_violation';
end
$$;

-- Removes names and contact details from one text (or one JSON value written as text).
--   names: [{full, given, family, givenJson, familyJson, born}]: three regular expressions, the
--          quoted JSON strings of a value that is nothing but the name, and the birth date.
--   contacts: regular expressions of email addresses and phone numbers.
--   loose: also a first or last name on its own and the birth date, for a row that is known to be
--          about the person.
create or replace function privacy_redact(
  value text, is_json boolean, names jsonb, contacts text[], loose boolean
) returns text
language plpgsql immutable as $$
declare
  result text := value;
  contact text;
  person jsonb;
begin
  if value is null then return null; end if;
  foreach contact in array contacts loop
    result := regexp_replace(result, contact, '[removed]', 'gi');
  end loop;
  for person in select * from jsonb_array_elements(names) loop
    result := regexp_replace(result, person ->> 'full', '[removed]', 'gi');
    if is_json and position(person ->> 'givenJson' in result) > 0
       and position(person ->> 'familyJson' in result) > 0 then
      result := replace(result, person ->> 'givenJson', '"[removed]"');
      result := replace(result, person ->> 'familyJson', '"[removed]"');
    end if;
    if loose then
      result := regexp_replace(result, person ->> 'given', '[removed]', 'g');
      result := regexp_replace(result, person ->> 'family', '[removed]', 'g');
      result := replace(result, coalesce(person ->> 'born', '[removed]'), '[removed]');
    end if;
  end loop;
  return result;
end
$$;

-- Removes text from the rows of one table and says how many rows changed.
--   p_rows: which rows, as a condition over `t` written in the owning module's code, with the
--           people in $1 and their accounts in $2; null searches every row of the organization.
--   p_erase: columns emptied in those rows. p_redact: columns in which names and contacts are
--           replaced by the marker.
create or replace function privacy_erase_text(
  p_organization_id uuid,
  p_table text,
  p_rows text,
  p_people uuid[],
  p_accounts uuid[],
  p_erase text[],
  p_redact text[],
  p_names jsonb,
  p_contacts text[],
  p_search text,
  p_loose boolean
) returns integer
language plpgsql as $$
declare
  relation regclass := to_regclass(format('%I', p_table));
  has_organization boolean;
  guarded boolean;
  guards name[];
  guard name;
  col text;
  kind text;
  sets text[] := '{}';
  wanted text[] := '{}';
  changed integer;
begin
  if relation is null then
    raise exception 'there is no table %', p_table using errcode = 'undefined_table';
  end if;
  if not privacy_erasure_open(p_organization_id) then
    raise exception 'text is only removed while a reviewed deletion is carried out'
      using errcode = 'restrict_violation';
  end if;
  select exists (select 1 from pg_attribute where attrelid = relation
                   and attname = 'organization_id' and not attisdropped)
    into has_organization;
  -- Guards on update other than the plain append-only one, which knows about erasures itself.
  select coalesce(array_agg(t.tgname) filter (where p.proname <> 'forbid_mutation'), '{}'),
         count(*) > 0
    into guards, guarded
    from pg_trigger t join pg_proc p on p.oid = t.tgfoid
   where t.tgrelid = relation and not t.tgisinternal and t.tgenabled <> 'D'
     and (t.tgtype & 16) > 0 and p.proname <> 'touch_updated_at';

  foreach col in array p_erase || p_redact loop
    select format_type(atttypid, atttypmod) into kind
      from pg_attribute where attrelid = relation and attname = col and not attisdropped;
    if kind is null then
      raise exception 'there is no column %.%', p_table, col using errcode = 'undefined_column';
    end if;
    if guarded and not exists (select 1 from privacy_erasable_columns c
                                where c.table_name = p_table and c.column_name = col) then
      raise exception 'column %.% is protected and not listed as erasable', p_table, col
        using errcode = 'restrict_violation';
    end if;
    if col = any (p_erase) then
      wanted := wanted || format('t.%I is not null', col);
      sets := sets || case
        when kind = 'jsonb' then format(
          '%1$I = case jsonb_typeof(t.%1$I) when ''object'' then ''{}''::jsonb
             when ''array'' then ''[]''::jsonb else null end', col)
        when kind like '%[]' then format('%I = ''{}''', col)
        when kind = 'text' then
          format('%1$I = case when t.%1$I is null then null else ''[removed]'' end', col)
        else format('%I = null', col)
      end;
    elsif kind = 'jsonb' then
      wanted := wanted || format('t.%I::text ~* $5', col);
      sets := sets || format(
        '%1$I = case when t.%1$I::text ~* $5
           then privacy_redact(t.%1$I::text, true, $6, $7, $8)::jsonb else t.%1$I end', col);
    else
      -- The marker can be longer than the name. No listed column has a limit under 100 characters, so
      -- a text is only cut where it was longer than that already and would grow past its limit.
      wanted := wanted || format('t.%I ~* $5', col);
      sets := sets || format(
        '%1$I = case when t.%1$I ~* $5 then left(privacy_redact(t.%1$I, false, $6, $7, $8),
           greatest(length(t.%1$I), 100)) else t.%1$I end', col);
    end if;
  end loop;
  if cardinality(sets) = 0 then return 0; end if;

  if cardinality(guards) > 0 then
    set constraints all immediate;
    foreach guard in array guards loop
      execute format('alter table %s disable trigger %I', relation, guard);
    end loop;
  end if;
  execute format(
    'update %s t set %s where %s and (%s) and (%s)',
    relation,
    array_to_string(sets, ', '),
    case when has_organization then 't.organization_id = $3' else '$3::uuid is not null' end,
    -- Every parameter is named, so the statement has the same eight whatever the table.
    coalesce(p_rows, 'true') || ' and coalesce($1::uuid[], $2::uuid[], ''{}'') is not null'
      || ' and $4::text is not null',
    array_to_string(wanted, ' or ')
  ) using p_people, p_accounts, p_organization_id, p_table, p_search, p_names, p_contacts, p_loose;
  get diagnostics changed = row_count;
  if cardinality(guards) > 0 then
    set constraints all immediate;
    foreach guard in array guards loop
      execute format('alter table %s enable trigger %I', relation, guard);
    end loop;
  end if;
  return changed;
end
$$;
revoke execute on function
  privacy_erase_text(uuid, text, text, uuid[], uuid[], text[], text[], jsonb, text[], text, boolean)
  from public;

-- Seeded from the modules' declarations (`personal-data.ts`): every column they erase or search.
insert into privacy_erasable_columns (table_name, column_name)
select l.table_name, c.column_name
  from (values
    ('access_grant_suspensions', '{reason}'::text[]),
    ('access_grants', '{revocation_reason, suspension_reason}'::text[]),
    ('access_review_decisions', '{details, note}'::text[]),
    ('access_reviews', '{evidence, outcome, parties, reason}'::text[]),
    ('accounting_export_batches', '{cancel_reason, last_error}'::text[]),
    ('accounting_export_lines', '{memo}'::text[]),
    ('accounts', '{disabled_reason}'::text[]),
    ('allocations', '{release_reason}'::text[]),
    ('appeals', '{decision_reason, evidence_refs, grounds}'::text[]),
    ('applications', '{decision_reason, eligibility_result, notes, override}'::text[]),
    ('approvals', '{details, reason}'::text[]),
    ('assessments', '{comments, correction_reason, review_note, staff_note, withdrawn_reason}'::text[]),
    ('assignments', '{decline_reason, target_title, withdrawn_reason}'::text[]),
    ('assistant_requests', '{attachments, context_references, error, evidence, missing_evidence, prompt, response_text}'::text[]),
    ('attendance_observations', '{correction_reason}'::text[]),
    ('audit_records', '{details, reason}'::text[]),
    ('authority_assignments', '{end_reason, reason}'::text[]),
    ('availability', '{note, withdrawn_reason}'::text[]),
    ('availability_requests', '{message}'::text[]),
    ('availability_responses', '{note}'::text[]),
    ('basket_lines', '{eligibility_result, outcome_reason}'::text[]),
    ('baskets', '{release_reason}'::text[]),
    ('booking_roster_invitations', '{message, recipient_contact_value, revocation_reason}'::text[]),
    ('booking_roster_members', '{invited_contact_value, removal_reason}'::text[]),
    ('bookings', '{access_conditions, decision_reason, end_reason, host_responsibilities, staffing}'::text[]),
    ('calendar_entries', '{title}'::text[]),
    ('calendar_feeds', '{label, revocation_reason, scope}'::text[]),
    ('case_actions', '{error, input, note}'::text[]),
    ('case_events', '{body, details}'::text[]),
    ('cases', '{description, related_records, resolution_summary, title}'::text[]),
    ('cash_tender_reversals', '{evidence, reason}'::text[]),
    ('cash_tenders', '{evidence}'::text[]),
    ('checkouts', '{failure_details, recovery}'::text[]),
    ('claims', '{recipient_contact_value, revocation_reason}'::text[]),
    ('closures', '{impact, reason, resolution, withdrawal_reason}'::text[]),
    ('communication_merge_follow_ups', '{conflicts, survivor_preferences}'::text[]),
    ('communication_preference_imports', '{content, outcome}'::text[]),
    ('contact_log_entries', '{reason}'::text[]),
    ('contribution_requests', '{cancel_reason, message}'::text[]),
    ('cost_inputs', '{description, withdrawn_reason}'::text[]),
    ('credits', '{reason, revoked_reason}'::text[]),
    ('delivery_attempts', '{address_hash, error, provider_response}'::text[]),
    ('desk_reservations', '{close_reason}'::text[]),
    ('device_commands', '{last_error}'::text[]),
    ('disciplinary_decisions', '{basis, details, overturn_reason}'::text[]),
    ('disputes', '{decision_reason, evidence_refs, reason}'::text[]),
    ('draft_changes', '{proposed}'::text[]),
    ('duplicate_candidates', '{decision}'::text[]),
    ('enrollments', '{cancellation_reason, eligibility_result}'::text[]),
    ('event_series', '{commitments, exceptions, title}'::text[]),
    ('events', '{cancel_reason, commitments, title}'::text[]),
    ('expected_absences', '{correction_reason}'::text[]),
    ('exports', '{revoke_reason}'::text[]),
    ('external_mappings', '{provenance}'::text[]),
    ('fee_adjustments', '{reason}'::text[]),
    ('fee_export_batches', '{lines, note}'::text[]),
    ('fee_submissions', '{note, rejection_reason}'::text[]),
    ('fixture_game_logs', '{events}'::text[]),
    ('fixtures', '{notes, venue}'::text[]),
    ('holds', '{release_reason}'::text[]),
    ('household_memberships', '{label}'::text[]),
    ('households', '{name}'::text[]),
    ('idempotency_keys', '{response_body}'::text[]),
    ('identity_code_mails', '{body, failure, recipient_email, subject}'::text[]),
    ('import_batches', '{abort_reason, review_reason, validation_summary}'::text[]),
    ('import_exceptions', '{decision_reason, reasons, resolution}'::text[]),
    ('import_rows', '{payload, reasons}'::text[]),
    ('inbox_events', '{last_error, payload}'::text[]),
    ('inspections', '{notes}'::text[]),
    ('installment_plans', '{hold_reason}'::text[]),
    ('installments', '{extension_reason, last_failure_reason}'::text[]),
    ('invitations', '{decline_reason, recipient_contact_value, revocation_reason}'::text[]),
    ('job_attempts', '{error}'::text[]),
    ('join_requests', '{decision_note, message}'::text[]),
    ('journal_entries', '{memo}'::text[]),
    ('journals', '{description}'::text[]),
    ('maintenance_tasks', '{evidence, issue, resolution}'::text[]),
    ('makeup_entitlements', '{origin_reference, reason, revoked_reason}'::text[]),
    ('membership_suspensions', '{ended_reason, reason}'::text[]),
    ('notification_acknowledgments', '{note}'::text[]),
    ('notification_events', '{details_after, details_before}'::text[]),
    ('notification_recipients', '{basis_detail, revocation_reason}'::text[]),
    ('notifications', '{body, details_after, details_before, title}'::text[]),
    ('obligations', '{description, status_reason}'::text[]),
    ('occupancy_snapshots', '{reconciliation_note}'::text[]),
    ('offering_sessions', '{cancel_reason}'::text[]),
    ('offline_sync_batches', '{results}'::text[]),
    ('operational_exceptions', '{details, resolution, title}'::text[]),
    ('operations', '{error, input, result}'::text[]),
    ('order_lines', '{description}'::text[]),
    ('orders', '{cancel_reason}'::text[]),
    ('outbox_events', '{last_error, payload}'::text[]),
    ('package_entitlements', '{revoked_reason}'::text[]),
    ('package_redemptions', '{reason}'::text[]),
    ('passes', '{revoked_reason}'::text[]),
    ('payment_attempts', '{action_required_payload, failure_reason}'::text[]),
    ('payment_methods', '{failure_reason}'::text[]),
    ('payment_reminders', '{reason}'::text[]),
    ('person_care_notes', '{body, retired_reason}'::text[]),
    ('person_merges', '{moved, reason}'::text[]),
    ('placement_requests', '{availability, decision_reasons, declared_level, notes, position_preferences, proposal_reasons, release_reason}'::text[]),
    ('pos_line_approvals', '{reason}'::text[]),
    ('pos_returns', '{evidence, reason}'::text[]),
    ('pos_sale_lines', '{description}'::text[]),
    ('pos_sales', '{void_reason}'::text[]),
    ('pos_tenders', '{evidence, failure_reason}'::text[]),
    ('privacy_requests', '{answer, note}'::text[]),
    ('progression_recommendations', '{eligibility_snapshot, suitability, withdrawn_reason}'::text[]),
    ('publications', '{summary}'::text[]),
    ('push_devices', '{revoked_reason}'::text[]),
    ('push_receipts', '{problem}'::text[]),
    ('qualifications', '{evidence_reference, status_reason}'::text[]),
    ('quote_lines', '{description}'::text[]),
    ('recommendation_apply_settlements', '{evidence, reason}'::text[]),
    ('recommendations', '{command, evidence, last_apply_error, missing_evidence, payload, review_reason, summary, title}'::text[]),
    ('reconciliation_approvals', '{reason}'::text[]),
    ('reconciliation_discrepancies', '{actual, details, expected}'::text[]),
    ('reconciliation_reports', '{levels}'::text[]),
    ('refund_attempts', '{failure_reason, reason}'::text[]),
    ('relationships', '{ended_reason}'::text[]),
    ('release_records', '{authority_basis, collector_description, denial_reason, escalation_notes, manual_procedure_reference, restriction_notes}'::text[]),
    ('report_runs', '{parameters, result}'::text[]),
    ('restriction_checklist_items', '{completion_note, label}'::text[]),
    ('restrictions', '{reason, release_reason, withdrawal_reason}'::text[]),
    ('result_reminders', '{message}'::text[]),
    ('result_revisions', '{details, reason, return_reason}'::text[]),
    ('roster_memberships', '{eligibility_snapshot, removal_reason}'::text[]),
    ('scheduled_messages', '{cancel_reason, confirmed_body, confirmed_title, edited_body, edited_title, skip_reason}'::text[]),
    ('season_player_profiles', '{note}'::text[]),
    ('session_bookings', '{cancel_reason, eligibility_result}'::text[]),
    ('session_checkins', '{issues, withdrawn_reason}'::text[]),
    ('settlement_reconciliations', '{accepted_reason, notes}'::text[]),
    ('slot_holds', '{end_reason, purpose}'::text[]),
    ('solver_runs', '{completeness_report, explanation, proposal, specification_snapshot}'::text[]),
    ('staff_access_reviews', '{notes}'::text[]),
    ('staff_invitations', '{recipient_email, revocation_reason}'::text[]),
    ('staff_memberships', '{ended_reason}'::text[]),
    ('standings_projections', '{rows, tiebreak_explanations}'::text[]),
    ('suspensions', '{basis, completion_criteria, overturn_reason}'::text[]),
    ('team_entries', '{approval_note, eligibility_reasons, rejection_reason, withdrawal_reason}'::text[]),
    ('team_entry_place_offers', '{note, resolution_reason}'::text[]),
    ('team_invitations', '{message, recipient_contact_value, revocation_reason}'::text[]),
    ('team_roles', '{ended_reason}'::text[]),
    ('teams', '{name}'::text[]),
    ('thread_message_withdrawals', '{reason}'::text[]),
    ('thread_messages', '{body}'::text[]),
    ('timeline_references', '{summary}'::text[]),
    ('tool_invocations', '{arguments, error_message, result_refs}'::text[]),
    ('trial_participations', '{cancel_reason, follow_up}'::text[]),
    ('uniform_handover_events', '{reason}'::text[]),
    ('uniform_orders', '{cancel_reason}'::text[]),
    ('visits', '{visitor_description, void_reason}'::text[]),
    ('waitlist_entries', '{preferences, removal_reason}'::text[]),
    ('waiver_overrides', '{reason}'::text[])
  ) as l (table_name, columns)
 cross join unnest(l.columns) as c (column_name);
