/**
 * Test harness for staff screens: real providers and routes with deterministic services (memory
 * session store, manual connectivity, fake fetch from @sportspark/api-client/testing, fixed clock).
 *
 *   const app = createTestApp({ routes: { 'GET /today': { status: 200, body: feed } } });
 *   render(app.at('/today'));
 *
 * Defaults: `GET /me` (a general manager in two facilities), `GET /me/permissions` (every area
 * visible, every capability off), `GET /facilities` (both facilities in the viewer's scope, Los
 * Angeles) and `GET /today` (no issues).
 */
import { MemorySessionStore, type Session } from '@sportspark/api-client';
import {
  createFakeFetch,
  fakePermissions,
  sequentialKeys,
  type FakeHandler,
  type FakePermissionsOptions,
} from '@sportspark/api-client/testing';
import { QueryClient, onlineManager } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router';
import { AppRoutes } from '../App';
import type { StaffConfig } from '../config/config';
import { createManualConnectivity } from '../connectivity/sources';
import { AppProviders, MUTATION_DEFAULTS } from '../providers/AppProviders';
import { memoryPreferences } from '../providers/preferences';
import type { StaffServices } from '../providers/services';
import { SCREEN_READS } from '../navigation/screen-reads';
import type { ManagedSignIn } from '../session/managed-sign-in';

export const TEST_NOW = new Date('2026-10-24T12:00:00.000Z');
export const TEST_SESSION: Session = {
  token: 'staff-token',
  expiresAt: null,
  accountId: '0192f1a0-0000-7000-8000-0000000000cc',
};

export const FACILITY_A = '0192f1a0-0000-7000-8000-00000000fa01';
export const FACILITY_B = '0192f1a0-0000-7000-8000-00000000fa02';

export function staffMe(facilityIds: string[] = [FACILITY_A, FACILITY_B], kind = 'staff') {
  return {
    status: 200,
    body: {
      principal: {
        kind,
        organizationId: '0192f1a0-0000-7000-8000-0000000000aa',
        accountId: TEST_SESSION.accountId,
        personId: '0192f1a0-0000-7000-8000-0000000000dd',
        staffRoles: kind === 'staff' ? ['general_manager'] : [],
        facilityIds,
      },
      person: null,
      staffMemberships: [],
      authorities: [],
    },
  };
}

export function todayFeed(items: unknown[] = [], facilities = [FACILITY_A, FACILITY_B]) {
  return {
    status: 200,
    body: {
      generatedAt: TEST_NOW.toISOString(),
      facilities: facilities.map((id, i) => ({
        facilityId: id,
        name: `North Park ${i + 1}`,
        timezone: 'America/Los_Angeles',
        localDate: '2026-10-24',
        window: { start: TEST_NOW.toISOString(), end: TEST_NOW.toISOString() },
        activities: { total: 0, published: 0, canceled: 0, visible: true },
      })),
      items,
      sources: [],
    },
  };
}

/**
 * `GET /v1/facilities` (K-04): the facility directory with names, Los Angeles zones and
 * `inStaffScope` true for every listed facility unless `outOfScope` names it.
 */
export function facilityDirectoryOf(
  facilities: string[] = [FACILITY_A, FACILITY_B],
  options: { outOfScope?: string[]; timezone?: string } = {},
) {
  return {
    status: 200,
    body: {
      items: facilities.map((id, i) => ({
        id,
        slug: `north-park-${i + 1}`,
        name: `North Park ${i + 1}`,
        timezone: options.timezone ?? 'America/Los_Angeles',
        status: 'active',
        address: null,
        inStaffScope: !(options.outOfScope ?? []).includes(id),
      })),
    },
  };
}

/** The reads that put every screen in the menu (`navigation/screen-reads.ts`), as a manager holds. */
export const MENU_READS: readonly string[] = [...new Set([...SCREEN_READS.values()].flat())];

/** The reads of the parts of Today that not every role on it holds. */
export const TODAY_READS: readonly string[] = [
  'entry.read_occupancy',
  'scheduling.read_event_detail',
];

/** Every read a part of a menu screen needs beside the one that opens the screen. */
const PART_READS: readonly string[] = [
  ...TODAY_READS,
  'enrollment.read_enrollment_summary',
  'enrollment.read_participant_activity',
  'enrollment.manage_waitlist',
  'finance.read_quote',
  'support.read_timeline',
  'workforce.trigger_replacement',
];

/**
 * `GET /v1/me/permissions` (K-05, K-12): by default every navigation area is visible with every
 * screen in it, and every capability switch is off, as the API starts (DEC-016). `actions` replaces
 * the default reads. Override per test, e.g.
 * `routes: { 'GET /me/permissions': mePermissions({ enabled: ['rentals'] }) }`.
 */
export function mePermissions(options: FakePermissionsOptions = {}) {
  return {
    status: 200,
    body: fakePermissions({ actions: [...MENU_READS, ...PART_READS], ...options }),
  };
}

export interface TestAppOptions {
  routes?: Record<string, FakeHandler>;
  session?: Session | null;
  online?: boolean;
  config?: Partial<StaffConfig>;
  now?: () => Date;
  /** Display preferences already stored in this browser (theme, sidebar, recent screens). */
  preferences?: Record<string, string>;
  /** A managed sign-in double; absent as in a build that names no identity provider. */
  managedSignIn?: ManagedSignIn;
}

export function createTestApp(options: TestAppOptions = {}) {
  const fake = createFakeFetch({
    'GET /me': staffMe(),
    'GET /me/permissions': mePermissions(),
    'GET /facilities': facilityDirectoryOf(),
    'GET /today': todayFeed(),
    'GET /me/inbox/unread-count': { status: 200, body: { unread: 0, capped: false, cap: 99 } },
    ...options.routes,
  });
  onlineManager.setOnline(options.online !== false);
  const connectivity = createManualConnectivity(options.online !== false);
  const sessionStore = new MemorySessionStore(
    options.session === undefined ? TEST_SESSION : options.session,
  );
  const services: StaffServices = {
    config: {
      apiBaseUrl: '/v1',
      appVersion: '0.1.0',
      staleDataThresholdMs: null,
      ...options.config,
    },
    sessionStore,
    connectivity: connectivity.source,
    fetch: fake.fetch,
    generateKey: sequentialKeys(),
    now: options.now ?? (() => TEST_NOW),
    preferences: memoryPreferences(options.preferences),
    ...(options.managedSignIn ? { managedSignIn: options.managedSignIn } : {}),
  };
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: Infinity },
      // The dashboard's command defaults (never paused offline and replayed, never retried).
      mutations: { ...MUTATION_DEFAULTS, gcTime: Infinity },
    },
  });
  function wrapper({ children }: { children: ReactNode }) {
    return (
      <AppProviders services={services} queryClient={queryClient}>
        {children}
      </AppProviders>
    );
  }
  /** The whole dashboard at a path. */
  function at(path: string) {
    return (
      <AppProviders services={services} queryClient={queryClient}>
        <MemoryRouter initialEntries={[path]}>
          <AppRoutes />
        </MemoryRouter>
      </AppProviders>
    );
  }
  return { services, fake, connectivity, sessionStore, queryClient, wrapper, at };
}
