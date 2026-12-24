import { newId } from '@sportspark/contracts';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PersonalDataRegistry } from '../kernel';
import { DOMAIN_MODULES } from '../modules';
import { createTestApp, type TestApp } from '../testing';

/**
 * §4.14: when a person is deleted on request, every module's text is searched for them. That holds
 * only while every text and JSON column of the database is accounted for: declared in the module's
 * `personal-data.ts`, or named here with the reason it holds nothing about a person. A new column
 * fails this test until somebody decides which it is.
 */
const KEPT_AS_EVIDENCE = [
  // Signed waivers and incident reports stay as they were written, until the date on the request.
  'acknowledgments',
  'incidents',
  // Who of the family was phoned about an injury: part of the incident report.
  'incident_family_contacts',
];
/** Set up by staff about the facility, its programs, prices, rules and devices; never by a family. */
const CONFIGURATION = [
  'access_devices',
  'access_policies',
  'accounting_mappings',
  'assessment_templates',
  'assets',
  'assignment_requirements',
  'bracket_nodes',
  'capacity_pools',
  'competitions',
  'conflict_units',
  'discount_definitions',
  'divisions',
  'entitlement_definitions',
  'exception_queues',
  'facilities',
  'facility_gates',
  'facility_public_views',
  'fixture_specifications',
  'message_sequence_steps',
  'message_sequences',
  'message_templates',
  'metric_definitions',
  'offering_addons',
  'offering_required_waivers',
  'offering_uniforms',
  'offerings',
  'organization_capabilities',
  'organization_capability_changes',
  'organizations',
  'policy_versions',
  'pools',
  'pos_product_charges',
  'pos_products',
  'pos_registers',
  'preventive_schedules',
  'price_rule_tiers',
  'price_rules',
  'privacy_erasable_columns',
  'programs',
  'resource_configurations',
  'resources',
  'rule_sets',
  'schedule_drafts',
  'seasons',
];
/** How the system itself runs. */
const MACHINERY = [
  'database_backup_checks',
  'database_backup_failures',
  'database_backups',
  'database_restores',
  'event_consumptions',
  'periodic_job_leases',
  'rate_limit_buckets',
  'schema_migrations',
];
/** Who did it, as ids and roles (`snapshotActor`): never a name or a contact. */
const ACTOR = new Set(
  `accepted_by acknowledged_by actor added_by adjusted_by aborted_by applied_by approved_by approver
   assigned_by author authored_by booked_by closed_by completed_by confirmed_by created_by
   decided_by disabled_by downloaded_by edited_by ended_by enabled_by entered_by flagged_by
   generated_by granted_by handed_over_by held_by inspector invited_by issued_by offered_by
   opened_by overturned_by performed_by posted_by prepared_by principal proposed_by published_by
   ready_by recorded_by registered_by rejected_by released_by removed_by reporter requested_by
   requester reserved_by resolved_by responded_by retired_by returned_by reversed_by reviewed_by
   reviewer revoked_by settled_by shared_by skipped_by staff_actor started_by submitted_by
   superseded_by taken_by updated_by validated_by verified_by voided_by withdrawn_by`.split(/\s+/),
);
/** Ids, codes, states, hashes, references, amounts and dates. */
const CODES = new Set(
  `about_type access_action access_event_ref access_scope action action_id activity_type
   address_hash affected_id affected_type aggregate_id aggregate_type app_version
   applied_credits applied_payload_hash applied_record_id applied_record_type
   applies_to_offering_ids applies_to_program_ids approval_reference attributes audience basis
   brand breakdown bucket_key business_date cancellation_consequence capacity_override category
   causation_id charge_reference charge_lines checked_items collector_permissions flags format required_areas charges checksum client client_observation_id code colors
   consumed_by_type content_digest context_type control_totals correlation_id counts currency customer_ref
   declared_checksum decision_reference dedupe_key device_id discount_codes discount_lines
   discounts document download_token_hash eligible_offering_ids eligible_program_ids
   enrollment_ids equivalence_key error_code event_type expected_handlers external_account_ref
   external_id external_key external_reference extraction failure_code failure_owner
   financial_status_ref formation future_obligations granted_permissions handler hold_ids
   idempotency_key issuer item_key kind last4 last_change ledger_account level lines
   link_template location locked_by membership_period_key name notice_policy obligation_mode
   occurrences order_ref owner_queue payload_hash payment_authorization payment_method_ref
   period_key permitted_uses planned_counts policy_key policy_references policy_snapshot
   price_basis price_snapshot provider provider_device_ref provider_event_id
   provider_message_id provider_method_ref provider_reference purpose rate_basis read_action
   reason_category receipt_id record_id record_type recurrence reference_hash reference_type
   report_key request_fingerprint request_hash request_key requested_extras
   requested_permissions requested_teammate_person_ids resources result_digest retry_policy
   revenue_category review_policy_references role roles roles_reviewed sale_number scope_key
   search_settings size skill_area_key sku snapshot_reference source source_event_type
   source_system source_type sport subject subject_id subject_type submitting_role target_id
   target_type thread_kind timezone token token_hash token_hint tool transfer_consequence
   transformation_version version worker_id`.split(/\s+/),
);
/** Removed by the erasure command itself, not by a search. */
const REMOVED_BY_IDENTITY = new Set([
  'persons.given_name',
  'persons.family_name',
  'contact_points.value',
  'person_emergency_contacts.name',
  'person_emergency_contacts.phone',
  'person_emergency_contacts.relationship',
]);
/** The same word as a code elsewhere, but free text in this table: it has to be declared. */
const TEXT_DESPITE_ITS_NAME = new Set(['households.name', 'teams.name', 'slot_holds.purpose']);
const ELSEWHERE = new Map([
  ['duplicate_candidates.reasons', 'codes of the comparison, such as same_birth_date'],
  ['payment_disputes.reason', "the card network's word for the reason, such as fraudulent"],
  ['offering_sessions.title', "the program's own title of a session"],
]);

describe('§4.14: every text column is searched when a person is deleted, or is known to hold nothing about one', () => {
  let t: TestApp;
  let columns: { table: string; column: string }[];

  beforeAll(async () => {
    t = await createTestApp({ imports: DOMAIN_MODULES, principalResolver: 'module' });
    const { rows } = await sql<{ table: string; column: string }>`
      select c.relname as "table", a.attname as "column"
        from pg_attribute a
        join pg_class c on c.oid = a.attrelid and c.relkind = 'r'
       where c.relnamespace = (select relnamespace from pg_class where oid = 'organizations'::regclass)
         and a.attnum > 0 and not a.attisdropped
         and format_type(a.atttypid, a.atttypmod) in ('text', 'jsonb', 'text[]')
         -- A column that a check limits to a list of words cannot hold a name.
         and not exists (
           select 1 from pg_constraint k
            where k.conrelid = c.oid and k.contype = 'c' and k.conkey = array[a.attnum]
              and pg_get_constraintdef(k.oid) like '%= ANY %ARRAY[%')
       order by 1, 2`.execute(t.db);
    columns = rows;
  });
  afterAll(async () => {
    await t?.close();
  });

  const declared = () => {
    const found = new Map<string, Set<string>>();
    for (const map of t.app.get(PersonalDataRegistry).list()) {
      const add = (table: string, names: readonly string[]) => {
        const set = found.get(table) ?? new Set<string>();
        for (const name of names) set.add(name);
        found.set(table, set);
      };
      for (const [table, names] of Object.entries(map.text)) add(table, names);
      for (const record of map.records ?? []) {
        add(record.table, [...(record.erase ?? []), ...(record.redact ?? [])]);
      }
    }
    return found;
  };

  it('no text or JSON column is left out: a module declares it, or it is named here with its reason', () => {
    expect(columns.length).toBeGreaterThan(300);
    const tables = new Set([...KEPT_AS_EVIDENCE, ...CONFIGURATION, ...MACHINERY]);
    const maps = declared();
    const left = columns
      .filter((c) => !tables.has(c.table))
      .filter((c) => !maps.get(c.table)?.has(c.column))
      .filter((c) => {
        const name = `${c.table}.${c.column}`;
        if (TEXT_DESPITE_ITS_NAME.has(name)) return true;
        return !(
          ACTOR.has(c.column) ||
          CODES.has(c.column) ||
          REMOVED_BY_IDENTITY.has(name) ||
          ELSEWHERE.has(name)
        );
      })
      .map((c) => `${c.table}.${c.column}`);
    expect(left).toEqual([]);
  });

  it('every declared column exists, and is listed as erasable where the table refuses changes', async () => {
    const listed = new Set(
      (await t.db.selectFrom('privacy_erasable_columns').selectAll().execute()).map(
        (r) => `${r.table_name}.${r.column_name}`,
      ),
    );
    const { rows } = await sql<{ table: string }>`
      select distinct c.relname as "table" from pg_trigger g
        join pg_class c on c.oid = g.tgrelid
        join pg_proc p on p.oid = g.tgfoid
       where c.relnamespace = current_schema()::regnamespace
         and not g.tgisinternal and (g.tgtype & 16) > 0
         and p.proname <> 'touch_updated_at'`.execute(t.db);
    const guarded = new Set(rows.map((r) => r.table));
    const { rows: all } = await sql<{ name: string }>`
      select table_name || '.' || column_name as name from information_schema.columns
       where table_schema = current_schema()`.execute(t.db);
    const existing = new Set(all.map((r) => r.name));
    const names = [...declared()].flatMap(([table, cs]) => [...cs].map((c) => ({ table, c })));
    expect(names.filter((n) => !existing.has(`${n.table}.${n.c}`))).toEqual([]);
    expect(names.filter((n) => guarded.has(n.table) && !listed.has(`${n.table}.${n.c}`))).toEqual(
      [],
    );
  });

  it('no declared text is limited to under 100 characters, which the removal relies on (0133)', async () => {
    const { rows } = await sql<{ name: string; definition: string }>`
      select c.relname || '.' || a.attname as name, pg_get_constraintdef(k.oid) as definition
        from pg_constraint k
        join pg_class c on c.oid = k.conrelid
        join pg_attribute a on a.attrelid = c.oid and a.attnum = any (k.conkey)
        join privacy_erasable_columns p on p.table_name = c.relname and p.column_name = a.attname
       where c.relnamespace = current_schema()::regnamespace
         and k.contype = 'c' and format_type(a.atttypid, a.atttypmod) = 'text'`.execute(t.db);
    const short = rows.filter((r) =>
      [...r.definition.matchAll(/length\([^)]*\)*\s*<=?\s*(\d+)/g)].some((m) => Number(m[1]) < 100),
    );
    expect(short).toEqual([]);
    expect(rows.length).toBeGreaterThan(100);
  });

  it('no text that a deletion empties is held to a pattern: the word it is replaced with is accepted', async () => {
    const refused: string[] = [];
    let checked = 0;
    for (const map of t.app.get(PersonalDataRegistry).list()) {
      for (const record of map.records ?? []) {
        for (const column of record.erase ?? []) {
          const { rows } = await sql<{ rule: string }>`
            select pg_get_expr(k.conbin, k.conrelid) as rule
              from pg_constraint k
              join pg_attribute a on a.attrelid = k.conrelid and k.conkey = array[a.attnum]
             where k.conrelid = ${record.table}::regclass and k.contype = 'c'
               and a.attname = ${column}
               and format_type(a.atttypid, a.atttypmod) = 'text'`.execute(t.db);
          for (const { rule } of rows) {
            checked += 1;
            const answer = await sql<{ ok: boolean }>`
              select ${sql.raw(rule)} as ok
                from (select '[removed]'::text as ${sql.ref(column)}) as r`.execute(t.db);
            if (!answer.rows[0]?.ok) refused.push(`${record.table}.${column}: ${rule}`);
          }
        }
      }
    }
    expect(refused).toEqual([]);
    expect(checked).toBeGreaterThan(20);
  });

  it('every rule about whose rows they are, and every column of the copy, is valid SQL', async () => {
    const nobody = newId();
    const wrong: string[] = [];
    for (const map of t.app.get(PersonalDataRegistry).list()) {
      for (const record of map.records ?? []) {
        const parts = [record.about, ...Object.values(record.copy?.columns ?? {})];
        for (const part of parts) {
          const text = part
            .replaceAll('$1', `'{${nobody}}'::uuid[]`)
            .replaceAll('$2', `'{}'::uuid[]`);
          await sql
            .raw(`select (${text}) from ${record.table} t limit 1`)
            .execute(t.db)
            .catch((error: Error) =>
              wrong.push(`${map.module}: ${record.table}: ${error.message}: ${part}`),
            );
        }
      }
    }
    expect(wrong).toEqual([]);
  });

  it('every domain module declares what it keeps', () => {
    expect(
      t.app
        .get(PersonalDataRegistry)
        .list()
        .map((m) => m.module),
    ).toEqual([
      'automation',
      'catalog',
      'communications',
      'competition',
      'enrollment',
      'entry',
      'facilities',
      'finance',
      'identity',
      'kernel',
      'migration',
      'reporting',
      'scheduling',
      'support',
      'workforce',
    ]);
  });
});
