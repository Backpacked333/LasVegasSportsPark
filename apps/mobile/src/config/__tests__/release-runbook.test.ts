/**
 * docs/runbooks/app-release.md is what the refusal of a build points to (§4.13, §6.7), so it has to
 * know every setting and every build profile there is.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(__dirname, '../../..');
const read = (file: string) => readFileSync(path.resolve(ROOT, file), 'utf8');
const runbook = read('../../docs/runbooks/app-release.md');
const settings = (source: string) =>
  [...new Set(source.match(/\b(?:SPORTSPARK|VITE_LINK)_[A-Z_]*[A-Z]\b/gu))].sort();
const missing = (names: string[]) => names.filter((name) => !runbook.includes(`\`${name}`));

describe('the release runbook (§4.13, DEC-061)', () => {
  it('explains every setting the app is built with', () => {
    const names = settings(read('app.config.ts'));
    expect(names).toContain('SPORTSPARK_IOS_BUNDLE_ID');
    expect(missing(names)).toEqual([]);
  });

  it('explains every setting of the page behind the links', () => {
    const names = settings(read('../staff/scripts/build-link-site.mjs'));
    expect(names).toContain('SPORTSPARK_APPLE_TEAM_ID');
    expect(missing([...names, 'VITE_LINK_HOST'])).toEqual([]);
  });

  it('names no setting that does not exist', () => {
    const known = new Set([
      ...settings(read('app.config.ts')),
      ...settings(read('../staff/scripts/build-link-site.mjs')),
      'VITE_LINK_HOST',
    ]);
    expect(settings(runbook).filter((name) => !known.has(name))).toEqual([]);
  });

  it('uses only the build profiles and channels of eas.json', () => {
    const eas = JSON.parse(read('eas.json')) as {
      build: Record<string, { channel?: string }>;
    };
    const used = (flag: string) => [
      ...new Set([...runbook.matchAll(new RegExp(`--${flag} ([a-z-]+)`, 'gu'))].map((m) => m[1])),
    ];
    expect(used('profile').filter((name) => !name || !(name in eas.build))).toEqual([]);
    const channels = Object.values(eas.build).map((profile) => profile.channel);
    expect(used('channel').filter((name) => !channels.includes(name))).toEqual([]);
  });
});
