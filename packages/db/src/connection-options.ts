import { readFileSync } from 'node:fs';
import { Client } from 'pg';

/** `DATABASE_SSL` (§4.14 encrypted transport); see `PgDatabaseOptions.ssl`. */
export const DATABASE_SSL_MODES = ['disable', 'require', 'verify-full'] as const;
export type DatabaseSslMode = (typeof DATABASE_SSL_MODES)[number];

/** How to reach one database: what the API, the worker and every database command agree on. */
export interface DatabaseConnection {
  connectionString: string;
  ssl?: DatabaseSslMode;
  /** PEM certificate authority for `verify-full` (a provider's own root certificate). */
  sslCa?: string;
  /** The file `sslCa` was read from: the PostgreSQL tools take a path, not the certificate. */
  sslCaPath?: string;
}

/** A setting that must be corrected before anything connects; the message names it. */
export class DatabaseConnectionSettingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DatabaseConnectionSettingsError';
  }
}

/** Query parameters of a connection string that decide encryption (they lose to DATABASE_SSL). */
const TRANSPORT_PARAMETERS = new Set([
  'ssl',
  'sslmode',
  'sslcert',
  'sslkey',
  'sslrootcert',
  'uselibpqcompat',
]);

function splitQuery(url: string): { base: string; parameters: string[] } {
  const at = url.indexOf('?');
  if (at < 0) return { base: url, parameters: [] };
  return {
    base: url.slice(0, at),
    parameters: url
      .slice(at + 1)
      .split('&')
      .filter((p) => p.length > 0),
  };
}

/** The value of a query parameter of the connection string (the last one wins, as the driver). */
export function connectionParameter(url: string, name: string): string | null {
  const found = splitQuery(url)
    .parameters.filter((p) => (p.split('=')[0] ?? '').toLowerCase() === name)
    .at(-1);
  if (found === undefined) return null;
  try {
    return decodeURIComponent(found.split('=').slice(1).join('='));
  } catch {
    return found.split('=').slice(1).join('=');
  }
}

/**
 * The connection string without its own encryption settings. The driver lets the string win over
 * the `ssl` option, so a provider's copied `?sslmode=require` would silently replace
 * `DATABASE_SSL=require` (and fail on the provider's private certificate authority). The rest of
 * the string is kept as written: a password is never re-encoded.
 */
export function withoutTransportParameters(url: string): string {
  const { base, parameters } = splitQuery(url);
  const kept = parameters.filter(
    (p) => !TRANSPORT_PARAMETERS.has((p.split('=')[0] ?? '').toLowerCase()),
  );
  return kept.length > 0 ? `${base}?${kept.join('&')}` : base;
}

/** A Unix socket or a loopback address: the traffic crosses no network. */
export function databaseIsLocal(url: string): boolean {
  // A Unix socket (`?host=/var/run/postgresql`, or `socket:/path`) is local by definition; such
  // URLs often have an empty host, which the URL parser rejects.
  if (/^socket:/i.test(url) || /[?&]host=(?:\/|%2F)/i.test(url)) return true;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return host === 'localhost' || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host);
}

/**
 * Whether a database URL already protects its transport (§4.14 encrypted transport): it names a
 * TLS sslmode, or the database is on this host.
 */
export function databaseTransportProtected(url: string): boolean {
  if (databaseIsLocal(url)) return true;
  const sslmode = connectionParameter(url, 'sslmode');
  return sslmode === 'require' || sslmode === 'verify-ca' || sslmode === 'verify-full';
}

/** What to set when a database on another host would be reached without encryption. */
export const UNPROTECTED_DATABASE_MESSAGE =
  'DATABASE_SSL must be require or verify-full for a database on another host: require encrypts the connection, verify-full also checks the server against DATABASE_SSL_CA_PATH (the certificate your provider publishes) (§4.14 encrypted transport)';

/**
 * Reads how to reach a database from the environment, the same way for every command (§4.14
 * encrypted transport): `DATABASE_URL` (or `urlVariable`), `DATABASE_SSL` and
 * `DATABASE_SSL_CA_PATH`. A database on another host without encryption is refused before anything
 * connects, as the API refuses it in production. `DATABASE_SSL=disable` says so on purpose and is
 * accepted outside production only (a development stack on one machine).
 */
export function readDatabaseConnection(
  env: NodeJS.ProcessEnv,
  options: { urlVariable?: string; sslVariable?: string; caVariable?: string } = {},
): DatabaseConnection {
  const urlVariable = options.urlVariable ?? 'DATABASE_URL';
  const sslVariable = options.sslVariable ?? 'DATABASE_SSL';
  const caVariable = options.caVariable ?? 'DATABASE_SSL_CA_PATH';
  const connectionString = env[urlVariable]?.trim();
  if (!connectionString) throw new DatabaseConnectionSettingsError(`${urlVariable} is required`);
  const ssl = env[sslVariable]?.trim() || undefined;
  if (ssl !== undefined && !(DATABASE_SSL_MODES as readonly string[]).includes(ssl)) {
    throw new DatabaseConnectionSettingsError(
      `${sslVariable} must be disable, require or verify-full`,
    );
  }
  if (
    ssl === undefined
      ? !databaseTransportProtected(connectionString)
      : ssl === 'disable' && env['NODE_ENV'] === 'production' && !databaseIsLocal(connectionString)
  ) {
    throw new DatabaseConnectionSettingsError(
      UNPROTECTED_DATABASE_MESSAGE.replaceAll('DATABASE_SSL_CA_PATH', caVariable).replace(
        /^DATABASE_SSL/,
        sslVariable,
      ),
    );
  }
  const sslCaPath = env[caVariable]?.trim() || undefined;
  return {
    connectionString,
    ...(ssl !== undefined ? { ssl: ssl as DatabaseSslMode } : {}),
    ...(sslCaPath ? { sslCaPath, sslCa: readCertificate(sslCaPath, caVariable) } : {}),
  };
}

function readCertificate(path: string, variable: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    throw new DatabaseConnectionSettingsError(
      `${variable} names a file that cannot be read: ${path} (${(error as NodeJS.ErrnoException).code ?? 'error'})`,
    );
  }
}

const CERTIFICATE_ERRORS = new Set([
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

/**
 * Turns the two connection failures an operator meets first into what to change; null when the
 * error is another one. Never contains the connection string.
 */
export function explainConnectionError(error: unknown, ssl?: DatabaseSslMode): string | null {
  const { code, message } = errorFacts(error);
  if (code && CERTIFICATE_ERRORS.has(code)) {
    return ssl === undefined
      ? 'the server certificate could not be checked: sslmode in DATABASE_URL makes the driver verify it against the public certificate authorities, and a managed database usually has its own. Set DATABASE_SSL=require (it replaces sslmode), or DATABASE_SSL=verify-full with DATABASE_SSL_CA_PATH naming the certificate your provider publishes'
      : 'the server certificate does not match DATABASE_SSL_CA_PATH: download the certificate your provider publishes and name it there';
  }
  if (/no encryption|SSL (?:connection )?is required|SSL required/i.test(message)) {
    return 'the server accepts encrypted connections only: set DATABASE_SSL=require';
  }
  if (/server does not support SSL/i.test(message)) {
    return 'the server does not offer encryption: DATABASE_SSL can only be unset for a database on this machine';
  }
  return null;
}

function errorFacts(error: unknown): { code: string | undefined; message: string } {
  if (typeof error !== 'object' || error === null)
    return { code: undefined, message: String(error) };
  const e = error as { code?: unknown; message?: unknown; cause?: unknown };
  if (typeof e.code === 'string') return { code: e.code, message: String(e.message ?? '') };
  if (e.cause) return errorFacts(e.cause);
  return { code: undefined, message: String(e.message ?? '') };
}

/**
 * The environment the PostgreSQL tools (`pg_dump`, `pg_restore`, `psql`) need to reach the same
 * database with the same encryption (§5.8 recovery). Everything travels in the environment, so the
 * password never appears in the process list. `require` and `verify-full` mean the same here as
 * for the driver; without a provider certificate `verify-full` checks the system's authorities.
 */
export function pgToolEnvironment(
  connection: DatabaseConnection,
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const parsed = new Client({
    connectionString: withoutTransportParameters(connection.connectionString),
  }) as unknown as {
    host?: string;
    port?: number;
    user?: string;
    password?: string | null;
    database?: string;
  };
  const options = connectionParameter(connection.connectionString, 'options');
  const out: NodeJS.ProcessEnv = { ...env };
  for (const key of Object.keys(out)) if (key.startsWith('PG')) delete out[key];
  const urlMode = connectionParameter(connection.connectionString, 'sslmode');
  const mode =
    connection.ssl ??
    (urlMode === 'no-verify' ? 'require' : urlMode) ??
    (databaseIsLocal(connection.connectionString) ? 'prefer' : 'require');
  return {
    ...out,
    PGHOST: parsed.host ?? 'localhost',
    PGPORT: String(parsed.port ?? 5432),
    ...(parsed.user ? { PGUSER: parsed.user } : {}),
    ...(typeof parsed.password === 'string' ? { PGPASSWORD: parsed.password } : {}),
    ...(parsed.database ? { PGDATABASE: parsed.database } : {}),
    ...(options ? { PGOPTIONS: options } : {}),
    PGSSLMODE: mode,
    ...(mode === 'verify-full' || mode === 'verify-ca'
      ? { PGSSLROOTCERT: connection.sslCaPath ?? 'system' }
      : {}),
    PGAPPNAME: 'sportspark-backup',
  };
}
