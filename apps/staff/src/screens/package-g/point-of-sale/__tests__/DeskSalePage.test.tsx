/**
 * Staff S 4a front desk sale. Card outcomes (SPK-PAY-007, §4.11; management walkthrough issue 1): a
 * card is paid only when the API answers the sale `paid`. A card that timed out (`unknown`) or is
 * still processing waits for the processor, with no receipt offered; a declined card says so.
 * Fees at the desk (SPK-PAY-012, SPK-PAY-004): taken with the point of sale turned off, by cash,
 * check or card terminal with its number, a team fee and a player's share included, and never
 * taken twice when one of several is refused or not answered.
 */
import { fakeResponse, type FakeHandler } from '@sportspark/api-client/testing';
import { render, screen, waitFor, within } from '@testing-library/react';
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
import {
  apiError,
  cashTender,
  obligation,
  ok,
} from '../../../../features/registration-finance/__tests__/fixtures';
import { FACILITY_A, createTestApp, staffMe } from '../../../../testing/test-app';
import { cardOutcome } from '../DeskSalePage';

const HOUSEHOLD = '0192f1a0-0000-7000-8000-0000000000f9';

function routes(afterTender: () => unknown): Record<string, FakeHandler> {
  return {
    ...baseRoutes(),
    'GET /me': staffMe([FACILITY_A]),
    'GET /me/permissions': permissions(
      ['point_of_sale'],
      ['finance.operate_register', 'finance.record_tender'],
    ),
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
  await user.selectOptions(await screen.findByLabelText(/^Test card outcome/), scenario);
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
    const status = await within(screen.getByRole('main')).findByRole('status');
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

  it('SPK-PAY-012: items are paid by cash or the terminal with its slip number; the register takes no check', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes(() => paidSale({ customerPersonId: CUSTOMER_ID })),
    });
    render(app.at(`/finance/point-of-sale/desk?household=${HOUSEHOLD}`));
    await user.click(await screen.findByRole('tab', { name: 'Snack bar' }));
    await user.click(await screen.findByRole('button', { name: /^Water bottle/ }));
    await user.click(screen.getByRole('radio', { name: 'Check' }));
    expect(screen.getByText(/The register takes no checks for items/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Record the payment/ })).toBeDisabled();
    await user.click(screen.getByRole('radio', { name: 'Card on our own terminal' }));
    await user.type(screen.getByLabelText(/^Terminal slip number/), 'SLIP-9');
    await user.click(screen.getByRole('button', { name: 'Record the payment · $2.50' }));
    expect(await screen.findByText('Paid $2.50 by card on your terminal')).toBeInTheDocument();
    expect(
      app.fake.requests.find((r) => r.route === '/pos-sales/{id}/tenders')?.body,
    ).toMatchObject({ kind: 'external', evidence: { reference: 'SLIP-9' } });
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

describe('S 4a front desk: fees with the point of sale turned off', () => {
  const FEE_A = '0192f1a0-0000-7000-8000-00000000fa01';
  const FEE_B = '0192f1a0-0000-7000-8000-00000000fa02';
  const TEAM_FEE = '0192f1a0-0000-7000-8000-00000000fa03';
  const TEAM = '0192f1a0-0000-7000-8000-00000000fa04';
  const SHARE = '0192f1a0-0000-7000-8000-00000000fa05';
  const usd = (remainingMinor: number) => ({
    amountMinor: remainingMinor,
    receivedMinor: 0,
    allocatedMinor: 0,
    remainingMinor,
    excessMinor: 0,
    currency: 'USD',
  });
  const own = { kind: 'person' as const, personId: CUSTOMER_ID, teamEntryId: null };
  const feeA = obligation({ id: FEE_A, debtor: own, description: 'Camp', totals: usd(4000) });
  const feeB = obligation({ id: FEE_B, debtor: own, description: 'Uniform', totals: usd(2500) });

  function feeRoutes(extra: Record<string, FakeHandler> = {}): Record<string, FakeHandler> {
    return {
      ...routes(() => null),
      'GET /me/permissions': permissions([], ['finance.record_tender']),
      'GET /obligations': page([feeA, feeB]),
      'POST /cash-tenders': (request) => {
        const body = request.body as Record<string, unknown>;
        return fakeResponse(201, cashTender({ ...body, payerPersonId: CUSTOMER_ID } as never));
      },
      ...extra,
    };
  }
  const at = `/finance/point-of-sale/desk?household=${HOUSEHOLD}`;
  const tendersOf = (app: ReturnType<typeof createTestApp>) =>
    app.fake.requests.filter((r) => r.route === '/cash-tenders' && r.method === 'POST');

  it('SPK-PAY-012: takes a fee by check with its number, shows the receipt, and leaves out everything that sells', async () => {
    const user = userEvent.setup();
    const app = createTestApp({ routes: feeRoutes() });
    render(app.at(at));
    await user.click(await screen.findByRole('button', { name: /Camp/ }));
    expect(screen.getByRole('heading', { name: 'Take a payment' })).toBeInTheDocument();
    expect(screen.queryByText(/turned off/i)).toBeNull();
    expect(screen.queryByRole('tab')).toBeNull();
    expect(screen.queryByText(/register|card on file/i)).toBeNull();
    expect(screen.queryByRole('button', { name: /^Charge card/ })).toBeNull();
    expect(app.fake.requests.some((r) => r.route?.startsWith('/pos-'))).toBe(false);

    const form = screen.getByRole('form', { name: 'Take the payment' });
    const record = () => within(form).getByRole('button', { name: 'Record the payment · $40.00' });
    await user.click(record());
    expect(within(form).getByText('Choose how the money was taken.')).toBeInTheDocument();
    await user.click(within(form).getByRole('radio', { name: 'Check' }));
    await user.click(record());
    expect(within(form).getByText('Enter the check number.')).toBeInTheDocument();
    expect(tendersOf(app)).toHaveLength(0);
    await user.type(within(form).getByLabelText(/^Check number/), '1042');
    await user.click(record());
    expect(await screen.findByText('Paid $40.00 by check')).toBeInTheDocument();
    expect(tendersOf(app)[0]?.body).toEqual({
      obligationId: FEE_A,
      facilityId: FACILITY_A,
      tenderKind: 'check',
      amountMinor: 4000,
      currency: 'USD',
      payerPersonId: CUSTOMER_ID,
      evidence: { reference: '1042' },
    });
    const receipt = screen.getByRole('region', { name: 'Receipt' });
    expect(receipt).toHaveTextContent('Camp$40.00');
    expect(receipt).toHaveTextContent('Paid $40.00 · Check, number 1042');
    expect(screen.queryByText(/Receipt sent/)).toBeNull();
    expect(screen.getByRole('button', { name: 'New payment' })).toBeInTheDocument();
  });

  it('SPK-PAY-004: finds the team fee an adult pays for, asks for their share, and names the share in the payment', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: feeRoutes({
        'GET /obligations': page([
          obligation({
            id: TEAM_FEE,
            debtor: { kind: 'team_entry', personId: null, teamEntryId: TEAM },
            mode: 'team_with_contributions',
            source: { kind: 'team_fee', id: null },
            orderId: null,
            description: 'League fee',
            totals: usd(90000),
            contributions: [
              {
                id: SHARE,
                requestedPersonId: CUSTOMER_ID,
                amountMinor: 7500,
                currency: 'USD',
                status: 'requested',
                paidAt: null,
              },
            ],
          }),
        ]),
        'GET /team-entries/{id}': ok({ id: TEAM, team: { id: TEAM, name: 'Sparks' } }),
      }),
    });
    render(app.at(at));
    const tile = await screen.findByRole('button', { name: /Sparks: League fee/ });
    expect(tile).toHaveTextContent('$75.00 of $900.00');
    expect(tile).toHaveTextContent(/share/);
    expect(app.fake.requests.find((r) => r.route === '/obligations')?.query).toMatchObject({
      payablePersonId: CUSTOMER_ID,
      status: 'open',
    });
    await user.click(tile);
    const form = screen.getByRole('form', { name: 'Take the payment' });
    await user.click(within(form).getByRole('radio', { name: 'Card on our own terminal' }));
    await user.type(within(form).getByLabelText(/^Terminal slip number/), 'SLIP-77');
    await user.click(within(form).getByRole('button', { name: 'Record the payment · $75.00' }));
    expect(await screen.findByText('Paid $75.00 by card on your terminal')).toBeInTheDocument();
    expect(tendersOf(app)[0]?.body).toMatchObject({
      obligationId: TEAM_FEE,
      contributionRequestId: SHARE,
      payerPersonId: CUSTOMER_ID,
      amountMinor: 7500,
      tenderKind: 'external_terminal',
      evidence: { reference: 'SLIP-77' },
    });
    expect(screen.getByRole('region', { name: 'Receipt' })).toHaveTextContent('Sparks: League fee');
  });

  it('SPK-PAY-012: a part payment takes the amount typed, never more than is owed', async () => {
    const user = userEvent.setup();
    const app = createTestApp({ routes: feeRoutes() });
    render(app.at(at));
    await user.click(await screen.findByRole('button', { name: /Camp/ }));
    const amount = screen.getByLabelText('Amount for Camp (USD)');
    expect(amount).toHaveValue('40.00');
    await user.click(screen.getByRole('radio', { name: 'Cash' }));
    await user.clear(amount);
    await user.type(amount, '55');
    await user.click(screen.getByRole('button', { name: 'Record the payment · $55.00' }));
    expect(screen.getByText('Only $40.00 is still owed.')).toBeInTheDocument();
    expect(tendersOf(app)).toHaveLength(0);
    await user.clear(amount);
    await user.type(amount, '15');
    await user.click(screen.getByRole('button', { name: 'Record the payment · $15.00' }));
    expect(await screen.findByText('Paid $15.00 by cash')).toBeInTheDocument();
    expect(tendersOf(app)[0]?.body).toMatchObject({ amountMinor: 1500, tenderKind: 'cash' });
  });

  it('SPK-PAY-007: after an unknown answer the cart is locked, the same request is sent again, and the rest follows without taking anything twice', async () => {
    const user = userEvent.setup();
    let calls = 0;
    const app = createTestApp({
      routes: feeRoutes({
        'POST /cash-tenders': (request) => {
          calls += 1;
          if (calls === 2) throw new TypeError('network down');
          const body = request.body as Record<string, unknown>;
          return fakeResponse(201, cashTender({ ...body, id: `t-${calls}` } as never));
        },
      }),
    });
    render(app.at(at));
    await user.click(await screen.findByRole('button', { name: /Camp/ }));
    await user.click(screen.getByRole('button', { name: /Uniform/ }));
    await user.click(screen.getByRole('radio', { name: 'Cash' }));
    await user.click(screen.getByRole('button', { name: 'Record the payment · $65.00' }));
    expect(await screen.findByTestId('request-locked')).toBeInTheDocument();
    // What was recorded left the cart; what is not known cannot be changed.
    const cart = screen.getByRole('list', { name: 'In the cart' });
    expect(within(cart).queryByLabelText('Amount for Camp (USD)')).toBeNull();
    expect(within(cart).getByLabelText('Amount for Uniform (USD)')).toBeDisabled();
    expect(
      screen.getByText('Already recorded, do not take it again: Camp $40.00.'),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Change' })).toBeDisabled();
    expect(screen.getByRole('button', { name: /^Record the payment/ })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: /Try again/ }));
    expect(await screen.findByText('Paid $65.00 by cash')).toBeInTheDocument();
    const sent = tendersOf(app);
    expect(sent.map((r) => (r.body as { obligationId: string }).obligationId)).toEqual([
      FEE_A,
      FEE_B,
      FEE_B,
    ]);
    expect(sent[2]?.headers['idempotency-key']).toBe(sent[1]?.headers['idempotency-key']);
    const receipt = screen.getByRole('region', { name: 'Receipt' });
    expect(receipt).toHaveTextContent('Camp$40.00');
    expect(receipt).toHaveTextContent('Uniform$25.00');
  });

  it('SPK-PAY-007: a fee whose card payment is on its way cannot be taken again', async () => {
    const app = createTestApp({
      routes: feeRoutes({
        'GET /obligations': page([
          obligation({
            ...feeA,
            liveAttempt: { paymentAttemptId: ATTEMPT_ID, status: 'processing' } as never,
          }),
        ]),
      }),
    });
    render(app.at(at));
    const tile = await screen.findByRole('button', { name: /Camp/ });
    expect(tile).toBeDisabled();
    expect(tile).toHaveTextContent('A card payment is on its way. Do not take another.');
  });

  it('SPK-REG-006: a place the family reserved is found here too and paid on its registration', async () => {
    const app = createTestApp({
      routes: feeRoutes({
        'GET /obligations': page([]),
        'GET /desk-reservations': ok({
          items: [
            {
              id: '0192f1a0-0000-7000-8000-00000000fb01',
              basketId: '0192f1a0-0000-7000-8000-00000000fb02',
              code: 'K7M2QX',
              status: 'waiting',
              reservedAt: '2026-10-24T10:00:00.000Z',
              payBy: '2026-10-26T04:00:00.000Z',
              facility: { id: FACILITY_A, name: 'North Park 1', timezone: 'America/Los_Angeles' },
              closedAt: null,
              basketStatus: 'held',
              payer: { personId: CUSTOMER_ID, displayName: 'Dana Ortiz' },
              participants: [
                {
                  personId: CUSTOMER_ID,
                  displayName: 'Maya Ortiz',
                  offeringId: TEAM,
                  offeringName: 'Spring academy U10',
                },
              ],
              subtotalMinor: 12500,
              currency: 'USD',
            },
          ],
          nextCursor: null,
          waitingCount: 1,
        }),
      }),
    });
    render(app.at(at));
    const list = await screen.findByRole('list', { name: 'Reserved places to pay for' });
    expect(list).toHaveTextContent('Maya Ortiz, Spring academy U10');
    expect(list).toHaveTextContent('code K7M-2QX');
    expect(within(list).getByRole('link', { name: 'Take the payment' })).toHaveAttribute(
      'href',
      '/registrations/assisted/0192f1a0-0000-7000-8000-00000000fb02',
    );
  });

  it('SPK-PAY-012: a payment the API refuses is not on a receipt, and the fee stays in the cart', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: feeRoutes({
        'POST /cash-tenders': apiError(409, 'RESOURCE_CONFLICT', {
          message: 'This is more than is still owed.',
          details: { code: 'TENDER_EXCEEDS_BALANCE' },
        }),
      }),
    });
    render(app.at(at));
    await user.click(await screen.findByRole('button', { name: /Camp/ }));
    await user.click(screen.getByRole('radio', { name: 'Cash' }));
    await user.click(screen.getByRole('button', { name: 'Record the payment · $40.00' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.queryByText(/^Paid /)).toBeNull();
    expect(screen.getByLabelText('Amount for Camp (USD)')).toBeEnabled();
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /^Record the payment/ })).toBeEnabled(),
    );
  });

  it('SPK-PAY-012: without a family the desk is told whom to look for, not what to sell', async () => {
    const app = createTestApp({ routes: feeRoutes() });
    render(app.at('/finance/point-of-sale/desk'));
    expect(await screen.findByText(/Choose the family to see what they owe/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Waiting to pay' })).toHaveAttribute(
      'href',
      '/registrations/waiting-to-pay',
    );
  });
});
