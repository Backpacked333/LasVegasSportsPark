/**
 * SCR-C-15 Checkout outcome (§4.8 operations, §4.11, SPK-UX-004, SPK-PAY-007, SPK-AT-006): the
 * durable checkout read back with its operation and per-line enrollment and placement; success
 * only when the API confirms it; processing refreshed on return to the app; unknown, failed,
 * recovery and compensation each in their own words; not available and offline states.
 */
import {
  apiErrorBody,
  fakeResponse,
  type FakeHandler,
  type FakeRequest,
} from '@sportspark/api-client/testing';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import {
  IDS,
  basket,
  checkout,
  enrollment,
  familyRoutes,
  line,
  offering,
  offeringSession,
  operation,
  payment,
} from '../../../features/registration/testing/fixtures';
import { createRegistrationTestApp } from '../../../features/registration/testing/registration-test-app';
import { FakePush } from '../../../push/testing';
import { CheckoutOutcomeScreen, outcomeLineStatus } from '../CheckoutOutcomeScreen';

const mockRouter = { push: jest.fn(), replace: jest.fn(), back: jest.fn(), navigate: jest.fn() };
jest.mock('expo-router', () => ({
  ...jest.requireActual('expo-router'),
  useRouter: () => mockRouter,
}));

const LINES = basket({
  status: 'fulfilled',
  lines: [
    line({ outcome: 'confirmed', enrollmentId: IDS.enrollmentA }),
    line({
      id: IDS.lineB,
      participantPersonId: IDS.childB,
      outcome: 'confirmed',
      enrollmentId: IDS.enrollmentB,
    }),
  ],
});

function routes(overrides: Record<string, FakeHandler> = {}): Record<string, FakeHandler> {
  return {
    ...familyRoutes(),
    'GET /registration-checkouts/{id}': { status: 200, body: checkout() },
    'GET /operations/{id}': { status: 200, body: operation('succeeded') },
    'GET /baskets/{id}': { status: 200, body: LINES },
    'GET /offerings/{id}': { status: 200, body: offering() },
    'GET /enrollments/{id}': (req: FakeRequest) =>
      fakeResponse(
        200,
        req.params.id === IDS.enrollmentA
          ? enrollment(IDS.enrollmentA, IDS.childA, { placementRequestId: IDS.placement })
          : enrollment(IDS.enrollmentB, IDS.childB),
      ),
    'GET /placement-requests/{id}': {
      status: 200,
      body: { id: IDS.placement, status: 'unassigned' },
    },
    ...overrides,
  };
}

function renderOutcome(options: Parameters<typeof createRegistrationTestApp>[0] = {}) {
  const app = createRegistrationTestApp(options);
  render(<CheckoutOutcomeScreen checkoutId={IDS.checkout} />, { wrapper: app.wrapper });
  return app;
}

describe('SCR-C-15 CheckoutOutcomeScreen', () => {
  it('SPK-UX-004 (family walkthrough issue 18): a rental paid for says when and where it is booked and opens the booking', async () => {
    const BOOKING = '0192f1a0-0000-7000-8000-00000000f9b1';
    const rental = basket({
      status: 'fulfilled',
      lines: [
        line({ outcome: 'confirmed', enrollmentId: IDS.enrollmentA, offeringKind: 'rental' }),
      ],
    });
    renderOutcome({
      routes: routes({
        'GET /baskets/{id}': { status: 200, body: rental },
        'GET /offerings/{id}/sessions': { status: 200, body: [] },
        'GET /me/bookings': {
          status: 200,
          body: {
            items: [
              {
                id: BOOKING,
                kind: 'rental',
                offeringId: IDS.offering,
                offeringName: 'Field 1 rental',
                facilityId: IDS.facility,
                timezone: 'America/Los_Angeles',
                bookerPersonId: IDS.parent,
                status: 'confirmed',
                outstanding: [],
                firstStart: '2026-12-20T02:00:00.000Z',
                lastEnd: '2026-12-20T04:00:00.000Z',
                occurrences: [
                  {
                    start: '2026-12-20T02:00:00.000Z',
                    end: '2026-12-20T04:00:00.000Z',
                    eventId: null,
                    resources: [{ id: IDS.offering, name: 'Field 1' }],
                  },
                ],
                guestCount: null,
                equipmentAssetIds: [],
                terms: {
                  policyVersionId: IDS.offering,
                  confirmationMode: 'instant',
                  accessConditions: null,
                  hostResponsibilities: null,
                },
                basketId: rental.id,
                enrollmentId: IDS.enrollmentA,
                decisionReason: null,
                endReason: null,
                revision: 1,
                createdAt: '2026-10-24T12:00:00.000Z',
                updatedAt: '2026-10-24T12:00:00.000Z',
              },
            ],
            nextCursor: null,
          },
        },
      }),
    });
    expect(
      await screen.findByLabelText('Sat, Dec 19, 6:00 PM to 8:00 PM. Booked · Field 1'),
    ).toBeOnTheScreen();
    fireEvent.press(screen.getByRole('button', { name: 'See the booking' }));
    expect(mockRouter.push).toHaveBeenCalledWith(`/bookings/${BOOKING}`);
  });

  it('handoff 1g, SPK-UX-004: Done says who is in and what happens next: the calendar, team placement still to come, Done goes Home', async () => {
    const app = renderOutcome({
      progress: { pendingCheckoutQuoteId: IDS.quote },
      routes: routes({
        'GET /offerings/{id}/sessions': {
          status: 200,
          body: [
            offeringSession({
              scheduledStart: '2026-11-07T17:00:00.000Z',
              scheduledEnd: '2026-11-07T18:00:00.000Z',
            }),
            offeringSession({
              id: IDS.lineB,
              sequence: 2,
              scheduledStart: '2026-11-14T17:00:00.000Z',
              scheduledEnd: '2026-11-14T18:00:00.000Z',
            }),
          ],
        },
      }),
    });
    expect(await screen.findByTestId('register-done')).toBeOnTheScreen();
    expect(screen.getByLabelText('Confirmed')).toBeOnTheScreen();
    // The names arrive after the checkout does.
    expect(await screen.findByRole('header', { name: 'Ada and Ben are in.' })).toBeOnTheScreen();
    expect(
      await screen.findByLabelText('2 Saturdays added to Calendar. First: Sat, Nov 7, 9:00 AM'),
    ).toBeOnTheScreen();
    // The API's placement is still open: no date of our own, only "before the first game".
    expect(
      await screen.findByLabelText("Team placement. ◷ We'll tell you before the first game"),
    ).toBeOnTheScreen();
    // The API has this checkout: the device forgets the request it remembered for its quote.
    await waitFor(() => expect(app.progressStore.snapshot().pendingCheckoutQuoteId).toBeNull());
    expect(screen.queryByRole('button', { name: 'Sign forms now' })).toBeNull();
    fireEvent.press(screen.getByRole('button', { name: 'Done' }));
    expect(mockRouter.replace).toHaveBeenCalledWith('/');
  });

  it('DEC-061 (§4.13): a new registration is where the app offers to tell about changes, before the phone asks', async () => {
    const push = new FakePush();
    renderOutcome({ routes: routes(), push });
    expect(await screen.findByTestId('register-done')).toBeOnTheScreen();
    expect(await screen.findByRole('button', { name: 'Turn on notifications' })).toBeOnTheScreen();
    expect(push.asked).toBe(0);
    fireEvent.press(screen.getByRole('button', { name: 'Not now' }));
    expect(screen.queryByTestId('push-invite')).toBeNull();
  });

  it('tour issue 12 (handoff 1g, SPK-UX-009): while the names are still being read, Done never says "Loading name… is in."', async () => {
    renderOutcome({
      routes: routes({
        // The names read has not answered yet.
        'GET /person-names': () => new Promise<Response>(() => undefined),
      }),
    });
    expect(await screen.findByTestId('register-done')).toBeOnTheScreen();
    expect(
      await screen.findByRole('header', { name: 'Registration confirmed.' }),
    ).toBeOnTheScreen();
    expect(screen.queryByText(/Loading name/)).toBeNull();
  });

  it('family walkthrough issue 36 (SPK-UX-009): while the cart naming the people is still being read, Done never says " is in."', async () => {
    renderOutcome({
      routes: routes({ 'GET /baskets/{id}': () => new Promise<Response>(() => undefined) }),
    });
    expect(await screen.findByTestId('register-done')).toBeOnTheScreen();
    expect(
      await screen.findByRole('header', { name: 'Registration confirmed.' }),
    ).toBeOnTheScreen();
    expect(screen.queryByText(/^ ?is in\.$/)).toBeNull();
  });

  it('SPK-YOUTH-007 (family walkthrough issue 34): a completed registration reads every family calendar window again, so a later week read before it is not left empty', async () => {
    const app = createRegistrationTestApp({ routes: routes() });
    app.queryClient.setQueryData(['api', '/me/family-calendar', null, { from: 'a', to: 'b' }], {
      items: [],
    });
    render(<CheckoutOutcomeScreen checkoutId={IDS.checkout} />, { wrapper: app.wrapper });
    expect(await screen.findByTestId('register-done')).toBeOnTheScreen();
    await waitFor(() =>
      expect(
        app.queryClient.getQueryState(['api', '/me/family-calendar', null, { from: 'a', to: 'b' }])
          ?.isInvalidated,
      ).toBe(true),
    );
  });

  it('SPK-REG-011: a completed registration asks again which waivers each person needs, so Home and the pass ask for the ones this activity requires', async () => {
    const app = createRegistrationTestApp({ routes: routes() });
    const read = ['api', '/people/{id}/waivers', { id: IDS.childA }, null];
    app.queryClient.setQueryData(read, { personId: IDS.childA, waivers: [] });
    render(<CheckoutOutcomeScreen checkoutId={IDS.checkout} />, { wrapper: app.wrapper });
    expect(await screen.findByTestId('register-done')).toBeOnTheScreen();
    await waitFor(() => expect(app.queryClient.getQueryState(read)?.isInvalidated).toBe(true));
  });

  it('handoff 1g: Done shows the success illustration and plays one success haptic, never again on a re-read', async () => {
    const app = renderOutcome({ routes: routes() });
    expect(await screen.findByLabelText('Confirmed')).toBeOnTheScreen();
    expect(
      screen.getByTestId('outcome-success-art', { includeHiddenElements: true }),
    ).toBeOnTheScreen();
    await waitFor(() => expect(app.haptics.events).toEqual(['success']));
    await act(async () => {
      await app.queryClient.invalidateQueries();
    });
    await app.settle();
    expect(app.haptics.events).toEqual(['success']);
    expect(screen.getByRole('button', { name: 'Add to phone' })).toBeOnTheScreen();
  });

  it('handoff 1g, INTERACTIONS 1e–1g row 8: "Add to phone" opens the "Add to calendar" sheet that offers the family calendar feed, and creates nothing by itself', async () => {
    const app = renderOutcome({
      routes: routes({ 'GET /me/calendar-feeds': { status: 200, body: { feeds: [] } } }),
    });
    fireEvent.press(await screen.findByRole('button', { name: 'Add to phone' }));
    expect(
      await screen.findByRole('button', { name: 'Create link and open calendar' }),
    ).toBeOnTheScreen();
    expect(screen.getByText(/Anyone who has the link can see these events/)).toBeOnTheScreen();
    expect(app.fake.requests.some((r) => r.method === 'POST')).toBe(false);
  });

  it('PA-11 ADR-008: before the API reports it complete there is no success illustration, haptic or calendar link', async () => {
    const app = renderOutcome({
      routes: routes({
        'GET /registration-checkouts/{id}': {
          status: 200,
          body: checkout({ status: 'finalizing', enrollmentIds: [] }),
        },
      }),
    });
    expect(await screen.findByTestId('outcome-status')).toHaveProp(
      'accessibilityLabel',
      'Payment processing',
    );
    expect(screen.queryByTestId('outcome-success-art', { includeHiddenElements: true })).toBeNull();
    expect(screen.queryByTestId('register-done')).toBeNull();
    expect(app.haptics.events).not.toContain('success');
    await app.settle();
  });

  it('SPK-UX-001: "Payment processing" never reads as confirmed, and returning to the app shows the new state', async () => {
    let current = checkout({
      status: 'awaiting_payment',
      payment: payment({ status: 'processing' }),
      receipt: null,
      nextAction: 'await_payment_confirmation',
    });
    const app = renderOutcome({
      routes: routes({
        'GET /registration-checkouts/{id}': () => fakeResponse(200, current),
        'GET /operations/{id}': { status: 200, body: operation('running') },
      }),
    });
    expect((await screen.findAllByLabelText('Payment processing')).length).toBeGreaterThan(0);
    // The request and the lines are reads of their own: they may arrive after the payment's status.
    expect(await screen.findByLabelText('Request status: Processing')).toBeOnTheScreen();
    expect(
      (await screen.findAllByLabelText(/Waiting for the payment outcome$/)).length,
    ).toBeGreaterThan(0);
    expect(screen.queryByText(/Confirmed/)).toBeNull();

    current = checkout();
    await act(async () => {
      app.sources.setForeground(false);
      app.sources.setForeground(true);
    });
    expect(await screen.findByLabelText('Confirmed')).toBeOnTheScreen();
  });

  it('SPK-PAY-007: an unknown outcome says do not pay again and offers no new payment', async () => {
    renderOutcome({
      routes: routes({
        'GET /registration-checkouts/{id}': {
          status: 200,
          body: checkout({
            status: 'awaiting_payment',
            payment: payment({ status: 'unknown' }),
            receipt: null,
            nextAction: 'await_reconciliation',
          }),
        },
      }),
    });
    expect(
      (await screen.findAllByLabelText('Payment outcome being confirmed. Do not pay again.'))
        .length,
    ).toBeGreaterThan(0);
    expect(screen.getByText(/You will not be charged twice/)).toBeOnTheScreen();
    expect(screen.queryByRole('button', { name: 'Try this payment method' })).toBeNull();
    expect(screen.queryByText('Payment failed')).toBeNull();
  });

  it('a failed payment may be retried with a new method only when the API says retry_payment', async () => {
    const app = renderOutcome({
      routes: routes({
        'GET /registration-checkouts/{id}': {
          status: 200,
          body: checkout({
            status: 'awaiting_payment',
            payment: payment({ status: 'failed', failureReason: 'The card was declined.' }),
            receipt: null,
            nextAction: 'retry_payment',
          }),
        },
        'POST /registration-checkouts/{id}/payments': { status: 201, body: checkout() },
      }),
    });
    expect((await screen.findAllByLabelText('Payment failed')).length).toBeGreaterThan(0);
    expect(screen.getByText('The card was declined.')).toBeOnTheScreen();
    fireEvent.press(screen.getByRole('radio', { name: 'Succeeds at once' }));
    const retry = screen.getByRole('button', { name: 'Try this payment method' });
    await act(async () => {
      fireEvent.press(retry);
    });
    const sent = app.fake.requests.find((r) => r.route === '/registration-checkouts/{id}/payments');
    expect(sent?.body).toEqual({ paymentMethodToken: 'pm_fake_visa' });
    expect(sent?.headers['idempotency-key']).toMatch(/^key-/);
  });

  it('SPK-PAY-007 (family walkthrough issue 15): a declined card is said in words, its code kept for support, and the request waits for a payment rather than "Processing"', async () => {
    renderOutcome({
      routes: routes({
        'GET /registration-checkouts/{id}': {
          status: 200,
          body: checkout({
            status: 'awaiting_payment',
            payment: payment({ status: 'failed', failureReason: 'card_declined' }),
            receipt: null,
            nextAction: 'retry_payment',
          }),
        },
        'GET /operations/{id}': { status: 200, body: operation('running') },
      }),
    });
    expect(
      await screen.findByText("Your bank said no to this card. You weren't charged."),
    ).toBeOnTheScreen();
    expect(screen.queryByText('card_declined')).toBeNull();
    expect(await screen.findByLabelText('Request status: Waiting for a payment')).toBeOnTheScreen();
    expect(screen.queryByLabelText('Request status: Processing')).toBeNull();
  });

  it('§4.11: recovery required and compensation are explicit, never "confirmed" or "failed"', async () => {
    const app = renderOutcome({
      routes: routes({
        'GET /registration-checkouts/{id}': {
          status: 200,
          body: checkout({ status: 'recovery_required', nextAction: 'await_staff_recovery' }),
        },
      }),
    });
    expect(
      await screen.findByLabelText('Payment received. We are completing your registration.'),
    ).toBeOnTheScreen();
    expect(screen.getByText(/Staff are\s+completing it\. Do not pay again\./)).toBeOnTheScreen();

    app.fake.set('GET /registration-checkouts/{id}', {
      status: 200,
      body: checkout({
        status: 'compensated',
        recovery: {
          reasonCode: 'x',
          message: 'm',
          plan: 'credit',
          refundAttemptId: null,
          creditId: IDS.credit,
          exceptionId: null,
        },
      }),
    });
    await act(async () => {
      await app.queryClient.invalidateQueries({
        queryKey: ['api', '/registration-checkouts/{id}'],
      });
    });
    expect(
      await screen.findByLabelText('Payment returned. Registration was not completed.'),
    ).toBeOnTheScreen();
    expect(
      screen.getByText('Your payment was returned to you as a credit on your account.'),
    ).toBeOnTheScreen();
    expect(screen.getAllByLabelText('Not registered')).toHaveLength(2);
  });

  it('an older checkout forgets only its own quote: another unanswered checkout stays remembered', async () => {
    const app = renderOutcome({
      progress: { pendingCheckoutQuoteId: IDS.quote2 },
      routes: routes(),
    });
    expect(await screen.findByLabelText('Confirmed')).toBeOnTheScreen();
    await act(async () => undefined);
    expect(app.progressStore.snapshot().pendingCheckoutQuoteId).toBe(IDS.quote2);
  });

  it('SPK-UX-001: a finished checkout leaves "In progress": the customer lists are read again', async () => {
    const app = createRegistrationTestApp({ routes: routes() });
    const listed = ['api', '/me/registration-checkouts', null, { limit: 20 }];
    app.queryClient.setQueryData(listed, { data: { items: [], nextCursor: null } });
    render(<CheckoutOutcomeScreen checkoutId={IDS.checkout} />, { wrapper: app.wrapper });
    expect(await screen.findByLabelText('Confirmed')).toBeOnTheScreen();
    await waitFor(() => expect(app.queryClient.getQueryState(listed)?.isInvalidated).toBe(true));
  });

  it('SPK-PAY-007: a payment retry with no answer is never shown as failed, and only "Check again" is offered', async () => {
    let posts = 0;
    const app = renderOutcome({
      routes: routes({
        'GET /registration-checkouts/{id}': {
          status: 200,
          body: checkout({
            status: 'awaiting_payment',
            payment: payment({ status: 'failed', failureReason: 'The card was declined.' }),
            receipt: null,
            nextAction: 'retry_payment',
          }),
        },
        'POST /registration-checkouts/{id}/payments': () => {
          posts += 1;
          throw new TypeError('Network request failed');
        },
      }),
    });
    fireEvent.press(await screen.findByRole('radio', { name: 'Succeeds at once' }));
    await act(async () => {
      fireEvent.press(screen.getByRole('button', { name: 'Try this payment method' }));
    });
    expect(
      (await screen.findAllByLabelText('Payment outcome being confirmed. Do not pay again.'))
        .length,
    ).toBeGreaterThan(0);
    expect(screen.queryByText('The card was declined.')).toBeNull();
    expect(screen.queryByText(/The payment did not go through/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Try this payment method' })).toBeNull();
    expect(screen.queryAllByLabelText(/Not registered yet$/)).toHaveLength(0);
    await act(async () => {
      fireEvent.press(screen.getByRole('button', { name: 'Check again' }));
    });
    const keys = app.fake.requests
      .filter((r) => r.route === '/registration-checkouts/{id}/payments')
      .map((r) => r.headers['idempotency-key']);
    expect(posts).toBe(2);
    expect(keys[1]).toBe(keys[0]);
    // The checkout is re-read while the new attempt's outcome is unknown.
    expect(
      app.fake.requests.filter((r) => r.route === '/registration-checkouts/{id}').length,
    ).toBeGreaterThan(1);
  });

  it('SPK-AT-028 (R4-CLIENTS-A11Y-COPY-01): "Check again" of a payment retry with no answer refused during a restore keeps "being confirmed" and says the check did not run', async () => {
    const paused =
      'Payments are paused while the service recovers from a restore. Try again later.';
    let posts = 0;
    renderOutcome({
      routes: routes({
        'GET /registration-checkouts/{id}': {
          status: 200,
          body: checkout({
            status: 'awaiting_payment',
            payment: payment({ status: 'failed', failureReason: 'The card was declined.' }),
            receipt: null,
            nextAction: 'retry_payment',
          }),
        },
        'POST /registration-checkouts/{id}/payments': () => {
          posts += 1;
          if (posts === 1) throw new TypeError('Network request failed');
          return fakeResponse(
            503,
            apiErrorBody('INTEGRATION_UNAVAILABLE', {
              message: paused,
              nextAction: 'retry_later',
              details: { reason: 'recovery_mode' },
            }),
          );
        },
      }),
    });
    fireEvent.press(await screen.findByRole('radio', { name: 'Succeeds at once' }));
    await act(async () => {
      fireEvent.press(screen.getByRole('button', { name: 'Try this payment method' }));
    });
    await act(async () => {
      fireEvent.press(await screen.findByRole('button', { name: 'Check again' }));
    });
    expect(await screen.findByTestId('retry-check-refused')).toBeOnTheScreen();
    expect(screen.getByLabelText('Check not run')).toBeOnTheScreen();
    expect(screen.getByText(paused)).toBeOnTheScreen();
    expect(
      screen.getByText(
        'This check could not run now; the earlier payment may still have gone through. Do not pay again.',
      ),
    ).toBeOnTheScreen();
    expect(screen.queryByText(/nothing was paid or recorded/)).toBeNull();
    expect(
      screen.getAllByLabelText('Payment outcome being confirmed. Do not pay again.').length,
    ).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: 'Try this payment method' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Check again' })).toBeOnTheScreen();
    expect(posts).toBe(2);
  });

  it.each([
    ['INTEGRATION_UNAVAILABLE', 503, 'retry_later'],
    ['IDEMPOTENCY_OUTCOME_UNAVAILABLE', 409, 'reload_current_state'],
  ])(
    'SPK-PAY-007: a payment retry answered %s may have been taken: no other method is offered, never "Something went wrong"',
    async (code, status, nextAction) => {
      const app = renderOutcome({
        routes: routes({
          'GET /registration-checkouts/{id}': {
            status: 200,
            body: checkout({
              status: 'awaiting_payment',
              payment: payment({ status: 'failed', failureReason: 'The card was declined.' }),
              receipt: null,
              nextAction: 'retry_payment',
            }),
          },
          'POST /registration-checkouts/{id}/payments': () =>
            fakeResponse(status, apiErrorBody(code, { nextAction })),
        }),
      });
      fireEvent.press(await screen.findByRole('radio', { name: 'Succeeds at once' }));
      const readsBefore = app.fake.requests.filter(
        (r) => r.route === '/registration-checkouts/{id}',
      ).length;
      await act(async () => {
        fireEvent.press(screen.getByRole('button', { name: 'Try this payment method' }));
      });
      expect(
        (await screen.findAllByLabelText('Payment outcome being confirmed. Do not pay again.'))
          .length,
      ).toBeGreaterThan(0);
      expect(screen.queryByLabelText('Something went wrong')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Try this payment method' })).toBeNull();
      expect(screen.queryByRole('radio', { name: 'Succeeds at once' })).toBeNull();
      // The checkout is read again until the API reports the new attempt.
      await waitFor(() =>
        expect(
          app.fake.requests.filter((r) => r.route === '/registration-checkouts/{id}').length,
        ).toBeGreaterThan(readsBefore),
      );
    },
  );

  it('SPK-UX-010: line words agree with the badges above them before the checkout completes', () => {
    expect(outcomeLineStatus({ status: 'recovery_required', payment: null }).label).toBe(
      'Payment received. Registration being completed.',
    );
    expect(outcomeLineStatus({ status: 'finalizing', payment: null }).label).toBe(
      'Payment processing',
    );
    expect(
      outcomeLineStatus({ status: 'awaiting_payment', payment: payment({ status: 'failed' }) })
        .label,
    ).toBe('Not registered yet');
    expect(
      outcomeLineStatus({ status: 'awaiting_payment', payment: payment({ status: 'unknown' }) })
        .label,
    ).toBe('Waiting for the payment outcome');
    expect(outcomeLineStatus({ status: 'aborted', payment: null }).label).toBe('Not registered');
  });

  it('§4.10: a checkout of another account reads not available', async () => {
    renderOutcome({ routes: { ...familyRoutes() } });
    expect(await screen.findByLabelText('Not available')).toBeOnTheScreen();
  });

  it('§4.15: offline shows the last known status with its age', async () => {
    let now = new Date('2026-10-24T12:00:00.000Z');
    const app = renderOutcome({ now: () => now, routes: routes() });
    expect(await screen.findByLabelText('Confirmed')).toBeOnTheScreen();
    now = new Date('2026-10-24T12:05:00.000Z');
    act(() => app.sources.setReachable(false));
    // ADR-008: under the app's offline banner the section says its own age and needs on one quiet line.
    expect(
      screen.getByText('Showing information from 5 minutes ago. Needs a connection: Paying again.'),
    ).toBeOnTheScreen();
    expect(screen.getByLabelText('Confirmed')).toBeOnTheScreen();
  });
});
