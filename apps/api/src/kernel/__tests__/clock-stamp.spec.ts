import { createPgliteDatabase, type Db } from '@sportspark/db';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TEST_CONFIG_ENV } from '../../testing';
import { FixedClock, OffsetClock } from '../clock';
import { loadConfig } from '../config';
import { creationStampNow } from '../database/clock-stamp.plugin';
import { withDemoClock } from '../database/database.provider';

/**
 * Management walkthrough issue 5 (development only): under the demo clock a record's `created_at`
 * (the database's `default now()`) and the instants services stamp from the injected clock were
 * hours apart, so a payment attempt read "created" after its "unknown since". With the shift on,
 * `created_at` follows the injected clock; without it nothing changes.
 */
describe('demo clock: creation stamps (walkthrough issue 5)', () => {
  let db: Db;
  let close: () => Promise<void>;
  const shifted = loadConfig({ ...TEST_CONFIG_ENV, SPORTSPARK_DEMO_TIME_SHIFT_MS: '21600000' });
  const clock = new FixedClock('2030-01-02T10:20:00.000Z');

  beforeAll(async () => {
    ({ db, close } = await createPgliteDatabase());
    await sql`create table stamped (id int primary key, note text, created_at timestamptz not null default now())`.execute(
      db,
    );
    await sql`create table plain (id int primary key, created_at timestamptz)`.execute(db);
  });
  afterAll(async () => close());

  const createdOf = async (table: 'stamped' | 'plain', id: number) =>
    (
      await sql<{
        created_at: Date;
      }>`select created_at from ${sql.table(table)} where id = ${id}`.execute(db)
    ).rows[0]?.created_at;

  it('§4.4, walkthrough issue 5: with the demo shift, an insert leaving created_at to the default is stamped with the injected clock', async () => {
    const demo = (await withDemoClock(db, shifted, clock)) as unknown as Db;
    const raw = demo as unknown as {
      insertInto(t: string): {
        values(v: unknown): { execute(): Promise<unknown> };
      };
    };
    await raw.insertInto('stamped').values({ id: 1, note: 'one' }).execute();
    await raw
      .insertInto('stamped')
      .values([
        { id: 2, note: sql`'two'` },
        { id: 3, note: 'three' },
      ])
      .execute();
    for (const id of [1, 2, 3]) {
      expect((await createdOf('stamped', id))?.toISOString()).toBe('2030-01-02T10:20:00.000Z');
    }
    // An explicit stamp is kept; a table without the default is left alone.
    await raw
      .insertInto('stamped')
      .values({ id: 4, note: 'four', created_at: new Date('2029-05-05T00:00:00.000Z') })
      .execute();
    expect((await createdOf('stamped', 4))?.toISOString()).toBe('2029-05-05T00:00:00.000Z');
    await raw.insertInto('plain').values({ id: 1 }).execute();
    expect(await createdOf('plain', 1)).toBeNull();
  });

  it('without the shift the database is returned unchanged and keeps its own stamp', async () => {
    const plainConfig = loadConfig(TEST_CONFIG_ENV);
    expect(await withDemoClock(db, plainConfig, clock)).toBe(db);
    const raw = db as unknown as {
      insertInto(t: string): { values(v: unknown): { execute(): Promise<unknown> } };
    };
    await raw.insertInto('stamped').values({ id: 10, note: 'real' }).execute();
    const at = await createdOf('stamped', 10);
    expect(Math.abs((at?.getTime() ?? 0) - Date.now())).toBeLessThan(60_000);
  });

  it('SPK-PAY-007: rows are aged in the frame they were stamped in (the demo clock under a shift, else the database)', async () => {
    const demoNow = new OffsetClock(6 * 3_600_000, () => Date.parse('2030-01-02T04:00:00.000Z'));
    const read = async (clockUsed: FixedClock | OffsetClock) =>
      (await sql<{ at: Date }>`select ${creationStampNow(clockUsed)} as at`.execute(db)).rows[0]
        ?.at;
    expect((await read(demoNow))?.toISOString()).toBe('2030-01-02T10:00:00.000Z');
    const real = await read(clock);
    expect(Math.abs((real?.getTime() ?? 0) - Date.now())).toBeLessThan(60_000);
  });
});
