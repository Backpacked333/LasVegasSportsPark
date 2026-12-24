/**
 * Staff S 4b: approving a family's refund request (SPK-REG-010, SPK-PAY-008, SPK-PAY-009,
 * SPK-SUPPORT-002, §4.9 money never optimistic).
 */
import { apiErrorBody, fakeResponse } from '@sportspark/api-client/testing';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { FACILITY_A, createTestApp, mePermissions, staffMe } from '../../../../testing/test-app';
import { expectNothingUndecided } from '../../../../testing/decisions';

const CASE = '0192f1a0-0000-7000-8000-00000000ca5e';
const ENROLLMENT = '0192f1a0-0000-7000-8000-00000000e001';
const PAYMENT = '0192f1a0-0000-7000-8000-00000000fa11';
const OFFERING = '0192f1a0-0000-7000-8000-0000000000f1';
const DANA = '0192f1a0-0000-7000-8000-00000000da11';
const MAYA = '0192f1a0-0000-7000-8000-00000000aa01';
const NEXT = '0192f1a0-0000-7000-8000-00000000aa02';
const ENTRY = '0192f1a0-0000-7000-8000-00000000ee01';

const request = {
  id: CASE,
  facilityId: null,
  category: 'payment',
  priority: 'normal',
  status: 'open',
  title: 'Cancel a week: Winter Break Camp · week 2',
  description: "We're travelling Dec 29 after all — can we drop week 2?",
  subject: { personId: MAYA, householdId: null, canonicalPersonId: MAYA },
  owner: null,
  relatedRecords: [
    { type: 'enrollment', id: ENROLLMENT },
    { type: 'payment_attempt', id: PAYMENT },
  ],
  origin: null,
  dueAt: null,
  overdue: false,
  resolution: null,
  resolvedAt: null,
  closedAt: null,
  openedBy: { kind: 'customer', accountId: null, personId: DANA, actorLabel: 'Dana' },
  openedVia: 'customer',
  allowedEvents: ['resolve'],
  revision: 3,
  createdAt: '2026-10-24T16:12:00.000Z',
  updatedAt: '2026-10-24T16:12:00.000Z',
  events: [],
  actions: [],
};

function preview(
  refundMinor: number,
  basis: { placeMinor: number; addonsMinor: number; uniformMinor: number } = {
    placeMinor: 11_600,
    addonsMinor: 0,
    uniformMinor: 0,
  },
) {
  return {
    enrollmentId: ENROLLMENT,
    status: 'confirmed',
    existing: {
      offeringId: OFFERING,
      offeringName: 'Winter Break Camp · week 2',
      startsOn: '2026-12-29',
      endsOn: '2027-01-02',
      entitlementDefinitionId: null,
      price: {
        priceRuleId: '0192f1a0-0000-7000-8000-00000000ab01',
        basePriceMinor: 11_600,
        currency: 'USD',
        chargeLines: [],
      },
    },
    affectedDates: { startsOn: '2026-12-29', endsOn: '2027-01-02' },
    capacity: { released: [] },
    cancellationPolicyVersionId: null,
    financialConsequence: {
      kind: 'refund',
      amountMinor: refundMinor,
      currency: 'USD',
      explanation: 'full refund until Dec 8',
      policyVersionId: null,
      basis,
    },
    requiredApproval: false,
    permitted: true,
  };
}

function routes(options: { refundMinor?: number; roles?: string[]; refund?: boolean } = {}) {
  const names = [DANA, MAYA, NEXT].map((id, i) => ({
    personId: id,
    canonicalPersonId: id,
    givenName: ['Dana', 'Maya', 'Ava'][i],
    familyName: ['Ortiz', 'Ortiz', 'Kim'][i],
    displayName: ['Dana Ortiz', 'Maya Ortiz', 'Ava Kim'][i],
    kind: i === 0 ? 'adult' : 'child',
  }));
  const me = staffMe();
  (me.body.principal as { staffRoles: string[] }).staffRoles = options.roles ?? [
    'finance_operator',
  ];
  return {
    'GET /me': me,
    'GET /me/permissions': mePermissions({
      actions: options.refund === false ? [] : ['finance.refund', 'finance.issue_credit'],
    }),
    'GET /cases/{id}': { status: 200, body: request },
    'GET /enrollments/{id}/cancellation-preview': {
      status: 200,
      body: preview(options.refundMinor ?? 10_440),
    },
    'GET /enrollments/{id}': {
      status: 200,
      body: { id: ENROLLMENT, revision: 4, payerPersonId: DANA, status: 'confirmed' },
    },
    'GET /payments/{id}': { status: 200, body: { id: PAYMENT, status: 'succeeded' } },
    'GET /waitlist-entries': {
      status: 200,
      body: [{ id: ENTRY, participantPersonId: NEXT, status: 'waiting', position: 1 }],
    },
    'GET /person-names': { status: 200, body: { items: names } },
    'POST /enrollments/{id}/cancel': { status: 200, body: { id: ENROLLMENT } },
    'POST /cases/{id}/request-refund': {
      status: 201,
      body: { case: request, action: { status: 'succeeded' } },
    },
    'POST /credits': { status: 201, body: { id: 'c' } },
    'POST /waitlist-entries/{id}/offer': { status: 201, body: { id: ENTRY } },
    'POST /cases/{id}/transition': { status: 200, body: request },
  } as NonNullable<Parameters<typeof createTestApp>[0]>['routes'];
}

describe('S 4b refund request', () => {
  it('S 4b SPK-REG-013 (PA-19): where the queue offers a freed place by itself, Refund sends no offer of its own and says where the place goes', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...routes(),
        'GET /waitlist-settings': {
          status: 200,
          body: {
            autoOfferNext: true,
            storedAutoOfferNext: true,
            rulesEnabled: true,
            canChange: false,
            offerHours: 48,
            extension: { stepsHours: [12, 24], maxExtensions: 2, maxTotalHours: 48 },
            changedAt: null,
            revision: 0,
          },
        },
      },
    });
    render(app.at(`/finance/refund-requests/${CASE}`));
    expect(
      await screen.findByText(/The place goes to the next family by itself/),
    ).toHaveTextContent('Ava Kim is next');
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: 'Refund $104.40' }));
    expect(await screen.findByText(/Refund of \$104.40 sent to the card/)).toBeInTheDocument();
    expect(app.fake.requests.filter((r) => r.method === 'POST').map((r) => r.route)).toEqual([
      '/enrollments/{id}/cancel',
      '/cases/{id}/request-refund',
      '/cases/{id}/transition',
    ]);
  });

  it('S 4b SPK-REG-010: the amount is worked out (item, what the policy keeps, the policy) and Refund cancels, refunds through the case, offers the place and tells the family', async () => {
    const user = userEvent.setup();
    const app = createTestApp({ routes: routes() });
    render(app.at(`/finance/refund-requests/${CASE}`));

    expect(
      await screen.findByRole('heading', { name: 'Refund request · Dana Ortiz' }),
    ).toBeVisible();
    expect(await screen.findByText('$116.00')).toBeInTheDocument();
    expect(screen.getByText('−$11.60')).toBeInTheDocument();
    expect(screen.getByText(/full refund until Dec 8/)).toBeInTheDocument();
    expect(await screen.findByText(/Ava Kim is next/)).toBeInTheDocument();
    // A credit is the amount worked out: no bonus is shown that nobody would get.
    expect(screen.queryByText(/bonus/)).toBeNull();
    expectNothingUndecided();

    await user.click(await screen.findByRole('button', { name: 'Refund $104.40' }));
    expect(await screen.findByText(/Refund of \$104.40 sent to the card/)).toBeInTheDocument();
    const order = app.fake.requests.filter((r) => r.method === 'POST').map((r) => r.route);
    expect(order).toEqual([
      '/enrollments/{id}/cancel',
      '/cases/{id}/request-refund',
      '/waitlist-entries/{id}/offer',
      '/cases/{id}/transition',
    ]);
    const refund = app.fake.requests.find((r) => r.route === '/cases/{id}/request-refund');
    expect(refund?.body).toEqual(
      expect.objectContaining({ paymentAttemptId: PAYMENT, amountMinor: 10_440 }),
    );
    expect(refund?.headers['idempotency-key']).toBeTruthy();
    const cancel = app.fake.requests.find((r) => r.route === '/enrollments/{id}/cancel');
    expect(cancel?.body).toEqual(
      expect.objectContaining({
        expectedRevision: 4,
        acceptedConsequence: { kind: 'refund', amountMinor: 10_440, currency: 'USD' },
      }),
    );
  });

  it('S 4b SPK-PAY-014 (tour issue 2-11): add-ons bought with the place are listed, and what is kept is the share of place and add-ons the refund leaves', async () => {
    // The tour's camp week: $145.00 place and $40.00 of early drop-off, half back: $92.50 back
    // and $92.50 kept (never "$145.00, −$52.50 kept").
    const base = routes();
    const app = createTestApp({
      routes: {
        ...base,
        'GET /enrollments/{id}/cancellation-preview': {
          status: 200,
          body: preview(9_250, { placeMinor: 14_500, addonsMinor: 4_000, uniformMinor: 0 }),
        },
      },
    });
    render(app.at(`/finance/refund-requests/${CASE}`));
    expect(await screen.findByText('$145.00')).toBeInTheDocument();
    expect(screen.getByText('Add-ons bought with the place')).toBeInTheDocument();
    expect(screen.getByText('$40.00')).toBeInTheDocument();
    expect(screen.getByText('−$92.50')).toBeInTheDocument();
    expect(screen.queryByText('−$52.50')).toBeNull();
    expect(await screen.findByRole('button', { name: 'Refund $92.50' })).toBeInTheDocument();
  });

  it('S 4b: "Change amount" requires a note before anything can be sent', async () => {
    const user = userEvent.setup();
    const app = createTestApp({ routes: routes() });
    render(app.at(`/finance/refund-requests/${CASE}`));
    await user.click(await screen.findByRole('button', { name: 'Change amount' }));
    const amount = screen.getByLabelText('Amount');
    await user.clear(amount);
    await user.type(amount, '90');
    expect(screen.getByRole('button', { name: 'Refund $90.00' })).toBeDisabled();
    await user.type(screen.getByLabelText('Note (required)'), 'Kept one day of camp');
    expect(screen.getByRole('button', { name: 'Refund $90.00' })).toBeEnabled();
    expect(app.fake.requests.filter((r) => r.method === 'POST')).toEqual([]);
  });

  it('S 4b: over $200 needs a manager, and a role without finance.refund is told to ask one', async () => {
    const user = userEvent.setup();
    const app = createTestApp({ routes: routes({ refundMinor: 25_000 }) });
    render(app.at(`/finance/refund-requests/${CASE}`));
    expect(await screen.findByText('Over $200 needs a manager.')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Refund $250.00' })).toBeDisabled();
    await user.click(screen.getByRole('radio', { name: /Family credit/ }));
    expect(screen.getByRole('button', { name: 'Credit $250.00' })).toBeDisabled();

    const desk = createTestApp({ routes: routes({ refund: false }) });
    render(desk.at(`/finance/refund-requests/${CASE}`));
    expect(
      await screen.findByText('Refunds are a finance command: ask a manager.'),
    ).toBeInTheDocument();
  });

  it('S 4b: a general manager approves over $200; declining needs a note, and staff are told that the family does not see it', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({ refundMinor: 25_000, roles: ['general_manager'] }),
    });
    render(app.at(`/finance/refund-requests/${CASE}`));
    expect(await screen.findByRole('button', { name: 'Refund $250.00' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: 'Decline' }));
    expect(screen.getByRole('button', { name: 'Decline request' })).toBeDisabled();
    await user.type(
      screen.getByLabelText('Why it is declined (for staff; the family does not see it)'),
      'The week has started.',
    );
    await user.click(screen.getByRole('button', { name: 'Decline request' }));
    await waitFor(() =>
      expect(app.fake.requests.find((r) => r.route === '/cases/{id}/transition')?.body).toEqual(
        expect.objectContaining({
          event: 'resolve',
          resolution: { kind: 'no_action_needed', summary: 'The week has started.' },
        }),
      ),
    );
    expect(await screen.findByText(/not your note: call or email them to say why/)).toBeVisible();
  });

  it.each([
    {
      kind: 'cash',
      choice: /In cash · \$104\.40/,
      number: null,
      reference: 'Cash handed back at the front desk',
      said: '$104.40 was given back in cash.',
    },
    {
      kind: 'external_terminal',
      choice: /To the card, on our terminal · \$104\.40/,
      number: { label: /^Refund slip number/, value: 'R-12' },
      reference: 'R-12',
      said: '$104.40 was given back to the card, on our terminal.',
    },
  ])(
    'SPK-PAY-008: a place paid at the desk ($kind) is given back the way it was paid and settles the cancellation',
    async ({ kind, choice, number, reference, said }) => {
      const user = userEvent.setup();
      const ORDER = '0192f1a0-0000-7000-8000-00000000fb01';
      const TENDER = '0192f1a0-0000-7000-8000-00000000fb02';
      const base = routes();
      const app = createTestApp({
        routes: {
          ...base,
          'GET /me/permissions': mePermissions({
            actions: ['finance.refund', 'finance.issue_credit', 'finance.read_tenders'],
          }),
          // The family's request names the place only: there never was a payment in the app.
          'GET /cases/{id}': {
            status: 200,
            body: { ...request, relatedRecords: [{ type: 'enrollment', id: ENROLLMENT }] },
          },
          'GET /enrollments/{id}': {
            status: 200,
            body: {
              id: ENROLLMENT,
              revision: 4,
              payerPersonId: DANA,
              status: 'confirmed',
              orderRef: ORDER,
            },
          },
          'GET /cash-tenders': {
            status: 200,
            body: {
              items: [
                {
                  id: TENDER,
                  tenderKind: kind,
                  facilityId: FACILITY_A,
                  amountMinor: 11_600,
                  refundableMinor: 11_600,
                  currency: 'USD',
                },
              ],
              nextCursor: null,
            },
          },
          'POST /cash-tenders/{id}/refunds': { status: 201, body: { id: TENDER } },
        },
      });
      render(app.at(`/finance/refund-requests/${CASE}`));
      expect(await screen.findByRole('radio', { name: choice })).toBeChecked();
      const give = screen.getByRole('button', { name: 'Give back $104.40' });
      if (number) {
        // The number that finds the refund again is needed before anything is sent.
        expect(give).toBeDisabled();
        await user.type(screen.getByLabelText(number.label), number.value);
      }
      await user.click(give);
      expect(
        await screen.findByText(/\$104\.40 recorded as given back.*gets a message about it/),
      ).toBeInTheDocument();
      const posts = app.fake.requests.filter((r) => r.method === 'POST');
      expect(posts.map((r) => r.route)).toEqual([
        '/enrollments/{id}/cancel',
        '/cash-tenders/{id}/refunds',
        '/waitlist-entries/{id}/offer',
        '/cases/{id}/transition',
      ]);
      expect(posts[1]?.body).toEqual({
        amountMinor: 10_440,
        from: 'payment',
        facilityId: FACILITY_A,
        evidence: { reference },
        settlesEnrollmentId: ENROLLMENT,
        reason: 'Refund as the cancellation policy allows',
      });
      // SPK-SUPPORT-003: no finished command is on the request, so the API would refuse
      // "something was done" and the request would stay open (`refund-request.spec.ts`).
      expect(posts[3]?.body).toMatchObject({
        resolution: { kind: 'information_provided', summary: said },
      });
    },
  );

  it('says when no payment was found for the place at all; a credit is still possible', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...routes(),
        'GET /cases/{id}': {
          status: 200,
          body: { ...request, relatedRecords: [{ type: 'enrollment', id: ENROLLMENT }] },
        },
      },
    });
    render(app.at(`/finance/refund-requests/${CASE}`));
    expect(await screen.findByText(/No payment was found for this place/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Refund $104.40' })).toBeDisabled();
    await user.click(screen.getByRole('radio', { name: /Family credit/ }));
    expect(screen.getByRole('button', { name: 'Credit $104.40' })).toBeEnabled();
  });

  it('SPK-PAY-009: after a credit, staff read that no message about it goes to the family', async () => {
    const user = userEvent.setup();
    const app = createTestApp({ routes: routes() });
    render(app.at(`/finance/refund-requests/${CASE}`));
    await user.click(await screen.findByRole('radio', { name: /Family credit/ }));
    await user.click(screen.getByRole('button', { name: 'Credit $104.40' }));
    expect(
      await screen.findByText(
        /credit of \$104\.40 issued.*no message about it is sent, and the message that the place is canceled speaks of a refund: call or email them/,
      ),
    ).toBeVisible();
  });

  const FOLLOW_UP = '0192f1a0-0000-7000-8000-00000000fc01';
  const followUp = {
    'GET /exceptions': {
      status: 200,
      body: { items: [{ id: FOLLOW_UP, status: 'open', revision: 3 }], nextCursor: null },
    },
    'POST /exceptions/{id}/resolve': { status: 200, body: { id: FOLLOW_UP } },
  };

  it.each([
    { choice: /Family credit/, button: 'Credit $104.40', said: /^Family credit of \$104\.40/ },
    { choice: /To the card/, button: 'Refund $104.40', said: /^Refund of \$104\.40 made/ },
  ])(
    '§4.7 invariant 12, SPK-PAY-009: $button also ends finance’s item about the place, so nobody pays it twice',
    async ({ choice, button, said }) => {
      const user = userEvent.setup();
      const app = createTestApp({ routes: { ...routes(), ...followUp } });
      render(app.at(`/finance/refund-requests/${CASE}`));
      await user.click(await screen.findByRole('radio', { name: choice }));
      await user.click(screen.getByRole('button', { name: button }));
      await screen.findByText(/The family (sees|gets)/);
      const asked = app.fake.requests.find((r) => r.route === '/exceptions');
      expect(asked?.query).toMatchObject({
        affectedType: 'enrollment',
        affectedId: ENROLLMENT,
        categories: 'enrollment.cancellation_consequence_pending',
      });
      const settled = app.fake.requests.find((r) => r.route === '/exceptions/{id}/resolve');
      expect(settled?.body).toEqual({ expectedRevision: 3, reason: expect.stringMatching(said) });
    },
  );

  it('SPK-PAY-008, SPK-SUPPORT-003: a refund the card service refuses is not said to be sent, the request stays open, and a credit can be given instead', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...routes(),
        ...followUp,
        'POST /cases/{id}/request-refund': {
          status: 201,
          body: {
            case: request,
            action: { status: 'failed', error: { code: 'REFUND_NOT_EFFECTIVE' } },
          },
        },
      },
    });
    render(app.at(`/finance/refund-requests/${CASE}`));
    await user.click(await screen.findByRole('button', { name: 'Refund $104.40' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'refused the refund of $104.40: no money went back',
    );
    expect(screen.queryByText(/sent to the card/)).toBeNull();
    const posts = () => app.fake.requests.filter((r) => r.method === 'POST').map((r) => r.route);
    expect(posts()).toEqual(['/enrollments/{id}/cancel', '/cases/{id}/request-refund']);

    await user.click(screen.getByRole('radio', { name: /Family credit/ }));
    await user.click(screen.getByRole('button', { name: 'Credit $104.40' }));
    expect(await screen.findByText(/credit of \$104\.40 issued/)).toBeVisible();
    expect(posts().slice(2)).toEqual([
      '/credits',
      '/exceptions/{id}/resolve',
      '/waitlist-entries/{id}/offer',
      '/cases/{id}/transition',
    ]);
  });

  it('SPK-SUPPORT-003, §4.11: a card refund that is not confirmed yet leaves the request and finance’s item open, and staff are told not to pay it again', async () => {
    // The API refuses to end the request then (`RELATED_RECORD_IN_RECOVERY`, `refund-request.spec.ts`).
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...routes(),
        ...followUp,
        'POST /cases/{id}/request-refund': {
          status: 201,
          body: { case: request, action: { status: 'unknown' } },
        },
      },
    });
    render(app.at(`/finance/refund-requests/${CASE}`));
    await user.click(await screen.findByRole('button', { name: 'Refund $104.40' }));
    const said = await screen.findByText(/sent to the card, but not confirmed yet/);
    expect(said).toHaveTextContent('do not pay it again. This request stays open');
    expect(app.fake.requests.filter((r) => r.method === 'POST').map((r) => r.route)).toEqual([
      '/enrollments/{id}/cancel',
      '/cases/{id}/request-refund',
      '/waitlist-entries/{id}/offer',
    ]);
    expect(screen.getByRole('button', { name: 'Refund $104.40' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Decline' })).toBeDisabled();
  });

  /** What the API answers about the place once it is canceled. */
  const canceledPlace = {
    'GET /enrollments/{id}/cancellation-preview': {
      status: 200,
      body: { ...preview(10_440), status: 'canceled', permitted: false },
    },
  };

  it.each([
    { refund: 'unknown', said: /a card refund for this request is not confirmed yet: do not pay/ },
    { refund: 'succeeded', said: /a card refund was made for this request: do not pay it again/ },
    { refund: 'failed', said: /already canceled\. Check what was given back.*a task on Today/ },
    { refund: null, said: /already canceled\. Check what was given back.*a task on Today/ },
  ])(
    'SPK-PAY-008, SPK-REG-010: opened again after the place was canceled (card refund: $refund), the page says what is left, never that the policy forbids it',
    async ({ refund, said }) => {
      const app = createTestApp({
        routes: {
          ...routes(),
          ...canceledPlace,
          'GET /cases/{id}': {
            status: 200,
            body: {
              ...request,
              actions: refund ? [{ id: 'a', actionId: 'finance.refund', status: refund }] : [],
            },
          },
        },
      });
      render(app.at(`/finance/refund-requests/${CASE}`));
      expect(await screen.findByText(said)).toBeVisible();
      expect(screen.queryByText(/policy does not permit/)).toBeNull();
      expect(screen.getByRole('button', { name: 'Refund $104.40' })).toBeDisabled();
      expect(screen.getByRole('link', { name: 'Open its support case' })).toHaveAttribute(
        'href',
        `/support/cases/${CASE}`,
      );
    },
  );

  it('SPK-PAY-008: after a refused refund, "Try again" still works once the canceled place was read again', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...routes(),
        'POST /cases/{id}/request-refund': {
          status: 201,
          body: { case: request, action: { status: 'failed' } },
        },
      },
    });
    render(app.at(`/finance/refund-requests/${CASE}`));
    await user.click(await screen.findByRole('button', { name: 'Refund $104.40' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Try again, or give a family credit',
    );

    // As when staff come back to the window: the place is read again, now canceled.
    app.fake.set(
      'GET /enrollments/{id}/cancellation-preview',
      canceledPlace['GET /enrollments/{id}/cancellation-preview'],
    );
    await act(() =>
      app.queryClient.invalidateQueries({
        queryKey: ['api', '/enrollments/{id}/cancellation-preview'],
      }),
    );
    expect(screen.queryByText(/policy does not permit/)).toBeNull();
    app.fake.set('POST /cases/{id}/request-refund', {
      status: 201,
      body: { case: request, action: { status: 'succeeded' } },
    });
    await user.click(screen.getByRole('button', { name: 'Refund $104.40' }));
    expect(await screen.findByText(/Refund of \$104\.40 sent to the card/)).toBeVisible();
    expect(app.fake.requests.filter((r) => r.route === '/enrollments/{id}/cancel')).toHaveLength(1);
  });

  it.each([
    { choice: /To the card/, button: 'Refund $104.40', route: '/cases/{id}/request-refund' },
    { choice: /Family credit/, button: 'Credit $104.40', route: '/credits' },
  ])(
    '§4.9, SPK-PAY-008: when the answer to "$button" is lost, only "Try again" is offered and it finishes the request, so the money is never sent twice',
    async ({ choice, button, route }) => {
      const user = userEvent.setup();
      const app = createTestApp({ routes: { ...routes(), ...followUp } });
      const answer =
        route === '/credits'
          ? { id: 'c' }
          : { case: request, action: { status: 'succeeded' as const } };
      let lost = true;
      app.fake.set(`POST ${route}`, () => {
        if (!lost) return fakeResponse(201, answer);
        lost = false;
        return fakeResponse(500, apiErrorBody('INTERNAL_ERROR'));
      });
      render(app.at(`/finance/refund-requests/${CASE}`));
      await user.click(await screen.findByRole('radio', { name: choice }));
      await user.click(screen.getByRole('button', { name: button }));
      const again = await screen.findByRole('button', { name: 'Try again' });
      // A new amount, the other way of giving back or a second click would be a second payment.
      expect(screen.getByRole('button', { name: button })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Change amount' })).toBeDisabled();
      expect(screen.getByRole('radio', { name: /Family credit/ })).toBeDisabled();
      expect(screen.getByRole('radio', { name: /To the card/ })).toBeDisabled();

      await user.click(again);
      expect(await screen.findByText(/The family (sees|gets)/)).toBeVisible();
      const sent = app.fake.requests.filter((r) => r.route === route);
      expect(sent).toHaveLength(2);
      expect(sent[1]?.headers['idempotency-key']).toBe(sent[0]?.headers['idempotency-key']);
      expect(sent[1]?.body).toEqual(sent[0]?.body);
      expect(app.fake.requests.map((r) => r.route)).toContain('/cases/{id}/transition');
      expect(screen.getByRole('button', { name: button })).toBeDisabled();
    },
  );

  it('§4.9, SPK-PAY-008: when the answer to a desk refund is lost, "Try again" finishes it for the payment it was sent for, although nothing is left to return on it', async () => {
    const user = userEvent.setup();
    const ORDER = '0192f1a0-0000-7000-8000-00000000fb01';
    const TENDER = '0192f1a0-0000-7000-8000-00000000fb02';
    const tender = (refundableMinor: number) => ({
      status: 200,
      body: {
        items: [
          {
            id: TENDER,
            tenderKind: 'cash',
            facilityId: FACILITY_A,
            amountMinor: 10_440,
            refundableMinor,
            currency: 'USD',
          },
        ],
        nextCursor: null,
      },
    });
    const app = createTestApp({
      routes: {
        ...routes(),
        'GET /me/permissions': mePermissions({
          actions: ['finance.refund', 'finance.issue_credit', 'finance.read_tenders'],
        }),
        'GET /cases/{id}': {
          status: 200,
          body: { ...request, relatedRecords: [{ type: 'enrollment', id: ENROLLMENT }] },
        },
        'GET /enrollments/{id}': {
          status: 200,
          body: {
            id: ENROLLMENT,
            revision: 4,
            payerPersonId: DANA,
            status: 'confirmed',
            orderRef: ORDER,
          },
        },
        'GET /cash-tenders': tender(10_440),
      },
    });
    let lost = true;
    app.fake.set('POST /cash-tenders/{id}/refunds', () => {
      if (!lost) return fakeResponse(201, { id: TENDER });
      lost = false;
      // It was recorded; only the answer did not arrive.
      app.fake.set('GET /cash-tenders', tender(0));
      return fakeResponse(500, apiErrorBody('INTERNAL_ERROR'));
    });
    render(app.at(`/finance/refund-requests/${CASE}`));
    await user.click(await screen.findByRole('button', { name: 'Give back $104.40' }));
    const again = await screen.findByRole('button', { name: 'Try again' });
    await waitFor(() =>
      expect(app.fake.requests.filter((r) => r.route === '/cash-tenders')).toHaveLength(3),
    );
    expect(screen.getByRole('button', { name: 'Give back $104.40' })).toBeDisabled();
    expect(screen.queryByText(/nothing to refund/)).toBeNull();

    await user.click(again);
    expect(await screen.findByText(/\$104\.40 recorded as given back in cash/)).toBeVisible();
    const sent = app.fake.requests.filter((r) => r.route === '/cash-tenders/{id}/refunds');
    expect(new Set(sent.map((r) => r.headers['idempotency-key'])).size).toBe(1);
    expect(app.fake.requests.find((r) => r.route === '/cases/{id}/transition')?.body).toMatchObject(
      { resolution: { summary: '$104.40 was given back in cash.' } },
    );
  });

  it('SPK-PAY-009: a registration without a payer is offered no credit, instead of saying that one was issued', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...routes(),
        'GET /enrollments/{id}': {
          status: 200,
          body: { id: ENROLLMENT, revision: 4, payerPersonId: null, status: 'confirmed' },
        },
      },
    });
    render(app.at(`/finance/refund-requests/${CASE}`));
    await user.click(await screen.findByRole('radio', { name: /Family credit/ }));
    expect(await screen.findByText(/names no payer/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Credit $104.40' })).toBeDisabled();
  });
});
