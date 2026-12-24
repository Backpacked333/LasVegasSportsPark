import { newId } from '@sportspark/contracts';
import { json } from '@sportspark/db';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, type TestApp } from '../../../testing';

/**
 * SPK-CAT-002, SPK-ENTRY-003, SPK-YOUTH-007, §5.9, §5.10: a pass scan and a family calendar ask
 * which sessions of an offering overlap a window. The span indexes (0222) answer that without
 * reading the offering's canceled and completed history.
 */
describe('offering session span indexes (migration 0222, §5.9, §5.10)', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await t.close();
  });

  it('SPK-ENTRY-003: an offering window uses the span index', async () => {
    const indexes = await sql<{ indexname: string }>`
      select indexname from pg_indexes
      where schemaname = current_schema()
        and tablename = 'offering_sessions'
        and indexname in ('offering_sessions_span_idx', 'offering_sessions_offering_span_idx')
      order by indexname
    `.execute(t.db);
    expect(indexes.rows.map((row) => row.indexname)).toEqual([
      'offering_sessions_offering_span_idx',
      'offering_sessions_span_idx',
    ]);

    const org = t.organizationId;
    const facility = t.facilityId;
    const programId = newId();
    const offeringId = newId();
    const actor = json({ kind: 'system', actorLabel: 'span-index' });
    await t.db
      .insertInto('programs')
      .values({
        id: programId,
        organization_id: org,
        name: 'Span index program',
        activity_type: 'soccer',
        created_by: actor,
      })
      .execute();
    await t.db
      .insertInto('offerings')
      .values({
        id: offeringId,
        organization_id: org,
        program_id: programId,
        facility_id: facility,
        name: 'Span index offering',
        kind: 'term',
        activity_type: 'soccer',
        starts_on: '2019-01-01',
        ends_on: '2026-12-31',
        created_by: actor,
      })
      .execute();
    await sql`
      insert into offering_sessions (
        id, organization_id, offering_id, sequence, scheduled_start, scheduled_end, status
      )
      select
        gen_random_uuid(), ${org}::uuid, ${offeringId}::uuid, g + 1,
        timestamptz '2019-01-01' + (g || ' days')::interval,
        timestamptz '2019-01-01' + (g || ' days')::interval + interval '1 hour',
        'completed'
      from generate_series(0, 3999) as g
    `.execute(t.db);
    await sql`
      insert into offering_sessions (
        id, organization_id, offering_id, sequence, title, scheduled_start, scheduled_end, status
      ) values (
        gen_random_uuid(), ${org}::uuid, ${offeringId}::uuid, 5000, 'today',
        timestamptz '2026-06-15 18:00+00', timestamptz '2026-06-15 19:00+00', 'scheduled'
      )
    `.execute(t.db);
    await sql`analyze offering_sessions`.execute(t.db);

    const found = await sql<{ title: string | null }>`
      select title from offering_sessions
      where organization_id = ${org}::uuid
        and offering_id = ${offeringId}::uuid
        and status = 'scheduled'
        and tstzrange(scheduled_start, scheduled_end, '[)')
            && tstzrange(timestamptz '2026-06-15 00:00+00', timestamptz '2026-06-16 00:00+00', '[)')
    `.execute(t.db);
    expect(found.rows.map((row) => row.title)).toEqual(['today']);

    const plan = await sql<{ 'QUERY PLAN': unknown }>`
      explain (format json)
      select id from offering_sessions
      where organization_id = ${org}::uuid
        and offering_id = ${offeringId}::uuid
        and status = 'scheduled'
        and tstzrange(scheduled_start, scheduled_end, '[)')
            && tstzrange(timestamptz '2026-06-15 00:00+00', timestamptz '2026-06-16 00:00+00', '[)')
    `.execute(t.db);
    const text = JSON.stringify(plan.rows);
    expect(text, text).toMatch(/offering_sessions_(offering_)?span_idx/);
  });
});
