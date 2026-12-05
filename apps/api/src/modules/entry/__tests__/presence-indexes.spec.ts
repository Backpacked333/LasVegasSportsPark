import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, type TestApp } from '../../../testing';

/**
 * SPK-ENTRY-008, SPK-ENTRY-003, §5.9, §5.10: occupancy and a visit void read the live set. The
 * facility time index includes every historical visit, so those reads used to walk it (0811).
 */
describe('live presence indexes (migration 0811, §5.9, §5.10)', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await t.close();
  });

  it('SPK-ENTRY-008: on-site occupancy and the freshness instant use the live indexes', async () => {
    const names = await sql<{ indexname: string }>`
      select indexname from pg_indexes
      where schemaname = current_schema()
        and tablename in ('visits', 'departures', 'session_checkins')
        and indexname in (
          'visits_on_site_arrived_idx',
          'visits_facility_received_idx',
          'visits_facility_voided_idx',
          'departures_facility_received_idx',
          'session_checkins_live_visit_idx'
        )
      order by indexname
    `.execute(t.db);
    expect(names.rows.map((row) => row.indexname)).toEqual([
      'departures_facility_received_idx',
      'session_checkins_live_visit_idx',
      'visits_facility_received_idx',
      'visits_facility_voided_idx',
      'visits_on_site_arrived_idx',
    ]);

    const org = t.organizationId;
    const facility = t.facilityId;
    await sql`
      insert into visits (
        id, organization_id, facility_id, visitor_description, party_size, visitor_category,
        arrived_at, source, status, departed_at, recorded_by, received_at
      )
      select
        gen_random_uuid(), ${org}::uuid, ${facility}::uuid, 'history', 2, 'spectator',
        timestamptz '2019-01-01' + (g || ' hours')::interval,
        'desk', 'departed',
        timestamptz '2019-01-01' + (g || ' hours')::interval + interval '30 minutes',
        '{"kind":"system","actorLabel":"presence-index"}'::jsonb,
        timestamptz '2019-01-01' + (g || ' hours')::interval
      from generate_series(0, 3999) as g
    `.execute(t.db);
    await sql`
      insert into visits (
        id, organization_id, facility_id, visitor_description, party_size, visitor_category,
        arrived_at, source, status, recorded_by, received_at
      ) values (
        gen_random_uuid(), ${org}::uuid, ${facility}::uuid, 'still here', 4, 'spectator',
        timestamptz '2026-06-15 18:00+00', 'desk', 'on_site',
        '{"kind":"system","actorLabel":"presence-index"}'::jsonb,
        timestamptz '2026-06-15 18:00+00'
      )
    `.execute(t.db);
    await sql`analyze visits`.execute(t.db);

    const onSite = await sql<{ people: string }>`
      select coalesce(sum(party_size), 0)::text as people
      from visits
      where organization_id = ${org}::uuid
        and facility_id = ${facility}::uuid
        and status = 'on_site'
        and arrived_at < timestamptz '2026-06-16 00:00+00'
    `.execute(t.db);
    expect(onSite.rows[0]?.people).toBe('4');

    const onSitePlan = await sql<{ 'QUERY PLAN': unknown }>`
      explain (format json)
      select coalesce(sum(party_size), 0)
      from visits
      where organization_id = ${org}::uuid
        and facility_id = ${facility}::uuid
        and status = 'on_site'
        and arrived_at < timestamptz '2026-06-16 00:00+00'
    `.execute(t.db);
    const onSiteText = JSON.stringify(onSitePlan.rows);
    expect(onSiteText, onSiteText).toContain('visits_on_site_arrived_idx');

    const fresh = await sql<{ at: Date }>`
      select max(received_at) as at from visits
      where organization_id = ${org}::uuid and facility_id = ${facility}::uuid
    `.execute(t.db);
    expect(new Date(fresh.rows[0]!.at).toISOString()).toBe('2026-06-15T18:00:00.000Z');

    const freshPlan = await sql<{ 'QUERY PLAN': unknown }>`
      explain (format json)
      select max(received_at) from visits
      where organization_id = ${org}::uuid and facility_id = ${facility}::uuid
    `.execute(t.db);
    const freshText = JSON.stringify(freshPlan.rows);
    expect(freshText, freshText).toContain('visits_facility_received_idx');
  });
});
