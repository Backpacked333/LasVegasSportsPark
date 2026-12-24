import { newId, type RecoveryStatus } from '@sportspark/contracts';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { staffPrincipal } from '../../testing/principals';
import { createTestApp, type TestApp } from '../../testing/test-app';
import {
  RECOVERY_EXCEPTION_CATEGORY,
  RecoveryChecks,
  RecoveryMode,
} from '../recovery/recovery-mode.service';

/**
 * SPK-AT-028 / §5.8 (recovery runbook §5.3): what `db:restore` recorded about the restore travels
 * into the recovery it starts, so the reliability.recovery_mode exception and the
 * operations.recovery_entered audit record name the restore instant, the operator and the build.
 */
describe('recovery mode reads the restore record (§5.8, SPK-AT-028, runbook §5.3)', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await t?.close();
  });

  async function recovery(reference: string) {
    const exception = await t.db
      .selectFrom('operational_exceptions')
      .select(['id', 'details'])
      .where('organization_id', '=', t.organizationId)
      .where('category', '=', RECOVERY_EXCEPTION_CATEGORY)
      .where('dedupe_key', '=', `recovery:${reference}`)
      .executeTakeFirstOrThrow();
    const audit = await t.db
      .selectFrom('audit_records')
      .select(['actor', 'reason', 'details'])
      .where('organization_id', '=', t.organizationId)
      .where('action', '=', 'operations.recovery_entered')
      .where('target_id', '=', exception.id)
      .executeTakeFirstOrThrow();
    return { exception, audit };
  }

  it('SPK-AT-028 / §5.8 (runbook §5.3): entering recovery for a recorded restore carries the restore instant, operator and build into the reliability.recovery_mode exception and the operations.recovery_entered audit record', async () => {
    const restoredAt = new Date('2026-11-09T12:00:00.000Z');
    const id = newId();
    await t.db
      .insertInto('database_restores')
      .values({
        id,
        backup_id: 'backup-recorded-1',
        backup_taken_at: new Date('2026-11-09T11:00:00.000Z'),
        migrations_digest: 'd'.repeat(64),
        restored_at: restoredAt,
        restored_by: 'ops@example.test',
        app_version: 'b'.repeat(40),
        schema_current: true,
      })
      .execute();

    expect(await t.app.get(RecoveryMode).enterAll('backup-recorded-1')).toBe(1);
    const { exception, audit } = await recovery('backup-recorded-1');
    const record = {
      id,
      backupTakenAt: '2026-11-09T11:00:00.000Z',
      restoredAt: restoredAt.toISOString(),
      restoredBy: 'ops@example.test',
      appVersion: 'b'.repeat(40),
      schemaCurrent: true,
    };
    expect(exception.details).toMatchObject({
      restoreReference: 'backup-recorded-1',
      restoreRecord: record,
    });
    expect(audit.details).toMatchObject({
      restoreReference: 'backup-recorded-1',
      restoreRecord: record,
    });
    expect(audit.reason).toBe(
      `Database restored (backup-recorded-1) at ${restoredAt.toISOString()} by ops@example.test`,
    );
    expect(audit.actor).toMatchObject({ kind: 'system' });
  });

  it('SPK-AT-028: a restore reference with no record still enters recovery and marks the record missing', async () => {
    expect(await t.app.get(RecoveryMode).enterAll('ticket-4711')).toBe(1);
    const { exception, audit } = await recovery('ticket-4711');
    expect(exception.details).toMatchObject({
      restoreReference: 'ticket-4711',
      restoreRecord: 'missing',
    });
    expect(audit.details).toMatchObject({ restoreRecord: 'missing' });
    expect(audit.reason).toBe('Database restored (ticket-4711)');
    // A restart with the same reference does not re-enter.
    expect(await t.app.get(RecoveryMode).enterAll('ticket-4711')).toBe(0);
  });

  it('SPK-AT-028: a restored copy from before the restore ledger enters recovery instead of stopping the process', async () => {
    const old = await createTestApp();
    try {
      await sql`drop table database_restores`.execute(old.db);
      expect(await old.app.get(RecoveryMode).enterAll('backup-old')).toBe(1);
    } finally {
      await old.close();
    }
  });

  it('SPK-AT-028 / §5.8: restored again from a copy taken during a recovery, normal operation resumes once, checked against the latest restore', async () => {
    const app = await createTestApp({ clockStart: '2026-11-09T12:00:00.000Z' });
    try {
      const recovery = app.app.get(RecoveryMode);
      const checkedSince: string[] = [];
      let settled = false;
      app.app.get(RecoveryChecks).register('test.facts', (_db, _organizationId, since) => {
        checkedSince.push(since.toISOString());
        return Promise.resolve(settled ? [] : [{ check: 'test.facts', code: 'x', message: 'x' }]);
      });
      expect(await recovery.enterAll('backup-first')).toBe(1);
      app.clock.advance(60 * 60_000);
      expect(await recovery.enterAll('backup-second')).toBe(1);
      const manager = staffPrincipal(app.organizationId, ['general_manager']);
      const entered = await recovery.status(manager);
      expect(entered).toMatchObject({ active: true, restoreReference: 'backup-second' });

      await expect(recovery.resume(manager, { reason: 'compared' }, null)).rejects.toMatchObject({
        details: { code: 'recovery_reconciliation_incomplete' },
      });
      expect(await recovery.isActive(app.organizationId)).toBe(true);

      settled = true;
      const after: RecoveryStatus = await recovery.resume(manager, { reason: 'compared' }, null);
      expect(after).toMatchObject({ active: false, exceptionId: null });
      expect(await recovery.isActive(app.organizationId)).toBe(false);
      // Facts settled between the two restores were lost with the second one.
      expect(new Set(checkedSince)).toEqual(new Set(['2026-11-09T13:00:00.000Z']));
      const resumed = await app.db
        .selectFrom('audit_records')
        .select('details')
        .where('organization_id', '=', app.organizationId)
        .where('action', '=', 'operations.resume_after_recovery')
        .execute();
      expect(resumed.map((r) => r.details)).toEqual(
        expect.arrayContaining([
          { restoreReference: 'backup-first' },
          { restoreReference: 'backup-second' },
        ]),
      );
    } finally {
      await app.close();
    }
  });
});
