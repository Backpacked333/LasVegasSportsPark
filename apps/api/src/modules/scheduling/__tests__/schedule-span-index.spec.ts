import { spanOverlaps } from '@sportspark/db';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, staffPrincipal, type TestApp } from '../../../testing';
import { SchedulingModule } from '../scheduling.module';
import { EventsService } from '../services/events.service';

/**
 * SPK-SCHED-010, §5.9, §5.10: a day's schedule is the events that overlap that day. With years of
 * history, `scheduled_start < end of day` walks every earlier event. The span index (0306) answers
 * the overlap.
 */
describe('event span index (migration 0306, §5.9, §5.10)', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createTestApp({ imports: [SchedulingModule] });
  });
  afterAll(async () => {
    await t.close();
  });

  it('SPK-SCHED-010: the facility span index exists and a day read uses it', async () => {
    const indexes = await sql<{ indexname: string; indexdef: string }>`
      select indexname, indexdef from pg_indexes
      where schemaname = current_schema()
        and tablename = 'events'
        and indexname = 'events_facility_span_idx'
    `.execute(t.db);
    expect(indexes.rows).toHaveLength(1);
    expect(indexes.rows[0]?.indexdef).toMatch(/gist/i);
    expect(indexes.rows[0]?.indexdef).toMatch(
      /tstzrange\(scheduled_start, scheduled_end, '\[\)'::text\)/,
    );

    const org = t.organizationId;
    const facility = t.facilityId;
    await sql`
      insert into events (
        id, organization_id, facility_id, kind, title,
        scheduled_start, scheduled_end, timezone, status
      )
      select
        gen_random_uuid(), ${org}::uuid, ${facility}::uuid, 'practice', 'history',
        timestamptz '2019-01-01' + (g || ' hours')::interval,
        timestamptz '2019-01-01' + (g || ' hours')::interval + interval '50 minutes',
        'UTC', 'draft'
      from generate_series(0, 3999) as g
    `.execute(t.db);
    await sql`
      insert into events (
        id, organization_id, facility_id, kind, title,
        scheduled_start, scheduled_end, timezone, status, published_revision
      ) values (
        gen_random_uuid(), ${org}::uuid, ${facility}::uuid, 'game', 'tonight',
        timestamptz '2026-06-15 18:00+00', timestamptz '2026-06-15 19:00+00',
        'UTC', 'published', 1
      )
    `.execute(t.db);
    await sql`analyze events`.execute(t.db);

    const found = await sql<{ id: string }>`
      select id from events
      where organization_id = ${org}::uuid
        and facility_id = ${facility}::uuid
        and tstzrange(scheduled_start, scheduled_end, '[)')
            && tstzrange(timestamptz '2026-06-15 00:00+00', timestamptz '2026-06-16 00:00+00', '[)')
    `.execute(t.db);
    expect(found.rows).toHaveLength(1);

    const plan = await sql<{ 'QUERY PLAN': unknown }>`
      explain (format json)
      select id from events
      where organization_id = ${org}::uuid
        and facility_id = ${facility}::uuid
        and tstzrange(scheduled_start, scheduled_end, '[)')
            && tstzrange(timestamptz '2026-06-15 00:00+00', timestamptz '2026-06-16 00:00+00', '[)')
    `.execute(t.db);
    const text = JSON.stringify(plan.rows);
    expect(text, text).toContain('events_facility_span_idx');
  });

  it('a point window still matches a row that contains the instant, and a reversed window does not fail the query', async () => {
    const org = t.organizationId;
    const facility = t.facilityId;
    await sql`
      insert into events (
        id, organization_id, facility_id, kind, title,
        scheduled_start, scheduled_end, timezone, status, published_revision
      ) values
        (gen_random_uuid(), ${org}::uuid, ${facility}::uuid, 'game', 'contained',
         timestamptz '2026-06-15 17:00+00', timestamptz '2026-06-15 19:00+00',
         'UTC', 'published', 1),
        (gen_random_uuid(), ${org}::uuid, ${facility}::uuid, 'game', 'starts-at-point',
         timestamptz '2026-06-15 18:00+00', timestamptz '2026-06-15 19:00+00',
         'UTC', 'published', 1)
    `.execute(t.db);

    const titles = async (from: Date, to: Date) => {
      const rows = await t.db
        .selectFrom('events')
        .select('title')
        .where('organization_id', '=', org)
        .where('facility_id', '=', facility)
        .where('title', 'in', ['contained', 'starts-at-point'])
        .where(spanOverlaps('scheduled_start', 'scheduled_end', from, to))
        .orderBy('title')
        .execute();
      return rows.map((row) => row.title);
    };
    const point = new Date('2026-06-15T18:00:00.000Z');
    const inside = new Date('2026-06-15T18:30:00.000Z');
    const earlierInside = new Date('2026-06-15T17:30:00.000Z');

    expect(await titles(inside, inside)).toEqual(['contained', 'starts-at-point']);
    expect(await titles(point, point)).toEqual(['contained']);
    expect(await titles(inside, earlierInside)).toEqual(['contained']);
    expect(
      await titles(new Date('2026-06-15T16:00:00.000Z'), new Date('2026-06-15T15:00:00.000Z')),
    ).toEqual([]);

    const events = t.app.get(EventsService);
    const scheduler = staffPrincipal(org, ['scheduler']);
    const atPoint = await events.listEvents(scheduler, {
      facilityId: facility,
      start: point.toISOString(),
      end: point.toISOString(),
      limit: 50,
    });
    const atPointNames = atPoint.items.map((event) => event.title);
    expect(atPointNames).toContain('contained');
    expect(atPointNames).not.toContain('starts-at-point');
    const reversed = await events.listEvents(scheduler, {
      facilityId: facility,
      start: inside.toISOString(),
      end: earlierInside.toISOString(),
      limit: 50,
    });
    expect(reversed.items.map((event) => event.title)).toContain('contained');
  });
});
