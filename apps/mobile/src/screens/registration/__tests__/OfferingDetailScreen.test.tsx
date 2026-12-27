/**
 * SCR-C-08 Offering detail (SPK-CAT-001, SPK-REG-002, SPK-SCHED-008, POL-007): every offering
 * fact the public view carries, times in the facility's zone, the read-only eligibility of each
 * person the account may register (registration options, ENR-05), the registration entry point
 * only while registration is open, and the SPK-UX-008 states (not available, error with code,
 * offline with registration disabled, signed out). The activity page v2 (ADR-008, PA-11): key
 * facts as tags, the description with "Read more", the facts in folds, and the bar's one action.
 */
import { apiErrorBody, fakeResponse, type FakeRequest } from '@sportspark/api-client/testing';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import { renderRouter } from 'expo-router/testing-library';
import {
  IDS,
  basket,
  familyRoutes,
  ineligible,
  offering,
  optionsHandler,
  page,
  policyVersion,
  registrationOptions,
} from '../../../features/registration/testing/fixtures';
import { createRegistrationTestApp } from '../../../features/registration/testing/registration-test-app';
import {
  OfferingDetailRoute,
  OfferingDetailScreen,
  coachLine,
  detailActionFor,
  sessionPattern,
} from '../OfferingDetailScreen';
import { openSupportDetails } from '../../../testing/ui-surfaces';
import { mePermissions } from '../../../testing/test-app';

const mockRouter = { push: jest.fn(), replace: jest.fn(), back: jest.fn(), navigate: jest.fn() };
jest.mock('expo-router', () => ({
  ...jest.requireActual('expo-router'),
  useRouter: () => mockRouter,
}));

const SESSION = {
  id: '0192f1a0-0000-7000-8000-0000000000e1',
  offeringId: IDS.offering,
  sequence: 1,
  title: 'Week 1',
  scheduledStart: '2026-11-02T23:00:00.000Z',
  scheduledEnd: '2026-11-03T00:00:00.000Z',
  schedulingEventId: null,
  capacityOverride: null,
  status: 'scheduled',
  canceledAt: null,
  cancelReason: null,
  revision: 1,
  createdAt: '2026-10-01T00:00:00.000Z',
};

/** Opens the folds of the activity page named, as a person taps their headings. */
async function openFolds(...names: string[]) {
  for (const name of names) fireEvent.press(await screen.findByRole('button', { name }));
}

function routes(overrides = {}) {
  return {
    ...familyRoutes(),
    'GET /offerings/{id}/registration-options': optionsHandler(),
    'GET /offerings/{id}': { status: 200, body: offering() },
    'GET /offerings/{id}/sessions': { status: 200, body: [SESSION] },
    'GET /policy-versions/{id}': (req: FakeRequest) =>
      fakeResponse(
        200,
        req.params.id === IDS.formPolicy
          ? policyVersion(IDS.formPolicy, 'Medical consent')
          : policyVersion(IDS.cancellationPolicy, 'Program cancellation', 'cancellation'),
      ),
    ...overrides,
  };
}

describe('SCR-C-08 OfferingDetailScreen', () => {
  beforeEach(() => mockRouter.push.mockClear());

  it('SPK-CAT-001: shows the offering facts, price basis, forms and cancellation policy', async () => {
    const app = createRegistrationTestApp({ routes: routes() });
    render(<OfferingDetailScreen offeringId={IDS.offering} />, { wrapper: app.wrapper });

    expect(await screen.findByRole('header', { name: 'Autumn Youth Program' })).toBeOnTheScreen();
    expect(screen.getByLabelText('Registration open')).toBeOnTheScreen();
    await openFolds(
      'Schedule',
      'Options and add-ons',
      "What you'll need",
      'Cancellation and eligibility',
      'Location',
    );
    expect(screen.getByLabelText('Format: 7v7')).toBeOnTheScreen();
    expect(screen.getByLabelText('Location: Field 2')).toBeOnTheScreen();
    expect(screen.getByLabelText('Dates: Nov 2, 2026 to Dec 14, 2026')).toBeOnTheScreen();
    expect(screen.getByLabelText('Age: Ages 8 to 10')).toBeOnTheScreen();
    expect(screen.getByLabelText('Base price: $120.00')).toBeOnTheScreen();
    expect(screen.getByLabelText('Facility fee: $5.00, added to the price')).toBeOnTheScreen();
    expect(await screen.findByText('• Medical consent')).toBeOnTheScreen();
    expect(screen.getByText('Program cancellation')).toBeOnTheScreen();
    expect(await screen.findByLabelText(/^Week 1: /)).toBeOnTheScreen();
  });

  it('SPK-REG-011 (family walkthrough issue 24): "What you\'ll need" names the waiver the activity asks for, never "No forms are required"', async () => {
    const app = createRegistrationTestApp({
      routes: routes({
        'GET /offerings/{id}': {
          status: 200,
          body: offering({ requiredFormPolicyVersionIds: [] }),
        },
        'GET /me/permissions': mePermissions({ enabled: ['liability_waivers'] }),
        'GET /offerings/{id}/required-waivers': {
          status: 200,
          body: {
            offeringId: IDS.offering,
            waivers: [
              {
                policyKey: 'liability',
                currentVersion: {
                  policyVersionId: IDS.offering,
                  version: 1,
                  title: 'Liability waiver (sample wording)',
                  effectiveFrom: '2026-01-01T00:00:00.000Z',
                },
                enforcement: 'warn',
              },
            ],
          },
        },
      }),
    });
    render(<OfferingDetailScreen offeringId={IDS.offering} />, { wrapper: app.wrapper });
    expect(await screen.findByRole('header', { name: 'Autumn Youth Program' })).toBeOnTheScreen();
    await openFolds("What you'll need");
    expect(await screen.findByText('• Liability waiver (sample wording)')).toBeOnTheScreen();
    expect(screen.queryByText('No forms are required.')).toBeNull();
  });

  it('SPK-REG-011: signed out, "What you\'ll need" never says that nothing is needed: a waiver is read only after sign-in', async () => {
    const app = createRegistrationTestApp({
      session: null,
      routes: routes({
        'GET /offerings/{id}': {
          status: 200,
          body: offering({ requiredFormPolicyVersionIds: [] }),
        },
      }),
    });
    render(<OfferingDetailScreen offeringId={IDS.offering} />, { wrapper: app.wrapper });
    await openFolds("What you'll need");
    expect(
      await screen.findByText(
        'If there is a form or waiver to sign, you see it here once you sign in.',
      ),
    ).toBeOnTheScreen();
    expect(screen.queryByText('No forms are required.')).toBeNull();
  });

  it('SPK-PAY-013: a price for each class is shown with the classes still to come and their product', async () => {
    const base = offering();
    const app = createRegistrationTestApp({
      routes: routes({
        'GET /offerings/{id}': {
          status: 200,
          body: offering({
            price: {
              ...(base.price as NonNullable<typeof base.price>),
              basePriceMinor: 2400,
              chargeLines: [],
              pricingBasis: 'per_session',
              remainingSessionCount: 7,
              remainingSessionsPriceMinor: 16800,
              notQuotable: null,
            },
          }),
        },
      }),
    });
    render(<OfferingDetailScreen offeringId={IDS.offering} />, { wrapper: app.wrapper });
    await openFolds('Options and add-ons');
    expect(await screen.findByLabelText('Price per class: $24.00')).toBeOnTheScreen();
    expect(screen.getByText('$24.00 per class × 7 classes = $168.00')).toBeOnTheScreen();
    expect(
      screen.getByText(
        'You pay for the classes still to come. They are counted again when you ask for a price.',
      ),
    ).toBeOnTheScreen();
    expect(screen.queryByLabelText(/^Base price/)).not.toBeOnTheScreen();
    expect(screen.queryByLabelText(/^Member price/)).not.toBeOnTheScreen();
  });

  it('SPK-PAY-013: a per-class price with no class left says so and shows no product', async () => {
    const base = offering();
    const app = createRegistrationTestApp({
      routes: routes({
        'GET /offerings/{id}': {
          status: 200,
          body: offering({
            price: {
              ...(base.price as NonNullable<typeof base.price>),
              basePriceMinor: 2400,
              pricingBasis: 'per_session',
              remainingSessionCount: 0,
              remainingSessionsPriceMinor: 0,
              notQuotable: null,
            },
          }),
        },
      }),
    });
    render(<OfferingDetailScreen offeringId={IDS.offering} />, { wrapper: app.wrapper });
    await openFolds('Options and add-ons');
    expect(await screen.findByLabelText('Price per class: $24.00')).toBeOnTheScreen();
    expect(screen.getByText('No class of this activity is still to come.')).toBeOnTheScreen();
    expect(screen.queryByText(/classes =/)).not.toBeOnTheScreen();
  });

  it('SPK-PAY-015: a member price is shown with the membership it is for', async () => {
    const base = offering();
    const app = createRegistrationTestApp({
      routes: routes({
        'GET /offerings/{id}': {
          status: 200,
          body: offering({
            price: {
              ...(base.price as NonNullable<typeof base.price>),
              basePriceMinor: 30000,
              memberPrice: {
                priceMinor: 25000,
                entitlementDefinitionId: '0192f1a0-0000-7000-8000-0000000000f1',
                entitlementName: 'Annual membership',
              },
            },
          }),
        },
      }),
    });
    render(<OfferingDetailScreen offeringId={IDS.offering} />, { wrapper: app.wrapper });
    await openFolds('Options and add-ons');
    expect(await screen.findByLabelText('Base price: $300.00')).toBeOnTheScreen();
    expect(screen.getByLabelText('Member price (Annual membership): $250.00')).toBeOnTheScreen();
    expect(
      screen.getByText(
        'The member price applies to a participant who holds this membership when the price is made.',
      ),
    ).toBeOnTheScreen();
    expect(screen.queryByText(/per class/)).not.toBeOnTheScreen();
  });

  it('SPK-SCHED-008: session and registration times are in the facility time zone, with the facility named', async () => {
    const app = createRegistrationTestApp({ routes: routes() });
    render(<OfferingDetailScreen offeringId={IDS.offering} />, { wrapper: app.wrapper });
    await openFolds('Location', 'Schedule');
    expect(await screen.findByLabelText('Facility: Test complex')).toBeOnTheScreen();
    // 23:00 UTC on Nov 2 is 3:00 PM in Los Angeles (PST).
    expect(await screen.findByLabelText('Week 1: Mon, Nov 2, 3:00 PM PST')).toBeOnTheScreen();
    expect(
      screen.getByLabelText('Registration closes: Fri, Oct 30, 8:00 AM PDT'),
    ).toBeOnTheScreen();
  });

  it('SPK-REG-002: shows read-only eligibility per person the account may register, and a view-only child as not available', async () => {
    const app = createRegistrationTestApp({
      routes: routes({
        'GET /offerings/{id}/registration-options': {
          status: 200,
          body: registrationOptions({
            availableIntents: ['youth'],
            participants: [
              {
                personId: IDS.childA,
                intents: [
                  {
                    intent: 'youth',
                    eligibility: registrationOptions().participants[0]!.intents[0]!.eligibility,
                  },
                ],
              },
              {
                personId: IDS.childB,
                intents: [{ intent: 'youth', eligibility: ineligible() }],
              },
            ],
          }),
        },
      }),
    });
    render(<OfferingDetailScreen offeringId={IDS.offering} />, { wrapper: app.wrapper });
    await openFolds('Cancellation and eligibility');
    expect(await screen.findByLabelText('Ada, Register a child: Eligible')).toBeOnTheScreen();
    expect(
      screen.getByLabelText(
        'Ben, Register a child: Not eligible. Ages 9 to 12. Ben is 13.. Look for another activity that fits.',
      ),
    ).toBeOnTheScreen();
    expect(
      screen.getByLabelText('Cy: Not available to register from your account'),
    ).toBeOnTheScreen();
    // Nothing is held or written by the preview: a read only.
    expect(app.fake.requests.every((r) => r.method === 'GET')).toBe(true);
  });

  it('SPK-UX-008: an eligibility read that fails shows its code; the rest of the detail stays', async () => {
    const app = createRegistrationTestApp({
      routes: routes({
        'GET /offerings/{id}/registration-options': () =>
          fakeResponse(500, apiErrorBody('INTERNAL_ERROR', { message: 'Options failed.' })),
      }),
    });
    render(<OfferingDetailScreen offeringId={IDS.offering} />, { wrapper: app.wrapper });
    await openFolds('Cancellation and eligibility');
    await openSupportDetails(screen);
    expect(await screen.findByText(/Error code: INTERNAL_ERROR/)).toBeOnTheScreen();
    expect(screen.getByRole('header', { name: 'Autumn Youth Program' })).toBeOnTheScreen();
    expect(screen.getByRole('button', { name: 'Register' })).toBeOnTheScreen();
  });

  it('SPK-PAY-013 (QA M-6): with per-class pricing turned off, a per-class activity shows the reason and no price, and is not registered for online', async () => {
    const base = offering();
    const message =
      'This activity is priced per class, and per-class pricing is turned off for this organization. It is not open for online registration; ask the front desk.';
    const app = createRegistrationTestApp({
      routes: routes({
        'GET /offerings/{id}': {
          status: 200,
          body: offering({
            price: {
              ...(base.price as NonNullable<typeof base.price>),
              basePriceMinor: 2400,
              chargeLines: [],
              pricingBasis: 'per_session',
              remainingSessionCount: null,
              remainingSessionsPriceMinor: null,
              memberPrice: null,
              notQuotable: { code: 'per_session_pricing_off', message },
            },
          }),
        },
      }),
    });
    render(<OfferingDetailScreen offeringId={IDS.offering} />, { wrapper: app.wrapper });
    expect(await screen.findByText(message)).toBeOnTheScreen();
    expect(screen.getByText('Not open for online registration')).toBeOnTheScreen();
    // No amount the customer cannot get, and nothing to press.
    expect(screen.queryByLabelText(/^Price per class/)).not.toBeOnTheScreen();
    expect(screen.queryByText(/\$24\.00/)).not.toBeOnTheScreen();
    expect(screen.queryByRole('button', { name: 'Register' })).not.toBeOnTheScreen();
  });

  it('handoff 3d: "Register Ada" opens Who (1e) with the first child who qualifies ticked', async () => {
    const app = createRegistrationTestApp({ routes: routes() });
    render(<OfferingDetailScreen offeringId={IDS.offering} />, { wrapper: app.wrapper });
    fireEvent.press(await screen.findByRole('button', { name: 'Register Ada' }));
    expect(mockRouter.push).toHaveBeenCalledWith(
      `/registration/start/${IDS.offering}?person=${IDS.childA}`,
    );
  });

  it('SPK-CAT-004: a paused registration keeps existing participation and offers no registration', async () => {
    const app = createRegistrationTestApp({
      routes: routes({
        'GET /offerings/{id}': {
          status: 200,
          body: offering({ publicationState: 'registration_paused' }),
        },
      }),
    });
    render(<OfferingDetailScreen offeringId={IDS.offering} />, { wrapper: app.wrapper });
    expect(
      await screen.findByText('Registration is paused. Existing registrations are kept.'),
    ).toBeOnTheScreen();
    expect(screen.queryByRole('button', { name: 'Register' })).toBeNull();
  });

  it('signed out: asks to sign in to register and reads no policy (they need an account)', async () => {
    const app = createRegistrationTestApp({ session: null, routes: routes() });
    render(<OfferingDetailScreen offeringId={IDS.offering} />, { wrapper: app.wrapper });
    expect(await screen.findByRole('button', { name: 'Sign in to register' })).toBeOnTheScreen();
    expect(app.fake.requests.some((r) => r.route === '/policy-versions/{id}')).toBe(false);
    expect(app.fake.requests.some((r) => r.route === '/offerings/{id}/registration-options')).toBe(
      false,
    );
    await openFolds('Cancellation and eligibility');
    expect(
      screen.getByText('This activity has a cancellation policy. Sign in to read it.'),
    ).toBeOnTheScreen();
  });

  it('§4.10: a withdrawn or unknown offering reads not available', async () => {
    const app = createRegistrationTestApp({ routes: {} });
    render(<OfferingDetailScreen offeringId={IDS.offering} />, { wrapper: app.wrapper });
    expect(await screen.findByLabelText('This activity is not available')).toBeOnTheScreen();
    expect(screen.getByRole('button', { name: 'See what is open' })).toBeOnTheScreen();
    expect(screen.queryByText(/NOT_FOUND/)).toBeNull();
  });

  it('§4.10: a mistyped address reads the same, and asks the API nothing', async () => {
    const app = createRegistrationTestApp({ routes: {} });
    const Wrapper = app.wrapper;
    renderRouter(
      { 'registration/offering/[offeringId]': OfferingDetailRoute },
      {
        initialUrl: '/registration/offering/mini-kickers',
        wrapper: ({ children }) => <Wrapper>{children}</Wrapper>,
      },
    );
    expect(await screen.findByLabelText('This activity is not available')).toBeOnTheScreen();
    expect(app.fake.requests.filter((r) => r.path.startsWith('/offerings'))).toEqual([]);
    fireEvent.press(screen.getByRole('button', { name: 'See what is open' }));
    expect(mockRouter.replace).toHaveBeenCalledWith('/discover');
  });

  it('shows the API error code with a recovery action', async () => {
    const app = createRegistrationTestApp({
      routes: routes({
        'GET /offerings/{id}': () =>
          fakeResponse(500, apiErrorBody('INTERNAL_ERROR', { message: 'Something failed.' })),
      }),
    });
    render(<OfferingDetailScreen offeringId={IDS.offering} />, { wrapper: app.wrapper });
    await openSupportDetails(screen);
    expect(await screen.findByText(/Error code: INTERNAL_ERROR/)).toBeOnTheScreen();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeOnTheScreen();
  });

  it('§4.15: offline keeps the detail with its age and disables registration', async () => {
    const app = createRegistrationTestApp({ routes: routes() });
    render(<OfferingDetailScreen offeringId={IDS.offering} />, { wrapper: app.wrapper });
    expect(await screen.findByRole('button', { name: 'Register Ada' })).toBeOnTheScreen();
    act(() => app.sources.setReachable(false));
    expect(screen.getByRole('button', { name: 'Register Ada' })).toBeDisabled();
    expect(screen.getByText('Registration needs a connection.')).toBeOnTheScreen();
    // ADR-008: under the app's offline banner the section says its own age and needs on one quiet line.
    expect(
      screen.getByText('Showing information from just now. Needs a connection: Registration.'),
    ).toBeOnTheScreen();
  });

  it('handoff 3d: the page answers for this family: where it is, the ages, and which child qualifies', async () => {
    const app = createRegistrationTestApp({ routes: routes() });
    render(<OfferingDetailScreen offeringId={IDS.offering} />, { wrapper: app.wrapper });
    const facts = await screen.findByTestId('offering-facts');
    expect(within(facts).getByLabelText('Field 2. Test complex')).toBeOnTheScreen();
    expect(
      await within(facts).findByLabelText('Ages 8–10. Ada qualifies · Ben qualifies'),
    ).toBeOnTheScreen();
    expect(screen.getByRole('button', { name: 'Back' })).toBeOnTheScreen();
    expect(screen.getByRole('button', { name: 'Share' })).toBeOnTheScreen();
    // Facts move into folds: closed until the person opens one.
    expect(screen.queryByLabelText('Format: 7v7')).toBeNull();
    expect(screen.getByRole('button', { name: 'Schedule' })).toBeCollapsed();
    expect(
      sessionPattern(
        [
          { scheduledStart: '2026-11-03T01:00:00.000Z', status: 'scheduled' },
          { scheduledStart: '2026-11-06T01:00:00.000Z', status: 'scheduled' },
          { scheduledStart: '2026-11-04T01:00:00.000Z', status: 'canceled' },
        ],
        'America/Los_Angeles',
      ),
    ).toBe('Mon & Thu · 5:00 PM');
  });

  it('handoff 3d: the coach the API names is shown by name; "coaches Ada\'s team" only when the API says so', async () => {
    const app = createRegistrationTestApp({
      routes: routes({
        'GET /offerings/{id}/coaches': {
          status: 200,
          body: {
            offeringId: IDS.offering,
            coaches: [
              {
                displayName: 'Ana Ruiz',
                sessionCount: 8,
                coachesTeamsOf: [{ personId: IDS.childA, teamName: 'Desert Foxes U9' }],
              },
              { displayName: 'Theo Brandt', sessionCount: 2, coachesTeamsOf: [] },
            ],
          },
        },
      }),
    });
    render(<OfferingDetailScreen offeringId={IDS.offering} />, { wrapper: app.wrapper });
    const facts = await screen.findByTestId('offering-facts');
    expect(
      await within(facts).findByLabelText("Coach Ana Ruiz. Coaches Ada's team"),
    ).toBeOnTheScreen();
    // Name only: the read is asked for this activity and nothing else about the coach is shown.
    expect(app.fake.requests.some((r) => r.path === `/offerings/${IDS.offering}/coaches`)).toBe(
      true,
    );
    expect(
      coachLine(
        [
          { displayName: 'Ana Ruiz', sessionCount: 8, coachesTeamsOf: [] },
          { displayName: 'Theo Brandt', sessionCount: 2, coachesTeamsOf: [] },
        ],
        () => null,
      ),
    ).toEqual({ title: 'Coach Ana Ruiz', detail: 'With 1 more coach' });
    // A team of somebody outside the family (never sent, but never said either).
    expect(
      coachLine(
        [
          {
            displayName: 'Ana Ruiz',
            sessionCount: 1,
            coachesTeamsOf: [{ personId: 'someone-else', teamName: 'Comets' }],
          },
        ],
        () => null,
      ),
    ).toEqual({ title: 'Coach Ana Ruiz', detail: null });
    expect(coachLine([], () => null)).toBeNull();
  });

  it('handoff 3d: the place row names the gate recorded for the space, and only the facility without one', async () => {
    const app = createRegistrationTestApp({
      routes: routes({
        'GET /facilities/{id}/wayfinding': {
          status: 200,
          body: {
            facilityId: IDS.facility,
            gates: [
              {
                id: 'gate-a',
                facilityId: IDS.facility,
                name: 'Gate A',
                latitude: 36.1151,
                longitude: -115.1702,
                revision: 1,
              },
            ],
            spaces: [{ resourceId: 'space-1', name: 'Field 2', gateId: 'gate-a', gateRevision: 1 }],
            walkTimes: [],
            availableActions: [],
          },
        },
      }),
    });
    const first = render(<OfferingDetailScreen offeringId={IDS.offering} />, {
      wrapper: app.wrapper,
    });
    const facts = await screen.findByTestId('offering-facts');
    expect(await within(facts).findByLabelText('Field 2. Test complex, Gate A')).toBeOnTheScreen();
    first.unmount();

    const none = createRegistrationTestApp({ routes: routes() });
    render(<OfferingDetailScreen offeringId={IDS.offering} />, { wrapper: none.wrapper });
    const plain = await screen.findByTestId('offering-facts');
    expect(within(plain).getByLabelText('Field 2. Test complex')).toBeOnTheScreen();
  });

  it('handoff 3d: no coach row while the API names nobody, or when the read fails', async () => {
    const app = createRegistrationTestApp({
      routes: routes({
        'GET /offerings/{id}/coaches': {
          status: 200,
          body: { offeringId: IDS.offering, coaches: [] },
        },
      }),
    });
    const first = render(<OfferingDetailScreen offeringId={IDS.offering} />, {
      wrapper: app.wrapper,
    });
    await screen.findByTestId('offering-facts');
    await waitFor(() =>
      expect(app.fake.requests.some((r) => r.path.endsWith('/coaches'))).toBe(true),
    );
    expect(screen.queryByTestId('offering-coach')).toBeNull();
    first.unmount();

    const failing = createRegistrationTestApp({
      routes: routes({ 'GET /offerings/{id}/coaches': { status: 500, body: {} } }),
    });
    render(<OfferingDetailScreen offeringId={IDS.offering} />, { wrapper: failing.wrapper });
    expect(
      await within(await screen.findByTestId('offering-facts')).findByLabelText(/^Ages 8–10/),
    ).toBeOnTheScreen();
    expect(screen.queryByTestId('offering-coach')).toBeNull();
  });

  it('Activity page: a long description is clamped, and "Read more" shows all of it', async () => {
    const description = `${'Small-sided games, footwork and team play every week. '.repeat(5)}Bring water.`;
    const app = createRegistrationTestApp({
      routes: routes({ 'GET /offerings/{id}': { status: 200, body: offering({ description }) } }),
    });
    render(<OfferingDetailScreen offeringId={IDS.offering} />, { wrapper: app.wrapper });
    const text = await screen.findByTestId('offering-description');
    expect(text.props.numberOfLines).toBe(4);
    const more = screen.getByRole('button', { name: 'Read more' });
    expect(more).toBeCollapsed();
    fireEvent.press(more);
    expect(screen.getByTestId('offering-description').props.numberOfLines).toBeUndefined();
    expect(screen.getByRole('button', { name: 'Show less' })).toBeExpanded();
    await app.settle();
  });

  it('Activity page: a short description shows whole, with no "Read more"', async () => {
    const app = createRegistrationTestApp({ routes: routes() });
    render(<OfferingDetailScreen offeringId={IDS.offering} />, { wrapper: app.wrapper });
    expect(await screen.findByText('Skills sessions for young players.')).toBeOnTheScreen();
    expect(screen.queryByRole('button', { name: 'Read more' })).toBeNull();
    await app.settle();
  });

  it('Activity page: the bar shows the price and Register for an open activity', async () => {
    const app = createRegistrationTestApp({ routes: routes() });
    render(<OfferingDetailScreen offeringId={IDS.offering} />, { wrapper: app.wrapper });
    const bar = await screen.findByTestId('offering-action');
    expect(within(bar).getByLabelText(/^\$120/)).toBeOnTheScreen();
    expect(await within(bar).findByRole('button', { name: 'Register Ada' })).toBeEnabled();
    await app.settle();
  });

  it('Activity page SPK-SCHED-008: before registration opens, the bar says when, in the facility zone, and cannot be pressed', async () => {
    const app = createRegistrationTestApp({
      routes: routes({
        'GET /offerings/{id}': {
          status: 200,
          body: offering({
            publicationState: 'published',
            // 07:30 UTC on Nov 4 is still Nov 3 in Los Angeles.
            registrationOpensAt: '2026-11-04T07:30:00.000Z',
          }),
        },
      }),
    });
    render(<OfferingDetailScreen offeringId={IDS.offering} />, { wrapper: app.wrapper });
    expect(await screen.findByRole('button', { name: 'Opens Nov 3' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Register' })).toBeNull();
    await app.settle();
  });

  it('Activity page: with this activity already in an open cart, the bar says so and checks out', async () => {
    const app = createRegistrationTestApp({
      routes: routes({ 'GET /me/baskets': page([basket()]) }),
    });
    render(<OfferingDetailScreen offeringId={IDS.offering} />, { wrapper: app.wrapper });
    const bar = await screen.findByTestId('offering-action');
    fireEvent.press(await within(bar).findByRole('button', { name: 'Check out' }));
    expect(within(bar).getByLabelText(/^In your cart, \$120/)).toBeOnTheScreen();
    expect(mockRouter.push).toHaveBeenCalledWith(`/registration/basket/${IDS.basket}`);
    expect(app.fake.requests.find((r) => r.route === '/me/baskets')?.query).toEqual({
      limit: '20',
    });
  });

  it('Activity page SPK-REG-008: when the API offers everyone only the waitlist, the bar offers "Join waitlist"', async () => {
    const full = {
      ...ineligible('This activity is full.', 'offering_full'),
      alternatives: [
        { kind: 'join_waitlist' as const, message: 'Join the waitlist.', offeringId: null },
      ],
    };
    const app = createRegistrationTestApp({
      routes: routes({
        'GET /offerings/{id}/registration-options': optionsHandler({
          availableIntents: ['youth'],
          participants: [IDS.parent, IDS.childA, IDS.childB].map((personId) => ({
            personId,
            intents: [{ intent: 'youth' as const, eligibility: full }],
          })),
        }),
      }),
    });
    render(<OfferingDetailScreen offeringId={IDS.offering} />, { wrapper: app.wrapper });
    fireEvent.press(await screen.findByRole('button', { name: 'Join waitlist' }));
    expect(mockRouter.push).toHaveBeenCalledWith(
      expect.stringMatching(new RegExp(`^/registration/start/${IDS.offering}`)),
    );
    expect(screen.queryByRole('button', { name: 'Register' })).toBeNull();
  });

  it('Activity page: a trial is booked, from the same chooser', async () => {
    const app = createRegistrationTestApp({
      routes: routes({
        'GET /offerings/{id}': { status: 200, body: offering({ kind: 'trial' }) },
      }),
    });
    render(<OfferingDetailScreen offeringId={IDS.offering} />, { wrapper: app.wrapper });
    fireEvent.press(await screen.findByRole('button', { name: 'Book' }));
    expect(mockRouter.push).toHaveBeenCalledWith(
      expect.stringMatching(new RegExp(`^/registration/start/${IDS.offering}`)),
    );
  });

  it('Activity page (family walkthrough issue 16): a rental is booked on its booking screen directly, and its dates are said once', async () => {
    const app = createRegistrationTestApp({
      routes: routes({
        'GET /offerings/{id}': {
          status: 200,
          body: offering({ kind: 'rental', startsOn: '2026-11-12', endsOn: '2027-05-11' }),
        },
        'GET /offerings/{id}/sessions': { status: 200, body: [] },
      }),
    });
    render(<OfferingDetailScreen offeringId={IDS.offering} />, { wrapper: app.wrapper });
    fireEvent.press(await screen.findByRole('button', { name: 'Book' }));
    expect(mockRouter.push).toHaveBeenCalledWith(`/bookings/new/${IDS.offering}`);
    const facts = screen.getByTestId('offering-facts');
    const dated = within(facts).queryAllByText(/Nov 12/);
    expect(dated).toHaveLength(1);
  });

  it('Activity page: the bar picks one action for each state', () => {
    const base = offering();
    const now = new Date('2026-10-24T12:00:00.000Z');
    const pick = (over: Partial<Parameters<typeof detailActionFor>[0]> = {}) =>
      detailActionFor({
        offering: base,
        signedIn: true,
        now,
        cartBasketId: null,
        waitlistOnly: false,
        ...over,
      });
    expect(pick()).toEqual({ kind: 'register' });
    expect(pick({ signedIn: false })).toEqual({ kind: 'sign_in' });
    expect(pick({ cartBasketId: IDS.basket })).toEqual({ kind: 'checkout', basketId: IDS.basket });
    // SPK-REG-006: a cart reserved for paying at the desk is seen, not checked out again.
    expect(pick({ cartBasketId: IDS.basket, cartReserved: true })).toEqual({
      kind: 'checkout',
      basketId: IDS.basket,
      reserved: true,
    });
    expect(pick({ waitlistOnly: true })).toEqual({ kind: 'waitlist' });
    // Tour issue 3: a full activity offers the waitlist, not "Register"; a cart still checks out.
    expect(pick({ full: true })).toEqual({ kind: 'waitlist' });
    expect(pick({ full: true, cartBasketId: IDS.basket })).toEqual({
      kind: 'checkout',
      basketId: IDS.basket,
    });
    expect(pick({ offering: offering({ kind: 'pickup' }) })).toEqual({ kind: 'book' });
    expect(
      pick({
        offering: offering({
          publicationState: 'published',
          registrationOpensAt: '2027-03-03T17:00:00.000Z',
        }),
      }),
    ).toEqual({ kind: 'opens', label: 'Opens Mar 3' });
    expect(pick({ offering: offering({ publicationState: 'registration_paused' }) })).toBeNull();
    expect(pick({ offering: offering({ publicationState: 'closed' }) })).toBeNull();
  });
});
