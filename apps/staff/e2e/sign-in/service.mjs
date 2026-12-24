/**
 * The real identity service on this machine, set up as docs/deploy/production.md section 3d asks for
 * it, for the sign-in rehearsal (`run.mjs`) and for trying the check command (§4.14, DEC-018).
 *
 * Two containers from public images: a PostgreSQL that has the roles, the default rights and the
 * `auth` schema a hosted project has, and the service. In front of them a TLS proxy that behaves as
 * the hosted gateway does: everything is under /auth/v1, and all but the public addresses need the
 * publishable key in the `apikey` header. Mail goes to a catcher in this process. Everything is made
 * up here and removed again by `stop()`; nothing leaves this machine.
 */
import { execFile, spawnSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

export const SERVICE_IMAGE = process.env.SIGN_IN_SERVICE_IMAGE ?? 'supabase/gotrue:v2.200.0';
export const DATABASE_IMAGE = process.env.SIGN_IN_DATABASE_IMAGE ?? 'postgres:16-bookworm';
const provided = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../deploy');
const run = promisify(execFile);
const docker = async (...args) => (await run('docker', args, { maxBuffer: 1 << 26 })).stdout.trim();

/** Whether containers can run here at all. */
export function dockerWorks() {
  return spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;
}

const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

/** What a hosted project's database looks like before our migrations: its roles and their rights. */
const HOSTED_DATABASE = `
  create role anon nologin;
  create role authenticated nologin;
  create role service_role nologin bypassrls;
  create role supabase_auth_admin login password 'auth' createrole noinherit;
  alter role supabase_auth_admin set search_path = auth;
  create schema auth authorization supabase_auth_admin;
  grant usage on schema public to anon, authenticated, service_role;
  alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
  alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
  alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
`;

/** A mail server that keeps what it is given. */
async function mailCatcher() {
  const mails = [];
  const server = net.createServer((socket) => {
    let to = '';
    let body = null;
    let rest = '';
    socket.on('error', () => socket.destroy());
    socket.write('220 catcher\r\n');
    socket.on('data', (chunk) => {
      rest += chunk.toString('utf8');
      for (let end = rest.indexOf('\r\n'); end >= 0; end = rest.indexOf('\r\n')) {
        const line = rest.slice(0, end);
        rest = rest.slice(end + 2);
        if (body !== null) {
          if (line === '.') {
            mails.push({ to, text: body.replaceAll('=\n', '').replaceAll('=3D', '=') });
            body = null;
            socket.write('250 kept\r\n');
          } else body += `${line}\n`;
        } else if (/^(EHLO|HELO)/i.test(line)) socket.write('250 catcher\r\n');
        else if (/^RCPT TO:/i.test(line)) {
          to = /<([^>]+)>/.exec(line)?.[1]?.toLowerCase() ?? '';
          socket.write('250 ok\r\n');
        } else if (/^DATA/i.test(line)) {
          body = '';
          socket.write('354 go on\r\n');
        } else if (/^QUIT/i.test(line)) socket.end('221 bye\r\n');
        else socket.write('250 ok\r\n');
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '0.0.0.0', resolve));
  return {
    mails,
    port: server.address().port,
    /** The code in the newest mail to an address that was not read before. */
    async code(address) {
      for (let tries = 0; tries < 100; tries += 1) {
        const at = mails.findLastIndex((mail) => mail.to === address.toLowerCase() && !mail.read);
        if (at >= 0) {
          mails[at].read = true;
          const found = />\s*(\d{6,10})\s*</.exec(mails[at].text);
          if (!found) throw new Error(`the mail to ${address} holds no code:\n${mails[at].text}`);
          return found[1];
        }
        await sleep(100);
      }
      throw new Error(`no mail arrived for ${address}`);
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** A certificate for localhost, signed by an authority made for this run. */
export async function certificates(folder) {
  const at = (name) => path.join(folder, name);
  const openssl = (...args) => run('openssl', args);
  await openssl('ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', at('ca.key'));
  await openssl(
    ...['req', '-x509', '-new', '-key', at('ca.key'), '-days', '2', '-out', at('ca.crt')],
    ...['-subj', '/CN=Sign-in rehearsal', '-addext', 'basicConstraints=critical,CA:TRUE'],
  );
  await openssl('ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', at('site.key'));
  await openssl(
    ...['req', '-x509', '-new', '-key', at('site.key'), '-days', '2', '-out', at('site.crt')],
    ...['-CA', at('ca.crt'), '-CAkey', at('ca.key'), '-subj', '/CN=localhost'],
    ...['-addext', 'subjectAltName=DNS:localhost', '-addext', 'basicConstraints=CA:FALSE'],
  );
  return {
    ca: at('ca.crt'),
    key: readFileSync(at('site.key')),
    cert: readFileSync(at('site.crt')),
  };
}

export async function listen(server, port = 0) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return server.address().port;
}

/** Passes a request on and its answer back. */
export function passOn(request, response, target, extra = {}) {
  const url = new URL(target);
  const out = http.request(
    { host: url.hostname, port: url.port, path: url.pathname + url.search, method: request.method },
    (answer) => {
      response.writeHead(answer.statusCode, { ...answer.headers, ...extra });
      answer.pipe(response);
    },
  );
  for (const [name, value] of Object.entries(request.headers)) {
    if (name !== 'connection') out.setHeader(name, value);
  }
  out.on('error', () => {
    response.writeHead(502);
    response.end();
  });
  request.pipe(out);
}

/** Addresses the hosted gateway answers without the publishable key. */
const WITHOUT_KEY = /^\/(oauth\/(authorize|token)|\.well-known\/.*|authorize|callback|verify)$/;

/**
 * Starts everything. `site` is the address our own site will be served at. `settings` overrides the
 * service's own, to see what the check command says about a wrong one.
 */
export async function startSignInService({ site, settings = {}, name = 'spk-sign-in' }) {
  const folder = mkdtempSync(path.join(tmpdir(), `${name}-`));
  const catcher = await mailCatcher();
  const templates = http.createServer((request, response) => {
    const file = path.join(provided, 'sign-in', path.basename(request.url ?? ''));
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(readFileSync(file));
  });
  await new Promise((resolve) => templates.listen(0, '0.0.0.0', resolve));
  const remove = async () => {
    for (const container of [`${name}-service`, `${name}-database`]) {
      await docker('rm', '--force', '--volumes', container).catch(() => undefined);
    }
    await docker('network', 'rm', name).catch(() => undefined);
  };
  await remove();
  let gateway;
  const stop = async () => {
    gateway?.closeAllConnections();
    gateway?.close();
    templates.closeAllConnections();
    templates.close();
    await remove();
    await catcher.close();
    rmSync(folder, { recursive: true, force: true });
  };
  try {
    const tls = await certificates(folder);
    const publishableKey = `sb_publishable_${randomBytes(18).toString('base64url')}`;
    let upstream = '';
    const cors = {
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'authorization, apikey, content-type, x-supabase-api-version',
      'access-control-allow-methods': 'GET, POST, PUT, DELETE, OPTIONS',
    };
    gateway = https.createServer({ key: tls.key, cert: tls.cert }, (request, response) => {
      const url = new URL(request.url ?? '/', 'https://localhost');
      const inner = url.pathname.startsWith('/auth/v1/') ? url.pathname.slice(8) : null;
      if (request.method === 'OPTIONS' && inner) {
        response.writeHead(204, cors);
        response.end();
      } else if (!inner) {
        response.writeHead(404, cors);
        response.end();
      } else if (!WITHOUT_KEY.test(inner) && request.headers.apikey !== publishableKey) {
        response.writeHead(401, { ...cors, 'content-type': 'application/json' });
        response.end('{"message":"No API key found in request"}');
      } else passOn(request, response, `${upstream}${inner}${url.search}`, cors);
    });
    const issuer = `https://localhost:${await listen(gateway)}/auth/v1`;

    await docker('network', 'create', name);
    await docker(
      ...['run', '--detach', '--name', `${name}-database`, '--network', name],
      ...['-e', 'POSTGRES_PASSWORD=postgres', '--publish', '127.0.0.1::5432'],
      ...[DATABASE_IMAGE, '-c', 'fsync=off'],
    );
    const sql = (text, database = 'postgres') =>
      docker(
        ...[
          'exec',
          `${name}-database`,
          'psql',
          '-h',
          '127.0.0.1',
          '-U',
          'postgres',
          '-d',
          database,
        ],
        ...['-qtA', '-v', 'ON_ERROR_STOP=1', '-c', text],
      );
    await until('the database', () => sql('select 1'));
    await sql(HOSTED_DATABASE);
    const databasePort = (await docker('port', `${name}-database`, '5432/tcp')).split(':').pop();

    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const signing = { kid: 'rehearsal', alg: 'ES256', use: 'sig', key_ops: ['sign', 'verify'] };
    const claims = `${encode({ alg: 'ES256', kid: signing.kid })}.${encode({ role: 'service_role', aud: 'authenticated', exp: 4102444800 })}`;
    const seal = sign('sha256', Buffer.from(claims), {
      key: privateKey,
      dsaEncoding: 'ieee-p1363',
    });
    const adminKey = `${claims}.${seal.toString('base64url')}`;
    const mail = `http://host.docker.internal:${templates.address().port}`;
    const environment = {
      GOTRUE_API_HOST: '0.0.0.0',
      GOTRUE_API_PORT: '9999',
      API_EXTERNAL_URL: issuer,
      GOTRUE_DB_DRIVER: 'postgres',
      GOTRUE_DB_DATABASE_URL: `postgres://supabase_auth_admin:auth@${name}-database:5432/postgres?sslmode=disable`,
      GOTRUE_SITE_URL: site,
      GOTRUE_URI_ALLOW_LIST: `${site}/**`,
      GOTRUE_JWT_SECRET: randomBytes(32).toString('hex'),
      GOTRUE_JWT_KEYS: JSON.stringify([{ ...privateKey.export({ format: 'jwk' }), ...signing }]),
      GOTRUE_JWT_VALIDMETHODS: 'ES256',
      GOTRUE_JWT_AUD: 'authenticated',
      GOTRUE_JWT_EXP: '3600',
      GOTRUE_JWT_ADMIN_ROLES: 'service_role',
      GOTRUE_JWT_DEFAULT_GROUP_NAME: 'authenticated',
      GOTRUE_JWT_ISSUER: issuer,
      GOTRUE_EXTERNAL_EMAIL_ENABLED: 'true',
      GOTRUE_EXTERNAL_EMAIL_MAGIC_LINK_ENABLED: 'false',
      GOTRUE_MAILER_AUTOCONFIRM: 'false',
      GOTRUE_MAILER_OTP_LENGTH: '6',
      GOTRUE_PASSWORD_MIN_LENGTH: '10',
      GOTRUE_SMTP_HOST: 'host.docker.internal',
      GOTRUE_SMTP_PORT: String(catcher.port),
      GOTRUE_SMTP_ADMIN_EMAIL: 'park@example.test',
      GOTRUE_SMTP_SENDER_NAME: 'Example Park',
      GOTRUE_SMTP_MAX_FREQUENCY: '1s',
      GOTRUE_RATE_LIMIT_EMAIL_SENT: '1000',
      GOTRUE_MAILER_TEMPLATES_CONFIRMATION: `${mail}/email-confirm-address.html`,
      GOTRUE_MAILER_TEMPLATES_RECOVERY: `${mail}/email-new-password.html`,
      GOTRUE_MAILER_TEMPLATES_MAGIC_LINK: `${mail}/email-not-used.html`,
      GOTRUE_MAILER_TEMPLATES_EMAIL_CHANGE: `${mail}/email-not-used.html`,
      GOTRUE_MAILER_TEMPLATES_INVITE: `${mail}/email-not-used.html`,
      GOTRUE_MFA_TOTP_ENROLL_ENABLED: 'true',
      GOTRUE_MFA_TOTP_VERIFY_ENABLED: 'true',
      GOTRUE_OAUTH_SERVER_ENABLED: 'true',
      GOTRUE_OAUTH_SERVER_AUTHORIZATION_PATH: '/sign-in/provider',
      GOTRUE_OAUTH_SERVER_ALLOW_DYNAMIC_REGISTRATION: 'false',
      GOTRUE_HOOK_CUSTOM_ACCESS_TOKEN_ENABLED: 'true',
      GOTRUE_HOOK_CUSTOM_ACCESS_TOKEN_URI:
        'pg-functions://postgres/identity_hooks/verified_contacts',
      GOTRUE_LOG_LEVEL: 'info',
      ...settings,
    };
    // A setting given as null is left out: the service refuses an empty one.
    const flags = Object.entries(environment)
      .filter(([, value]) => value !== null)
      .flatMap(([key, value]) => ['-e', `${key}=${value}`]);
    await docker(
      ...['run', '--detach', '--name', `${name}-service`, '--network', name],
      ...[
        '--publish',
        '127.0.0.1::9999',
        '--add-host',
        'host.docker.internal:host-gateway',
        ...flags,
        SERVICE_IMAGE,
      ],
    );
    upstream = `http://127.0.0.1:${(await docker('port', `${name}-service`, '9999/tcp')).split(':').pop()}`;
    await until('the identity service', async () => {
      if (!(await fetch(`${upstream}/health`)).ok) throw new Error('not healthy');
    });
    // The provider's own tables exist now, so the hook that reads them can be put in, as its owner.
    await sql(readFileSync(path.join(provided, 'sign-in/access-token-hook.sql'), 'utf8'));

    const admin = async (method, where, body) => {
      const answer = await fetch(`${upstream}${where}`, {
        method,
        headers: { authorization: `Bearer ${adminKey}`, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await answer.text();
      if (!answer.ok) throw new Error(`${method} ${where}: ${answer.status} ${text}`);
      return text ? JSON.parse(text) : null;
    };
    return {
      issuer,
      upstream,
      publishableKey,
      tls,
      folder,
      databaseUrl: `postgres://postgres:postgres@127.0.0.1:${databasePort}/postgres`,
      sql,
      admin,
      code: catcher.code,
      mails: catcher.mails,
      logs: () => docker('logs', `${name}-service`).catch(() => ''),
      /** An app of ours that signs people in through the provider's authorization address. */
      registerApp: async (clientName, redirectUri) =>
        (
          await admin('POST', '/admin/oauth/clients', {
            client_name: clientName,
            redirect_uris: [redirectUri],
            client_type: 'public',
          })
        ).client_id,
      stop,
    };
  } catch (error) {
    const said = await docker('logs', '--tail', '20', `${name}-service`).catch(() => '');
    await stop();
    throw new Error(`the identity service did not start: ${error.message}\n${said}`, {
      cause: error,
    });
  }
}

async function until(what, attempt, seconds = 90) {
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    try {
      return await attempt();
    } catch (error) {
      if (Date.now() > deadline) {
        throw new Error(`${what} did not answer: ${error.message}`, { cause: error });
      }
      await sleep(500);
    }
  }
}
