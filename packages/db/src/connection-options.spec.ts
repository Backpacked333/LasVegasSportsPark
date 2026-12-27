import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DatabaseConnectionSettingsError,
  databaseTransportProtected,
  explainConnectionError,
  pgToolEnvironment,
  readDatabaseConnection,
  withoutTransportParameters,
} from './connection-options';

const REMOTE = 'postgres://app:p$w@db.example.test:5432/postgres';

describe('§4.14 encrypted transport: one reading of the database connection settings', () => {
  it('refuses a database on another host without encryption, and says what to set', () => {
    for (const DATABASE_URL of [REMOTE, `${REMOTE}?sslmode=prefer`, `${REMOTE}?sslmode=disable`]) {
      expect(() => readDatabaseConnection({ DATABASE_URL })).toThrow(
        /DATABASE_SSL must be require or verify-full/,
      );
    }
    expect(() =>
      readDatabaseConnection({
        DATABASE_URL: REMOTE,
        DATABASE_SSL: 'disable',
        NODE_ENV: 'production',
      }),
    ).toThrow(DatabaseConnectionSettingsError);
    expect(() => readDatabaseConnection({ DATABASE_URL: REMOTE, DATABASE_SSL: 'yes' })).toThrow(
      /DATABASE_SSL must be disable, require or verify-full/,
    );
    expect(() => readDatabaseConnection({})).toThrow(/DATABASE_URL is required/);
  });

  it('accepts every protected or local combination', () => {
    const ca = path.join(mkdtempSync(path.join(os.tmpdir(), 'spk-ca-')), 'ca.pem');
    writeFileSync(ca, 'certificate');
    for (const [env, ssl] of [
      [{ DATABASE_URL: REMOTE, DATABASE_SSL: 'require' }, 'require'],
      [{ DATABASE_URL: REMOTE, DATABASE_SSL: 'verify-full' }, 'verify-full'],
      [{ DATABASE_URL: `${REMOTE}?sslmode=require` }, undefined],
      [{ DATABASE_URL: `${REMOTE}?sslmode=verify-full` }, undefined],
      [{ DATABASE_URL: 'postgres://localhost/x' }, undefined],
      [{ DATABASE_URL: 'postgres://[::1]:5432/x', DATABASE_SSL: 'disable' }, 'disable'],
      [{ DATABASE_URL: 'postgres://u@/x?host=/var/run/postgresql' }, undefined],
      // A development stack on one machine says so on purpose (never in production, above).
      [{ DATABASE_URL: 'postgres://db:5432/x', DATABASE_SSL: 'disable' }, 'disable'],
    ] as const) {
      expect(readDatabaseConnection(env)).toMatchObject({ connectionString: env.DATABASE_URL });
      expect(readDatabaseConnection(env).ssl).toBe(ssl);
    }
    expect(
      readDatabaseConnection({
        DATABASE_URL: REMOTE,
        DATABASE_SSL: 'verify-full',
        DATABASE_SSL_CA_PATH: ca,
      }),
    ).toMatchObject({ sslCa: 'certificate', sslCaPath: ca });
    expect(() =>
      readDatabaseConnection({
        DATABASE_URL: REMOTE,
        DATABASE_SSL: 'verify-full',
        DATABASE_SSL_CA_PATH: '/nowhere/ca.pem',
      }),
    ).toThrow(
      /DATABASE_SSL_CA_PATH names a file that cannot be read: \/nowhere\/ca.pem \(ENOENT\)/,
    );
  });

  it('DATABASE_SSL replaces the encryption settings of a copied connection string', () => {
    expect(withoutTransportParameters(`${REMOTE}?sslmode=require&application_name=a%20b`)).toBe(
      `${REMOTE}?application_name=a%20b`,
    );
    expect(withoutTransportParameters(`${REMOTE}?sslmode=require`)).toBe(REMOTE);
    expect(withoutTransportParameters(REMOTE)).toBe(REMOTE);
  });

  it('a value the settings reader cannot parse is not called protected', () => {
    expect(databaseTransportProtected('not a url')).toBe(false);
    expect(databaseTransportProtected('socket:/var/run/postgresql')).toBe(true);
  });

  it('SPK-AT-028: the PostgreSQL tools get the same database and encryption, and no password on the command line', () => {
    const env = pgToolEnvironment(
      {
        connectionString:
          'postgres://app.ref:p%40ss%24word@db.example.test:6543/postgres?sslmode=require',
        ssl: 'verify-full',
        sslCaPath: '/ca.pem',
      },
      { PATH: '/bin', PGSSLMODE: 'disable', PGPASSWORD: 'other' },
    );
    expect(env).toMatchObject({
      PATH: '/bin',
      PGHOST: 'db.example.test',
      PGPORT: '6543',
      PGUSER: 'app.ref',
      PGPASSWORD: 'p@ss$word',
      PGDATABASE: 'postgres',
      PGSSLMODE: 'verify-full',
      PGSSLROOTCERT: '/ca.pem',
    });
    expect(pgToolEnvironment({ connectionString: REMOTE, ssl: 'require' }, {})).toMatchObject({
      PGSSLMODE: 'require',
    });
    expect(pgToolEnvironment({ connectionString: 'postgres://localhost/x' }, {})).toMatchObject({
      PGSSLMODE: 'prefer',
      PGHOST: 'localhost',
    });
  });

  it('a refused certificate says which setting to change, without the connection string', () => {
    const refused = Object.assign(new Error('self-signed certificate in certificate chain'), {
      code: 'SELF_SIGNED_CERT_IN_CHAIN',
    });
    expect(explainConnectionError(refused)).toMatch(/Set DATABASE_SSL=require/);
    expect(explainConnectionError(refused, 'verify-full')).toMatch(/DATABASE_SSL_CA_PATH/);
    expect(
      explainConnectionError(new Error('no pg_hba.conf entry for host "x", no encryption')),
    ).toMatch(/DATABASE_SSL=require/);
    expect(explainConnectionError(new Error('password authentication failed'))).toBeNull();
  });
});

describe('§4.14: the database commands check the settings before they connect', () => {
  // A host that does not resolve: a command that tried to connect would fail with ENOTFOUND.
  const url = 'postgres://app:secret-word@db.invalid:5432/postgres';
  const tsx = path.join(
    path.dirname(createRequire(__filename).resolve('tsx/package.json')),
    'dist/cli.mjs',
  );
  const sources = path.join(__dirname, '../tsconfig.sources.json');
  for (const [name, args, env] of [
    ['migrate', ['--status'], { DATABASE_URL: url }],
    ['backup', ['--out', '/tmp/never-written.dump'], { DATABASE_URL: url }],
    [
      'backup-service',
      ['--once'],
      { DATABASE_URL: url, BACKUP_DIR: '/tmp', BACKUP_ENCRYPTION_KEY: 'a'.repeat(64) },
    ],
  ] as const) {
    it(`${name} exits 2 for an unprotected database on another host`, () => {
      const run = spawnSync(
        process.execPath,
        [tsx, path.join(__dirname, 'cli', `${name}.ts`), ...args],
        {
          // Reads the sources of the shared package, so the test needs no build before it.
          env: { PATH: process.env['PATH'], TSX_TSCONFIG_PATH: sources, ...env },
          encoding: 'utf8',
        },
      );
      expect(run.stderr).toMatch(/DATABASE_SSL must be require or verify-full/);
      expect(run.stderr).not.toContain('secret-word');
      expect(run.stderr).not.toContain('ENOTFOUND');
      expect(run.status).toBe(2);
    }, 30_000);
  }
});
