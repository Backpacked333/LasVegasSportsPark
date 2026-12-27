/**
 * Register 1/3 Who → 2/3 Options → 3/3 Review & pay, and 4e (redesign handoff M 1e, 2a, 1f, 4e;
 * INTERACTIONS "1e–1g"; SPK-REG-002, SPK-REG-004, SPK-REG-005, SPK-PAY-001, SPK-PAY-007,
 * SPK-AT-005, §4.9): who can join in plain words, the person Explore chose pre-ticked, the flow's
 * own cart built, held and priced on Review, a promo code applied or refused inline, paying never
 * optimistic with an Idempotency-Key, an unknown outcome never a failure, and the last place going
 * while paying ("You weren't charged.") with the waitlist one tap away.
 */
import { apiErrorBody, fakeResponse, type FakeRequest } from '@sportspark/api-client/testing';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import { credit } from '../../../features/money/testing/fixtures';
import { clearDrafts } from '../../../features/register/draft';
import {
  IDS,
  basket,
  deskOption,
  deskReservation,
  familyRoutes,
  ineligible,
  inMinutes,
  line,
  me,
  offering,
  optionsHandler,
  quote,
  quoteLine,
  checkout,
} from '../../../features/registration/testing/fixtures';
import {
  createRegistrationTestApp,
  createRouterMock,
} from '../../../features/registration/testing/registration-test-app';
import { mePermissions } from '../../../testing/test-app';
import { RegisterFlowScreen } from '../RegisterFlowScreen';
import { ReviewScreen } from '../ReviewScreen';

const mockRouter = createRouterMock();
const mockNavigation = { addListener: jest.fn(() => () => undefined), dispatch: jest.fn() };
jest.mock('expo-router', () => ({
  ...jest.requireActual('expo-router'),
  useRouter: () => mockRouter,
  useNavigation: () => mockNavigation,
}));

const EMPTY = { status: 200, body: { items: [], nextCursor: null } };
const OPTIONS = {
  offeringId: IDS.offering,
  priceRuleId: null,
  pricingBasis: null,
  currency: 'USD',
  tiers: [],
  addons: [],
  uniform: null,
};

/** The cart grows by each line the flow adds, its revision bumped each time. */
function cartRoutes(capture: { lines: string[] }) {
  let current = basket({ lines: [], revision: 1 });
  return {
    'POST /baskets': () => fakeResponse(201, current),
    'GET /baskets/{id}': () => fakeResponse(200, current),
    'POST /baskets/{id}/lines': (req: FakeRequest) => {
      const body = req.body as { participantPersonId: string; offeringId: string };
      capture.lines.push(`${body.offeringId}:${body.participantPersonId}`);
      current = basket({
        lines: [
          ...current.lines,
          line({
            participantPersonId: body.participantPersonId,
            policies: {
              eligibilityPolicyVersionId: null,
              cancellationPolicyVersionId: null,
              requiredFormPolicyVersionIds: [],
            },
          }),
        ],
        revision: current.revision + 1,
      });
      return fakeResponse(201, current);
    },
    'POST /baskets/{id}/hold': () => {
      current = basket({ ...current, status: 'held', holdExpiresAt: inMinutes(15) });
      return fakeResponse(200, current);
    },
  };
}

function routes(extra: Record<string, unknown> = {}) {
  const capture = { lines: [] as string[] };
  return {
    capture,
    routes: {
      ...familyRoutes(),
      'GET /offerings/{id}': { status: 200, body: offering({ requiredFormPolicyVersionIds: [] }) },
      'GET /offerings/{id}/registration-options': optionsHandler({
        availableIntents: ['youth'],
        participants: [
          {
            personId: IDS.parent,
            intents: [
              {
                intent: 'youth',
                eligibility: ineligible(
                  'The participant is 40 on 2026-11-02; this offering requires at least 8 and at most 10.',
                ),
              },
            ],
          },
          {
            personId: IDS.childA,
            intents: [
              {
                intent: 'youth',
                eligibility: {
                  eligible: true,
                  policyVersionId: null,
                  referenceDate: null,
                  evaluatedAt: inMinutes(0),
                  reasons: [],
                  alternatives: [],
                },
              },
            ],
          },
          {
            personId: IDS.childB,
            intents: [
              {
                intent: 'youth',
                eligibility: ineligible(
                  'The participant is 5 on 2026-11-02; this offering requires at least 8 and at most 10.',
                  'below_minimum_age',
                ),
              },
            ],
          },
        ],
      }),
      'GET /offerings/{id}/sessions': { status: 200, body: [] },
      'GET /offerings/{id}/purchase-options': { status: 200, body: OPTIONS },
      'GET /people/{id}': { status: 404, body: apiErrorBody('NOT_FOUND') },
      'GET /enrollments': EMPTY,
      'GET /acknowledgments': { status: 200, body: [] },
      'GET /me/registration-checkouts': EMPTY,
      'POST /registration-quotes': (req: FakeRequest) => {
        const codes = (req.body as { discountCodes: string[] }).discountCodes;
        if (codes.includes('NOPE')) {
          return fakeResponse(
            400,
            apiErrorBody('VALIDATION_FAILED', { details: { unknownCodes: ['NOPE'] } }),
          );
        }
        return fakeResponse(
          201,
          quote({
            lines: [
              quoteLine({
                participantPersonId: IDS.childA,
                discounts: [],
                discountMinor: 0,
                totalMinor: 12500,
              }),
            ],
            discounts: codes.includes('FRIENDS12')
              ? [
                  {
                    discountDefinitionId: IDS.credit,
                    code: 'FRIENDS12',
                    name: 'Friends of the park',
                    amountMinor: 1200,
                    explanation: [],
                  },
                ]
              : [],
            totalMinor: codes.includes('FRIENDS12') ? 11300 : 12500,
            dueNowMinor: codes.includes('FRIENDS12') ? 11300 : 12500,
          }),
        );
      },
      ...cartRoutes(capture),
      ...extra,
    },
  };
}

async function toReview(app: ReturnType<typeof createRegistrationTestApp>) {
  render(<RegisterFlowScreen offeringId={IDS.offering} personId={IDS.childA} />, {
    wrapper: app.wrapper,
  });
  await waitFor(() => expect(screen.getByRole('checkbox', { name: /^Ada/ })).toBeChecked());
  fireEvent.press(screen.getByRole('button', { name: 'Continue with Ada' }));
  await screen.findByTestId('review-total');
}

describe('Register flow (M 1e, 1f, 4e)', () => {
  beforeEach(() => {
    clearDrafts();
    mockRouter.replace.mockClear();
    mockRouter.push.mockClear();
  });

  it("SPK-REG-002 (1e): the person Explore chose is ticked; someone who cannot join is greyed with the reason, the adult left out of a child's place", async () => {
    const { routes: r } = routes();
    const app = createRegistrationTestApp({ routes: r });
    render(<RegisterFlowScreen offeringId={IDS.offering} personId={IDS.childA} />, {
      wrapper: app.wrapper,
    });
    expect(await screen.findByText("Who's playing?")).toBeOnTheScreen();
    await waitFor(() => expect(screen.getByRole('checkbox', { name: /^Ada/ })).toBeChecked());
    const ben = screen.getByRole('checkbox', { name: /^Ben/ });
    expect(ben).toBeDisabled();
    expect(within(ben).getByText(/Ages 8 to 10\. Ben is 5\./)).toBeOnTheScreen();
    expect(screen.queryByRole('checkbox', { name: /^Robin/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Continue with Ada' })).toBeEnabled();
    fireEvent.press(screen.getByRole('checkbox', { name: /^Ada/ }));
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled();
  });

  it('SPK-REG-002 (1e): a new account with nobody to choose adds its first child from here; with a family it stays "Someone else"', async () => {
    const { routes: r } = routes();
    const first = createRegistrationTestApp({
      routes: {
        ...r,
        'GET /me': { status: 200, body: { ...me(), authorities: [] } },
      },
    });
    const view = render(<RegisterFlowScreen offeringId={IDS.offering} personId={null} />, {
      wrapper: first.wrapper,
    });
    fireEvent.press(await screen.findByRole('button', { name: 'Add your child' }));
    expect(mockRouter.push).toHaveBeenLastCalledWith('/people/new');
    view.unmount();
    const family = createRegistrationTestApp({ routes: r });
    render(<RegisterFlowScreen offeringId={IDS.offering} personId={null} />, {
      wrapper: family.wrapper,
    });
    await screen.findByRole('checkbox', { name: /^Ada/ });
    fireEvent.press(screen.getByRole('button', { name: 'Someone else' }));
    expect(mockRouter.push).toHaveBeenLastCalledWith('/family');
  });

  it('SPK-UX-001 (1e): a child added from here is ticked on the way back when they can join; one who cannot is not', async () => {
    let added = false;
    const { routes: r } = routes();
    const app = createRegistrationTestApp({
      routes: {
        ...r,
        'GET /me': () => fakeResponse(200, added ? me() : { ...me(), authorities: [] }),
      },
    });
    render(<RegisterFlowScreen offeringId={IDS.offering} personId={null} />, {
      wrapper: app.wrapper,
    });
    fireEvent.press(await screen.findByRole('button', { name: 'Add your child' }));
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled();
    added = true;
    await act(() => app.queryClient.invalidateQueries());
    await waitFor(() => expect(screen.getByRole('checkbox', { name: /^Ada/ })).toBeChecked());
    expect(screen.getByRole('checkbox', { name: /^Ben/ })).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'Continue with Ada' })).toBeEnabled();
  });

  it('SPK-REG-001, SPK-COMP-001: a league that takes whole teams only leads the captain to the new team’s form with the season chosen, never to a cart', async () => {
    const { capture, routes: r } = routes({
      'GET /offerings/{id}': {
        status: 200,
        body: offering({ kind: 'season', ageBand: { minAgeYears: 18 } }),
      },
      'GET /offerings/{id}/registration-options': optionsHandler({
        availableIntents: ['join_team', 'create_team_entry'],
        seasonId: IDS.season,
        participants: [],
      }),
    });
    const app = createRegistrationTestApp({ routes: r });
    render(<RegisterFlowScreen offeringId={IDS.offering} personId={null} />, {
      wrapper: app.wrapper,
    });
    fireEvent.press(await screen.findByRole('button', { name: 'Continue with a new team' }));
    expect(mockRouter.push).toHaveBeenCalledWith(`/team/new?season=${IDS.season}`);
    expect(screen.queryByRole('button', { name: /^Add to cart/ })).toBeNull();
    expect(capture.lines).toEqual([]);
  });

  it('SPK-REG-001, SPK-REG-002: a league for adults registers the account holder, not a child, and offers to enter a new team', async () => {
    const eligible = {
      eligible: true,
      policyVersionId: null,
      referenceDate: null,
      evaluatedAt: inMinutes(0),
      reasons: [],
      alternatives: [],
    };
    const { routes: r } = routes({
      'GET /offerings/{id}': {
        status: 200,
        body: offering({
          kind: 'season',
          ageBand: { minAgeYears: 18 },
          requiredFormPolicyVersionIds: [],
        }),
      },
      'GET /offerings/{id}/registration-options': optionsHandler({
        availableIntents: ['individual_league', 'join_team', 'create_team_entry', 'youth'],
        seasonId: IDS.season,
        participants: [
          {
            personId: IDS.parent,
            intents: [
              { intent: 'individual_league', eligibility: eligible },
              {
                intent: 'youth',
                eligibility: ineligible(
                  'Youth enrollment is for child participants.',
                  'youth_requires_child',
                ),
              },
            ],
          },
        ],
      }),
    });
    const app = createRegistrationTestApp({ routes: r });
    render(<RegisterFlowScreen offeringId={IDS.offering} personId={null} />, {
      wrapper: app.wrapper,
    });
    await waitFor(() => expect(screen.getByRole('checkbox', { name: /^Robin/ })).toBeEnabled());
    fireEvent.press(screen.getByRole('button', { name: 'Enter a new team' }));
    expect(mockRouter.push).toHaveBeenCalledWith(`/team/new?season=${IDS.season}`);
  });

  it("SPK-REG-004, SPK-REG-005 (1f): Review builds the flow's own cart, holds it first and prices it; the hold timer leads", async () => {
    const { routes: r, capture } = routes();
    const app = createRegistrationTestApp({ routes: r });
    await toReview(app);
    expect(capture.lines).toEqual([`${IDS.offering}:${IDS.childA}`]);
    const order = app.fake.requests.filter((q) => q.method === 'POST').map((q) => q.route);
    expect(order).toEqual([
      '/baskets',
      '/baskets/{id}/lines',
      '/baskets/{id}/hold',
      '/registration-quotes',
    ]);
    expect(screen.getByTestId('review-hold')).toHaveProp(
      'accessibilityLabel',
      "Ada's place held for 15:00",
    );
    expect(within(screen.getByTestId('review-total')).getByText('$125.00')).toBeOnTheScreen();
    // Walkthrough wording: no internal status word ("In-app payment proposed") on the review.
    expect(screen.queryByText(/proposed/i)).toBeNull();
  });

  /** A child whose blocking waiver is still to sign: the API holds nothing before. */
  function waiverToSign(reason = 'never_accepted', onRead: () => void = () => undefined) {
    const T = inMinutes(0);
    const WAIVER_MISSING = {
      code: 'waiver_missing',
      severity: 'blocking',
      message:
        '"Youth waiver" has not been accepted for the participant; the participant or a guardian must accept it before registering.',
      source: { type: 'waiver', id: IDS.ack },
      requiredAction: 'accept_waiver',
    };
    const eligibility = {
      eligible: false,
      policyVersionId: null,
      referenceDate: null,
      evaluatedAt: T,
      reasons: [WAIVER_MISSING],
      alternatives: [{ kind: 'complete_acknowledgment', message: 'Accept the waiver.' }],
      overridden: false,
    };
    return {
      'GET /me/permissions': mePermissions({ enabled: ['liability_waivers'] }),
      'GET /offerings/{id}/registration-options': optionsHandler({
        availableIntents: ['youth'],
        participants: [
          { personId: IDS.childA, intents: [{ intent: 'youth', eligibility }] },
        ] as never,
      }),
      'POST /baskets/{id}/hold': () =>
        fakeResponse(
          422,
          apiErrorBody('ELIGIBILITY_FAILED', {
            details: { participantPersonId: IDS.childA, reasons: [WAIVER_MISSING] },
          }),
        ),
      'GET /offerings/{id}/required-waivers': {
        status: 200,
        body: {
          offeringId: IDS.offering,
          waivers: [{ policyKey: 'youth-waiver', enforcement: 'block', currentVersion: null }],
        },
      },
      'GET /people/{id}/waivers': (req: FakeRequest) => {
        onRead();
        return fakeResponse(200, {
          personId: req.params.id,
          evaluated: true,
          waivers: [
            {
              policyKey: 'youth-waiver',
              title: 'Youth waiver',
              status: 'missing',
              reason,
              currentVersion: null,
              acceptance: null,
              validUntil: null,
              lapsedAt: null,
              rule: { reacceptOnNewVersion: false, renewEveryMonths: null, enforcement: 'block' },
              evaluatedAt: T,
              history: [],
              overrides: [],
            },
          ],
        });
      },
    };
  }

  it('SPK-REG-011, SPK-REG-002: a waiver whose rule blocks does not stop the parent at Who: the child is chosen, Review asks to sign it and nothing is held before', async () => {
    const { routes: r } = routes(waiverToSign());
    const app = createRegistrationTestApp({ routes: r });
    render(<RegisterFlowScreen offeringId={IDS.offering} personId={IDS.childA} />, {
      wrapper: app.wrapper,
    });
    const ada = await screen.findByRole('checkbox', { name: /^Ada/ });
    await waitFor(() => expect(ada).toBeChecked());
    expect(within(ada).getByText('A form to sign before paying.')).toBeOnTheScreen();
    fireEvent.press(screen.getByRole('button', { name: 'Continue with Ada' }));
    await screen.findByTestId('review-total');
    expect(screen.getByTestId('review-hold')).toHaveProp(
      'accessibilityLabel',
      "Sign the form below to hold Ada's place",
    );
    const forms = await screen.findByTestId('review-forms');
    expect(within(forms).getByText('Youth waiver')).toBeOnTheScreen();
    expect(within(forms).getByRole('button', { name: 'Sign Youth waiver' })).toBeEnabled();
    // It is something to sign, not a failure.
    expect(screen.queryByText(/not eligible/i)).toBeNull();
  });

  it('SPK-REG-011, SPK-UX-003: an adult who may register but not sign for the child is told which waiver waits and who can sign it, never a dead end', async () => {
    const { routes: r } = routes({
      ...waiverToSign(),
      'GET /offerings/{id}/required-waivers': {
        status: 200,
        body: {
          offeringId: IDS.offering,
          waivers: [
            {
              policyKey: 'youth-waiver',
              enforcement: 'block',
              currentVersion: {
                policyVersionId: IDS.ack,
                version: 1,
                title: 'Youth waiver',
                effectiveFrom: inMinutes(-60),
              },
            },
          ],
        },
      },
      // Reading a child's waivers takes `complete_forms`; anyone else gets "not found" (§4.10).
      'GET /people/{id}/waivers': { status: 404, body: apiErrorBody('NOT_FOUND') },
    });
    const app = createRegistrationTestApp({ routes: r });
    await toReview(app);
    const forms = await screen.findByTestId('review-forms');
    expect(within(forms).getByText('Youth waiver')).toBeOnTheScreen();
    fireEvent.press(within(forms).getByRole('button', { name: 'Sign Youth waiver' }));
    expect(
      await screen.findByText(
        /A guardian with permission to complete forms must accept it, or bring a signed paper/,
      ),
    ).toBeOnTheScreen();
  });

  it('SPK-REG-011: a waiver this adult may not read is not asked for once the place is held (another parent signed it)', async () => {
    const { routes: r } = routes({
      ...waiverToSign(),
      'GET /people/{id}/waivers': { status: 404, body: apiErrorBody('NOT_FOUND') },
      ...cartRoutes({ lines: [] }),
    });
    const app = createRegistrationTestApp({ routes: r });
    await toReview(app);
    await waitFor(() =>
      expect(screen.getByTestId('review-hold')).toHaveProp(
        'accessibilityLabel',
        "Ada's place held for 15:00",
      ),
    );
    expect(screen.queryByTestId('review-forms')).toBeNull();
    expect(screen.queryByText(/Sign the forms above/)).toBeNull();
  });

  it('SPK-REG-011: a waiver whose wording was withdrawn cannot be signed, so it does not keep the family from paying', async () => {
    let read = 0;
    const { routes: r } = routes({
      ...waiverToSign('no_version_in_force', () => (read += 1)),
      ...cartRoutes({ lines: [] }),
    });
    const app = createRegistrationTestApp({ routes: r });
    await toReview(app);
    await waitFor(() => expect(read).toBeGreaterThan(0));
    await waitFor(() => expect(screen.getByTestId('review-pay')).toBeEnabled());
    expect(screen.queryByTestId('review-forms')).toBeNull();
  });

  it('SPK-REG-008, SPK-UX-003: a full activity with a waiver to sign says it is full; it never offers to hold a place', async () => {
    const { routes: r } = routes({
      ...waiverToSign(),
      'GET /offering-availability': {
        status: 200,
        body: {
          items: [
            { offeringId: IDS.offering, status: 'full', unit: 'seats', capacity: 12, remaining: 0 },
          ],
          unavailableOfferingIds: [],
        },
      },
    });
    const app = createRegistrationTestApp({ routes: r });
    render(<RegisterFlowScreen offeringId={IDS.offering} personId={IDS.childA} />, {
      wrapper: app.wrapper,
    });
    await waitFor(() => expect(screen.getByRole('checkbox', { name: /^Ada/ })).toBeChecked());
    fireEvent.press(screen.getByRole('button', { name: 'Continue with Ada' }));
    expect(
      await screen.findByText(
        'This activity is full. Sign the form below, then you can join the waitlist',
      ),
    ).toBeOnTheScreen();
    expect(screen.queryByText(/to hold Ada's place/)).toBeNull();
  });

  it('SPK-PAY-003 (1f row 6): a code is re-quoted and shown in green with ✕; an unknown code reads "That code isn\'t valid for this activity."', async () => {
    const { routes: r } = routes();
    const app = createRegistrationTestApp({ routes: r });
    await toReview(app);
    fireEvent.press(screen.getByRole('button', { name: 'Have a promo code?' }));
    fireEvent.changeText(screen.getByTestId('promo-code'), 'NOPE');
    fireEvent.press(screen.getByRole('button', { name: 'Apply' }));
    expect(await screen.findByText(/That code isn't valid for this activity\./)).toBeOnTheScreen();
    fireEvent.changeText(screen.getByTestId('promo-code'), 'FRIENDS12');
    fireEvent.press(screen.getByRole('button', { name: 'Apply' }));
    expect(await screen.findByText('Friends of the park · FRIENDS12')).toBeOnTheScreen();
    expect(within(screen.getByTestId('review-total')).getByText('$113.00')).toBeOnTheScreen();
    fireEvent.press(screen.getByRole('button', { name: 'Remove code FRIENDS12' }));
    await waitFor(() =>
      expect(within(screen.getByTestId('review-total')).getByText('$125.00')).toBeOnTheScreen(),
    );
  });

  it('SPK-PAY-009: the family’s registration credit is used by itself, shown as a line, and can be kept for later; no other credit is offered', async () => {
    const usable = credit({ ownerPersonId: IDS.parent, remainingMinor: 4000 });
    const { routes: r } = routes({
      'GET /credits': {
        status: 200,
        body: {
          items: [
            usable,
            credit({ id: IDS.quote, permittedUses: ['obligation'], remainingMinor: 9900 }),
            credit({ id: IDS.basket, status: 'pending_approval', remainingMinor: 9900 }),
          ],
          nextCursor: null,
        },
      },
      'POST /registration-quotes': (req: FakeRequest) => {
        const used = ((req.body as { creditIds?: string[] }).creditIds ?? []).length > 0;
        return fakeResponse(
          201,
          quote({
            lines: [quoteLine({ discounts: [], discountMinor: 0, totalMinor: 12500 })],
            discounts: [],
            totalMinor: 12500,
            creditsAppliedMinor: used ? 4000 : 0,
            dueNowMinor: used ? 8500 : 12500,
          }),
        );
      },
    });
    const app = createRegistrationTestApp({ routes: r });
    await toReview(app);
    const use = screen.getByRole('switch', { name: 'Use your credit ($40.00)' });
    expect(use).toBeChecked();
    expect(screen.getByLabelText('Your credit, −$40.00')).toBeOnTheScreen();
    expect(screen.getByLabelText('Due now, $85.00')).toBeOnTheScreen();
    expect(app.fake.requests.find((q) => q.route === '/credits')?.query).toMatchObject({
      ownerPersonId: IDS.parent,
    });
    const bodies = () =>
      app.fake.requests.filter((q) => q.route === '/registration-quotes').map((q) => q.body);
    expect(bodies()).toEqual([{ basketId: IDS.basket, discountCodes: [], creditIds: [usable.id] }]);
    fireEvent.press(use);
    await waitFor(() => expect(bodies()).toHaveLength(2));
    await waitFor(() => expect(screen.queryByLabelText('Due now, $85.00')).toBeNull());
    expect(bodies()[1]).toEqual({ basketId: IDS.basket, discountCodes: [] });
    expect(screen.getByRole('switch', { name: 'Use your credit ($40.00)' })).not.toBeChecked();
  });

  it("SPK-PAY-007, §4.9 (1f row 7): Pay is never optimistic, carries an Idempotency-Key and opens Done on the API's answer", async () => {
    let release: (() => void) | null = null;
    const answered = new Promise<void>((resolve) => (release = resolve));
    const { routes: r } = routes({
      'POST /registration-checkouts': async () => {
        await answered;
        return fakeResponse(201, checkout());
      },
    });
    const app = createRegistrationTestApp({ routes: r });
    await toReview(app);
    const pay = await screen.findByRole('button', { name: 'Pay $125.00' });
    await waitFor(() => expect(pay).toBeEnabled());
    fireEvent.press(pay);
    expect(await screen.findByRole('button', { name: 'Paying…' })).toBeOnTheScreen();
    expect(mockRouter.replace).not.toHaveBeenCalled();
    const request = app.fake.requests.find((q) => q.route === '/registration-checkouts');
    expect(request?.headers['idempotency-key']).toBeTruthy();
    await act(async () => release?.());
    await waitFor(() =>
      expect(mockRouter.replace).toHaveBeenCalledWith(`/registration/outcome/${IDS.checkout}`),
    );
  });

  it('SPK-REG-006, SPK-PAY-012: where the app can take a card, reserving to pay at the desk is the second choice; reserving ends the flow in the cart', async () => {
    let reserved = false;
    const { routes: r } = routes({
      'GET /baskets/{id}/desk-reservation': { status: 200, body: deskOption() },
      'POST /baskets/{id}/reserve-for-desk': () => {
        reserved = true;
        return fakeResponse(200, basket({ status: 'held', deskReservation: deskReservation() }));
      },
    });
    const app = createRegistrationTestApp({ routes: r });
    await toReview(app);
    expect(screen.getByTestId('review-pay')).toBeOnTheScreen();
    const reserve = await screen.findByRole('button', { name: 'Reserve and pay at the desk' });
    await waitFor(() => expect(reserve).toBeEnabled());
    fireEvent.press(reserve);
    await waitFor(() =>
      expect(mockRouter.replace).toHaveBeenCalledWith(`/registration/basket/${IDS.basket}`),
    );
    expect(reserved).toBe(true);
    expect(app.fake.requests.some((q) => q.route === '/registration-checkouts')).toBe(false);
  });

  it('SPK-PAY-007: a payment with no answer reads "Do not pay again" and is never shown as failed', async () => {
    const { routes: r } = routes({
      'POST /registration-checkouts': () =>
        fakeResponse(503, apiErrorBody('INTEGRATION_UNAVAILABLE')),
    });
    const app = createRegistrationTestApp({ routes: r });
    await toReview(app);
    const pay = await screen.findByRole('button', { name: 'Pay $125.00' });
    await waitFor(() => expect(pay).toBeEnabled());
    fireEvent.press(pay);
    expect(
      await screen.findByText('Payment outcome being confirmed. Do not pay again.'),
    ).toBeOnTheScreen();
    expect(screen.getByRole('button', { name: 'Pay $125.00' })).toBeDisabled();
  });

  it('SPK-AT-005 (4e, tour issue 3): full when the place was to be held: "You weren\'t charged." first, the waitlist one tap away; joining it leaves the flow without "Leave registration?" and takes the line out of the cart', async () => {
    const { routes: r } = routes({
      'POST /baskets/{id}/lines/{lineId}/remove': { status: 200, body: basket({ lines: [] }) },
      'POST /baskets/{id}/hold': () => fakeResponse(409, apiErrorBody('CAPACITY_UNAVAILABLE')),
      'GET /offering-availability': {
        status: 200,
        body: {
          items: [
            { offeringId: IDS.offering, status: 'full', unit: 'seats', capacity: 20, remaining: 0 },
          ],
          unavailableOfferingIds: [],
        },
      },
      'POST /waitlist-entries': { status: 201, body: { id: IDS.entry } },
    });
    const app = createRegistrationTestApp({ routes: r });
    render(<RegisterFlowScreen offeringId={IDS.offering} personId={IDS.childA} />, {
      wrapper: app.wrapper,
    });
    await waitFor(() => expect(screen.getByRole('checkbox', { name: /^Ada/ })).toBeChecked());
    fireEvent.press(screen.getByRole('button', { name: 'Continue with Ada' }));
    expect(await screen.findByText("You weren't charged.")).toBeOnTheScreen();
    // Nothing was being paid: the sheet never says "while you were paying".
    expect(screen.queryByText(/while you were paying/)).toBeNull();
    expect(screen.getByText(/No place is free to hold for you right now\./)).toBeOnTheScreen();
    expect(screen.getByRole('radio', { name: /^Join the waitlist/ })).toBeChecked();
    expect(app.fake.requests.some((q) => q.route === '/registration-checkouts')).toBe(false);
    fireEvent.press(screen.getByTestId('last-place-go'));
    await waitFor(() =>
      expect(mockRouter.replace).toHaveBeenCalledWith(`/registration/waitlist/${IDS.entry}`),
    );
    const join = app.fake.requests.find((q) => q.route === '/waitlist-entries');
    expect(join?.body).toMatchObject({ offeringId: IDS.offering, participantPersonId: IDS.childA });
    // The waitlisted line left the cart.
    expect(app.fake.requests.some((q) => q.route === '/baskets/{id}/lines/{lineId}/remove')).toBe(
      true,
    );
    // Leaving now is not asked about: the flow is finished.
    const beforeRemove = (
      mockNavigation.addListener.mock.calls as unknown as [string, (e: unknown) => void][]
    )
      .filter(([name]) => name === 'beforeRemove')
      .at(-1)?.[1];
    const event = { preventDefault: jest.fn(), data: { action: { type: 'REPLACE' } } };
    beforeRemove?.(event);
    expect(event.preventDefault).not.toHaveBeenCalled();
  });

  it("SPK-PAY-014, SPK-REG-012 (QA M-2) on a cart's Review: when what a line chose is full, the waitlist is joined for exactly that choice", async () => {
    const day = '0192f1a0-0000-7000-8000-0000000000d1';
    const chosen = line({
      priceTierId: '0192f1a0-0000-7000-8000-0000000000f1',
      selectedSessionIds: [day],
      addons: [
        {
          addonId: '0192f1a0-0000-7000-8000-0000000000a1',
          code: 'lunch',
          name: 'Lunch',
          selection: 'per_session',
          sessionIds: [day],
          priceMinor: 900,
          currency: 'USD',
          quantity: 1,
        },
      ],
      uniform: {
        offeringUniformId: '0192f1a0-0000-7000-8000-0000000000b1',
        itemKey: 'kit',
        name: 'Camp kit',
        size: 'YM',
        priceMinor: 2500,
        currency: 'USD',
        returningHolderFree: false,
        heldUniformOrderId: null,
      },
    });
    const app = createRegistrationTestApp({
      routes: {
        ...familyRoutes(),
        'GET /baskets/{id}': { status: 200, body: basket({ lines: [chosen] }) },
        'GET /offerings/{id}': { status: 200, body: offering() },
        'GET /acknowledgments': { status: 200, body: [] },
        'POST /baskets/{id}/hold': () => fakeResponse(409, apiErrorBody('CAPACITY_UNAVAILABLE')),
        'GET /offering-availability': {
          status: 200,
          body: {
            items: [
              {
                offeringId: IDS.offering,
                status: 'full',
                unit: 'seats',
                capacity: 20,
                remaining: 0,
              },
            ],
            unavailableOfferingIds: [],
          },
        },
        'POST /waitlist-entries': { status: 201, body: { id: IDS.entry } },
      },
    });
    render(<ReviewScreen basketId={IDS.basket} />, { wrapper: app.wrapper });
    expect(await screen.findByText("You weren't charged.")).toBeOnTheScreen();
    fireEvent.press(screen.getByTestId('last-place-go'));
    await waitFor(() =>
      expect(app.fake.requests.find((r) => r.route === '/waitlist-entries')?.body).toEqual({
        offeringId: IDS.offering,
        participantPersonId: IDS.childA,
        intent: 'youth',
        preferences: {},
        priceTierId: '0192f1a0-0000-7000-8000-0000000000f1',
        selectedSessionIds: [day],
        addons: [{ addonId: '0192f1a0-0000-7000-8000-0000000000a1', sessionIds: [day] }],
        uniform: { offeringUniformId: '0192f1a0-0000-7000-8000-0000000000b1', size: 'YM' },
      }),
    );
  });

  it('SPK-PAY-007, SPK-UX-001: a cart whose payment already started is never priced or paid again; Review leads to that payment', async () => {
    const app = createRegistrationTestApp({
      progress: { pendingCheckoutQuoteId: IDS.quote },
      routes: {
        ...familyRoutes(),
        'GET /baskets/{id}': { status: 200, body: basket({ status: 'checking_out' }) },
        'GET /offerings/{id}': { status: 200, body: offering() },
        'GET /acknowledgments': { status: 200, body: [] },
        'GET /me/registration-checkouts': {
          status: 200,
          body: { items: [checkout({ status: 'awaiting_payment' })], nextCursor: null },
        },
      },
    });
    render(<ReviewScreen basketId={IDS.basket} />, { wrapper: app.wrapper });
    fireEvent.press(
      await screen.findByRole('button', { name: 'See your payment and registration' }),
    );
    expect(mockRouter.replace).toHaveBeenCalledWith(`/registration/outcome/${IDS.checkout}`);
    expect(app.fake.requests.some((r) => r.route === '/registration-quotes')).toBe(false);
    expect(app.fake.requests.some((r) => r.route === '/baskets/{id}/hold')).toBe(false);
  });

  it('SPK-REG-006 (family walkthrough issue 26): a taken waitlist place says it is held while you pay, with the hold\'s own countdown, never "until the offer ends"', async () => {
    const app = createRegistrationTestApp({
      routes: {
        ...familyRoutes(),
        'GET /baskets/{id}': {
          status: 200,
          body: basket({
            status: 'held',
            holdExpiresAt: inMinutes(10),
            lines: [line({ outcome: 'held' })],
          }),
        },
        'GET /offerings/{id}': { status: 200, body: offering() },
        'GET /acknowledgments': { status: 200, body: [] },
        'GET /me/registration-checkouts': { status: 200, body: { items: [], nextCursor: null } },
        'POST /registration-quotes': { status: 201, body: quote() },
      },
    });
    render(<ReviewScreen basketId={IDS.basket} offerEndsAt={null} />, { wrapper: app.wrapper });
    expect(
      await screen.findByLabelText(/^Ada's place held for \d+:\d\d while you pay$/u),
    ).toBeOnTheScreen();
    expect(screen.queryByText(/until the offer ends/)).toBeNull();
  });
});
