/**
 * SCR-S-36 card disputes and card pages (SPK-PAY-007, SPK-PAY-008, SPK-PAY-011, SPK-PAY-012,
 * DEC-019): the questioned payments with what to do and by when; a payment that waits for its payer
 * named without the page's address; closing the card page for another way to pay, a payment made
 * meanwhile, and no answer from the provider.
 */
import type { Schema } from '@sportspark/api-client';
import type { FakeHandler } from '@sportspark/api-client/testing';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import {
  PAYMENT_ID,
  apiError,
  exception,
  nameRoutes,
  obligation,
  ok,
  paymentAttempt,
  paymentDetail,
} from '../../../features/registration-finance/__tests__/fixtures';
import { askedFor } from '../../../testing/asked';
import { MENU_READS, createTestApp, mePermissions } from '../../../testing/test-app';

type Dispute = Schema<'PaymentDispute'>;
const DISPUTE_ID = '0192f1a0-0000-7000-8000-000000009001';

function dispute(over: Partial<Dispute> = {}): Dispute {
  return {
    id: DISPUTE_ID,
    paymentAttemptId: PAYMENT_ID,
    status: 'needs_response',
    amountMinor: 12_000,
    currency: 'USD',
    reason: 'fraudulent',
    replyBy: '2026-11-02T17:00:00.000Z',
    openedAt: '2026-10-20T15:00:00.000Z',
    resolvedAt: null,
    withheldMinor: 12_000,
    lostMinor: 0,
    feeMinor: 1_500,
    providerReference: 'dispute-reference-1',
    ...over,
  };
}

const WAITING = paymentDetail(
  paymentAttempt({
    status: 'action_required',
    waitingFor: 'card_page',
    actionRequired: null,
    evidenceSource: null,
    resolvedAt: null,
  }),
);
const permitted = (...actions: string[]) =>
  mePermissions({ actions: [...MENU_READS, 'finance.read_disputes', ...actions] });

function routes(extra: Record<string, FakeHandler> = {}): Record<string, FakeHandler> {
  return {
    ...nameRoutes(),
    'GET /me/permissions': permitted('finance.close_card_page', 'finance.record_tender'),
    'GET /exceptions': ok({ items: [], nextCursor: null }),
    'GET /payment-disputes': ok({ items: [], nextCursor: null }),
    'GET /payments/{id}': ok(WAITING),
    ...extra,
  };
}

describe('card disputes (SPK-PAY-008, SPK-PAY-011)', () => {
  it('lists the open disputes with what the customer says, what to do, by when, and the money', async () => {
    const app = createTestApp({
      routes: routes({ 'GET /payment-disputes': ok({ items: [dispute()], nextCursor: null }) }),
    });
    render(app.at('/finance/payments?view=disputes'));
    const list = await screen.findByRole('list', { name: 'Card disputes' });
    const row = within(list).getByRole('listitem');
    expect(row).toHaveTextContent('$120.00 · the customer says they did not make this payment');
    expect(within(row).getByText('Needs an answer')).toBeInTheDocument();
    expect(row).toHaveTextContent('Send the evidence at the payment provider.');
    expect(row).toHaveTextContent(/answer by Mon, Nov 2, 2026/);
    expect(row).toHaveTextContent('$120.00 held by the bank · $15.00 dispute fee');
    // The evidence is sent there, so its number there is shown.
    expect(row).toHaveTextContent('Find it at the payment provider as dispute-reference-1');
    expect(within(row).getByRole('link', { name: 'Open the payment attempt' })).toHaveAttribute(
      'href',
      `/finance/payments/${PAYMENT_ID}`,
    );
    expect(app.fake.requests.find((r) => r.route === '/payment-disputes')?.query).toMatchObject({
      state: 'open',
    });
  });

  it('a lost dispute says who decides next, on the payment itself', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /payments/{id}': ok(paymentDetail(paymentAttempt({ provider: 'stripe' }))),
        'GET /payment-disputes': ok({
          items: [
            dispute({
              status: 'lost',
              withheldMinor: 0,
              lostMinor: 12_000,
              resolvedAt: '2026-10-23T15:00:00.000Z',
            }),
          ],
          nextCursor: null,
        }),
      }),
    });
    render(app.at(`/finance/payments/${PAYMENT_ID}`));
    const list = await screen.findByRole('list', { name: 'Card disputes of this payment' });
    expect(list).toHaveTextContent('Decide whether they still owe it.');
    expect(list).toHaveTextContent('$120.00 lost');
    expect(list).not.toHaveTextContent('answer by');
    // §6.7: a payment a selected provider took says nothing about a provider still to be chosen.
    expect(screen.getByRole('link', { name: 'Events from Stripe' })).toBeInTheDocument();
    expect(screen.queryByText(/selected payment processor/)).toBeNull();
  });

  it('SPK-PAY-008: while the bank holds the money no refund is offered, on the payment or behind its link', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /payments/{id}': ok(
          paymentDetail(paymentAttempt({ provider: 'stripe' }), { refundableMinor: 0 }),
        ),
        'GET /payment-disputes': ok({ items: [dispute()], nextCursor: null }),
        'GET /refunds': ok({ items: [], nextCursor: null }),
      }),
    });
    const { unmount } = render(app.at(`/finance/payments/${PAYMENT_ID}`));
    await screen.findByRole('list', { name: 'Card disputes of this payment' });
    expect(screen.getByText('Nothing of this payment can be refunded now.')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Refund this payment' })).toBeNull();
    unmount();
    render(app.at(`/finance/payments/${PAYMENT_ID}/refunds`));
    expect(await screen.findByRole('heading', { name: 'Nothing to refund' })).toBeInTheDocument();
    expect(screen.getByText(/the customer's bank/)).toBeInTheDocument();
    expect(screen.queryByRole('form', { name: 'Request a refund' })).toBeNull();
  });

  it('SPK-UX-005: a role that may not read disputes is not offered them', async () => {
    const app = createTestApp({ routes: routes({ 'GET /me/permissions': mePermissions() }) });
    render(app.at('/finance/payments'));
    expect(await screen.findByRole('button', { name: 'Payment attempts' })).toBeInTheDocument();
    // Until the permissions are read a view is offered; the answer takes it away.
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Card disputes' })).not.toBeInTheDocument(),
    );
    expect(askedFor(app.fake)).not.toContain('/payment-disputes');
  });

  it('§5.11: the task about a dispute opens the disputed payment', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /exceptions': ok({
          items: [
            exception({
              category: 'finance.payment_disputed',
              title: "A customer's bank took back a card payment",
              affected: { type: 'payment_dispute', id: DISPUTE_ID },
              details: { paymentAttemptId: PAYMENT_ID },
            }),
          ],
          nextCursor: null,
        }),
      }),
    });
    render(app.at('/finance/payments'));
    const group = await screen.findByRole('region', { name: 'Card disputes' });
    expect(within(group).getByRole('link', { name: 'Open the disputed payment' })).toHaveAttribute(
      'href',
      `/finance/payments/${PAYMENT_ID}`,
    );
  });
});

describe('a payment that waits for its payer (SPK-PAY-007, SPK-PAY-012)', () => {
  it('says what it waits for and closes the card page so the family can pay another way', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'POST /payments/{id}/close-page': ok(
          paymentDetail(paymentAttempt({ status: 'canceled', waitingFor: null })),
          201,
        ),
      }),
    });
    render(app.at(`/finance/payments/${PAYMENT_ID}`));
    const panel = await screen.findByRole('region', { name: 'Waiting for the payer' });
    expect(panel).toHaveTextContent('The payer has a card page open to enter their card.');
    await user.click(within(panel).getByRole('button', { name: 'Close the card page' }));
    expect(await screen.findByText(/Closed. Nothing was charged/)).toBeInTheDocument();
    await waitFor(() =>
      expect(app.fake.requests.filter((r) => r.route === '/payments/{id}/close-page')).toHaveLength(
        1,
      ),
    );
  });

  it('a payment made in the meantime is said to be recorded, never closed', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'POST /payments/{id}/close-page': ok(paymentDetail(paymentAttempt()), 201),
      }),
    });
    render(app.at(`/finance/payments/${PAYMENT_ID}`));
    await user.click(await screen.findByRole('button', { name: 'Close the card page' }));
    expect(await screen.findByText(/The payer paid in the meantime/)).toBeInTheDocument();
  });

  it('without an answer from the provider nothing is claimed', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'POST /payments/{id}/close-page': apiError(409, 'RESOURCE_CONFLICT', {
          message: 'The card page could not be closed yet, so no other payment was taken.',
          details: { code: 'PAYMENT_PAGE_NOT_CLOSED', paymentAttemptId: PAYMENT_ID },
        }),
      }),
    });
    render(app.at(`/finance/payments/${PAYMENT_ID}`));
    await user.click(await screen.findByRole('button', { name: 'Close the card page' }));
    expect(await screen.findByText(/could not be closed yet/)).toBeInTheDocument();
    expect(screen.queryByText(/Nothing was charged/)).not.toBeInTheDocument();
  });

  it('a card page left open does not keep the desk from taking the payment', async () => {
    const waiting = {
      id: PAYMENT_ID,
      status: 'action_required' as const,
      amountMinor: 12_500,
      currency: 'USD',
      unknownSince: null,
      createdAt: '2026-10-24T12:00:00.000Z',
    };
    const due = obligation({ liveAttempt: waiting, orderId: null });
    const app = createTestApp({
      routes: routes({
        'GET /obligations/{id}': ok(due),
        'GET /payments': ok({ items: [], nextCursor: null }),
        'GET /cash-tenders': ok({ items: [], nextCursor: null }),
      }),
    });
    render(app.at(`/finance/obligations/${due.id}`));
    expect(await screen.findByRole('region', { name: 'Take a payment' })).toBeInTheDocument();
    expect(screen.getByText(/Taking the payment at the desk stops it first/)).toBeInTheDocument();
  });
});
