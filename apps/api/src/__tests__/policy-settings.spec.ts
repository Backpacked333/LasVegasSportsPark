import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../app.module';
import { loadConfig, policySettingList } from '../kernel';
import { createTestApp, staffPrincipal, TEST_CONFIG_ENV, type TestApp } from '../testing';

/**
 * SPK-UX-006, SPK-COMMS-002: a setting that waits on a decision of the park switches something off
 * or makes it careful. Whoever deploys the system reads about each one in `.env.example`, in the
 * start-up log and on the staff settings screen, so nothing stays off without anybody knowing.
 */
describe('policy settings of every module are known to whoever deploys', () => {
  const example = readFileSync(path.resolve(__dirname, '../../../../.env.example'), 'utf8');

  it('every policy setting is in .env.example and says what its absence means', () => {
    // Importing the application registers every module's settings.
    expect(AppModule).toBeDefined();
    const settings = policySettingList();
    expect(settings.map((s) => s.name)).toEqual(
      expect.arrayContaining([
        'COMMUNICATIONS_ACTIVITY_REMINDER_LEAD_MINUTES',
        'REPORTING_EXPORT_LIFETIME_MINUTES',
      ]),
    );
    const documented = new Set(
      [...example.matchAll(/^(?:# )?([A-Z][A-Z0-9_]+)=/gm)].map((m) => m[1]),
    );
    expect(settings.filter((s) => !documented.has(s.name)).map((s) => s.name)).toEqual([]);
    expect(settings.filter((s) => s.effect.startsWith('The careful behaviour'))).toEqual([]);
  });

  it('the values proposed for the pilot in .env.example are accepted: reminders go out and reports can be exported', () => {
    const value = (name: string) => new RegExp(`^${name}=(.+)$`, 'm').exec(example)?.[1];
    const env = Object.fromEntries(
      ['COMMUNICATIONS_ACTIVITY_REMINDER_LEAD_MINUTES', 'REPORTING_EXPORT_LIFETIME_MINUTES'].map(
        (name) => [name, value(name)],
      ),
    );
    const config = loadConfig({ ...TEST_CONFIG_ENV, ...env });
    expect(config.moduleSettings['communications']).toMatchObject({
      ACTIVITY_REMINDER_LEAD_MINUTES: 2880,
    });
    expect(config.moduleSettings['reporting']).toMatchObject({ EXPORT_LIFETIME_MINUTES: 1440 });
    const unset = config.unsetPolicySettings.map((s) => s.name);
    expect(unset).not.toContain('COMMUNICATIONS_ACTIVITY_REMINDER_LEAD_MINUTES');
    expect(unset).not.toContain('REPORTING_EXPORT_LIFETIME_MINUTES');
  });

  describe('GET /v1/admin/settings', () => {
    let t: TestApp;
    beforeAll(async () => {
      t = await createTestApp({ env: { REPORTING_EXPORT_LIFETIME_MINUTES: '1440' } });
    });
    afterAll(async () => {
      await t?.close();
    });

    it('lists the settings without a value and what does not work, for the general manager', async () => {
      const gm = await t.authHeader(staffPrincipal(t.organizationId, ['general_manager']));
      const res = await t.http.get('/v1/admin/settings').set(gm);
      expect(res.status).toBe(200);
      const byName = new Map(
        (res.body.unsetSettings as { name: string; effect: string }[]).map((s) => [s.name, s]),
      );
      expect(byName.get('COMMUNICATIONS_ACTIVITY_REMINDER_LEAD_MINUTES')?.effect).toBe(
        'No reminder of a coming game or session is sent.',
      );
      expect(byName.has('REPORTING_EXPORT_LIFETIME_MINUTES')).toBe(false);
    });
  });
});
