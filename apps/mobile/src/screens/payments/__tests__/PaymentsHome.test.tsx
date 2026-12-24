/**
 * Handoff M 4a Payments & receipts and M 4b Receipt with a refund request (SPK-PAY-005,
 * SPK-PAY-008, SPK-REG-010, SPK-SUPPORT-002).
 */
import { apiErrorBody, fakeResponse } from '@sportspark/api-client/testing';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import { Linking } from 'react-native';
import {
  DOCUMENT_ASK_AGAIN,
  DOCUMENT_NOT_OPENED,
  DOCUMENT_OPENED,
  documentUrl,
} from '../../../features/money/documents';
import {
  cancellationPreview,
  consequence,
  IDS,
  obligation,
  order,
  paymentAttempt,
  receipt,
} from '../../../features/money/testing/fixtures';
import {
  contributionRequest,
  IDS as TEAM_IDS,
  myTeamEntry,
} from '../../../features/teams/testing/fixtures';
import { createTestApp, mePermissions } from '../../../testing/test-app';
import { dueInAll, PaymentsHomeScreen } from '../PaymentsHomeScreen';
import { obligationTitle } from '../PaymentsScreen';
import { feeName } from '../../../features/money/format';
import { todoItems } from '../../../features/home/todo';
import { ReceiptScreen } from '../ReceiptScreen';
import { historyRows, refundWords, rowAmount } from '../receipts-model';

const mockPush = jest.fn();
jest.mock('expo-router', () => ({
  ...jest.requireActual('expo-router'),
  useRouter: () => ({ push: mockPush, replace: jest.fn(), back: jest.fn(), canGoBack: () => true }),
}));
beforeEach(() => mockPush.mockClear());

const ok = (body: unknown) => ({ status: 200, body });
const ME = {
  principal: {
    kind: 'customer',
    organizationId: IDS.facility,
    accountId: IDS.operation,
    personId: IDS.self,
    staffRoles: [],
    facilityIds: [],
  },
  person: {
    id: IDS.self,
    kind: 'adult',
    givenName: 'Dana',
    familyName: 'Ortiz',
    dateOfBirth: null,
    status: 'active',
    mergedIntoPersonId: null,
    revision: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
  staffMemberships: [],
  authorities: [{ subjectPersonId: IDS.child, permissions: ['view', 'pay', 'register'] }],
};

const camp = order({
  totalMinor: 20880,
  lines: [
    {
      ...order().lines[0],
      id: IDS.enrollmentB,
      enrollmentId: IDS.enrollment,
      description: 'Winter Break Camp · week 1',
      baseAmountMinor: 11600,
      discountMinor: 1160,
      totalMinor: 10440,
    },
    {
      ...order().lines[0],
      id: IDS.enrollmentC,
      enrollmentId: IDS.enrollmentB,
      description: 'Winter Break Camp · week 2',
      baseAmountMinor: 11600,
      discountMinor: 1160,
      totalMinor: 10440,
    },
  ],
});
const paid = paymentAttempt({ amountMinor: 20880, obligationId: null, purpose: 'checkout' });

function routes(extra: Record<string, unknown> = {}) {
  return {
    'GET /me': ok(ME),
    'GET /person-names': ok({
      items: [
        {
          personId: IDS.child,
          canonicalPersonId: IDS.child,
          givenName: 'Maya',
          familyName: 'Ortiz',
          displayName: 'Maya Ortiz',
          kind: 'child',
        },
      ],
    }),
    'GET /obligations': (req: { query: Record<string, string> }) =>
      fakeResponse(200, {
        items:
          req.query.debtorPersonId === IDS.child
            ? [
                obligation({
                  description: 'Spring Rec League · 2 of 3',
                  debtor: { kind: 'person', personId: IDS.child, teamEntryId: null },
                  status: 'open',
                }),
              ]
            : [],
        nextCursor: null,
      }),
    'GET /people/{id}/waivers': ok({ personId: IDS.child, evaluated: true, waivers: [] }),
    'GET /me/team-invitations': ok({ items: [], nextCursor: null }),
    'GET /me/payments': ok({ items: [paid], nextCursor: null }),
    'GET /me/receipts': ok({ items: [receipt()], nextCursor: null }),
    'GET /payments/{id}': ok({
      ...paid,
      refundableMinor: 20880,
      refunds: [
        {
          id: IDS.credit,
          status: 'succeeded',
          amountMinor: 1200,
          currency: 'USD',
          requestedAt: '2026-10-25T10:00:00.000Z',
        },
      ],
    }),
    'GET /orders/{id}': ok(camp),
    'GET /people/{id}/money-summary': ok({
      personId: IDS.self,
      accountBalance: [],
      openObligations: 1,
      pastDueObligations: 0,
      creditsAvailable: [{ amountMinor: 2500, currency: 'USD' }],
      creditsPendingApproval: [],
      paidThisYear: [{ amountMinor: 128400, currency: 'USD' }],
      refundedThisYear: [],
      paidSince: '2026-01-01T00:00:00.000Z',
      yearTimeZone: 'America/Los_Angeles',
      asOf: '2026-10-24T12:00:00.000Z',
    }),
    'GET /me/cases': ok({ items: [], nextCursor: null }),
    'GET /enrollments/{id}/cancellation-preview': (req: { params: Record<string, string> }) =>
      fakeResponse(
        200,
        cancellationPreview({
          enrollmentId: req.params.id,
          financialConsequence: consequence({
            amountMinor: 11600,
            explanation: 'Full refund until Dec 8.',
          }),
        }),
      ),
    ...extra,
  };
}

describe('handoff M 4a Payments & receipts', () => {
  it('SPK-UX-011: the next payment on top with Pay now; without plans and documents, no Manage plan and no tax summary', async () => {
    const app = createTestApp({ routes: routes() as never });
    render(<PaymentsHomeScreen />, { wrapper: app.wrapper });
    const next = await screen.findByTestId('payments-next');
    expect(within(next).getByText(/Spring Rec League · 2 of 3/)).toBeOnTheScreen();
    expect(within(next).queryByRole('button', { name: 'Manage plan' })).toBeNull();
    fireEvent.press(within(next).getByRole('button', { name: 'Pay now' }));
    expect(await screen.findByTestId('pay-sheet')).toBeOnTheScreen();
    expect(await screen.findByText('$1,284')).toBeOnTheScreen();
    expect(screen.queryByText(/tax summary/i)).toBeNull();
    expect(screen.queryByText(/proposed/i)).toBeNull();
  });

  it('SPK-PAY-008, SPK-PAY-011: "Paid this year" is what was paid less what was given back, and says so', async () => {
    const summary = (paidMinor: number, refundedMinor: number) =>
      routes({
        'GET /people/{id}/money-summary': ok({
          personId: IDS.self,
          accountBalance: [],
          openObligations: 0,
          pastDueObligations: 0,
          creditsAvailable: [],
          creditsPendingApproval: [],
          paidThisYear: paidMinor > 0 ? [{ amountMinor: paidMinor, currency: 'USD' }] : [],
          refundedThisYear: [{ amountMinor: refundedMinor, currency: 'USD' }],
          paidSince: '2026-01-01T00:00:00.000Z',
          yearTimeZone: 'America/Los_Angeles',
          asOf: '2026-10-24T12:00:00.000Z',
        }),
      }) as never;
    const { wrapper } = createTestApp({ routes: summary(128400, 60050) });
    const { unmount } = render(<PaymentsHomeScreen />, { wrapper });
    const tile = await screen.findByTestId('payments-paid-year');
    expect(await within(tile).findByText('$683.50')).toBeOnTheScreen();
    expect(within(tile).getByText('$600.50 given back is taken off')).toBeOnTheScreen();
    unmount();
    // A payment of last year given back this year: never less than nothing.
    render(<PaymentsHomeScreen />, {
      wrapper: createTestApp({ routes: summary(0, 5000) }).wrapper,
    });
    const other = await screen.findByTestId('payments-paid-year');
    expect(await within(other).findByText('$50 given back is taken off')).toBeOnTheScreen();
    expect(within(other).getByText('$0')).toBeOnTheScreen();
  });

  it('SPK-PAY-004: a captain whose team owes its fee, and a player asked for a share, never read "All paid"', async () => {
    const teamFee = obligation({
      id: IDS.enrollment,
      description: 'Desert Foxes: Winter 2027 team fee',
      debtor: { kind: 'team_entry', personId: null, teamEntryId: TEAM_IDS.entry },
      responsiblePayerPersonId: IDS.self,
      status: 'open',
      dueAt: '2026-11-05T20:00:00.000Z',
      totals: { ...obligation().totals, remainingMinor: 60000 },
      contributions: [
        {
          id: IDS.credit,
          requestedPersonId: IDS.child,
          amountMinor: 20000,
          currency: 'USD',
          status: 'requested',
          paidAt: null,
        },
      ],
    });
    const share = contributionRequest({ amountMinor: 1500 });
    const mine = myTeamEntry();
    const { wrapper } = createTestApp({
      routes: routes({
        'GET /obligations': (req: { query: Record<string, string> }) =>
          fakeResponse(200, {
            items: req.query.teamEntryId === mine.teamEntry.id ? [teamFee] : [],
            nextCursor: null,
          }),
        'GET /me/team-entries': ok([
          {
            ...mine,
            members: [{ personId: IDS.self, roles: ['captain'], rosterStatus: null }],
          },
        ]),
        'GET /me/contribution-requests': ok({ items: [share], nextCursor: null }),
      }),
    });
    render(<PaymentsHomeScreen />, { wrapper });
    const due = await screen.findByTestId('payments-team-dues');
    expect(within(due).getByText('Desert Foxes: Winter 2027 team fee')).toBeOnTheScreen();
    expect(within(due).getByText('$400.00 to pay · due Thu, Nov 5')).toBeOnTheScreen();
    expect(within(due).getByText('$15.00 to pay')).toBeOnTheScreen();
    expect(screen.queryByTestId('payments-all-paid')).toBeNull();
    fireEvent.press(within(due).getByText('Desert Foxes: Winter 2027 team fee'));
    expect(mockPush).toHaveBeenCalledWith(`/payments/${teamFee.id}`);
  });

  it('SPK-PAY-004: the fee of a team that was taken out of the season is due until staff cancel it, never "All paid"', async () => {
    const mine = myTeamEntry();
    const left = {
      ...mine,
      teamEntry: { ...mine.teamEntry, status: 'withdrawn' as const },
      members: [{ personId: IDS.self, roles: ['captain' as const], rosterStatus: null }],
    };
    const fee = obligation({
      id: IDS.enrollment,
      description: 'Desert Foxes: Winter 2027 team fee',
      debtor: { kind: 'team_entry', personId: null, teamEntryId: mine.teamEntry.id },
      responsiblePayerPersonId: IDS.self,
      status: 'open',
      totals: { ...obligation().totals, remainingMinor: 60000 },
      contributions: [],
    });
    const { wrapper } = createTestApp({
      routes: routes({
        'GET /obligations': (req: { query: Record<string, string> }) =>
          fakeResponse(200, {
            items: req.query.teamEntryId === mine.teamEntry.id ? [fee] : [],
            nextCursor: null,
          }),
        // As the service answers: live entries only, unless a status is asked for.
        'GET /me/team-entries': (req: { query: Record<string, string> }) =>
          fakeResponse(200, req.query.status === 'withdrawn' ? [left] : []),
        'GET /me/contribution-requests': ok({ items: [], nextCursor: null }),
      }),
    });
    render(<PaymentsHomeScreen />, { wrapper });
    const due = await screen.findByTestId('payments-team-dues');
    expect(within(due).getByText(/^\$600\.00 to pay/)).toBeOnTheScreen();
    expect(screen.queryByTestId('payments-all-paid')).toBeNull();
  });

  it('SPK-PAY-004, SPK-UX-008: a team read that failed is said so, never "All paid"; one that is refused owes nothing', async () => {
    const failing = createTestApp({
      routes: routes({
        'GET /obligations': ok({ items: [], nextCursor: null }),
        'GET /me/team-entries': () => fakeResponse(500, apiErrorBody('INTERNAL')),
        'GET /me/contribution-requests': ok({ items: [], nextCursor: null }),
      }),
    });
    const view = render(<PaymentsHomeScreen />, { wrapper: failing.wrapper });
    expect(await screen.findByRole('button', { name: 'Try again' })).toBeOnTheScreen();
    expect(screen.queryByTestId('payments-all-paid')).toBeNull();
    view.unmount();
    const refused = createTestApp({
      routes: routes({
        'GET /obligations': ok({ items: [], nextCursor: null }),
        'GET /me/team-entries': () => fakeResponse(403, apiErrorBody('ACCESS_DENIED')),
        'GET /me/contribution-requests': ok({ items: [], nextCursor: null }),
      }),
    });
    render(<PaymentsHomeScreen />, { wrapper: refused.wrapper });
    expect(await screen.findByTestId('payments-all-paid')).toBeOnTheScreen();
  });

  it('SPK-PAY-012: money taken at the front desk is in the history, with a check the bank returned', async () => {
    const atDesk = { sourceKind: 'cash_tender', paymentAttemptId: null, cashTenderId: IDS.credit };
    const { wrapper } = createTestApp({
      routes: routes({
        'GET /me/payments': ok({ items: [], nextCursor: null }),
        'GET /me/receipts': ok({
          items: [
            receipt({ ...atDesk, id: IDS.enrollment, amountMinor: 25000 }),
            receipt({ ...atDesk, id: IDS.enrollmentB, amountMinor: 60000, reversedMinor: 60000 }),
          ],
          nextCursor: null,
        }),
      }),
    });
    render(<PaymentsHomeScreen />, { wrapper });
    const history = await screen.findByTestId('payments-history');
    expect(within(history).getAllByText(/At the front desk/)).toHaveLength(2);
    expect(within(history).getByText('$250.00')).toBeOnTheScreen();
    expect(within(history).getByText('$600.00')).toBeOnTheScreen();
    expect(within(history).getByText(/No longer counts$/)).toBeOnTheScreen();
    expect(screen.queryByText('No payments yet')).toBeNull();
  });

  it('SPK-PAY-018 (Proposed): with instalment plans on, Manage plan opens the plans; saved cards has its row', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /me/permissions': mePermissions({
          enabled: ['saved_payment_methods', 'pay_time_installments'],
        }),
        'GET /me/installment-plans': ok({ items: [] }),
        'GET /me/payment-methods': ok({ items: [] }),
      }) as never,
    });
    render(<PaymentsHomeScreen />, { wrapper: app.wrapper });
    const next = await screen.findByTestId('payments-next');
    await waitFor(() =>
      expect(within(next).getByRole('button', { name: 'Manage plan' })).toBeEnabled(),
    );
    expect(within(next).queryByText('Proposed')).toBeNull();
    expect(screen.getByTestId('payments-saved-cards')).toBeOnTheScreen();
    fireEvent.press(within(next).getByRole('button', { name: 'Manage plan' }));
    expect(await screen.findByText('No payment plan')).toBeOnTheScreen();
  });

  it('SPK-PAY-004: a payment that went through closes the Pay sheet and says so, so the fee cannot be paid again from it', async () => {
    const app = createTestApp({
      toasts: true,
      routes: routes({
        'POST /obligations/{id}/payments': (req: { params: Record<string, string> }) =>
          fakeResponse(201, {
            payment: paymentAttempt({
              status: 'succeeded',
              amountMinor: 4000,
              obligationId: req.params.id,
            }),
            receipt: receipt({ amountMinor: 4000, allocatedMinor: 4000 }),
            obligation: obligation({ id: req.params.id, status: 'settled' }),
            overpaymentCreditId: null,
          }),
      }) as never,
    });
    render(<PaymentsHomeScreen />, { wrapper: app.wrapper });
    const next = await screen.findByTestId('payments-next');
    fireEvent.press(within(next).getByRole('button', { name: 'Pay now' }));
    const sheet = await screen.findByTestId('pay-sheet');
    // The first development method ("Succeeds at once") is picked already.
    fireEvent.press(await within(sheet).findByRole('button', { name: /^Pay \$/u }));
    expect(await screen.findByText('Paid $40. Your receipt is below.')).toBeOnTheScreen();
    await waitFor(() => expect(screen.queryByTestId('pay-sheet')).toBeNull());
    expect(app.fake.requests.filter((r) => r.route === '/obligations/{id}/payments')).toHaveLength(
      1,
    );
  });

  it('history names what each payment was for and who; refunds are green with a +; a row opens its receipt', async () => {
    const app = createTestApp({ routes: routes() as never });
    render(<PaymentsHomeScreen />, { wrapper: app.wrapper });
    const history = await screen.findByTestId('payments-history');
    expect(
      await within(history).findByText('Winter Break Camp · week 1 + 1 more'),
    ).toBeOnTheScreen();
    expect(await within(history).findByText('+$12.00')).toBeOnTheScreen();
    fireEvent.press(
      within(history).getByRole('button', { name: /^Winter Break Camp · week 1 \+ 1 more, Maya/ }),
    );
    expect(mockPush).toHaveBeenLastCalledWith({
      pathname: '/payments/receipt/[paymentId]',
      params: { paymentId: paid.id },
    });
    fireEvent.press(
      screen.getByRole('button', { name: 'Filter: every payment, receipt and order' }),
    );
    expect(mockPush).toHaveBeenLastCalledWith('/payments/all?show=everyone');
  });

  it('SPK-PAY-005, SPK-PAY-012: cash paid at the front desk is in the history with what it was for, and so is money handed back there', async () => {
    const cash = receipt({
      id: IDS.booking,
      sourceKind: 'cash_tender',
      paymentAttemptId: null,
      cashTenderId: IDS.operation,
      amountMinor: 20880,
      allocatedMinor: 20880,
      reversedMinor: 0,
      returnedMinor: 5000,
      returnedAt: '2026-10-25T10:00:00.000Z',
      orderId: camp.id,
      obligationId: IDS.obligation,
    });
    // A wrong entry the desk took back says so.
    const mistake = receipt({
      ...cash,
      id: IDS.makeup,
      reversedMinor: 20880,
      returnedMinor: 0,
      returnedAt: null,
    });
    const app = createTestApp({
      routes: routes({
        'GET /me/payments': ok({ items: [], nextCursor: null }),
        'GET /me/receipts': ok({ items: [cash, mistake], nextCursor: null }),
      }) as never,
    });
    render(<PaymentsHomeScreen />, { wrapper: app.wrapper });
    const history = await screen.findByTestId('payments-history');
    expect(screen.queryByText('No payments yet')).toBeNull();
    expect(within(history).getAllByRole('button')).toHaveLength(3);
    expect(within(history).getAllByText(/At the front desk$/)).toHaveLength(2);
    expect(within(history).getAllByText(/At the front desk · No longer counts$/)).toHaveLength(1);
    expect(within(history).getByText('+$50.00')).toBeOnTheScreen();
    fireEvent.press(
      await within(history).findByRole('button', {
        name: /^Winter Break Camp · week 1 \+ 1 more, Maya, .*at the front desk, \$208\.80$/,
      }),
    );
    expect(mockPush).toHaveBeenLastCalledWith(`/payments/order/${camp.id}`);
  });

  it('SPK-UX-008: payments at the front desk that could not be read are said so, never "No payments yet"', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /me/payments': ok({ items: [], nextCursor: null }),
        'GET /me/receipts': () => fakeResponse(500, apiErrorBody('INTERNAL')),
      }) as never,
    });
    render(<PaymentsHomeScreen />, { wrapper: app.wrapper });
    expect(await screen.findByRole('button', { name: 'Try again' })).toBeOnTheScreen();
    expect(screen.queryByText('No payments yet')).toBeNull();
  });

  it("SPK-PAY-004 (family walkthrough issue 9): the next payment names whom it is for and the total due in all, so it agrees with You's Due now", async () => {
    const app = createTestApp({
      routes: routes({
        'GET /obligations': (req: { query: Record<string, string> }) =>
          fakeResponse(200, {
            items:
              req.query.debtorPersonId === IDS.child
                ? [
                    obligation({
                      description: 'Spring Rec League',
                      debtor: { kind: 'person', personId: IDS.child, teamEntryId: null },
                      totals: { ...obligation().totals, amountMinor: 12000, remainingMinor: 12000 },
                      dueAt: '2026-10-30T01:00:00.000Z',
                    }),
                  ]
                : [
                    obligation({
                      id: IDS.obligationB,
                      description: 'Field 1 rental',
                      debtor: { kind: 'person', personId: IDS.self, teamEntryId: null },
                      totals: { ...obligation().totals, amountMinor: 10200, remainingMinor: 10200 },
                      dueAt: '2026-11-30T01:00:00.000Z',
                    }),
                  ],
            nextCursor: null,
          }),
      }) as never,
    });
    render(<PaymentsHomeScreen />, { wrapper: app.wrapper });
    const next = await screen.findByTestId('payments-next');
    expect(await within(next).findByText(/Spring Rec League · Maya$/)).toBeOnTheScreen();
    expect(await within(next).findByTestId('payments-due-in-all')).toHaveTextContent(
      '$222.00 due in all · 2 to pay',
    );
    expect(dueInAll([])).toBeNull();
  });

  it('family walkthrough issue 35: the history waits for what each payment paid for, never "Payment" first', async () => {
    let answer: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const app = createTestApp({
      routes: routes({
        'GET /orders/{id}': async () => {
          await held;
          return fakeResponse(200, camp);
        },
      }) as never,
    });
    render(<PaymentsHomeScreen />, { wrapper: app.wrapper });
    expect(await screen.findByTestId('payments-history-loading')).toBeOnTheScreen();
    expect(screen.queryByText('Payment')).toBeNull();
    answer();
    const history = await screen.findByTestId('payments-history');
    expect(
      await within(history).findByText('Winter Break Camp · week 1 + 1 more'),
    ).toBeOnTheScreen();
    expect(app.fake.requests.some((r) => r.route === '/orders/{id}')).toBe(true);
  });

  it('family walkthrough issue 10: a checkout balance is named by its order\'s places and child, not "Registration order"', () => {
    const fee = obligation({ description: 'Registration order', orderId: camp.id });
    expect(obligationTitle(fee as never, camp as never, () => 'Maya')).toBe(
      'Winter Break Camp · week 1 + 1 more · Maya',
    );
    // Until the order is read it has the one name every screen uses for it (family walkthrough).
    expect(obligationTitle(fee as never, undefined, () => 'Maya')).toBe('Order');
  });

  it('family walkthrough: the API\'s "Registration order" reads "Order" on every screen; other fees keep their words', () => {
    expect(feeName('Registration order')).toBe('Order');
    expect(feeName('Spring league team fee · Maya')).toBe('Spring league team fee · Maya');
    const todo = todoItems({
      obligations: [obligation({ description: 'Registration order' }) as never],
      waivers: [],
      invitations: [],
      selfId: null,
      now: new Date('2026-10-24T12:00:00.000Z'),
    });
    expect(todo.map((t) => (t.kind === 'pay' ? t.label : null))).toEqual(['Order']);
  });

  it('pure parts: only payments that went through, refunds after their payment, amounts', () => {
    const rows = historyRows(
      [paid as never, paymentAttempt({ id: IDS.makeup, status: 'processing' }) as never],
      {},
      { [IDS.order]: camp as never },
      {},
    );
    expect(rows.map((r) => r.title)).toEqual(['Winter Break Camp · week 1 + 1 more']);
    // Tour issue 3-9 (SPK-PAY-005): two weeks with a hot lunch each are two places, not four.
    const lunch = (id: string, enrollmentId: string) => ({
      ...order().lines[0],
      id,
      enrollmentId,
      lineKind: 'addon',
      description: 'Hot lunch',
      baseAmountMinor: 3000,
      discountMinor: 0,
      totalMinor: 3000,
    });
    const withLunches = order({
      totalMinor: 26880,
      lines: [...camp.lines, lunch(IDS.makeup, IDS.enrollment), lunch(IDS.policy, IDS.enrollmentB)],
    });
    expect(
      historyRows([paid as never], {}, { [IDS.order]: withLunches as never }, {}).map(
        (r) => r.title,
      ),
    ).toEqual(['Winter Break Camp · week 1 + 1 more']);
    expect(rowAmount({ kind: 'refund', amountMinor: 1200, currency: 'USD' })).toBe('+$12.00');
    expect(refundWords(consequence() as never, () => '$60.00')).toBe('$60.00 back to your card');
    expect(refundWords(consequence({ kind: 'review_required' }) as never, () => '')).toBe(
      'The desk decides what comes back',
    );
  });
});

describe('handoff M 4b Receipt with a refund request', () => {
  it('SPK-UX-011: is itemised with the discount and the reference; without documents, no Download PDF', async () => {
    const app = createTestApp({ routes: routes() as never });
    render(<ReceiptScreen paymentId={paid.id} />, { wrapper: app.wrapper });
    const lines = await screen.findByTestId('receipt-lines');
    // The order's lines are a read of their own: they may arrive after the payment.
    expect(await within(lines).findByText('Winter Break Camp · week 1')).toBeOnTheScreen();
    expect(within(lines).getByText('−$23.20')).toBeOnTheScreen();
    // Tour issue 3-4 (SPK-UX-010): a receipt number from the payment, never the provider's
    // internal reference.
    expect(
      within(lines).getByText(`Receipt no. ${paid.id.replace(/-/g, '').slice(-12).toUpperCase()}`),
    ).toBeOnTheScreen();
    expect(within(lines).queryByText(/fake_ref_1/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Download PDF' })).toBeNull();
    expect(await screen.findByText('Full refund until Dec 8.')).toBeOnTheScreen();
  });

  it('"Cancel a week" lists the weeks with what comes back and sends a request the desk approves', async () => {
    const app = createTestApp({
      routes: routes({
        'POST /me/support-requests': {
          status: 201,
          body: {
            id: IDS.policy,
            category: 'payment',
            title: 'Cancel a week: Winter Break Camp · week 2',
            status: 'open',
            subjectPersonId: IDS.child,
            createdAt: '2026-10-24T12:00:00.000Z',
            updatedAt: '2026-10-24T12:00:00.000Z',
            resolvedAt: null,
          },
        },
      }) as never,
    });
    render(<ReceiptScreen paymentId={paid.id} />, { wrapper: app.wrapper });
    fireEvent.press(await screen.findByRole('button', { name: 'Cancel a week' }));
    const week = await screen.findByRole('radio', {
      name: 'Winter Break Camp · week 2, $116.00 back to your card',
    });
    fireEvent.press(week);
    fireEvent.press(screen.getByRole('button', { name: 'Send the request' }));
    await waitFor(() =>
      expect(app.fake.requests.some((r) => r.route === '/me/support-requests')).toBe(true),
    );
    const sent = app.fake.requests.find((r) => r.route === '/me/support-requests');
    expect(sent?.headers['idempotency-key']).toBeTruthy();
    expect(sent?.body).toMatchObject({
      category: 'payment',
      title: 'Cancel a week: Winter Break Camp · week 2',
      subjectPersonId: IDS.child,
      relatedRecords: [
        { type: 'enrollment', id: IDS.enrollmentB },
        { type: 'payment_attempt', id: paid.id },
      ],
    });
    expect(await screen.findByText('Request sent · the desk will confirm')).toBeOnTheScreen();
  });

  it('a week already asked about shows "Request sent" and cannot be asked again', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /me/cases': ok({
          items: [
            {
              id: IDS.policy,
              category: 'payment',
              title: 'Cancel a week: Winter Break Camp · week 2',
              status: 'open',
              subjectPersonId: IDS.child,
              createdAt: '2026-10-24T12:00:00.000Z',
              updatedAt: '2026-10-24T12:00:00.000Z',
              resolvedAt: null,
            },
          ],
          nextCursor: null,
        }),
      }) as never,
    });
    render(<ReceiptScreen paymentId={paid.id} />, { wrapper: app.wrapper });
    expect(await screen.findByText('Request sent · the desk will confirm')).toBeOnTheScreen();
    fireEvent.press(screen.getByRole('button', { name: 'Cancel a week' }));
    expect(
      await screen.findByRole('radio', { name: 'Winter Break Camp · week 2, request sent' }),
    ).toBeDisabled();
  });
});

describe('family walkthrough issue 30: a request is matched to its child, not only its week', () => {
  it("SPK-REG-010, SPK-SUPPORT-002: another child asking about the same camp week leaves this receipt's week open", async () => {
    const SIBLING = '0192f1a0-0000-7000-8000-000000000003';
    const app = createTestApp({
      routes: routes({
        'GET /me/cases': ok({
          items: [
            {
              id: IDS.policy,
              category: 'payment',
              title: 'Cancel a week: Winter Break Camp · week 2',
              status: 'open',
              subjectPersonId: SIBLING,
              createdAt: '2026-10-24T12:00:00.000Z',
              updatedAt: '2026-10-24T12:00:00.000Z',
              resolvedAt: null,
            },
          ],
          nextCursor: null,
        }),
      }) as never,
    });
    render(<ReceiptScreen paymentId={paid.id} />, { wrapper: app.wrapper });
    fireEvent.press(await screen.findByRole('button', { name: 'Cancel a week' }));
    expect(
      await screen.findByRole('radio', {
        name: 'Winter Break Camp · week 2, $116.00 back to your card',
      }),
    ).not.toBeDisabled();
    expect(screen.queryByText('Request sent · the desk will confirm')).toBeNull();
  });
});

describe('handoff M 4b Receipt after the desk answered (tour issue 2-2)', () => {
  it('SPK-PAY-008, SPK-SUPPORT-002: a request the desk resolved reads as answered next to its refund, never "the desk will confirm"', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /me/cases': ok({
          items: [
            {
              id: IDS.policy,
              category: 'payment',
              title: 'Cancel a week: Winter Break Camp · week 2',
              status: 'resolved',
              subjectPersonId: IDS.child,
              createdAt: '2026-10-24T12:00:00.000Z',
              updatedAt: '2026-10-25T10:00:00.000Z',
              resolvedAt: '2026-10-25T10:00:00.000Z',
            },
          ],
          nextCursor: null,
        }),
      }) as never,
    });
    render(<ReceiptScreen paymentId={paid.id} />, { wrapper: app.wrapper });
    expect(
      await screen.findByText('The desk answered your request · refund above'),
    ).toBeOnTheScreen();
    expect(screen.queryByText('Request sent · the desk will confirm')).toBeNull();
    expect(within(screen.getByTestId('receipt-lines')).getByText('+$12.00')).toBeOnTheScreen();
    fireEvent.press(screen.getByRole('button', { name: 'Cancel a week' }));
    expect(
      await screen.findByRole('radio', {
        name: 'Winter Break Camp · week 2, answered by the desk',
      }),
    ).toBeDisabled();
  });
});

describe('tour issue 3-8: a week already asked for is not offered again (SPK-REG-010)', () => {
  it('SPK-REG-010, SPK-SUPPORT-002: once every week has been asked for and the desk answered, "Cancel a week" is not offered', async () => {
    const caseOf = (week: string, status: string, id: string) => ({
      id,
      category: 'payment',
      title: `Cancel a week: Winter Break Camp · ${week}`,
      status,
      subjectPersonId: IDS.child,
      createdAt: '2026-10-24T12:00:00.000Z',
      updatedAt: '2026-10-25T10:00:00.000Z',
      resolvedAt: status === 'resolved' ? '2026-10-25T10:00:00.000Z' : null,
    });
    const app = createTestApp({
      routes: routes({
        'GET /me/cases': ok({
          items: [
            caseOf('week 1', 'resolved', IDS.policy),
            caseOf('week 2', 'resolved', IDS.order),
          ],
          nextCursor: null,
        }),
      }) as never,
    });
    render(<ReceiptScreen paymentId={paid.id} />, { wrapper: app.wrapper });
    expect(
      await screen.findByText('The desk answered your request · refund above'),
    ).toBeOnTheScreen();
    expect(screen.queryByRole('button', { name: 'Cancel a week' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Ask the desk' })).toBeOnTheScreen();
  });
});

describe('money documents: Download PDF and the tax summary (SPK-PAY-019 Proposed, PA-17)', () => {
  const documentsOn = { 'GET /me/permissions': mePermissions({ enabled: ['money_documents'] }) };
  const link = (kind: 'receipt' | 'year_summary', fileName: string) => ({
    status: 201,
    body: {
      id: IDS.policy,
      kind,
      path: '/v1/money-documents/01a26842-06c1-7df2-9a2f-4c1cfe4ce887.pdf?key=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      fileName,
      expiresAt: '2026-10-24T12:10:00.000Z',
    },
  });
  afterEach(() => jest.restoreAllMocks());

  it('the link is the API origin plus the path it returned', () => {
    expect(documentUrl('http://api.test/v1', '/v1/money-documents/abc.pdf?key=k')).toBe(
      'http://api.test/v1/money-documents/abc.pdf?key=k',
    );
    expect(documentUrl('https://park.example/v1', '/v1/money-documents/abc.pdf?key=k')).toBe(
      'https://park.example/v1/money-documents/abc.pdf?key=k',
    );
  });

  it('M 4b: Download PDF asks for the receipt and hands the link to the device; the link is shown nowhere', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
    const app = createTestApp({
      routes: routes({
        ...documentsOn,
        'POST /payments/{id}/receipt-document': link('receipt', 'receipt-0193a7c0.pdf'),
      }) as never,
    });
    render(<ReceiptScreen paymentId={paid.id} />, { wrapper: app.wrapper });
    await screen.findByTestId('receipt-lines');
    const button = await screen.findByTestId('receipt-pdf');
    expect(button).toBeEnabled();
    expect(screen.queryByText('Proposed')).toBeNull();
    fireEvent.press(button);
    await waitFor(() =>
      expect(openURL).toHaveBeenCalledWith(
        'http://api.test/v1/money-documents/01a26842-06c1-7df2-9a2f-4c1cfe4ce887.pdf?key=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      ),
    );
    const note = await screen.findByTestId('receipt-pdf-note');
    expect(within(note).getByText(DOCUMENT_OPENED)).toBeOnTheScreen();
    expect(screen.queryByText(/money-documents/u)).toBeNull();
    const posts = app.fake.requests.filter((r) => r.route === '/payments/{id}/receipt-document');
    expect(posts).toHaveLength(1);
    expect(posts[0]?.params).toEqual({ id: paid.id });
    // Asking again is a new request under a new key: a new link, not a replay of the old one.
    fireEvent.press(screen.getByTestId('receipt-pdf'));
    await waitFor(() => expect(openURL).toHaveBeenCalledTimes(2));
    const again = app.fake.requests.filter((r) => r.route === '/payments/{id}/receipt-document');
    expect(again).toHaveLength(2);
    expect(again[1]?.headers['idempotency-key']).not.toBe(again[0]?.headers['idempotency-key']);
  });

  it('M 4b: a device that cannot open the link says so; a replay that cannot return the link says to ask again', async () => {
    jest.spyOn(Linking, 'openURL').mockRejectedValue(new Error('no handler'));
    let calls = 0;
    const app = createTestApp({
      routes: routes({
        ...documentsOn,
        'POST /payments/{id}/receipt-document': () => {
          calls += 1;
          return calls === 1
            ? fakeResponse(201, link('receipt', 'receipt.pdf').body)
            : fakeResponse(
                409,
                apiErrorBody('IDEMPOTENCY_SECRET_WITHHELD', {
                  message: 'This request already succeeded.',
                  nextAction: 'revoke_and_reissue',
                  details: { resourceId: IDS.policy },
                }),
              );
        },
      }) as never,
    });
    render(<ReceiptScreen paymentId={paid.id} />, { wrapper: app.wrapper });
    fireEvent.press(await screen.findByTestId('receipt-pdf'));
    const note = await screen.findByTestId('receipt-pdf-note');
    expect(within(note).getByText(DOCUMENT_NOT_OPENED)).toBeOnTheScreen();
    fireEvent.press(screen.getByTestId('receipt-pdf'));
    expect(await screen.findByText(DOCUMENT_ASK_AGAIN)).toBeOnTheScreen();
    expect(screen.queryByText(/Something went wrong/u)).toBeNull();
  });

  it('M 4b: a refusal is shown with its reason and nothing is opened', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
    const app = createTestApp({
      routes: routes({
        ...documentsOn,
        'POST /payments/{id}/receipt-document': {
          status: 409,
          body: apiErrorBody('RESOURCE_CONFLICT', {
            message: 'Only a payment that went through has a receipt.',
            details: { code: 'RECEIPT_NOT_AVAILABLE', status: 'failed' },
          }),
        },
      }) as never,
    });
    render(<ReceiptScreen paymentId={paid.id} />, { wrapper: app.wrapper });
    fireEvent.press(await screen.findByTestId('receipt-pdf'));
    expect(
      await screen.findByText(/Only a payment that went through has a receipt\./u),
    ).toBeOnTheScreen();
    expect(openURL).not.toHaveBeenCalled();
  });

  it('M 4a: the tax summary offers this year so far and last year, each as a PDF of my payments', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
    const app = createTestApp({
      routes: routes({
        ...documentsOn,
        'POST /people/{id}/payment-summary-document': link('year_summary', 'payments-2026.pdf'),
      }) as never,
    });
    render(<PaymentsHomeScreen />, { wrapper: app.wrapper });
    expect(await screen.findByText('$1,284')).toBeOnTheScreen();
    fireEvent.press(await screen.findByRole('button', { name: 'Tax summary' }));
    const sheet = await screen.findByTestId('payments-tax-sheet');
    expect(within(sheet).queryByText('Proposed')).toBeNull();
    expect(within(sheet).getByText(/a record of payments, not tax advice/u)).toBeOnTheScreen();
    expect(within(sheet).getByRole('button', { name: '2025 summary (PDF)' })).toBeOnTheScreen();
    fireEvent.press(within(sheet).getByRole('button', { name: '2026 summary (PDF)' }));
    await waitFor(() => expect(openURL).toHaveBeenCalledTimes(1));
    const posts = app.fake.requests.filter(
      (r) => r.route === '/people/{id}/payment-summary-document',
    );
    expect(posts).toHaveLength(1);
    expect(posts[0]?.params).toEqual({ id: IDS.self });
    expect(posts[0]?.body).toEqual({ year: 2026 });
    expect(await screen.findByTestId('summary-pdf-2026-note')).toBeOnTheScreen();
  });
});
