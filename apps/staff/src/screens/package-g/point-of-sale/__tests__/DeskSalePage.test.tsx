/**
 * Staff S 4a front desk sale, card outcomes (SPK-PAY-007, §4.11; management walkthrough issue 1):
 * a card is paid only when the API answers the sale `paid`. A card that timed out (`unknown`) or
 * is still processing waits for the processor, with no receipt offered; a declined card says so.
 */
import { fakeResponse, type FakeHandler } from '@sportspark/api-client/testing';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import {
  ATTEMPT_ID,
  CUSTOMER_ID,
  SALE_ID,
  SESSION_ID,
  baseRoutes,
  page,
  paidSale,
  permissions,
  product,
  register,
  sale,
  saleWithLine,
  tender,
} from '../../../../features/pos-access-accounting/__tests__/fixtures';
import { FACILITY_A, createTestApp, staffMe } from '../../../../testing/test-app';
import { cardOutcome } from '../DeskSalePage';

const HOUSEHOLD = '0192f1a0-0000-7000-8000-0000000000f9';

function routes(afterTender: () => unknown): Record<string, FakeHandler> {
  return {
    ...baseRoutes(),
    'GET /me': staffMe([FACILITY_A]),
    'GET /me/permissions': permissions(['point_of_sale'], ['finance.operate_register']),
    'GET /households/{id}': {
      status: 200,
      body: {
        id: HOUSEHOLD,
        name: 'Rivera household',
        members: [{ personId: CUSTOMER_ID, label: null }],
        revision: 1,
        createdAt: '2023-05-01T00:00:00.000Z',
      },
    },
    'GET /obligations': page([]),
    'GET /credits': page([]),
    'GET /pos-products': page([product()]),
    'GET /pos-registers': page([register({ openSessionId: SESSION_ID })]),
    'POST /pos-sales': () => fakeResponse(201, sale({ customerPersonId: CUSTOMER_ID })),
    'POST /pos-sales/{id}/lines': () =>
      fakeResponse(201, saleWithLine({ customerPersonId: CUSTOMER_ID, revision: 2 })),
    'POST /pos-sales/{id}/tenders': () => fakeResponse(201, afterTender()),
  };
}

async function chargeCard(scenario: string) {
  const user = userEvent.setup();
  await user.click(await screen.findByRole('tab', { name: 'Snack bar' }));
  await user.click(await screen.findByRole('button', { name: /^Water bottle/ }));
  await user.selectOptions(await screen.findByLabelText(/^Development card method/), scenario);
  await user.click(screen.getByRole('button', { name: 'Charge card · $2.50' }));
}

const unknownCard = tender({
  kind: 'card',
  amountMinor: 542,
  status: 'pending',
  paymentAttemptId: ATTEMPT_ID,
  paymentStatus: 'unknown',
  settledAt: null,
});

describe('S 4a front desk sale: card outcomes', () => {
  it('SPK-PAY-007, §4.11 (walkthrough issue 1): a card that timed out reads "Waiting for the card processor", never paid, and offers the sale, not a receipt', async () => {
    const app = createTestApp({
      routes: routes(() =>
        saleWithLine({
          customerPersonId: CUSTOMER_ID,
          pendingMinor: 542,
          remainingMinor: 0,
          tenders: [unknownCard],
          revision: 3,
        }),
      ),
    });
    render(app.at(`/finance/point-of-sale/desk?household=${HOUSEHOLD}`));
    await chargeCard('pm_fake_timeout');
    const status = await screen.findByRole('status');
    expect(status).toHaveTextContent('Waiting for the card processor · $2.50');
    expect(status).toHaveTextContent('nothing is paid yet and there is no receipt');
    expect(status).toHaveTextContent('do not charge the card again');
    expect(screen.queryByText(/^Paid /)).toBeNull();
    expect(screen.queryByText(/Receipt sent/)).toBeNull();
    expect(screen.queryByRole('link', { name: 'Open the receipt' })).toBeNull();
    expect(within(status).getByRole('link', { name: 'Follow the sale' })).toHaveAttribute(
      'href',
      `/finance/point-of-sale/sales/${SALE_ID}`,
    );
    const tenders = app.fake.requests.filter((r) => r.route === '/pos-sales/{id}/tenders');
    expect(tenders).toHaveLength(1);
    expect(tenders[0]?.body).toMatchObject({ kind: 'card', paymentMethodToken: 'pm_fake_timeout' });
  });

  it('SPK-PAY-007 (walkthrough issue 1): a declined card says the card was not charged and the sale stays open', async () => {
    const app = createTestApp({
      routes: routes(() =>
        saleWithLine({
          customerPersonId: CUSTOMER_ID,
          tenders: [
            tender({
              kind: 'card',
              status: 'failed',
              paymentAttemptId: ATTEMPT_ID,
              paymentStatus: 'failed',
              failureReason: 'Card declined',
              settledAt: null,
            }),
          ],
          revision: 3,
        }),
      ),
    });
    render(app.at(`/finance/point-of-sale/desk?household=${HOUSEHOLD}`));
    await chargeCard('pm_fake_decline');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('The card was not charged · $2.50');
    expect(alert).toHaveTextContent('Card declined. The sale stays open and unpaid');
    expect(screen.queryByText(/^Paid /)).toBeNull();
  });

  it('SPK-PAY-012: a card the API answers paid reads paid, with the receipt', async () => {
    const app = createTestApp({
      routes: routes(() =>
        paidSale({
          customerPersonId: CUSTOMER_ID,
          tenders: [tender({ kind: 'card', paymentStatus: 'succeeded' })],
        }),
      ),
    });
    render(app.at(`/finance/point-of-sale/desk?household=${HOUSEHOLD}`));
    await chargeCard('pm_fake_visa');
    expect(await screen.findByText('Paid $2.50 by card')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open the receipt' })).toHaveAttribute(
      'href',
      `/finance/point-of-sale/sales/${SALE_ID}/receipt`,
    );
  });

  it('SPK-PAY-007: cardOutcome is paid only for a paid sale', () => {
    expect(cardOutcome(paidSale())).toBe('paid');
    expect(cardOutcome(saleWithLine({ tenders: [unknownCard] }))).toBe('waiting');
    expect(
      cardOutcome(
        saleWithLine({
          tenders: [tender({ kind: 'card', status: 'pending', paymentStatus: 'processing' })],
        }),
      ),
    ).toBe('waiting');
    expect(
      cardOutcome(saleWithLine({ tenders: [tender({ kind: 'card', status: 'failed' })] })),
    ).toBe('declined');
  });
});
