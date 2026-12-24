/**
 * SCR-S-37 refunds and credits (SPK-PAY-008, SPK-PAY-009, SPK-AT-007, DEC-009, DEC-058): reserve
 * before execution, the amount in minor units, partial refunds with what remains, over-refund and
 * concurrent reservation answers, an unknown refund keeping its reservation until reconciled, and
 * credits with owner, uses, expiry, balance, source and history; a payment's earlier refunds and
 * refunds by state (`GET /refunds`, FIN-02), and credits in keyset pages; a payment the viewer
 * may not read never shows its refunds (§4.10); owners found by name (ID-03).
 */
import { fakeResponse, type FakeHandler } from '@sportspark/api-client/testing';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { createTestApp } from '../../../testing/test-app';
import {
  ADULT_ID,
  CREDIT_ID,
  OBLIGATION_ID,
  PAYMENT_ID,
  REFUND_ID,
  apiError,
  credit,
  nameRoutes,
  obligation,
  ok,
  paymentDetail,
  peopleSearch,
  personMatch,
  refund,
} from '../../../features/registration-finance/__tests__/fixtures';

function routes(extra: Record<string, FakeHandler> = {}): Record<string, FakeHandler> {
  return {
    ...nameRoutes(),
    'GET /payments/{id}': ok(paymentDetail()),
    'GET /refunds/{id}': ok(refund()),
    'GET /credits': ok({ items: [credit()], nextCursor: null }),
    'GET /credits/{id}': ok(credit()),
    ...extra,
  };
}

const REFUNDS_PATH = `/finance/payments/${PAYMENT_ID}/refunds`;
const NOW_ISO = '2026-10-24T11:00:00.000Z';

async function requestRefund(user: ReturnType<typeof userEvent.setup>, amount: string) {
  const form = await screen.findByRole('form', { name: 'Request a refund' });
  await user.type(within(form).getByLabelText(/^Refund amount \(USD\)/), amount);
  await user.type(within(form).getByLabelText(/^Reason for the refund/), 'Missed the first week');
  await user.click(within(form).getByRole('button', { name: 'Reserve and request the refund' }));
}

describe('SCR-S-37 RefundsScreen', () => {
  it('SPK-PAY-008: reserves and requests a partial refund in minor units and shows what remains', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({ 'POST /payments/{id}/refunds': ok(refund(), 201) }),
    });
    render(app.at(REFUNDS_PATH));
    await requestRefund(user, '25');
    expect(await screen.findByText(/\$100\.00 still refundable/)).toBeInTheDocument();
    const call = app.fake.requests.find((r) => r.route === '/payments/{id}/refunds');
    expect(call?.body).toEqual({ amountMinor: 2500, reason: 'Missed the first week' });
    expect(call?.headers['idempotency-key']).toMatch(/^key-/);
    const figures = screen.getByLabelText('Refundable amount of the payment');
    expect(within(figures).getByText('$125.00')).toBeInTheDocument();
    expect(screen.getByText('Reservation settled')).toBeInTheDocument();
  });

  it('§4.9: after no answer the form is locked and Try again resends the same request with the same key', async () => {
    const user = userEvent.setup();
    let calls = 0;
    const app = createTestApp({
      routes: routes({
        'POST /payments/{id}/refunds': () => {
          calls += 1;
          if (calls === 1) throw new TypeError('connection dropped');
          return fakeResponse(201, refund());
        },
      }),
    });
    render(app.at(REFUNDS_PATH));
    await requestRefund(user, '25');
    expect(await screen.findByTestId('request-locked')).toBeInTheDocument();
    const form = screen.getByRole('form', { name: 'Request a refund' });
    // The amount cannot be edited while the outcome is unknown.
    expect(within(form).getByLabelText(/^Refund amount \(USD\)/)).toBeDisabled();
    expect(
      within(form).getByRole('button', { name: 'Reserve and request the refund' }),
    ).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText(/\$100\.00 still refundable/)).toBeInTheDocument();
    const [first, second] = app.fake.requests.filter((r) => r.route === '/payments/{id}/refunds');
    expect(second?.body).toEqual(first?.body);
    expect(second?.headers['idempotency-key']).toBe(first?.headers['idempotency-key']);
  });

  it('SPK-PAY-007: a connection lost after the refund was sent says it may already have taken effect, never "Nothing changed"; a new request re-reads the payment and its refunds first', async () => {
    const user = userEvent.setup();
    let refundReads = 0;
    let paymentReads = 0;
    const app = createTestApp({
      routes: routes({
        'GET /payments/{id}': () => {
          paymentReads += 1;
          return fakeResponse(200, paymentDetail());
        },
        'GET /refunds': () => {
          refundReads += 1;
          return fakeResponse(200, { items: [], nextCursor: null });
        },
        // The API committed the refund, then the connection reset before the answer arrived.
        'POST /payments/{id}/refunds': () => Promise.reject(new TypeError('Failed to fetch')),
      }),
    });
    render(app.at(REFUNDS_PATH));
    await requestRefund(user, '25');
    const unknown = await screen.findByTestId('state-outcome-unknown');
    expect(unknown).toHaveTextContent('may already have taken effect');
    expect(screen.queryByText(/Nothing changed/)).toBeNull();
    expect(screen.queryByText('No connection')).toBeNull();
    const form = screen.getByRole('form', { name: 'Request a refund' });
    expect(within(form).getByLabelText(/^Refund amount \(USD\)/)).toBeDisabled();
    const paymentBefore = paymentReads;
    const refundsBefore = refundReads;
    await user.click(screen.getByRole('button', { name: 'Start a new request' }));
    await waitFor(() =>
      expect(within(form).getByLabelText(/^Refund amount \(USD\)/)).toBeEnabled(),
    );
    // The payment (what is still refundable) and its refunds were read again before unlocking.
    expect(paymentReads).toBeGreaterThan(paymentBefore);
    expect(refundReads).toBeGreaterThan(refundsBefore);
  });

  it('SPK-PAY-007: a refund answered 201 with a truncated body may have taken effect: the form stays locked and Try again keeps the key', async () => {
    const user = userEvent.setup();
    let calls = 0;
    const app = createTestApp({
      routes: routes({
        'POST /payments/{id}/refunds': () => {
          calls += 1;
          // The API committed the refund; its answer arrived cut short.
          if (calls === 1) return new Response('{"id":"refund-1","status":', { status: 201 });
          return fakeResponse(201, refund());
        },
      }),
    });
    render(app.at(REFUNDS_PATH));
    await requestRefund(user, '25');
    const unknown = await screen.findByTestId('state-outcome-unknown');
    expect(unknown).toHaveTextContent('may already have taken effect');
    expect(screen.queryByText('Contact support')).toBeNull();
    const form = screen.getByRole('form', { name: 'Request a refund' });
    expect(within(form).getByLabelText(/^Refund amount \(USD\)/)).toBeDisabled();
    expect(screen.getByTestId('request-locked')).toBeInTheDocument();
    await user.click(within(unknown).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText(/\$100\.00 still refundable/)).toBeInTheDocument();
    const keys = app.fake.requests
      .filter((r) => r.route === '/payments/{id}/refunds')
      .map((r) => r.headers['idempotency-key']);
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
  });

  it('SPK-AT-028: a refund refused while the organization recovers from a restore shows the API message and leaves the form open', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'POST /payments/{id}/refunds': apiError(503, 'INTEGRATION_UNAVAILABLE', {
          message:
            'Payments are paused while the service recovers from a restore. Try again later.',
          nextAction: 'retry_later',
          details: { reason: 'recovery_mode' },
        }),
      }),
    });
    render(app.at(REFUNDS_PATH));
    await requestRefund(user, '25');
    const refused = await screen.findByTestId('state-refused-before-running');
    expect(refused).toHaveTextContent(
      'Payments are paused while the service recovers from a restore. Try again later.',
    );
    expect(screen.queryByTestId('state-outcome-unknown')).toBeNull();
    // Nothing ran: the form is not locked and the amount can be changed.
    expect(screen.queryByTestId('request-locked')).toBeNull();
    const form = screen.getByRole('form', { name: 'Request a refund' });
    expect(within(form).getByLabelText(/^Refund amount \(USD\)/)).toBeEnabled();
    expect(
      within(form).getByRole('button', { name: 'Reserve and request the refund' }),
    ).toBeEnabled();
  });

  it('SPK-PAY-007: offline, Start a new request is not offered and the form stays locked (no read can start)', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'POST /payments/{id}/refunds': () => Promise.reject(new TypeError('Failed to fetch')),
      }),
    });
    render(app.at(REFUNDS_PATH));
    await requestRefund(user, '25');
    await screen.findByTestId('state-outcome-unknown');
    act(() => app.connectivity.set(false));
    const locked = screen.getByTestId('request-locked');
    const start = within(locked).getByRole('button', { name: 'Start a new request' });
    expect(start).toBeDisabled();
    expect(locked).toHaveTextContent('Starting a new request needs a connection');
    await user.click(start);
    const form = screen.getByRole('form', { name: 'Request a refund' });
    expect(within(form).getByLabelText(/^Refund amount \(USD\)/)).toBeDisabled();
    expect(screen.getByTestId('request-locked')).toBeInTheDocument();
  });

  it('§4.9: IDEMPOTENCY_OUTCOME_UNAVAILABLE keeps the form locked and the key, so the unchanged refund is never sent under a new key', async () => {
    const user = userEvent.setup();
    let calls = 0;
    const app = createTestApp({
      routes: routes({
        'POST /payments/{id}/refunds': () => {
          calls += 1;
          if (calls === 1) return Promise.reject(new TypeError('connection dropped'));
          return fakeResponse(409, {
            code: 'IDEMPOTENCY_OUTCOME_UNAVAILABLE',
            message:
              'An earlier attempt with this key changed data; its response was not recorded.',
            correlationId: 'corr-lost',
            nextAction: 'reload_current_state',
          });
        },
      }),
    });
    render(app.at(REFUNDS_PATH));
    await requestRefund(user, '25');
    await user.click(await screen.findByRole('button', { name: 'Try again' }));
    const lost = await screen.findByTestId('state-outcome-lost');
    expect(lost).toHaveTextContent('This may already have been done');
    expect(within(lost).getByRole('button', { name: 'Reload' })).toBeInTheDocument();
    const form = screen.getByRole('form', { name: 'Request a refund' });
    expect(within(form).getByLabelText(/^Refund amount \(USD\)/)).toBeDisabled();
    expect(
      within(form).getByRole('button', { name: 'Reserve and request the refund' }),
    ).toBeDisabled();
    expect(screen.getByTestId('request-locked')).toBeInTheDocument();
    const keys = app.fake.requests
      .filter((r) => r.route === '/payments/{id}/refunds')
      .map((r) => r.headers['idempotency-key']);
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
  });

  it('refuses an amount that is not a positive amount before sending, and shows an over-refund with the available amount', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'POST /payments/{id}/refunds': apiError(409, 'RESOURCE_CONFLICT', {
          message: 'The refund exceeds the refundable amount.',
          nextAction: 'resolve_conflict',
          details: {
            code: 'REFUND_EXCEEDS_REFUNDABLE',
            availableMinor: 10000,
            capturedMinor: 12500,
            refundedMinor: 2500,
          },
        }),
      }),
    });
    render(app.at(REFUNDS_PATH));
    await requestRefund(user, '12.345');
    expect(screen.getByText(/Enter a positive amount in USD/)).toBeInTheDocument();
    expect(app.fake.requests.some((r) => r.route === '/payments/{id}/refunds')).toBe(false);
    const amount = screen.getByLabelText(/^Refund amount \(USD\)/);
    await user.clear(amount);
    await user.type(amount, '200');
    await user.click(screen.getByRole('button', { name: 'Reserve and request the refund' }));
    expect(await screen.findByText('The refund exceeds the refundable amount')).toBeInTheDocument();
    expect(screen.getByText(/Available to refund: \$100\.00/)).toBeInTheDocument();
    expect(amount).toHaveValue('200');
  });

  it('SPK-AT-007: a concurrent reservation is REFUND_PENDING, shown as recovery with the reserved amount', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'POST /payments/{id}/refunds': apiError(409, 'REFUND_PENDING', {
          message: 'A refund is pending on these funds.',
          nextAction: 'await_refund_resolution',
          details: { availableMinor: 0, reservedMinor: 10000 },
        }),
      }),
    });
    render(app.at(REFUNDS_PATH));
    await requestRefund(user, '50');
    expect(await screen.findByText('Recovery required: a refund is pending')).toBeInTheDocument();
    expect(
      screen.getByText(/Reserved by pending refunds: \$100\.00\. Still available: \$0\.00/),
    ).toBeInTheDocument();
  });

  it('shows a missing refund permission as not available to the viewer', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'POST /payments/{id}/refunds': apiError(403, 'ACCESS_DENIED', {
          nextAction: 'contact_support_or_request_access',
          details: { action: 'finance.refund' },
        }),
      }),
    });
    render(app.at(REFUNDS_PATH));
    await requestRefund(user, '25');
    expect(await screen.findByText('Not available to you')).toBeInTheDocument();
    expect(screen.getByText(/permission to refund/)).toBeInTheDocument();
  });

  it('SPK-PAY-008: a refund of all that was left still says it was made, though nothing is left to refund', async () => {
    const user = userEvent.setup();
    let left = 2_500;
    const app = createTestApp({
      routes: routes({
        'GET /payments/{id}': () => fakeResponse(200, paymentDetail({}, { refundableMinor: left })),
        'POST /payments/{id}/refunds': () => {
          left = 0;
          return fakeResponse(201, refund());
        },
      }),
    });
    render(app.at(REFUNDS_PATH));
    await requestRefund(user, '25');
    expect(await screen.findByRole('link', { name: 'Open this refund' })).toBeInTheDocument();
    await waitFor(() =>
      expect(within(screen.getByLabelText('Payment')).getByText('$0.00')).toBeInTheDocument(),
    );
    expect(screen.getByRole('link', { name: 'Open this refund' })).toBeInTheDocument();
  });

  it('does not offer a refund of a payment that did not succeed', async () => {
    const app = createTestApp({
      routes: routes({ 'GET /payments/{id}': ok(paymentDetail({ status: 'failed' })) }),
    });
    render(app.at(REFUNDS_PATH));
    expect(await screen.findByRole('heading', { name: 'Nothing to refund' })).toBeInTheDocument();
    expect(screen.queryByRole('form', { name: 'Request a refund' })).toBeNull();
  });
  it('FIN-02: lists the payment’s earlier refunds with their state and reservation, and what is still refundable', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /payments/{id}': ok(paymentDetail({}, { refundableMinor: 10000 })),
        'GET /refunds': ok({
          items: [
            refund({ status: 'unknown', reservationStatus: 'reserved', unknownSince: NOW_ISO }),
          ],
          nextCursor: null,
        }),
      }),
    });
    render(app.at(REFUNDS_PATH));
    const list = await screen.findByRole('list', { name: 'Earlier refunds of this payment' });
    expect(within(list).getByText('Refund unknown: reservation retained')).toBeVisible();
    expect(within(list).getByText('Amount reserved')).toBeVisible();
    expect(within(list).getByText(/the reserved amount stays held/)).toBeVisible();
    expect(within(list).getByRole('link', { name: /^\$25\.00 · customer refund/ })).toHaveAttribute(
      'href',
      `/finance/refunds/${REFUND_ID}`,
    );
    const facts = screen.getByLabelText('Payment');
    expect(within(facts).getByText('$100.00')).toBeInTheDocument();
    expect(app.fake.requests.find((r) => r.route === '/refunds')?.query).toMatchObject({
      paymentAttemptId: PAYMENT_ID,
    });
  });

  it('a payment without refunds says so', async () => {
    const app = createTestApp({
      routes: routes({ 'GET /refunds': ok({ items: [], nextCursor: null }) }),
    });
    render(app.at(REFUNDS_PATH));
    expect(await screen.findByText('No refund has been requested for this payment.')).toBeVisible();
  });
  it('§4.10: a payment the viewer may not read shows only "not available", never its refunds', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /payments/{id}': apiError(404, 'NOT_FOUND', { nextAction: 'verify_reference' }),
        'GET /refunds': ok({ items: [], nextCursor: null }),
      }),
    });
    render(app.at(REFUNDS_PATH));
    expect(await screen.findByText('Not available')).toBeInTheDocument();
    expect(screen.queryByText('No refund has been requested for this payment.')).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Earlier refunds' })).toBeNull();
    expect(app.fake.requests.some((r) => r.route === '/refunds')).toBe(false);
  });
});

describe('SCR-S-37 RefundScreen', () => {
  it('keeps an unknown refund’s reservation and reconciles it from provider evidence', async () => {
    const user = userEvent.setup();
    const unknown = refund({
      status: 'unknown',
      reservationStatus: 'reserved',
      unknownSince: '2026-10-24T11:00:00.000Z',
      resolvedAt: null,
      refundable: {
        capturedMinor: 12500,
        refundedMinor: 0,
        reservedMinor: 2500,
        availableMinor: 10000,
        currency: 'USD',
      },
    });
    const app = createTestApp({
      routes: routes({
        'GET /refunds/{id}': ok(unknown),
        'POST /refunds/{id}/reconcile': ok(refund(), 201),
      }),
    });
    render(app.at(`/finance/refunds/${REFUND_ID}`));
    expect(await screen.findByText('Refund unknown: reservation retained')).toBeInTheDocument();
    expect(screen.getByText('Amount reserved')).toBeInTheDocument();
    expect(screen.getByText(/The reserved amount stays held/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Reconcile from provider evidence' }));
    expect(await screen.findByText(/Refund now Refund succeeded/)).toBeInTheDocument();
    expect(
      app.fake.requests.find((r) => r.route === '/refunds/{id}/reconcile')?.headers[
        'idempotency-key'
      ],
    ).toMatch(/^key-/);
  });
});

describe('R4-PROVIDER-OUTCOMES-02 / SPK-PAY-008: a refund the provider reversed after success', () => {
  const REVERSED_AT = '2026-10-25T09:00:00.000Z';
  const reversed = refund({
    reversedAt: REVERSED_AT,
    refundable: {
      capturedMinor: 12500,
      refundedMinor: 0,
      reversedMinor: 2500,
      reservedMinor: 0,
      availableMinor: 12500,
      currency: 'USD',
    },
  });

  it('shows the refund as reversed, never as succeeded, with the reversal and its amount', async () => {
    const app = createTestApp({ routes: routes({ 'GET /refunds/{id}': ok(reversed) }) });
    render(app.at(`/finance/refunds/${REFUND_ID}`));
    expect(
      await screen.findByText('Refund reversed: provider reported it failed'),
    ).toBeInTheDocument();
    expect(screen.queryByText('Refund succeeded')).toBeNull();
    expect(screen.getByTestId('refund-reversed')).toHaveTextContent(/no money was returned/);
    const amounts = screen.getByLabelText('Refundable amount of the payment');
    expect(within(amounts).getByText('Reversed after success (not returned)')).toBeInTheDocument();
    expect(
      within(screen.getByLabelText('Refund details')).getByText('Reversed'),
    ).toBeInTheDocument();
  });

  it('lists the reversed refund of a payment as reversed', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /payments/{id}': ok(paymentDetail({}, { refundableMinor: 12500 })),
        'GET /refunds': ok({ items: [reversed], nextCursor: null }),
      }),
    });
    render(app.at(REFUNDS_PATH));
    const list = await screen.findByRole('list', { name: 'Earlier refunds of this payment' });
    expect(within(list).getByText('Refund reversed: provider reported it failed')).toBeVisible();
    expect(within(list).queryByText('Refund succeeded')).toBeNull();
  });
});

describe('SCR-S-37 CreditsScreen', () => {
  it('SPK-PAY-009: lists a person’s credits with owner, uses, expiry, balance, source and history, and approves one', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'GET /credits': ok({
          items: [
            credit(),
            credit({
              id: `${CREDIT_ID.slice(0, -1)}4`,
              status: 'active',
              sourceKind: 'goodwill',
              remainingMinor: 400,
              permittedUses: ['registration'],
              redemptions: [
                {
                  id: '0192f1a0-0000-7000-8000-000000001105',
                  kind: 'redeem',
                  amountMinor: 600,
                  referenceType: 'checkout',
                  referenceId: CREDIT_ID,
                  redeemedAt: '2026-10-22T10:00:00.000Z',
                },
              ],
            }),
          ],
          nextCursor: null,
        }),
        'POST /credits/{id}/approve': ok(
          credit({ status: 'active', approvedAt: '2026-10-24T12:00:00.000Z' }),
          201,
        ),
      }),
    });
    render(app.at('/finance/credits'));
    expect(
      await screen.findByRole('heading', { name: 'Choose a credit owner' }),
    ).toBeInTheDocument();
    await user.type(screen.getByLabelText(/^Whose credits/), ADULT_ID);
    const list = await screen.findByRole('list', { name: 'Credits' });
    const [pending, active] = within(list)
      .getAllByRole('listitem')
      .filter((li) => li.parentElement === list);
    expect(within(pending!).getByText('pending approval')).toBeInTheDocument();
    expect(within(pending!).getByText('No date set (expiry rules pending)')).toBeInTheDocument();
    expect(within(pending!).getByText(/overpayment/)).toBeInTheDocument();
    expect(
      within(active!).getByRole('link', { name: /Credit \$4\.00 remaining of \$10\.00/ }),
    ).toBeInTheDocument();
    expect(
      within(within(active!).getByRole('list', { name: 'Redemption history' })).getByText(
        /Redeemed \$6\.00/,
      ),
    ).toBeInTheDocument();
    await user.click(
      within(pending!).getByRole('button', { name: 'Approve the credit of $10.00' }),
    );
    await waitFor(() =>
      expect(app.fake.requests.some((r) => r.route === '/credits/{id}/approve')).toBe(true),
    );
    expect(app.fake.requests.find((r) => r.route === '/credits/{id}/approve')?.body).toEqual({
      expectedRevision: 1,
    });
  });

  it('issues a goodwill credit with the uses and expiry finance entered', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'POST /credits': ok(credit({ sourceKind: 'goodwill', status: 'active' }), 201),
      }),
    });
    render(app.at('/finance/credits'));
    await user.click(await screen.findByText('Issue a credit'));
    const form = screen.getByRole('form', { name: 'Issue a credit' });
    const f = within(form);
    await user.click(f.getByRole('button', { name: 'Issue the credit' }));
    expect(f.getByText('Choose at least one permitted use.')).toBeInTheDocument();
    expect(app.fake.requests.some((r) => r.route === '/credits' && r.method === 'POST')).toBe(
      false,
    );
    await user.type(f.getByLabelText(/^Credit for/), ADULT_ID);
    await user.type(f.getByLabelText(/^Credit amount/), '10');
    await user.type(f.getByLabelText(/^Credit currency/), 'USD');
    await user.type(f.getByLabelText(/^Expires at the end of/), '2027-06-30');
    await user.selectOptions(f.getByLabelText(/^Source/), 'goodwill');
    await user.click(f.getByLabelText('Obligations'));
    await user.type(f.getByLabelText(/^Reason for the credit/), 'Field closure');
    await user.click(f.getByRole('button', { name: 'Issue the credit' }));
    expect(await f.findByText(/Credit issued: \$10\.00, active/)).toBeInTheDocument();
    expect(
      app.fake.requests.find((r) => r.route === '/credits' && r.method === 'POST')?.body,
    ).toEqual({
      ownerPersonId: ADULT_ID,
      amountMinor: 1000,
      currency: 'USD',
      permittedUses: ['obligation'],
      sourceKind: 'goodwill',
      reason: 'Field closure',
      expiresAt: '2027-07-01T00:00:00.000Z',
    });
    expect(
      screen.getByText(/Credit expiry and permitted uses are pending a decision/),
    ).toBeInTheDocument(); // Walkthrough issues 4 and 7 (adapted): the words, no code, id or raw role.
  });

  it('shows a credit the viewer may not see as not available', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /credits/{id}': apiError(404, 'NOT_FOUND', { nextAction: 'verify_reference' }),
      }),
    });
    render(app.at(`/finance/credits/${CREDIT_ID}`));
    expect(await screen.findByText('Not available')).toBeInTheDocument();
  });

  it('SPK-PAY-008: lists refunds by state, unknown first, and narrows by state', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'GET /refunds': (request) =>
          fakeResponse(200, {
            items:
              request.query.status === 'unknown'
                ? [refund({ status: 'unknown', reservationStatus: 'reserved' })]
                : [],
            nextCursor: null,
          }),
      }),
    });
    render(app.at('/finance/credits'));
    const list = await screen.findByRole('list', { name: 'Refunds by state' });
    expect(within(list).getByText('Refund unknown: reservation retained')).toBeVisible();
    expect(within(list).getByRole('link', { name: 'Open the payment attempt' })).toHaveAttribute(
      'href',
      `/finance/payments/${PAYMENT_ID}`,
    );
    await user.selectOptions(screen.getByLabelText('Refund state'), 'failed');
    expect(await screen.findByText('No refund matches.')).toBeVisible();
  });

  it('§4.5: pages a person’s credits with Load more', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'GET /credits': (request) =>
          fakeResponse(
            200,
            request.query.cursor === 'c2'
              ? {
                  items: [
                    credit({
                      id: `${CREDIT_ID.slice(0, -1)}7`,
                      originalMinor: 700,
                      remainingMinor: 700,
                    }),
                  ],
                  nextCursor: null,
                }
              : { items: [credit()], nextCursor: 'c2' },
          ),
      }),
    });
    render(app.at('/finance/credits'));
    await user.type(await screen.findByLabelText(/^Whose credits/), ADULT_ID);
    await user.click(await screen.findByRole('button', { name: 'Load more credits' }));
    const list = screen.getByRole('list', { name: 'Credits' });
    await waitFor(() => expect(list.querySelectorAll(':scope > li')).toHaveLength(2));
    expect(screen.queryByRole('button', { name: 'Load more credits' })).toBeNull();
  });

  it('ID-03: finds the credit owner by name, and issues a credit to a person found by name', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'GET /people': peopleSearch([personMatch(ADULT_ID, 'Sam', 'Rivera')]),
        'POST /credits': ok(credit({ sourceKind: 'goodwill', status: 'active' }), 201),
      }),
    });
    render(app.at('/finance/credits'));
    const finder = await screen.findByRole('group', { name: 'Find the credit owner' });
    await user.type(within(finder).getByLabelText(/^Find the credit owner/), 'Rivera{Enter}');
    await user.click(
      await within(finder).findByRole('button', { name: 'Use Sam Rivera as the credit owner' }),
    );
    expect(screen.getByLabelText(/^Whose credits/)).toHaveAttribute('data-person-id', ADULT_ID);
    expect(await screen.findByRole('list', { name: 'Credits' })).toBeInTheDocument();
    expect(app.fake.requests.find((r) => r.route === '/credits')?.query).toMatchObject({
      ownerPersonId: ADULT_ID,
    });
    // Issuing: Enter in the owner search never submits the credit form.
    await user.click(screen.getByText('Issue a credit'));
    const form = screen.getByRole('form', { name: 'Issue a credit' });
    const f = within(form);
    await user.clear(f.getByLabelText(/^Credit for/));
    const ownerFinder = f.getByRole('group', { name: 'Find the credit holder' });
    await user.type(within(ownerFinder).getByLabelText(/^Find the credit holder/), 'Rivera{Enter}');
    await user.click(
      await within(ownerFinder).findByRole('button', {
        name: 'Use Sam Rivera as the credit holder',
      }),
    );
    expect(f.getByLabelText(/^Credit for/)).toHaveAttribute('data-person-id', ADULT_ID);
    expect(app.fake.requests.some((r) => r.route === '/credits' && r.method === 'POST')).toBe(
      false,
    );
    expect(f.queryByText('Choose at least one permitted use.')).toBeNull();
  });

  it('ID-03: a person search the viewer may not use is not available; the owner reference stays', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'GET /people': apiError(403, 'ACCESS_DENIED', {
          nextAction: 'contact_support_or_request_access',
        }),
      }),
    });
    render(app.at('/finance/credits'));
    const finder = await screen.findByRole('group', { name: 'Find the credit owner' });
    await user.type(within(finder).getByLabelText(/^Find the credit owner/), 'Rivera{Enter}');
    expect(
      await within(finder).findByText(/Person search is not available to you/),
    ).toBeInTheDocument();
    await user.type(screen.getByLabelText(/^Whose credits/), ADULT_ID);
    expect(await screen.findByRole('list', { name: 'Credits' })).toBeInTheDocument();
  });

  it('SPK-PAY-009: a credit is redeemed against a balance chosen by what it is for, never a typed reference', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'GET /credits/{id}': ok(credit({ status: 'active' })),
        'GET /obligations': ok({ items: [obligation()], nextCursor: null }),
        'POST /credits/{id}/redeem': ok(credit({ status: 'active', remainingMinor: 500 }), 201),
      }),
    });
    render(app.at(`/finance/credits/${CREDIT_ID}`));
    const form = await screen.findByRole('form', { name: 'Redeem against an obligation' });
    const f = within(form);
    expect(f.queryByLabelText(/reference/i)).toBeNull();
    await f.findByRole('option', { name: 'Spring academy U10 installments · $75.00 left to pay' });
    await user.selectOptions(f.getByLabelText(/^Pay toward/), OBLIGATION_ID);
    await user.type(f.getByLabelText(/^Amount to redeem/), '5');
    await user.click(f.getByRole('button', { name: 'Redeem' }));
    await waitFor(() =>
      expect(app.fake.requests.find((r) => r.route === '/credits/{id}/redeem')?.body).toMatchObject(
        { obligationId: OBLIGATION_ID, amountMinor: 500 },
      ),
    );
    expect(app.fake.requests.find((r) => r.route === '/obligations')?.query).toMatchObject({
      debtorPersonId: ADULT_ID,
      status: 'open',
    });
  });
});
