import { loadMigrationFiles } from '@sportspark/db';
import { describe, expect, it } from 'vitest';
import { statedMigrationCounts, statusCounts } from '../../../../../scripts/status-counts.mjs';

describe('§6.7 the counts documents state come from the repository, not from memory', () => {
  it('counts the migration files the runner applies, and the actions', async () => {
    const counts = statusCounts();
    expect(counts.migrations).toBe((await loadMigrationFiles()).length);
    expect(counts.actions).toBeGreaterThan(300);
    expect(counts.testFiles).toBeGreaterThan(500);
  });

  it('finds the number a text states, and not a number that belongs to something else', () => {
    expect(statedMigrationCounts('It holds 226 migrations and 3716 tests.')).toEqual([226]);
    expect(statedMigrationCounts('the 0026 migration; 12 of the migrations; 5 modules')).toEqual(
      [],
    );
  });
});
