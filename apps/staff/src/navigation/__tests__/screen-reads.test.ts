/**
 * SPK-UX-005 "visibility depends on permissions": what each staff role finds in the menu, from the
 * generated permission matrix (the API's own action registry), so a menu entry never leads to a
 * screen whose read the role does not hold.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ARRIVAL_TABS, COMMUNICATIONS_TABS, STAFF_TABS } from '../../features/operations/AreaTabs';
import { FINANCE_LINKS, REGISTRATION_LINKS } from '../../features/registration-finance/SectionNav';
import { OVERSIGHT_ROLES } from '../../api/permissions';
import { STAFF_AREAS } from '../areas';
import { DESTINATIONS } from '../destinations';
import { AREA_READS, SCREEN_READS, landingOf, mayOpen, menuAreas } from '../screen-reads';

const STAFF_ROLES = [
  'front_desk',
  'league_manager',
  'program_manager',
  'scheduler',
  'finance_operator',
  'facilities_operator',
  'general_manager',
  'system_administrator',
  'support_operator',
  'coach',
  'official',
] as const;
type Role = (typeof STAFF_ROLES)[number];

/** Action id to the staff roles that hold it, from the matrix the API generates. */
const HOLDERS: ReadonlyMap<string, ReadonlySet<string>> = new Map(
  readFileSync(
    resolve(__dirname, '../../../../../docs/package-a/permission-matrix.generated.md'),
    'utf8',
  )
    .split('\n')
    .map((line) => line.split('|').map((cell) => cell.trim()))
    .filter((cells) => /^`[a-z_]+\.[a-z_]+`$/.test(cells[1] ?? ''))
    .map((cells) => [
      (cells[1] as string).replaceAll('`', ''),
      new Set((cells[3] ?? '').replaceAll('`', '').split(/,\s*/).filter(Boolean)),
    ]),
);

const viewer = (role: Role) => ({
  isPermitted: (id: string) => HOLDERS.get(id)?.has(role) ?? false,
  readsQueue: (queue: string) => role === queue || OVERSIGHT_ROLES.includes(role),
  isAreaVisible: () => true,
  isCapabilityEnabled: () => true,
});

const menuOf = (role: Role) =>
  Object.fromEntries(menuAreas(viewer(role)).map(({ area, landing }) => [area.id, landing]));

describe('what each role finds in the menu (SPK-UX-005)', () => {
  it('names only actions the API declares', () => {
    expect(HOLDERS.size).toBeGreaterThan(300);
    for (const [path, reads] of SCREEN_READS) {
      expect(reads.length, path).toBeGreaterThan(0);
      for (const id of reads) expect(HOLDERS.has(id), `${path}: ${id}`).toBe(true);
    }
  });

  it('every area tab and every quick navigation destination has a read of its own', () => {
    const tabs = [...ARRIVAL_TABS, ...COMMUNICATIONS_TABS, ...STAFF_TABS].map((tab) => tab.path);
    const links = [...FINANCE_LINKS, ...REGISTRATION_LINKS].map((link) => link.to);
    const destinations = DESTINATIONS.filter((d) => d.area !== null).map((d) => d.path);
    const tiles = STAFF_AREAS.flatMap((area) => (area.links ?? []).map((link) => link.path));
    for (const path of [...tabs, ...links, ...destinations, ...tiles]) {
      expect(SCREEN_READS.has(path), path).toBe(true);
    }
  });

  it('DEC-075: supervised release is in the menu only while the organization checks who collects a child', () => {
    const desk = viewer('front_desk');
    expect(mayOpen(desk, '/arrival/release')).toBe(true);
    expect(mayOpen({ ...desk, isCapabilityEnabled: () => false }, '/arrival/release')).toBe(false);
    // Not known yet: not offered, so it never appears and then disappears.
    const loading = { ...desk, isCapabilityEnabled: () => undefined };
    expect(mayOpen(loading, '/arrival/release')).toBe(false);
  });

  it.each(STAFF_ROLES)('%s: every menu entry opens on a read the role holds', (role) => {
    const me = viewer(role);
    for (const { area, landing } of menuAreas(me)) {
      expect(mayOpen(me, landing), landing).toBe(true);
      const offered = AREA_READS[area.id].filter(([path]) => mayOpen(me, path) === true);
      for (const [path, reads] of offered) {
        expect(
          reads.some((id) => HOLDERS.get(id)?.has(role)),
          path,
        ).toBe(true);
      }
    }
  });

  it('the front desk: its own areas, Reports on the operating reports, and nothing it is refused', () => {
    const menu = menuOf('front_desk');
    expect(menu).toMatchObject({
      today: '/today',
      people: '/people',
      registrations: '/registrations',
      arrival: '/arrival',
      reports: '/reports',
    });
    for (const path of ['/schedule/drafts', '/staff/fees', '/people/access-reviews', '/finance']) {
      expect(mayOpen(viewer('front_desk'), path), path).toBe(false);
    }
  });

  it('the league review tasks are the league managers’ queue (SPK-UX-006), as the API scopes it', () => {
    const readers = STAFF_ROLES.filter((role) => mayOpen(viewer(role), '/leagues/results-review'));
    expect(readers).toEqual([
      'league_manager',
      'general_manager',
      'system_administrator',
      'support_operator',
    ]);
    // The rule is the API's: the roles its support policy lets oversee every queue.
    const policy = readFileSync(
      resolve(__dirname, '../../../../api/src/modules/support/support.policy.ts'),
      'utf8',
    );
    const oversight = /oversightRoles: \[([^\]]+)\]/.exec(policy)?.[1] ?? '';
    expect(OVERSIGHT_ROLES).toEqual([...oversight.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]));
  });

  it('a general manager finds every area; Reports opens on the week', () => {
    const menu = menuOf('general_manager');
    expect(Object.keys(menu).sort()).toEqual(STAFF_AREAS.map((a) => a.id).sort());
    expect(menu['reports']).toBe('/reports/week');
    expect(menu['staff']).toBe('/staff/week');
  });

  it('a coach and an official have no Facilities, Today, People or Administration', () => {
    for (const role of ['coach', 'official'] as const) {
      const menu = menuOf(role);
      for (const area of ['facilities', 'today', 'people', 'admin', 'finance', 'staff']) {
        expect(menu[area], `${role} ${area}`).toBeUndefined();
      }
    }
  });

  it('an area the API does not list stays out, and nothing is decided before permissions load', () => {
    const hidden = {
      isPermitted: () => true,
      isAreaVisible: () => false,
      readsQueue: () => true,
      isCapabilityEnabled: () => true,
    };
    expect(landingOf(hidden, 'finance')).toBeNull();
    const loading = {
      isPermitted: () => undefined,
      isAreaVisible: () => undefined,
      readsQueue: () => undefined,
      isCapabilityEnabled: () => undefined,
    };
    expect(mayOpen(loading, '/leagues/results-review')).toBeUndefined();
    expect(mayOpen(loading, '/finance')).toBeUndefined();
    expect(menuAreas(loading)).toEqual([]);
  });
});
