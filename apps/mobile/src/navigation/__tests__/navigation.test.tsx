/**
 * SPK-UX-002: five primary destinations in order (labels Home, Explore, Calendar, Teams and You:
 * PA-11, **Proposed**), and the facility pass, the notification inbox and a cart in progress
 * reachable from Home and from every destination without a tab. Renders the real app/ routes with
 * the root layout swapped for the test providers.
 *
 * And the gate in front of it all (`AccountGate`; SCR-C-01, SPK-IAM-001, SPK-IAM-002, §4.13): an
 * account with no record of its own reaches account setup before any screen about a person asks
 * the API for anything, and can always sign out.
 */
import { fakeResponse, type FakeHandler } from '@sportspark/api-client/testing';
import { act, fireEvent, renderRouter, screen, waitFor } from 'expo-router/testing-library';
import { useEffect, type ReactNode } from 'react';
import { Linking } from 'react-native';
import { useApp } from '../../providers/AppProviders';
import { apiError, me, ok } from '../../screens/account/__tests__/fixtures';
import { MemoryPassStore, PassStoreContext } from '../../screens/pass/pass-store';
import { groupReference } from '../../screens/pass/PassScreen';
import { createTestApp, TEST_SESSION, type TestAppOptions } from '../../testing/test-app';
import { OPEN_SCREENS } from '../AccountGate';
import { DESTINATIONS } from '../destinations';
import { RootNavigator } from '../RootNavigator';

const EMPTY_INBOX = { status: 200, body: { items: [], nextCursor: null } };

function renderApp(
  initialUrl = '/',
  routes: Record<string, FakeHandler> = {},
  beside: ReactNode = null,
) {
  const app = createTestApp({
    routes: { 'GET /me': ok(me({})), 'GET /me/inbox': EMPTY_INBOX, ...routes },
  });
  const TestRootLayout = () => (
    <app.wrapper>
      <RootNavigator />
      {beside}
    </app.wrapper>
  );
  const router = renderRouter(
    { appDir: 'app', overrides: { _layout: TestRootLayout } },
    { initialUrl },
  );
  return { app, router };
}

describe('an account with no record of its own (SCR-C-01, SPK-IAM-001, SPK-IAM-002, §4.13)', () => {
  const UNLINKED = { 'GET /me': ok(me({ person: null })) };
  /** What the API answers an account with no person on every read about a person. */
  const noPerson = () => apiError(401, 'AUTHENTICATION_REQUIRED', { nextAction: 'authenticate' });

  it.each(['/', '/schedule', '/discover', '/teams', '/account'])(
    'opening %s lands on account setup, asks only who is signed in, and keeps the session',
    async (path) => {
      const { app, router } = renderApp(path, {
        ...UNLINKED,
        'GET /me/family-calendar': noPerson,
        'GET /me/baskets': noPerson,
        'GET /me/inbox': noPerson,
      });
      expect(await screen.findByRole('tab', { name: "I'm new here" })).toBeOnTheScreen();
      expect(router.getPathname()).toBe('/onboarding');
      expect(await app.sessionStore.load()).toEqual(TEST_SESSION);
      expect(new Set(app.fake.requests.map((r) => r.route))).toEqual(new Set(['/me']));
    },
  );

  it.each([
    '/inbox',
    '/pass',
    '/support',
    '/payments',
    '/messages/team',
    '/preferences',
    '/people/new',
    '/registration/offering/0192f1a0-0000-7000-8000-0000000000e1',
    '/registration/waitlists',
  ])('%s says what comes first and asks the API for nothing else', async (path) => {
    const { app, router } = renderApp(path, UNLINKED);
    expect(await screen.findByLabelText('Finish setting up first')).toBeOnTheScreen();
    expect(new Set(app.fake.requests.map((r) => r.route))).toEqual(new Set(['/me']));
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeOnTheScreen();
    fireEvent.press(screen.getByRole('button', { name: 'Go to account setup' }));
    expect(router.getPathname()).toBe('/onboarding');
  });

  it('can sign out before linking a record', async () => {
    const { app, router } = renderApp('/', UNLINKED);
    fireEvent.press(await screen.findByRole('button', { name: 'Sign out' }));
    expect(await screen.findByRole('button', { name: 'Sign in' })).toBeOnTheScreen();
    expect(router.getPathname()).toBe('/onboarding');
    expect(await app.sessionStore.load()).toBeNull();
    expect(app.fake.requests.filter((r) => r.method === 'POST')).toHaveLength(0);
  });

  it('SPK-UX-008: signing out at the gate says it is under way while the API is still being told', async () => {
    let told = () => undefined as void;
    function Leaving() {
      const { beforeSignOut } = useApp();
      useEffect(
        () => beforeSignOut(() => new Promise<void>((resolve) => (told = resolve))),
        [beforeSignOut],
      );
      return null;
    }
    const { app } = renderApp('/inbox', UNLINKED, <Leaving />);
    fireEvent.press(await screen.findByRole('button', { name: 'Sign out' }));
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeBusy();
    expect(await app.sessionStore.load()).not.toBeNull();
    await act(async () => told());
    await waitFor(async () => expect(await app.sessionStore.load()).toBeNull());
  });

  it('while the account cannot be read, nothing behind the gate is asked for and signing out works', async () => {
    const { app } = renderApp('/', {
      'GET /me': () => apiError(503, 'INTEGRATION_UNAVAILABLE', { nextAction: 'retry_later' }),
    });
    expect(await screen.findByRole('button', { name: 'Try again' })).toBeOnTheScreen();
    expect(screen.queryByTestId('tab-index')).toBeNull();
    expect(new Set(app.fake.requests.map((r) => r.route))).toEqual(new Set(['/me']));
    fireEvent.press(screen.getByRole('button', { name: 'Sign out' }));
    // Signed out, the app is open again: each screen asks for the sign-in itself.
    expect(await screen.findByTestId('tab-index')).toBeOnTheScreen();
    expect(await app.sessionStore.load()).toBeNull();
  });

  it('is closed by default: only sign-in, setup, links, public pages and screens that check the account themselves are open', () => {
    expect([...OPEN_SCREENS].sort()).toEqual([
      '+not-found',
      'dev-gallery',
      'family',
      'forms',
      'invitations/[id]',
      'invitations/index',
      'link',
      'onboarding',
      'privacy',
      'public/schedule',
      'public/standings',
      'recovery',
      'sign-in',
    ]);
  });
});

describe('an account known to have a record, when the account cannot be read (SCR-C-05, §4.13, §4.15)', () => {
  const ACCOUNT = TEST_SESSION.accountId as string;
  const REFERENCE = 'spk_AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHH';

  async function start(initialUrl: string, options: TestAppOptions) {
    const app = createTestApp(options);
    const passes = new MemoryPassStore();
    await passes.save(ACCOUNT, {
      passId: '0192f1a0-0000-7000-8000-00000000aa01',
      reference: REFERENCE,
      issuedAt: '2026-10-22T17:00:00.000Z',
      revision: 1,
    });
    const TestRootLayout = () => (
      <PassStoreContext.Provider value={passes}>
        <app.wrapper>
          <RootNavigator />
        </app.wrapper>
      </PassStoreContext.Provider>
    );
    renderRouter({ appDir: 'app', overrides: { _layout: TestRootLayout } }, { initialUrl });
    return app;
  }

  it('§4.15: with no signal the facility pass kept on this phone opens at once', async () => {
    const app = await start('/pass', { reachable: false, knownRecord: ACCOUNT });
    expect(await screen.findByText(groupReference(REFERENCE))).toBeOnTheScreen();
    expect(app.fake.requests).toHaveLength(0);
  });

  it('§4.15: with no signal the pass opens even when nothing is remembered about the account', async () => {
    await start('/pass', { reachable: false });
    expect(await screen.findByText(groupReference(REFERENCE))).toBeOnTheScreen();
  });

  it('§4.15: with no signal Home opens with its own offline state', async () => {
    await start('/', { reachable: false, knownRecord: ACCOUNT });
    expect(await screen.findByTestId('tab-index')).toBeOnTheScreen();
  });

  it('while the service does not answer who is signed in, the pass and the tabs still open', async () => {
    const down = () => apiError(503, 'INTEGRATION_UNAVAILABLE', { nextAction: 'retry_later' });
    await start('/pass', {
      knownRecord: ACCOUNT,
      routes: { 'GET /me': down, 'GET /me/passes': down },
    });
    expect(await screen.findByText(groupReference(REFERENCE))).toBeOnTheScreen();
  });

  it('what is remembered belongs to one account: another account waits for its own answer', async () => {
    await start('/', { reachable: false, knownRecord: '0192f1a0-0000-7000-8000-0000000000ff' });
    expect(await screen.findByRole('button', { name: 'Sign out' })).toBeOnTheScreen();
    expect(screen.queryByTestId('tab-index')).toBeNull();
  });

  it('is remembered when the account is read with a record, and forgotten on sign-out (§4.14)', async () => {
    const { app } = renderApp('/account');
    await waitFor(() => expect(app.knownRecordStore.read()).toBe(ACCOUNT));
    fireEvent.press(await screen.findByRole('button', { name: 'Sign out' }));
    await waitFor(() => expect(app.knownRecordStore.read()).toBeNull());
  });

  it('SPK-IAM-002: an account that answers without a record is no longer remembered, and reaches account setup', async () => {
    const app = await start('/', {
      knownRecord: ACCOUNT,
      routes: { 'GET /me': ok(me({ person: null })), 'GET /me/inbox': EMPTY_INBOX },
    });
    expect(await screen.findByRole('tab', { name: "I'm new here" })).toBeOnTheScreen();
    expect(app.knownRecordStore.read()).toBeNull();
  });
});

/** §4.14, SPK-IAM-001: the operator's documents, agreed to once per version. */
describe('agreeing to the privacy notice and terms (§4.14)', () => {
  const document = (name: 'privacy' | 'terms', accepted: boolean) => ({
    document: name,
    url: `https://www.example.org/${name}`,
    accepted,
  });
  const agreements = (options: { version: string; agreed?: boolean; before?: string }) => ({
    version: options.version,
    documents: [
      document('privacy', options.agreed === true),
      document('terms', options.agreed === true),
    ],
    toAccept: options.agreed ? [] : ['privacy', 'terms'],
    accepted: options.before
      ? [
          {
            id: '0192f1a0-0000-7000-8000-00000000ab01',
            document: 'privacy',
            version: options.before,
            childPersonId: null,
            acceptedAt: '2026-10-01T10:00:00.000Z',
          },
        ]
      : [],
  });

  it('SPK-UX-003: a registration link opened before agreeing shows no route name as its title', async () => {
    renderApp('/registration/start/0192f1a0-0000-7000-8000-00000000ab02', {
      'GET /me/agreements': () => fakeResponse(200, agreements({ version: '2026-11-01' })),
    });
    expect(await screen.findByRole('header', { name: 'Before you start' })).toBeOnTheScreen();
    // The native header takes its title as a prop.
    const titles = screen.UNSAFE_root.findAll((node) => typeof node.props.title === 'string').map(
      (node) => node.props.title as string,
    );
    expect(titles.filter((title) => title.includes('registration/start'))).toEqual([]);
  });

  it('a new account reads both documents and agrees before anything about it opens; the version on screen is recorded', async () => {
    const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
    let agreed = false;
    const { app } = renderApp('/', {
      'GET /me/agreements': () => fakeResponse(200, agreements({ version: '2026-11-01', agreed })),
      'POST /me/agreements': () => {
        agreed = true;
        return fakeResponse(201, agreements({ version: '2026-11-01', agreed }));
      },
    });
    expect(await screen.findByRole('header', { name: 'Before you start' })).toBeOnTheScreen();
    expect(screen.queryByTestId('tab-index')).toBeNull();
    fireEvent.press(screen.getByRole('button', { name: /^Privacy notice/ }));
    fireEvent.press(screen.getByRole('button', { name: /^Terms/ }));
    expect(open.mock.calls).toEqual([
      ['https://www.example.org/privacy'],
      ['https://www.example.org/terms'],
    ]);
    fireEvent.press(screen.getByRole('button', { name: 'Agree and continue' }));
    expect(await screen.findByTestId('tab-index')).toBeOnTheScreen();
    expect(app.fake.requests.find((r) => r.method === 'POST')?.body).toEqual({
      accept: [
        { document: 'privacy', version: '2026-11-01' },
        { document: 'terms', version: '2026-11-01' },
      ],
      client: 'ios',
    });
    open.mockRestore();
  });

  it('a new version asks again and says so; signing out and deleting the account stay possible', async () => {
    const { router } = renderApp('/account', {
      'GET /me/agreements': ok(agreements({ version: '2027-02-01', before: '2026-11-01' })),
      'GET /me/privacy-requests': ok({
        requests: [],
        options: {
          answeredWithinDays: 30,
          paymentsKeptYears: 7,
          formsKeptUntilAge: 21,
          children: [],
        },
      }),
    });
    expect(await screen.findByRole('header', { name: 'Our documents changed' })).toBeOnTheScreen();
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeOnTheScreen();
    fireEvent.press(screen.getByRole('button', { name: 'Get my data or delete my account' }));
    expect(router.getPathname()).toBe('/privacy');
    expect(await screen.findByRole('button', { name: /^Delete my account/ })).toBeOnTheScreen();
  });

  it('another version came into force meanwhile: it is refused, and the new one is asked', async () => {
    let version = '2026-11-01';
    const { app } = renderApp('/', {
      'GET /me/agreements': () => fakeResponse(200, agreements({ version })),
      'POST /me/agreements': () => {
        version = '2026-11-02';
        return apiError(409, 'RESOURCE_CONFLICT', {
          details: { code: 'AGREEMENT_VERSION_CHANGED' },
        });
      },
    });
    const agree = await screen.findByRole('button', { name: 'Agree and continue' });
    fireEvent.press(agree);
    await waitFor(() =>
      expect(app.fake.requests.filter((r) => r.route === '/me/agreements')).toHaveLength(3),
    );
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Agree and continue' })).toBeEnabled(),
    );
    fireEvent.press(screen.getByRole('button', { name: 'Agree and continue' }));
    await waitFor(() =>
      expect(
        app.fake.requests
          .filter((r) => r.method === 'POST')
          .map((r) => (r.body as { accept: { version: string }[] }).accept[0]?.version),
      ).toEqual(['2026-11-01', '2026-11-02']),
    );
  });

  it('nothing is asked while no document is published, or when the answer cannot be read; the pass never waits', async () => {
    renderApp('/', {
      'GET /me/agreements': ok({ version: null, documents: [], toAccept: [], accepted: [] }),
    });
    expect(await screen.findByTestId('tab-index')).toBeOnTheScreen();
    screen.unmount();
    renderApp('/', { 'GET /me/agreements': () => apiError(503, 'INTEGRATION_UNAVAILABLE') });
    expect(await screen.findByTestId('tab-index')).toBeOnTheScreen();
    screen.unmount();
    renderApp('/pass', { 'GET /me/agreements': ok(agreements({ version: '2026-11-01' })) });
    expect(await screen.findByTestId('pass-content')).toBeOnTheScreen();
    expect(screen.queryByTestId('agreements')).toBeNull();
  });
});

describe('primary navigation (SPK-UX-002)', () => {
  it('PA-11 SPK-UX-002: has exactly five tabs, in order, with accessible labels: Home, Explore, Calendar, Teams, You', async () => {
    renderApp();
    expect(DESTINATIONS.map((d) => d.title)).toEqual([
      'Home',
      'Explore',
      'Calendar',
      'Teams',
      'You',
    ]);
    // Route names stay, so links, the demo tour and pathnames keep working.
    expect(DESTINATIONS.map((d) => d.name)).toEqual([
      'index',
      'discover',
      'schedule',
      'teams',
      'account',
    ]);
    expect(DESTINATIONS.map((d) => d.accessibilityLabel)).toEqual([
      'Home: next activity, required actions and urgent changes',
      'Explore: leagues, programs, camps and other activities',
      'Calendar: your and your family’s activities, week by week',
      'Teams: your teams, games and standings',
      'You: family, registrations, payments, forms and settings',
    ]);
    for (const d of DESTINATIONS) {
      const tab = await screen.findByTestId(`tab-${d.name}`);
      expect(tab).toHaveProp('accessibilityLabel', d.accessibilityLabel);
    }
    // Neither the pass nor the inbox is a tab.
    expect(screen.queryByTestId('tab-pass')).toBeNull();
    expect(screen.queryByTestId('tab-inbox')).toBeNull();
  });

  const quickAccessCases = DESTINATIONS.flatMap((d) => {
    const path = d.name === 'index' ? '/' : `/${d.name}`;
    return [
      [d.title, path, 'Facility pass', '/pass'],
      [d.title, path, 'Notification inbox', '/inbox'],
    ] as const;
  });

  it.each(quickAccessCases)(
    'from the %s header (%s), "%s" opens %s',
    async (_title, path, buttonName, target) => {
      const { router } = renderApp(path);
      expect(router.getPathname()).toBe(path);
      fireEvent.press(await screen.findByRole('button', { name: buttonName }));
      expect(router.getPathname()).toBe(target);
      // Let the destination settle (the inbox loads from the fake API).
      if (target === '/inbox')
        expect(await screen.findByText('No notifications')).toBeOnTheScreen();
    },
  );

  it.each([
    ['/discover', 'Explore'],
    ['/schedule', 'Calendar'],
    ['/teams', 'Teams'],
    ['/account', 'You'],
  ])('PA-11: the destination at %s draws its own large title "%s"', async (path, title) => {
    renderApp(path);
    expect(await screen.findByRole('header', { name: title })).toBeOnTheScreen();
  });

  it('ADR-008: changing tab plays the selection haptic; pressing the tab already shown does not', async () => {
    const { app, router } = renderApp('/');
    fireEvent.press(await screen.findByTestId('tab-index'));
    expect(app.haptics.events).toEqual([]);
    fireEvent.press(screen.getByTestId('tab-schedule'));
    expect(router.getPathname()).toBe('/schedule');
    expect(app.haptics.events).toEqual(['selection']);
  });

  it('PA-11 SCR-C-19: /family-calendar opens Calendar with "Everyone" selected, its person chips and the week\'s clash', async () => {
    // The family's week as the API serves it: two Saturday sessions of a child that overlap.
    const self = '0192f1a0-0000-7000-8000-00000000a001';
    const child = '0192f1a0-0000-7000-8000-00000000a002';
    const item = (id: string, title: string, start: string, end: string) => ({
      id,
      personId: child,
      kind: 'enrollment_session',
      enrollmentId: null,
      sessionBookingId: null,
      bookingKind: null,
      offeringId: null,
      sessionId: null,
      title,
      place: null,
      start,
      end,
      status: 'confirmed',
      facilityId: null,
      timezone: 'America/Los_Angeles',
    });
    const skills = item(
      'enrollment:skills',
      'Junior Skills',
      '2026-10-24T17:00:00.000Z',
      '2026-10-24T18:00:00.000Z',
    );
    const swim = item(
      'enrollment:swim',
      'Swim club',
      '2026-10-24T17:30:00.000Z',
      '2026-10-24T18:30:00.000Z',
    );
    const { router } = renderApp('/family-calendar', {
      'GET /me': {
        status: 200,
        body: {
          principal: {
            kind: 'customer',
            organizationId: '0192f1a0-0000-7000-8000-00000000f001',
            accountId: '0192f1a0-0000-7000-8000-0000000000aa',
            personId: self,
            staffRoles: [],
            facilityIds: [],
          },
          person: {
            id: self,
            kind: 'adult',
            givenName: 'Alex',
            familyName: 'Morgan',
            dateOfBirth: null,
            status: 'active',
            mergedIntoPersonId: null,
            revision: 1,
            createdAt: '2026-10-20T12:00:00.000Z',
            updatedAt: '2026-10-20T12:00:00.000Z',
          },
          staffMemberships: [],
          authorities: [{ subjectPersonId: child, permissions: ['view'] }],
        },
      },
      'GET /me/family-calendar': {
        status: 200,
        body: {
          from: '2026-10-24T00:00:00.000Z',
          to: '2026-11-21T00:00:00.000Z',
          participantPersonIds: [self, child],
          items: [skills, swim],
          overlaps: [
            {
              itemIds: [skills.id, swim.id],
              personIds: [child],
              start: '2026-10-24T17:30:00.000Z',
              end: '2026-10-24T18:00:00.000Z',
            },
          ],
        },
      },
      'GET /me/fixtures': { status: 200, body: [] },
      'GET /me/team-entries': { status: 200, body: [] },
    });
    // The rendered destination: Calendar, with "Everyone" selected and the clash called out (M 1h).
    expect(
      await screen.findByLabelText(
        /^✕ Clash: .* is busy until 11:00 AM, but .* starts at 10:30 AM\.$/,
      ),
    ).toBeOnTheScreen();
    expect(router.getPathname()).toBe('/schedule');
    expect(router.getSearchParams()).toEqual({ people: 'everyone' });
    expect(screen.getByRole('header', { name: 'Calendar' })).toBeOnTheScreen();
    expect(screen.getByLabelText('Show activities for')).toBeOnTheScreen();
    expect(screen.getByRole('radio', { name: 'Everyone' })).toBeChecked();
    expect(screen.getByRole('button', { name: 'Previous week' })).toBeOnTheScreen();
    expect(screen.queryByLabelText('Link not available')).toBeNull();
  });

  it("offers the pass beside Home's greeting (SPK-UX-002 Home: quick access to pass; handoff 1b)", async () => {
    const { router } = renderApp('/');
    const pass = await screen.findAllByRole('button', { name: 'Facility pass' });
    fireEvent.press(pass[0] as never);
    expect(router.getPathname()).toBe('/pass');
  });

  it('resolves an unknown link to "Link not available" instead of following it (SCR-C-39)', async () => {
    renderApp('/no-such-screen/somewhere-unknown');
    expect(await screen.findByLabelText('Link not available')).toBeOnTheScreen();
  });

  it('a known screen with a malformed id is "Link not available" too (SCR-C-39)', async () => {
    renderApp('/payments/somewhere-unknown');
    expect(await screen.findByLabelText('Link not available')).toBeOnTheScreen();
  });
});
