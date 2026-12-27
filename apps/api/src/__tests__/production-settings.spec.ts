import { readFileSync } from 'node:fs';
import path from 'node:path';
import { CAPABILITIES, type CapabilityId } from '@sportspark/contracts';
import { describe, expect, it } from 'vitest';
import { AppModule } from '../app.module';
import {
  actionRegistry,
  ConfigSchema,
  DEFAULT_RATE_LIMITS,
  loadConfig,
  moduleSettingsDefinitionList,
  policySettingList,
} from '../kernel';

/**
 * §4.14, §5.2, SPK-READY-001: the file somebody fills in on the server names every setting the
 * system reads there. A setting that is missing from it is one nobody decides about: the feature
 * behind it stays off, or keeps a default, without anybody knowing.
 */
const ROOT = path.resolve(__dirname, '../../../..');
const read = (file: string): string => readFileSync(path.join(ROOT, file), 'utf8');

/** Settings that have no place in a server's file, by the reason why. Keep it short. */
const NOT_ON_A_SERVER: Record<string, readonly string[]> = {
  'the image or the compose file sets it': [
    'NODE_ENV',
    'PORT',
    'APP_VERSION',
    'DB_AUTO_MIGRATE',
    'WORKER_ID',
    'LOG_FORMAT',
    'RATE_LIMIT_STORE',
  ],
  'development and staging only; production refuses or ignores it': [
    'PGLITE_DATA_DIR',
    'AUTH_LOCAL_SECRET',
    'AUTH_TOKEN_TTL_SECONDS',
    'DEV_TOKENS_PASSCODE',
    'SPORTSPARK_DEMO_TIME_SHIFT_MS',
    'FINANCE_FAKE_WEBHOOK_SECRET',
    'COMMUNICATIONS_FAKE_WEBHOOK_SECRET',
    'ENTRY_FAKE_WEBHOOK_SECRET',
  ],
  'the address of a service, replaced only in tests': [
    'MESSAGING_EMAIL_API_URL',
    'PAYMENT_API_URL',
    'MESSAGING_PUSH_API_URL',
  ],
  'the assistant is off (DEC-013, DEC-016); its values come with its provider': [
    'AUTOMATION_ENABLED',
    'AUTOMATION_RECOMMENDATION_TTL_MINUTES',
    'AUTOMATION_EVIDENCE_MAX_AGE_MINUTES',
    'AUTOMATION_MAX_TURNS',
    'AUTOMATION_MAX_TOOL_CALLS',
    'AUTOMATION_REQUEST_STALL_SECONDS',
  ],
  'a technical value whose default fits this stack; an engineer changes it with the code beside it':
    [
      'DATABASE_IDLE_TIMEOUT_MS',
      'DATABASE_CONNECTION_TIMEOUT_MS',
      'AUTH_CLOCK_SKEW_SECONDS',
      'OUTBOX_POLL_INTERVAL_MS',
      'OUTBOX_BATCH_SIZE',
      'OUTBOX_LOCK_LEASE_SECONDS',
      'OUTBOX_MISSING_HANDLER_RETRY_SECONDS',
      'OUTBOX_MISSING_HANDLER_ESCALATE_AFTER_SECONDS',
      'IDEMPOTENCY_TTL_HOURS',
      'IDEMPOTENCY_LEASE_SECONDS',
      'IDEMPOTENCY_SWEEP_INTERVAL_MS',
      'READY_QUEUE_LAG_SECONDS',
      'READY_WORKER_STALE_SECONDS',
      'HSTS_MAX_AGE_SECONDS',
      'HTTP_ACCESS_LOG',
      'HTTP_BODY_MAX_DEPTH',
      'CORS_MAX_AGE_SECONDS',
      'PERIODIC_JOBS_TICK_MS',
      'PERIODIC_JOBS_LEASE_SECONDS',
      'PERIODIC_JOBS_MAX_RUN_SECONDS',
      'PERIODIC_JOBS_MAX_PASSES',
      'PERIODIC_JOBS_FAILURE_THRESHOLD',
      'WORKER_SHUTDOWN_TIMEOUT_MS',
      'API_SHUTDOWN_TIMEOUT_MS',
      'API_SHUTDOWN_DELAY_MS',
      'FINANCE_ACCOUNTING_SUBMIT_STALE_SECONDS',
      'ENROLLMENT_PLACEMENT_RECONCILE_AFTER_SECONDS',
      'ENTRY_DEVICE_COMMAND_ESCALATE_AFTER_ATTEMPTS',
      'ENTRY_DEVICE_COMMAND_RETRY_BASE_SECONDS',
      'ENTRY_DEVICE_COMMAND_RETRY_MAX_SECONDS',
      'SUPPORT_STALE_ACTION_SECONDS',
    ],
};

/** `NAME=value` lines, switched on or shown as a comment. */
function settingsOf(file: string): Map<string, { active: boolean; value: string }> {
  return new Map(
    [...file.matchAll(/^(# )?([A-Z][A-Z0-9_]+)=(.*)$/gm)].map((m) => [
      m[2] as string,
      { active: m[1] === undefined, value: m[3] ?? '' },
    ]),
  );
}

describe('the settings file of a production server (§4.14, SPK-READY-001)', () => {
  // Importing the application registers every module's settings.
  const app = AppModule;
  const example = settingsOf(read('deploy/.env.production.example'));
  const production = read('docs/deploy/production.md');
  const policies = policySettingList();
  const readByTheApi = [
    ...Object.keys(ConfigSchema.shape),
    ...moduleSettingsDefinitionList().flatMap(({ module, schema }) =>
      Object.keys(schema.shape).map((key) => `${module.toUpperCase()}_${key}`),
    ),
  ];
  const compose = read('deploy/docker-compose.production.yml');
  /** What the stack itself reads: the compose file and the backup service. */
  const readByTheStack = [
    ...[...compose.matchAll(/\$\{([A-Z][A-Z0-9_]+)[:}]/g)].map((m) => m[1] as string),
    ...[...read('packages/db/src/scheduled-backup.ts').matchAll(/'(BACKUP_[A-Z0-9_]+)'/g)].map(
      (m) => m[1] as string,
    ),
  ].filter(
    // Written by release.sh and stack.sh, or fixed in the compose file.
    (name) =>
      !/_IMAGE$/.test(name) &&
      !['ENV_FILE', 'SITE_HOST', 'CUSTOMER_WEB_HOST', 'BACKUP_CHECK_DIR'].includes(name),
  );
  const excluded = Object.values(NOT_ON_A_SERVER).flat();

  it('names every setting the API reads, except the ones that have no place on a server', () => {
    expect(app).toBeDefined();
    expect(readByTheApi).toContain('COMMUNICATIONS_POSTAL_ADDRESS');
    expect(readByTheApi.filter((name) => !example.has(name) && !excluded.includes(name))).toEqual(
      [],
    );
  });

  it('names every setting the proxy, the backup and the watch read', () => {
    expect(readByTheStack).toEqual(
      expect.arrayContaining(['SITE_ADDRESS', 'BACKUP_ENCRYPTION_KEY', 'ALERT_WEBHOOK_URL']),
    );
    expect(readByTheStack.filter((name) => !example.has(name))).toEqual([]);
  });

  it('names no setting that nothing reads, and the exceptions are real and not in the file', () => {
    const known = new Set([...readByTheApi, ...readByTheStack]);
    expect([...example.keys()].filter((name) => !known.has(name))).toEqual([]);
    expect(excluded.filter((name) => !readByTheApi.includes(name))).toEqual([]);
    expect(excluded.filter((name) => example.has(name))).toEqual([]);
    // What the park decides always belongs in the file.
    expect(policies.filter(({ name }) => excluded.includes(name))).toEqual([]);
  });

  const REQUIRED = {
    NODE_ENV: 'production',
    DATABASE_URL: 'postgres://app@database.example.org:5432/postgres',
    AUTH_ISSUER: 'https://identity.example.org/',
    AUTH_JWKS_URL: 'https://identity.example.org/jwks.json',
    AUTH_AUDIENCE: 'sportspark',
  };
  const active = Object.fromEntries(
    [...example].filter(([, line]) => line.active).map(([name, line]) => [name, line.value]),
  );

  it('is accepted as it is once the REQUIRED lines are filled in, with the values proposed for the pilot', () => {
    const config = loadConfig({ ...active, ...REQUIRED });
    expect(config.moduleSettings['communications']).toMatchObject({
      ACTIVITY_REMINDER_LEAD_MINUTES: 2880,
    });
    expect(config.moduleSettings['reporting']).toMatchObject({ EXPORT_LIFETIME_MINUTES: 1440 });
    expect(config.PROVIDER_DECISIONS).toEqual({ identity: 'DEC-018' });
  });

  it('§5.2, DEC-020: every other line is accepted too when it is switched on as shown', () => {
    const shown = [...example].filter(([, line]) => !line.active && line.value !== '');
    expect(shown.map(([name]) => name)).toContain('RATE_LIMITS');
    const config = loadConfig({
      ...active,
      ...Object.fromEntries(shown.map(([name, line]) => [name, line.value])),
      ...REQUIRED,
    });
    // The values in the comments are the ones that apply without the line.
    const defaults = loadConfig({ ...active, ...REQUIRED });
    expect(config.MESSAGING_SEND_TIMEOUT_MS).toBe(defaults.MESSAGING_SEND_TIMEOUT_MS);
    expect(config.HTTP_BODY_LIMIT_BYTES).toBe(defaults.HTTP_BODY_LIMIT_BYTES);
    expect(config.BACKUP_MAX_AGE_HOURS).toBe(defaults.BACKUP_MAX_AGE_HOURS);
    expect(config.LOG_LEVEL).toBe(defaults.LOG_LEVEL);
    expect(config.moduleSettings['scheduling']).toEqual(defaults.moduleSettings['scheduling']);
    for (const [name, rule] of Object.entries(config.RATE_LIMITS)) {
      expect(DEFAULT_RATE_LIMITS, name).toHaveProperty(name, rule);
    }
  });

  it('docs/deploy/production.md says what happens without each pilot setting, in the words staff read', () => {
    const from = production.indexOf('### 3c. Pilot settings (Proposed)');
    const table = production.slice(from, production.indexOf('\n##', from + 1));
    const rows = new Map(
      [...table.matchAll(/^\| `([A-Z0-9_]+)`(.*)\|\s*$/gm)].map((m) => [m[1], m[2] ?? '']),
    );
    expect([...rows.keys()].filter((name) => !policies.some((p) => p.name === name))).toEqual([]);
    expect(
      policies.filter(({ name, effect }) => !rows.get(name)?.includes(effect)).map((p) => p.name),
    ).toEqual([]);
  });

  it('docs/deploy/production.md explains every card, message, link, privacy and limit setting', () => {
    const names = [...example.keys()].filter((name) =>
      /^(PAYMENT_|MESSAGING_|PUBLIC_LINK_|IDENTITY_|RATE_LIMITS)/.test(name),
    );
    expect(names.length).toBeGreaterThan(12);
    expect(names.filter((name) => !production.includes(`\`${name}\``))).toEqual([]);
    for (const [name, { limit, windowSeconds }] of Object.entries(DEFAULT_RATE_LIMITS)) {
      const per = windowSeconds === 60 ? 'a minute' : `in ${windowSeconds / 60} minutes`;
      expect(production, name).toMatch(new RegExp(`\\| \`${name}\` +\\| ${limit} ${per} +\\|`));
    }
  });
});

describe('docs/runbooks/launch.md says what the software does (§6.7)', () => {
  const launch = read('docs/runbooks/launch.md');

  it('DEC-016: the switches proposed for the pilot exist, and those said to switch nothing do not', () => {
    const rows = [...launch.matchAll(/^ {2}\| (`.*?`) +\| (on|off) +\| (.*)$/gm)].map((row) => ({
      ids: [...(row[1] ?? '').matchAll(/`(\w+)`/g)].map((m) => m[1] as CapabilityId),
      pilot: row[2],
      why: row[3] ?? '',
    }));
    const ids = rows.flatMap((row) => row.ids);
    expect(ids.filter((id) => !(id in CAPABILITIES))).toEqual([]);
    expect(rows.filter((row) => row.pilot === 'on').flatMap((row) => row.ids)).toEqual([
      'liability_waivers',
      'pass_symbol',
    ]);
    const recordedOnly = Object.entries(CAPABILITIES)
      .filter(([, definition]) => definition.enforcement === 'recorded_only')
      .map(([id]) => id);
    const switchNothing = rows.find((row) => row.why.includes('they switch nothing'))?.ids;
    expect([...(switchNothing ?? [])].sort()).toEqual(recordedOnly.sort());
  });

  it('§2.1, SPK-PAY-011: who invites, who counts the desk and who changes a switch', () => {
    const roles = (id: string) => actionRegistry.list().find((a) => a.id === id)?.staffRoles;
    expect(roles('identity.manage_staff_invitation')).toEqual(['system_administrator']);
    expect(roles('core.manage_capabilities')).toEqual(['system_administrator']);
    expect(roles('finance.record_tender')).toContain('front_desk');
    for (const id of ['finance.reconcile', 'finance.refund', 'finance.void_tender']) {
      expect(roles(id), id).toEqual([
        'finance_operator',
        'general_manager',
        'system_administrator',
      ]);
    }
  });
});
