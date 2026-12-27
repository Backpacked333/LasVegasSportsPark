import { spawn } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

/**
 * §5.8 deploy/release.sh against a stand-in for Docker that writes down what it is asked. The whole
 * stack with real containers is deploy/rehearse.sh; here are the ways back that need no containers
 * to be proven, so they are checked with every test run.
 */
const DEPLOY = path.resolve(__dirname, '../../../../../deploy');

/** Images are "here" when images.txt names them; the registry answers while registry-open exists. */
const DOCKER = `#!/usr/bin/env bash
echo "$*" >>calls.log
case "$*" in
  'compose version --short') echo 2.40.0 ;;
  'image inspect '*) grep -qxF "$3" images.txt ;;
  'pull '*) [ -f registry-open ] ;;
  'inspect --format {{.State.Running}} '*) echo true ;;
  'inspect --format {{.RestartCount}} '*) echo 0 ;;
  'run --rm --entrypoint cat '*' /srv/customer.client-id') [ -f client-id ] && cat client-id ;;
  'exec '*) echo "ready $(sed -n 's/^RELEASE_VERSION=//p' next.env)" ;;
  'compose '*' --dry-run') echo 'dry run: 0 migration(s) would be applied; 5 already applied' ;;
  'compose '*' up '*)
    [ ! -f slow ] || sleep 2
    ! grep -q broken "$5" ;;
  'compose '*' config --services') printf 'api\\nworker\\n' ;;
  'compose '*' ps --all --format {{.Service}} {{.Health}}')
    echo 'api healthy'
    if grep -q idle "$5"; then echo 'worker starting'; else echo 'worker healthy'; fi ;;
esac
`;

const digest = (c: string): string => `registry.example.test/park@sha256:${c.repeat(64)}`;

describe.skipIf(process.platform !== 'linux')('§5.8 putting a release on a server', () => {
  let server: string;
  const file = (name: string): string => path.join(server, name);
  const read = (name: string): string => readFileSync(file(name), 'utf8');

  function run(
    args: string[],
    hangUpAfterFirstLine = false,
  ): Promise<{ code: number | null; said: string }> {
    return new Promise((resolve, reject) => {
      const child = spawn(file('release.sh'), args, {
        cwd: server,
        env: { PATH: `${file('bin')}:${process.env['PATH'] ?? ''}`, READY_SECONDS: '5' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let said = '';
      const hear = (chunk: Buffer): void => {
        said += chunk.toString();
        if (hangUpAfterFirstLine) {
          child.stdout.destroy();
          child.stderr.destroy();
        }
      };
      child.stdout.on('data', hear);
      child.stderr.on('data', hear);
      child.once('error', reject);
      child.once('exit', (code) => setTimeout(() => resolve({ code, said }), 50));
    });
  }

  function release(name: string, image: string): string {
    const lines = ['API', 'WEB', 'OPERATIONS'].map((n) => `${n}_IMAGE=${digest(image)}`);
    writeFileSync(file(`${name}.env`), [`RELEASE_VERSION=${name}`, ...lines, ''].join('\n'));
    writeFileSync(file('images.txt'), `${digest(image)}\n`, { flag: 'a' });
    writeFileSync(file('registry-open'), '');
    return `${name}.env`;
  }

  beforeEach(() => {
    server = mkdtempSync(path.join(tmpdir(), 'spk-server-'));
    mkdirSync(file('bin'));
    writeFileSync(file('bin/docker'), DOCKER);
    chmodSync(file('bin/docker'), 0o755);
    for (const name of ['release.sh', 'stack.sh'])
      copyFileSync(path.join(DEPLOY, name), file(name));
    writeFileSync(file('docker-compose.production.yml'), 'services: one\n');
    writeFileSync(
      file('.env.production'),
      'DATABASE_URL=postgres://db\nSITE_ADDRESS=park.example.test\nACME_EMAIL=a@example.test\nBACKUP_ARRANGEMENT=managed\n',
    );
  });
  afterEach(() => rmSync(server, { recursive: true, force: true }));

  it('goes back without the registry: the images of the release before are on the server', async () => {
    expect((await run([release('one', 'a')])).code).toBe(0);
    expect((await run([release('two', 'b')])).code).toBe(0);
    // What the workflow does after every release: docker logout.
    rmSync(file('registry-open'));
    const back = await run(['--previous']);
    expect(back.said).toContain('released one');
    expect(back.code).toBe(0);
  }, 30_000);

  it('goes back to the services of the release before, not only to its images', async () => {
    expect((await run([release('one', 'a')])).code).toBe(0);
    // The next release brings a compose file that cannot run.
    writeFileSync(file('docker-compose.production.yml'), 'services: broken\n');
    const second = await run([release('two', 'b')]);
    expect(second.said).toContain('the previous release one serves again');
    expect(second.code).toBe(1);
    // ./stack.sh keeps speaking about what runs.
    expect(read('current.env')).toContain('RELEASE_VERSION=one');
    await new Promise((resolve) =>
      spawn(file('stack.sh'), ['ps'], {
        env: { PATH: `${file('bin')}:${process.env['PATH'] ?? ''}` },
        stdio: 'ignore',
      }).once('exit', resolve),
    );
    const asked = read('calls.log').trim().split('\n').at(-1) ?? '';
    const compose = /--file (\S+)/.exec(asked)?.[1] ?? '';
    expect(read(compose)).toBe('services: one\n');
  }, 30_000);

  it('goes back when a service never became healthy, although Docker ended well after waiting', async () => {
    expect((await run([release('one', 'a')])).code).toBe(0);
    writeFileSync(file('docker-compose.production.yml'), 'services: idle\n');
    const second = await run([release('two', 'b')]);
    expect(second.said).toContain('the previous release one serves again');
    expect(second.code).toBe(1);
    expect(read('current.env')).toContain('RELEASE_VERSION=one');
  }, 30_000);

  it('finishes when the connection that started it is lost', async () => {
    expect((await run([release('one', 'a')])).code).toBe(0);
    writeFileSync(file('slow'), '');
    await run([release('two', 'b')], true);
    await expect
      .poll(() => existsSync(file('releases/two.env')) && read('current.env'), { timeout: 15_000 })
      .toContain('RELEASE_VERSION=two');
    expect(read('releases/history.log').trim().split('\n').at(-1)).toMatch(/two released$/);
  }, 30_000);

  it('refuses a settings file with invisible characters, and never prints a value', async () => {
    writeFileSync(file('.env.production'), read('.env.production').replaceAll('\n', '\r\n'));
    const refused = await run([release('one', 'a')]);
    expect(refused.code).toBe(2);
    expect(refused.said).toMatch(/Windows line ending .*1:DATABASE_URL/);
    expect(refused.said).not.toContain('postgres://');
    expect(existsSync(file('current.env'))).toBe(false);
  }, 30_000);

  it('refuses two web addresses the proxy or the watch would read differently', async () => {
    const settings = read('.env.production');
    const release1 = release('one', 'a');
    const started = async (address: string) => {
      const line = `SITE_ADDRESS=${address}`;
      writeFileSync(
        file('.env.production'),
        settings.replace('SITE_ADDRESS=park.example.test', line),
      );
      const { code, said } = await run([release1]);
      if (code !== 0) expect(said).toMatch(/SITE_ADDRESS .* comma and a space/);
      return code;
    };
    // Without a comma the proxy serves both names, and the watch would look at "ab".
    for (const address of ['a.example.test b.example.test', 'a.example.test,b.example.test']) {
      expect(await started(address), address).toBe(2);
    }
    expect(existsSync(file('current.env'))).toBe(false);
    expect(await started('a.example.test, b.example.test')).toBe(0);
  }, 30_000);

  describe('ADR-012: with the browser app on', () => {
    const app = 'https://play.example.test';
    const asked = (): string[] => read('calls.log').trim().split('\n');
    const turnOn = (origin = app): void =>
      writeFileSync(
        file('.env.production'),
        `CUSTOMER_WEB=on\nCUSTOMER_WEB_ORIGIN=${origin}\nAUTH_CUSTOMER_WEB_CLIENT_ID=browser-app\n`,
        { flag: 'a' },
      );

    it('checks both addresses after a release, and the links between them', async () => {
      turnOn();
      writeFileSync(file('client-id'), 'browser-app');
      expect((await run([release('one', 'a')])).code).toBe(0);
      const checks = asked().filter((call) => call.includes('/app/scripts/check-'));
      expect(checks).toHaveLength(2);
      expect(checks[0]).toMatch(
        /check-staff-headers\.mjs --wait 90 --browser-app https:\/\/play\.example\.test https:\/\/park\.example\.test$/,
      );
      expect(checks[1]).toMatch(
        /check-customer-site\.mjs --wait 90 https:\/\/play\.example\.test$/,
      );
    }, 30_000);

    it('refuses a release nobody could sign in to, and one address for both sites', async () => {
      const settings = read('.env.production');
      turnOn();
      const first = release('one', 'a');
      const old = await run([first]);
      expect(old.code).toBe(2);
      expect(old.said).toContain('was built without the browser app');
      writeFileSync(file('client-id'), 'another');
      const other = await run([first]);
      expect(other.code).toBe(2);
      expect(other.said).toContain('was built for the client id another');
      writeFileSync(file('client-id'), 'browser-app');
      writeFileSync(file('.env.production'), settings);
      turnOn('https://park.example.test');
      const same = await run([first]);
      expect(same.code).toBe(2);
      expect(same.said).toContain('also in SITE_ADDRESS');
      expect(existsSync(file('current.env'))).toBe(false);
    }, 30_000);

    it('goes back to a release from before it all the same, and says so', async () => {
      expect((await run([release('one', 'a')])).code).toBe(0);
      turnOn();
      writeFileSync(file('client-id'), 'browser-app');
      expect((await run([release('two', 'b')])).code).toBe(0);
      rmSync(file('client-id'));
      const back = await run(['--previous']);
      expect(back.code).toBe(0);
      expect(back.said).toContain('WARNING: families who use the browser app cannot get in');
      // Its links open the page of that release, so that is what is checked.
      expect(
        asked()
          .filter((call) => call.includes('/app/scripts/check-'))
          .at(-1),
      ).toMatch(/check-staff-headers\.mjs --wait 90 https:\/\/park\.example\.test$/);
    }, 30_000);
  });

  it('the workflow changes nothing on the server but the release when it goes back', () => {
    const workflow = readFileSync(path.join(DEPLOY, '../.github/workflows/deploy.yml'), 'utf8');
    const steps = workflow.slice(workflow.indexOf('\n  deploy:')).split(/\n {6}- /);
    const writes = steps.filter((step) => /tar -C|docker login|docker logout/.test(step));
    expect(writes).toHaveLength(3);
    for (const step of writes) expect(step).toMatch(/\n {8}if: .*inputs\.action == 'release'/);
  });

  it('staging: the API never migrates by itself, so an older build starts on a newer database', () => {
    const compose = readFileSync(path.join(DEPLOY, 'docker-compose.production.yml'), 'utf8');
    const app = compose.slice(compose.indexOf('x-app:'), compose.indexOf('\nservices:'));
    expect(app).toMatch(/\n {4}DB_AUTO_MIGRATE: 'false'\n/);
    for (const service of ['api', 'worker']) {
      const block = compose.slice(compose.indexOf(`\n  ${service}:\n`)).split('\n\n')[0];
      expect(block, service).toContain('<<: *app-environment');
      expect(block, service).not.toContain('DB_AUTO_MIGRATE');
    }
  });
});
