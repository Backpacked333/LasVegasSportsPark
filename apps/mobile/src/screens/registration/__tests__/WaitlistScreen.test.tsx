/**
 * SCR-C-16 Waitlist status and offer (SPK-REG-008, SPK-AT-006, POL-006): entry status, position
 * and offer history; an open offer with its server expiry and informational countdown; accept
 * consumes the offer once (expected revision, one key) and hands off to the held basket; decline,
 * leave, forms, the API's list of the customer's waitlists (`GET /me/waitlist-entries`), times
 * in the facility's zone, and the SPK-UX-008 states.
 */
import {
  apiErrorBody,
  fakeResponse,
  type FakeHandler,
  type FakeRequest,
} from '@sportspark/api-client/testing';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import { formatInstant } from '../../../features/registration/format';
import {
  IDS,
  basket,
  familyRoutes,
  inMinutes,
  myWaitlistEntry,
  offer,
  offering,
  page,
  personName,
  waitlistEntry,
} from '../../../features/registration/testing/fixtures';
import { createRegistrationTestApp } from '../../../features/registration/testing/registration-test-app';
import { mePermissions } from '../../../testing/test-app';
import { WaitlistScreen } from '../WaitlistScreen';
import { WaitlistsScreen } from '../WaitlistsScreen';
import { openSupportDetails, illustrationsOnScreen } from '../../../testing/ui-surfaces';

const mockRouter = {
  push: jest.fn(),
  replace: jest.fn(),
  back: jest.fn(),
  navigate: jest.fn(),
  canGoBack: () => true,
};
jest.mock('expo-router', () => ({
  ...jest.requireActual('expo-router'),
  useRouter: () => mockRouter,
}));

const OFFERED = waitlistEntry({
  status: 'offered',
  position: null,
  offers: [
    offer({
      id: '0192f1a0-0000-7000-8000-0000000000f1',
      status: 'expired',
      offeredAt: '2026-10-20T12:00:00.000Z',
      expiresAt: '2026-10-21T12:00:00.000Z',
    }),
    offer(),
  ],
});

function routes(overrides: Record<string, FakeHandler> = {}): Record<string, FakeHandler> {
  return {
    ...familyRoutes(),
    'GET /waitlist-entries/{id}': { status: 200, body: waitlistEntry() },
    'GET /offerings/{id}': { status: 200, body: offering() },
    ...overrides,
  };
}

function renderEntry(options: Parameters<typeof createRegistrationTestApp>[0] = {}) {
  const app = createRegistrationTestApp(options);
  render(<WaitlistScreen entryId={IDS.entry} />, { wrapper: app.wrapper });
  return app;
}

describe('SCR-C-16 WaitlistScreen', () => {
  beforeEach(() => mockRouter.push.mockClear());

  it('SPK-REG-008: shows the participant, offering, position, and leaving sends the entry revision', async () => {
    const app = renderEntry({
      routes: routes({
        'POST /waitlist-entries/{id}/withdraw': {
          status: 200,
          body: waitlistEntry({ status: 'withdrawn', position: null }),
        },
      }),
    });
    expect(
      await screen.findByLabelText('Waitlisted for Autumn Youth Program. Position 3.'),
    ).toBeOnTheScreen();
    // The participant's name comes from its own read, which may land after the entry's.
    expect(await screen.findByRole('header', { name: 'Waitlist for Ada' })).toBeOnTheScreen();
    const leave = screen.getByRole('button', { name: 'Leave the waitlist' });
    await act(async () => {
      fireEvent.press(leave);
    });
    expect(
      app.fake.requests.find((r) => r.route === '/waitlist-entries/{id}/withdraw')?.body,
    ).toEqual({ expectedRevision: 2 });
  });

  it('SPK-REG-008 (handoff 2e): an open offer shows the time left in big units and the exact deadline on the facility clock; taking it consumes it once and opens Review & pay with the place held', async () => {
    const held = basket({ status: 'held', holdExpiresAt: inMinutes(120) });
    const app = renderEntry({
      routes: routes({
        'GET /waitlist-entries/{id}': { status: 200, body: OFFERED },
        'POST /waitlist-offers/{id}/accept': (req: FakeRequest) =>
          fakeResponse(200, {
            offer: offer({ id: req.params.id, status: 'accepted' }),
            entry: waitlistEntry({ status: 'accepted' }),
            basket: held,
            sessionBooking: null,
          }),
      }),
    });
    expect(await screen.findByText('A place opened for Ada')).toBeOnTheScreen();
    // SPK-SCHED-008: 14:00 UTC is 7:00 AM in the facility's zone (Los Angeles).
    expect(screen.getByTestId('offer-clock')).toHaveProp(
      'accessibilityLabel',
      'The offer ends in 2 hours 0 minutes left. Until today 7:00 AM. After that it goes to the next family.',
    );
    const take = screen.getByRole('button', { name: 'Take the place · $120' });
    await act(async () => {
      fireEvent.press(take);
    });
    const sent = app.fake.requests.find((r) => r.route === '/waitlist-offers/{id}/accept');
    expect(sent?.params.id).toBe(IDS.offer);
    expect(sent?.body).toEqual({ expectedRevision: 4 });
    expect(sent?.headers['idempotency-key']).toMatch(/^key-/);
    expect(mockRouter.push).toHaveBeenCalledWith(`/registration/review/${IDS.basket}?offer=1`);
  });

  it('handoff 2e row 1: under an hour the seconds show; at the deadline the screen says the offer ended, with "Stay on the waitlist"', async () => {
    let now = new Date(Date.parse(offer().expiresAt) - 30 * 60_000 - 5_000);
    renderEntry({
      now: () => now,
      routes: routes({ 'GET /waitlist-entries/{id}': { status: 200, body: OFFERED } }),
    });
    expect(await screen.findByText('sec')).toBeOnTheScreen();
    expect(screen.getByText('30')).toBeOnTheScreen();
    now = new Date(Date.parse(offer().expiresAt) + 1_000);
    expect(
      await screen.findByLabelText(
        /^This offer ended at \d{1,2}:\d{2} [AP]M$/,
        {},
        { timeout: 10_000 },
      ),
    ).toBeOnTheScreen();
    fireEvent.press(screen.getByRole('button', { name: 'Stay on the waitlist' }));
    expect(mockRouter.back).toHaveBeenCalled();
  });

  it("lists the offer history with each offer's outcome", async () => {
    renderEntry({
      routes: routes({
        'GET /waitlist-entries/{id}': {
          status: 200,
          body: waitlistEntry({ offers: [OFFERED.offers[0] as ReturnType<typeof offer>] }),
        },
      }),
    });
    expect(await screen.findByRole('header', { name: 'Offer history' })).toBeOnTheScreen();
    expect(screen.getAllByLabelText('Offer expired').length).toBeGreaterThan(0);
  });

  it('stale: an offer that already lapsed is explained with the API code', async () => {
    renderEntry({
      routes: routes({
        'GET /waitlist-entries/{id}': { status: 200, body: OFFERED },
        'POST /waitlist-offers/{id}/accept': () =>
          fakeResponse(
            409,
            apiErrorBody('CAPACITY_UNAVAILABLE', {
              message: 'This offer has expired; its place was released.',
              nextAction: 'join_waitlist_or_choose_alternative',
            }),
          ),
      }),
    });
    const take = await screen.findByRole('button', { name: 'Take the place · $120' });
    await act(async () => {
      fireEvent.press(take);
    });
    expect(
      await screen.findByText('This offer has expired; its place was released.'),
    ).toBeOnTheScreen();
    await openSupportDetails(screen);
    expect(screen.getByText(/Error code: CAPACITY_UNAVAILABLE/)).toBeOnTheScreen();
  });

  it("MISSING_ACKNOWLEDGMENT opens the offer's required forms in a sheet on the offer", async () => {
    renderEntry({
      routes: routes({
        'GET /waitlist-entries/{id}': { status: 200, body: OFFERED },
        'GET /acknowledgments': { status: 200, body: [] },
        'POST /waitlist-offers/{id}/accept': () =>
          fakeResponse(
            422,
            apiErrorBody('MISSING_ACKNOWLEDGMENT', { nextAction: 'complete_acknowledgment' }),
          ),
      }),
    });
    const take = await screen.findByRole('button', { name: 'Take the place · $120' });
    await act(async () => {
      fireEvent.press(take);
    });
    expect(await screen.findByRole('header', { name: 'Forms to sign' })).toBeOnTheScreen();
    expect(mockRouter.push).not.toHaveBeenCalled();
  });

  it('SPK-REG-011: an offer refused only for a waiver opens what to sign; one refused for another reason too shows the reasons', async () => {
    const reason = (code: string, message: string) => ({
      code,
      severity: 'blocking',
      message,
      source: null,
      requiredAction: 'none',
    });
    const waiver = reason('waiver_missing', '"Youth waiver" has not been accepted.');
    let reasons = [waiver, reason('above_maximum_age', 'The participant is too old.')];
    renderEntry({
      routes: routes({
        'GET /waitlist-entries/{id}': { status: 200, body: OFFERED },
        'GET /acknowledgments': { status: 200, body: [] },
        'POST /waitlist-offers/{id}/accept': () =>
          fakeResponse(422, apiErrorBody('ELIGIBILITY_FAILED', { details: { reasons } })),
      }),
    });
    const take = await screen.findByRole('button', { name: 'Take the place · $120' });
    await act(async () => {
      fireEvent.press(take);
    });
    expect(screen.queryByRole('header', { name: 'Forms to sign' })).toBeNull();
    reasons = [waiver];
    await act(async () => {
      fireEvent.press(take);
    });
    expect(await screen.findByRole('header', { name: 'Forms to sign' })).toBeOnTheScreen();
    expect(mockRouter.push).not.toHaveBeenCalled();
  });

  it('handoff 2e row 3: passing asks first ("Pass on this place?…") and declines with the offer revision', async () => {
    const app = renderEntry({
      routes: routes({
        'GET /waitlist-entries/{id}': { status: 200, body: OFFERED },
        'POST /waitlist-offers/{id}/decline': { status: 200, body: offer({ status: 'declined' }) },
      }),
    });
    fireEvent.press(await screen.findByRole('button', { name: 'Pass to the next family' }));
    expect(await screen.findByRole('header', { name: 'Pass on this place?' })).toBeOnTheScreen();
    // The child's name may still be on its way under load: wait for it rather than race it.
    expect(
      await screen.findByText(
        'It goes to the next family. Ada stays on the waitlist for later places.',
      ),
    ).toBeOnTheScreen();
    expect(app.fake.requests.some((r) => r.route === '/waitlist-offers/{id}/decline')).toBe(false);
    await act(async () => {
      fireEvent.press(screen.getByRole('button', { name: 'Pass' }));
    });
    expect(
      app.fake.requests.find((r) => r.route === '/waitlist-offers/{id}/decline')?.body,
    ).toEqual({ expectedRevision: 4 });
  });

  it('CAPABILITIES-03 / DEC-082: an offer of a pickup seat cannot be accepted while pickup sessions are turned off; declining stays available', async () => {
    const pickupOffered = waitlistEntry({ ...OFFERED, intent: 'pickup' });
    const app = renderEntry({
      routes: routes({
        'GET /waitlist-entries/{id}': { status: 200, body: pickupOffered },
        'GET /me/permissions': mePermissions(),
        'POST /waitlist-offers/{id}/decline': { status: 200, body: offer({ status: 'declined' }) },
      }),
    });
    expect(await screen.findByLabelText('Pickup sessions turned off')).toBeOnTheScreen();
    expect(screen.getByRole('button', { name: 'Accept the place' })).toBeDisabled();
    const decline = screen.getByRole('button', { name: 'Decline the offer' });
    expect(decline).not.toBeDisabled();
    await act(async () => {
      fireEvent.press(decline);
    });
    expect(app.fake.requests.some((r) => r.route === '/waitlist-offers/{id}/accept')).toBe(false);
    expect(
      app.fake.requests.find((r) => r.route === '/waitlist-offers/{id}/decline')?.body,
    ).toEqual({ expectedRevision: 4 });
  });

  it('offline: the offer stays with its clock; taking and passing are disabled with the reason', async () => {
    const app = renderEntry({
      routes: routes({ 'GET /waitlist-entries/{id}': { status: 200, body: OFFERED } }),
    });
    expect(await screen.findByRole('button', { name: 'Take the place · $120' })).toBeOnTheScreen();
    act(() => app.sources.setReachable(false));
    expect(screen.getByRole('button', { name: 'Take the place · $120' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Pass to the next family' })).toBeDisabled();
    expect(screen.getByText('Taking or passing needs a connection.')).toBeOnTheScreen();
    expect(screen.getByTestId('offer-clock')).toBeOnTheScreen();
  });

  it('§4.10: an entry the account may not see reads not available', async () => {
    renderEntry({ routes: { ...familyRoutes() } });
    expect(await screen.findByLabelText('Not available')).toBeOnTheScreen();
  });
});

describe('SCR-C-16 WaitlistsScreen', () => {
  it('empty: says waitlists appear here and points to Discover', async () => {
    const app = createRegistrationTestApp({ routes: routes() });
    render(<WaitlistsScreen />, { wrapper: app.wrapper });
    expect(await screen.findByRole('header', { name: 'No waitlists' })).toBeOnTheScreen();
    // ADR-008: an illustrated empty state.
    expect(illustrationsOnScreen(screen)).toEqual(['empty-search']);
    fireEvent.press(screen.getByRole('button', { name: 'Explore activities' }));
    expect(mockRouter.push).toHaveBeenCalledWith('/discover');
  });

  it('SPK-REG-008, SPK-UX-001: lists every entry the API has, wherever it was joined: offers first, then waiting, then history', async () => {
    const offeredEntry = myWaitlistEntry({
      id: IDS.offer,
      participantPersonId: IDS.childB,
      status: 'offered',
      position: null,
      offers: [offer()],
      openOffer: { id: IDS.offer, status: 'offered', expiresAt: inMinutes(120) },
    });
    const closed = myWaitlistEntry({
      id: IDS.pool,
      status: 'withdrawn',
      position: null,
      offeringName: null,
    });
    const app = createRegistrationTestApp({
      routes: routes({
        'GET /me/waitlist-entries': page([myWaitlistEntry(), offeredEntry, closed]),
      }),
    });
    render(<WaitlistsScreen />, { wrapper: app.wrapper });
    const offered = await screen.findByTestId('waitlists-offered');
    // SPK-SCHED-008: the deadline in the facility zone of the entry's offering (read for it).
    expect(
      await within(offered).findByRole('button', {
        name: 'Ben: Autumn Youth Program, Place offered. Accept by Sat, Oct 24, 7:00 AM PDT.',
      }),
    ).toBeOnTheScreen();
    expect(
      app.fake.requests.filter((r) => r.route === '/offerings/{id}').map((r) => r.params.id),
    ).toEqual([IDS.offering]);
    const waiting = screen.getByTestId('waitlists-waiting');
    const row = within(waiting).getByRole('button', {
      name: 'Ada: Autumn Youth Program, Waitlisted for Autumn Youth Program. Position 3.',
    });
    expect(
      within(screen.getByTestId('waitlists-history')).getByRole('button', {
        name: 'Ada: An activity no longer listed, You left this waitlist',
      }),
    ).toBeOnTheScreen();
    fireEvent.press(row);
    expect(mockRouter.push).toHaveBeenCalledWith(`/registration/waitlist/${IDS.entry}`);
    expect(app.fake.requests.find((r) => r.route === '/me/waitlist-entries')?.query).toEqual({
      limit: '20',
    });
  });

  it('SPK-SCHED-008: an offer whose offering cannot be read shows its deadline in the device zone, named', async () => {
    const offeredEntry = myWaitlistEntry({
      status: 'offered',
      position: null,
      offers: [offer()],
      openOffer: { id: IDS.offer, status: 'offered', expiresAt: inMinutes(120) },
    });
    const app = createRegistrationTestApp({
      routes: routes({
        'GET /me/waitlist-entries': page([offeredEntry]),
        'GET /offerings/{id}': () =>
          fakeResponse(404, apiErrorBody('NOT_FOUND', { nextAction: 'verify_reference' })),
      }),
    });
    render(<WaitlistsScreen />, { wrapper: app.wrapper });
    const offered = await screen.findByTestId('waitlists-offered');
    await waitFor(() =>
      expect(app.fake.requests.some((r) => r.route === '/offerings/{id}')).toBe(true),
    );
    // No zone given: the device zone, which formatInstant names (timeZoneName 'short').
    const expected = `Place offered. Accept by ${formatInstant(inMinutes(120))}.`;
    expect(
      await within(offered).findByRole('button', {
        name: `Ada: Autumn Youth Program, ${expected}`,
      }),
    ).toBeOnTheScreen();
  });

  it('§4.14: participant names come from GET /person-names; a person it omits reads "Name not available"', async () => {
    const app = createRegistrationTestApp({
      routes: routes({
        'GET /me/waitlist-entries': page([
          myWaitlistEntry(),
          myWaitlistEntry({ id: IDS.pool, participantPersonId: IDS.childB }),
        ]),
        'GET /person-names': { status: 200, body: { items: [personName(IDS.childA, 'Ada')] } },
      }),
    });
    render(<WaitlistsScreen />, { wrapper: app.wrapper });
    expect(
      await screen.findByRole('button', {
        name: 'Ada: Autumn Youth Program, Waitlisted for Autumn Youth Program. Position 3.',
      }),
    ).toBeOnTheScreen();
    expect(
      await screen.findByRole('button', {
        name: 'Name not available: Autumn Youth Program, Waitlisted for Autumn Youth Program. Position 3.',
      }),
    ).toBeOnTheScreen();
    expect(app.fake.requests.some((r) => r.path.startsWith('/people/'))).toBe(false);
  });

  it('loads older entries with the cursor ("Load more waitlist entries")', async () => {
    const older = myWaitlistEntry({ id: IDS.pool, participantPersonId: IDS.childB });
    const app = createRegistrationTestApp({
      routes: routes({
        'GET /me/waitlist-entries': (req: FakeRequest) =>
          req.query.cursor
            ? fakeResponse(200, { items: [older], nextCursor: null })
            : fakeResponse(200, { items: [myWaitlistEntry()], nextCursor: 'c-2' }),
      }),
    });
    render(<WaitlistsScreen />, { wrapper: app.wrapper });
    fireEvent.press(await screen.findByRole('button', { name: 'Load more waitlist entries' }));
    expect(
      await screen.findByRole('button', { name: /^Ben: Autumn Youth Program/ }),
    ).toBeOnTheScreen();
    expect(
      app.fake.requests.filter((r) => r.route === '/me/waitlist-entries').at(-1)?.query,
    ).toEqual({ limit: '20', cursor: 'c-2' });
  });

  it('SPK-UX-008: a list that cannot be read shows the code and a retry; NOT_FOUND reads not available', async () => {
    const failing = createRegistrationTestApp({
      routes: routes({
        'GET /me/waitlist-entries': () =>
          fakeResponse(503, apiErrorBody('INTEGRATION_UNAVAILABLE', { nextAction: 'retry_later' })),
      }),
    });
    const first = render(<WaitlistsScreen />, { wrapper: failing.wrapper });
    await openSupportDetails(screen);
    expect(await screen.findByText(/Error code: INTEGRATION_UNAVAILABLE/)).toBeOnTheScreen();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeOnTheScreen();
    first.unmount();

    const hidden = createRegistrationTestApp({
      routes: routes({
        'GET /me/waitlist-entries': () =>
          fakeResponse(404, apiErrorBody('NOT_FOUND', { nextAction: 'verify_reference' })),
      }),
    });
    render(<WaitlistsScreen />, { wrapper: hidden.wrapper });
    expect(await screen.findByLabelText('Not available')).toBeOnTheScreen();
    expect(screen.queryByText(/NOT_FOUND/)).toBeNull();
  });
});
