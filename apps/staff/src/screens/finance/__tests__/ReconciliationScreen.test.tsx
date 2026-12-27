/**
 * SCR-S-38 reconciliation (SPK-PAY-010, SPK-PAY-011, SPK-PAY-012, SPK-REPORT-002, DEC-009,
 * DEC-022): categories kept apart and never netted, payment volume not shown as revenue, the
 * append-only subledger, a settlement discrepancy raised to its owner, the desk count by kind of
 * payment with a recount and an accepted difference, an empty period, and the permission
 * restriction.
 */
import { fakeResponse, type FakeHandler } from '@sportspark/api-client/testing';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { chooseFacility } from '../../../features/registration-finance/__tests__/choose-facility';
import { FACILITY_A, createTestApp, mePermissions } from '../../../testing/test-app';
import {
  apiError,
  cashTender,
  nameRoutes,
  ok,
  reconciliationReport,
} from '../../../features/registration-finance/__tests__/fixtures';
import { expectNothingUndecided } from '../../../testing/decisions';

const organization = ok({ id: 'org', name: 'Park', defaultCurrency: 'USD', revision: 1 });

function routes(extra: Record<string, FakeHandler> = {}): Record<string, FakeHandler> {
  return { 'GET /finance/reconciliation-report': ok(reconciliationReport()), ...extra };
}

describe('SCR-S-38 ReconciliationScreen', () => {
  it('SPK-PAY-011: reports each category apart, never as revenue, with the subledger as posted', async () => {
    const app = createTestApp({ routes: routes({ 'GET /organization': organization }) });
    render(app.at('/finance/reconciliation'));
    // SPK-PAY-001: the organization's own currency is filled in, so the report is there at once.
    expect(await screen.findByText(/Payment volume is not revenue/)).toBeInTheDocument();
    expect(screen.getByLabelText(/^Report currency/)).toHaveValue('USD');
    for (const name of [
      'Orders',
      'Obligations',
      'Customer receipts',
      'Refunds',
      'Credits',
      'Processor fees',
      'Disputes',
      'Taken at the desk',
    ]) {
      expect(screen.getByRole('region', { name })).toBeInTheDocument();
    }
    const receipts = screen.getByRole('region', { name: 'Customer receipts' });
    expect(within(receipts).getByText('$250.00')).toBeInTheDocument();
    expect(within(receipts).getByText('$125.00')).toBeInTheDocument();
    const settlements = screen.getByRole('list', { name: 'Settlements' });
    expect(within(settlements).getByText('discrepancy')).toBeInTheDocument();
    expect(within(settlements).getByText(/difference -\$5\.00/)).toBeInTheDocument();
    // SPK-PAY-011: each kind of payment on its own line, in the report and in a stored count.
    const kinds = screen.getByRole('list', { name: 'Desk payments by payment method' });
    expect(kinds).toHaveTextContent('Cashtaken $60.00 · back $10.00 · not counted $50.00');
    expect(
      within(settlements).getByRole('table', { name: 'Count by payment method' }),
    ).toHaveTextContent('$5.00 missing');
    const ledger = screen.getByRole('table', { name: 'Subledger balances' });
    expect(within(ledger).getByText('Deferred revenue')).toBeInTheDocument();
    expect(within(ledger).getByText('-$375.00')).toBeInTheDocument();
    expect(screen.getByText(/1 unknown payment outcome/)).toBeInTheDocument();
    // FIN-02: the unknown outcomes open their own lists.
    expect(screen.getByRole('link', { name: 'Open the payment attempts' })).toHaveAttribute(
      'href',
      '/finance/payments?view=attempts',
    );
    expect(
      screen.getByRole('link', { name: 'Open the refunds with an unknown result' }),
    ).toHaveAttribute('href', '/finance/credits');
    expectNothingUndecided();
    expect(
      screen.getByText(/For your books, copy the figures from this report/),
    ).toBeInTheDocument();
    // SPK-SCHED-008: this month so far in days at the facility (America/Los_Angeles, PDT); the
    // report is never asked for in other days first.
    expect(screen.getByLabelText(/^From/)).toHaveValue('2026-10-01');
    expect(screen.getByLabelText(/^To/)).toHaveValue('2026-10-24');
    expect(screen.getAllByText('A day at the facility (America/Los_Angeles).')).not.toHaveLength(0);
    expect(document.body).not.toHaveTextContent('UTC');
    const reports = app.fake.requests.filter((r) => r.route === '/finance/reconciliation-report');
    expect(reports.map((r) => r.query)).toEqual([
      { from: '2026-10-01T07:00:00.000Z', to: '2026-10-25T07:00:00.000Z', currency: 'USD' },
    ]);
  });

  it('SPK-PAY-010/011: card disputes show what banks hold, what was lost, the fees and the next answer due, and open their list', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /finance/reconciliation-report': ok(
          reconciliationReport({
            disputes: {
              count: 2,
              openCount: 1,
              withheldMinor: 12_000,
              lostMinor: 8_000,
              feesMinor: 3_000,
              nextReplyBy: '2026-11-02T17:00:00.000Z',
            },
          }),
        ),
      }),
    });
    render(app.at('/finance/reconciliation'));
    const disputes = await screen.findByRole('region', { name: 'Disputes' });
    for (const words of ['$120.00', '$80.00', '$30.00', /Nov 2, 2026/]) {
      expect(within(disputes).getByText(words)).toBeInTheDocument();
    }
    expect(within(disputes).getByRole('link', { name: 'Open the card disputes' })).toHaveAttribute(
      'href',
      '/finance/payments?view=disputes',
    );
  });

  it('says so when the period has no movements', async () => {
    const user = userEvent.setup();
    const empty = reconciliationReport({
      orders: { count: 0, totalMinor: 0, paidCount: 0 },
      obligations: { openCount: 0, openRemainingMinor: 0, settledCount: 0 },
      receipts: { processorMinor: 0, cashMinor: 0, count: 0, excessMinor: 0 },
      refunds: { succeededMinor: 0, reservedMinor: 0, unknownCount: 0 },
      credits: { issuedMinor: 0, redeemedMinor: 0, pendingApprovalMinor: 0 },
      processorFeesMinor: 0,
      disputes: {
        count: 0,
        openCount: 0,
        withheldMinor: 0,
        lostMinor: 0,
        feesMinor: 0,
        nextReplyBy: null,
      },
      settlements: [],
      cash: { recordedMinor: 0, unreconciledMinor: 0 },
      exceptions: { unknownPayments: 0, recoveryRequiredCheckouts: 0 },
      ledger: [],
    });
    const app = createTestApp({
      routes: routes({
        'GET /organization': ok({ id: 'org', name: 'Park', defaultCurrency: null, revision: 1 }),
        'GET /finance/reconciliation-report': ok(empty),
      }),
    });
    render(app.at('/finance/reconciliation'));
    // The organization has set no currency: the desk's is filled in, and can be changed.
    expect(await screen.findByRole('heading', { name: 'No movements' })).toBeInTheDocument();
    const currency = screen.getByLabelText(/^Report currency/);
    expect(currency).toHaveValue('USD');
    await user.clear(currency);
    expect(screen.getByText(/Enter a period/)).toBeInTheDocument();
    await user.type(currency, 'cad');
    await waitFor(() => expect(app.fake.requests.at(-1)?.query).toMatchObject({ currency: 'CAD' }));
  });

  it('SPK-PAY-011: counts cash, checks and the card terminal each on its own line, for the facility day', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'POST /settlement-reconciliations': ok(reconciliationReport().settlements[0], 201),
      }),
    });
    render(app.at('/finance/reconciliation'));
    const form = await screen.findByRole('form', { name: 'Count the desk' });
    const f = within(form);
    await chooseFacility(user, f);
    // The day at the facility is filled in; one day is the usual count.
    expect(f.getByLabelText(/^First day/)).toHaveValue('2026-10-24');
    expect(f.getByLabelText(/^Last day/)).toHaveValue('2026-10-24');
    await user.clear(f.getByLabelText(/^First day/));
    await user.type(f.getByLabelText(/^First day/), '2026-10-23');
    await user.click(f.getByRole('button', { name: 'Compare with the payments' }));
    expect(f.getAllByText('Enter what you counted; 0 when there is none.')).toHaveLength(3);
    expect(app.fake.requests.some((r) => r.route === '/settlement-reconciliations')).toBe(false);
    await user.type(f.getByLabelText(/^Cash in the drawer/), '45');
    await user.type(f.getByLabelText(/^Checks/), '0');
    await user.type(f.getByLabelText(/^Card terminal total/), '75.00');
    await user.click(f.getByRole('button', { name: 'Compare with the payments' }));
    const table = await f.findByRole('table', { name: 'Count by payment method' });
    const [, cash, check, terminal] = within(table).getAllByRole('row');
    expect(cash).toHaveTextContent(/Cash.*2.*\$50\.00.*\$45\.00.*\$5\.00 missing/);
    expect(cash).toHaveTextContent('after $10.00 taken off or handed back');
    expect(check).toHaveTextContent(/Matches/);
    expect(terminal).toHaveTextContent(/Card on our own terminal.*\$75\.00.*Matches/);
    expect(f.getByText('The count does not match')).toBeInTheDocument();
    expect(app.fake.requests.find((r) => r.route === '/settlement-reconciliations')?.body).toEqual({
      kind: 'cash_drawer',
      facilityId: FACILITY_A,
      // SPK-SCHED-008: the facility's local day (America/Los_Angeles, PDT), not a UTC day.
      periodStart: '2026-10-23T07:00:00.000Z',
      periodEnd: '2026-10-24T07:00:00.000Z',
      currency: 'USD',
      counted: { cash: 4500, check: 0, external_terminal: 7500 },
    });
  });

  it('SPK-PAY-011: a day that gave back more than it took is counted with a minus sign', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'POST /settlement-reconciliations': ok(reconciliationReport().settlements[0], 201),
      }),
    });
    render(app.at('/finance/reconciliation'));
    const f = within(await screen.findByRole('form', { name: 'Count the desk' }));
    await chooseFacility(user, f);
    await user.type(f.getByLabelText(/^Cash in the drawer/), '-250');
    await user.type(f.getByLabelText(/^Checks/), '0');
    await user.type(f.getByLabelText(/^Card terminal total/), '-600.00');
    await user.click(f.getByRole('button', { name: 'Compare with the payments' }));
    await waitFor(() =>
      expect(
        app.fake.requests.find((r) => r.route === '/settlement-reconciliations')?.body,
      ).toMatchObject({ counted: { cash: -25000, check: 0, external_terminal: -60000 } }),
    );
  });

  it('SPK-PAY-011: a count that does not match is counted again, or accepted with a reason', async () => {
    const user = userEvent.setup();
    const first = reconciliationReport().settlements[0]!;
    let sent = 0;
    const app = createTestApp({
      routes: routes({
        'POST /settlement-reconciliations': (request) => {
          sent += 1;
          const body = request.body as { acceptDifference?: boolean; reason?: string };
          return fakeResponse(201, {
            ...first,
            supersedesId: sent > 1 ? first.id : null,
            acceptedReason: body.acceptDifference ? body.reason : null,
          });
        },
      }),
    });
    render(app.at('/finance/reconciliation'));
    const f = within(await screen.findByRole('form', { name: 'Count the desk' }));
    await chooseFacility(user, f);
    await user.type(f.getByLabelText(/^Cash in the drawer/), '45');
    await user.type(f.getByLabelText(/^Checks/), '0');
    await user.type(f.getByLabelText(/^Card terminal total/), '75');
    expect(f.queryByRole('button', { name: 'Accept the difference' })).toBeNull();
    await user.click(f.getByRole('button', { name: 'Compare with the payments' }));
    await user.click(await f.findByRole('button', { name: 'Send the new count' }));
    expect(await f.findByText('This count replaces the one before it.')).toBeInTheDocument();
    await user.click(f.getByRole('button', { name: 'Accept the difference' }));
    await user.click(f.getByRole('button', { name: 'Accept the difference' }));
    expect(f.getByText('Say why the difference is accepted.')).toBeInTheDocument();
    await user.type(f.getByLabelText(/^Why the difference is accepted/), 'Wrong change given');
    await user.click(f.getByRole('button', { name: 'Accept the difference' }));
    expect(await f.findByText('Difference accepted')).toBeInTheDocument();
    expect(f.queryByRole('button', { name: 'Accept the difference' })).toBeNull();
    const bodies = app.fake.requests
      .filter((r) => r.route === '/settlement-reconciliations')
      .map((r) => r.body as Record<string, unknown>);
    expect(bodies).toHaveLength(3);
    expect(bodies[2]).toMatchObject({ acceptDifference: true, reason: 'Wrong change given' });
  });

  it('SPK-PAY-011: days counted before say when and by whom, never "too much"', async () => {
    const user = userEvent.setup();
    const COLLEAGUE = '0192f1a0-0000-7000-8000-00000000d701';
    const countedBefore = {
      countedAt: '2026-10-24T04:12:00.000Z',
      countedByPersonId: COLLEAGUE,
    };
    let sent = 0;
    const app = createTestApp({
      routes: routes({
        'GET /person-names': ok({
          items: [
            {
              personId: COLLEAGUE,
              canonicalPersonId: COLLEAGUE,
              givenName: 'Dana',
              familyName: 'Reyes',
              displayName: 'Dana Reyes',
              kind: 'adult',
            },
          ],
        }),
        'POST /settlement-reconciliations': () => {
          sent += 1;
          return sent === 1
            ? fakeResponse(409, {
                code: 'RESOURCE_CONFLICT',
                message: 'These days were counted before, and all their payments are counted.',
                correlationId: 'c',
                nextAction: 'refresh',
                details: { code: 'DESK_ALREADY_COUNTED', ...countedBefore },
              })
            : fakeResponse(201, { ...reconciliationReport().settlements[0], countedBefore });
        },
      }),
    });
    render(app.at('/finance/reconciliation'));
    const form = await screen.findByRole('form', { name: 'Count the desk' });
    const f = within(form);
    await chooseFacility(user, f);
    await user.type(f.getByLabelText(/^Cash in the drawer/), '50');
    await user.type(f.getByLabelText(/^Checks/), '0');
    await user.type(f.getByLabelText(/^Card terminal total/), '75');
    await user.click(f.getByRole('button', { name: 'Compare with the payments' }));
    const words = /These days were counted before: Fri, Oct 23, 2026, 9:12 PM PDT by Dana Reyes\./;
    await waitFor(() => expect(f.getByRole('status')).toHaveTextContent(words));
    // True as well when other days had payments since: nothing is said about them.
    expect(form).toHaveTextContent('All their payments are counted, so there is nothing left');
    expect(form).not.toHaveTextContent(/too much|does not match|conflict/i);
    expect(f.queryByRole('button', { name: 'Accept the difference' })).toBeNull();
    // Newer payments are counted on their own, and the earlier count is still named.
    await user.click(f.getByRole('button', { name: 'Compare with the payments' }));
    expect(await f.findByRole('table', { name: 'Count by payment method' })).toBeInTheDocument();
    expect(f.getByRole('status')).toHaveTextContent(words);
    expect(form).toHaveTextContent('Only payments not counted yet are expected.');
  });

  it('SPK-PAY-011: only the difference on the screen can be accepted, not one of a changed count', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'POST /settlement-reconciliations': ok(reconciliationReport().settlements[0], 201),
      }),
    });
    render(app.at('/finance/reconciliation'));
    const f = within(await screen.findByRole('form', { name: 'Count the desk' }));
    await chooseFacility(user, f);
    await user.type(f.getByLabelText(/^Cash in the drawer/), '45');
    await user.type(f.getByLabelText(/^Checks/), '0');
    await user.type(f.getByLabelText(/^Card terminal total/), '75');
    await user.click(f.getByRole('button', { name: 'Compare with the payments' }));
    expect(await f.findByRole('button', { name: 'Accept the difference' })).toBeInTheDocument();
    // Another day, or another amount: its difference is not known yet.
    await user.clear(f.getByLabelText(/^First day/));
    await user.type(f.getByLabelText(/^First day/), '2026-10-23');
    expect(f.queryByRole('button', { name: 'Accept the difference' })).toBeNull();
    expect(f.getByText(/You changed the count/)).toBeInTheDocument();
    await user.clear(f.getByLabelText(/^First day/));
    await user.type(f.getByLabelText(/^First day/), '2026-10-24');
    expect(f.getByRole('button', { name: 'Accept the difference' })).toBeInTheDocument();
    await user.type(f.getByLabelText(/^Checks/), '5');
    expect(f.queryByRole('button', { name: 'Accept the difference' })).toBeNull();
  });

  it('SPK-SCHED-008: a desk day across the daylight-saving change is the facility day (25 hours)', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'POST /settlement-reconciliations': ok(reconciliationReport().settlements[0], 201),
      }),
    });
    render(app.at('/finance/reconciliation'));
    const f = within(await screen.findByRole('form', { name: 'Count the desk' }));
    await chooseFacility(user, f);
    await user.clear(f.getByLabelText(/^First day/));
    await user.type(f.getByLabelText(/^First day/), '2026-11-01');
    for (const label of [/^Cash in the drawer/, /^Checks/, /^Card terminal total/])
      await user.type(f.getByLabelText(label), '0');
    await user.click(f.getByRole('button', { name: 'Compare with the payments' }));
    await waitFor(() =>
      expect(
        app.fake.requests.find((r) => r.route === '/settlement-reconciliations')?.body,
      ).toMatchObject({
        periodStart: '2026-11-01T07:00:00.000Z',
        periodEnd: '2026-11-02T08:00:00.000Z',
      }),
    );
  });

  it('SPK-PAY-012: lists the payments of the days being counted, to find a wrong entry', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        ...nameRoutes(),
        'GET /me/permissions': mePermissions({
          actions: ['finance.reconcile', 'finance.read_tenders', 'finance.void_tender'],
        }),
        'GET /cash-tenders': ok({
          items: [cashTender({ tenderKind: 'check', evidence: { reference: '1043' } })],
          nextCursor: null,
        }),
      }),
    });
    render(app.at('/finance/reconciliation'));
    const f = within(await screen.findByRole('form', { name: 'Count the desk' }));
    await chooseFacility(user, f);
    const list = await screen.findByRole('list', { name: 'Payments taken in these days' });
    expect(list).toHaveTextContent('$75.00 · Check, number 1043');
    expect(within(list).getByRole('button', { name: 'Entered by mistake' })).toBeInTheDocument();
    expect(app.fake.requests.find((r) => r.route === '/cash-tenders')?.query).toMatchObject({
      facilityId: FACILITY_A,
      from: '2026-10-24T07:00:00.000Z',
      to: '2026-10-25T07:00:00.000Z',
    });
  });

  it('SPK-SCHED-008: records a card processor settlement in days at the facility', async () => {
    const user = userEvent.setup();
    const settled = {
      ...reconciliationReport().settlements[0]!,
      kind: 'processor_settlement',
      provider: 'fake',
      facilityId: null,
      kinds: null,
    };
    const app = createTestApp({
      routes: routes({
        'GET /organization': organization,
        'POST /settlement-reconciliations': ok(settled, 201),
      }),
    });
    render(app.at('/finance/reconciliation'));
    expect(await screen.findByText(/Payment volume is not revenue/)).toBeInTheDocument();
    await user.click(screen.getByText('Record a card processor settlement'));
    const f = within(screen.getByRole('form', { name: 'Record a card processor settlement' }));
    await user.type(f.getByLabelText(/^Processor/), 'fake');
    await user.type(f.getByLabelText(/^First day/), '2026-10-23');
    await user.type(f.getByLabelText(/^Last day/), '2026-10-23');
    expect(f.getByLabelText(/^Settlement currency/)).toHaveValue('USD');
    await user.type(f.getByLabelText(/^Reported total/), '120.00');
    await user.click(f.getByRole('button', { name: 'Reconcile' }));
    expect(await f.findByText(/never netted against other differences/)).toBeInTheDocument();
    expect(app.fake.requests.find((r) => r.route === '/settlement-reconciliations')?.body).toEqual({
      kind: 'processor_settlement',
      periodStart: '2026-10-23T07:00:00.000Z',
      periodEnd: '2026-10-24T07:00:00.000Z',
      currency: 'USD',
      reportedMinor: 12000,
      provider: 'fake',
    });
  });

  it('shows a report the viewer may not read as not available', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /finance/reconciliation-report': apiError(403, 'ACCESS_DENIED', {
          details: { action: 'finance.read_reconciliation' },
        }),
      }),
    });
    render(app.at('/finance/reconciliation'));
    expect(await screen.findByText('Not available')).toBeInTheDocument();
    expect(screen.queryByRole('table', { name: 'Subledger balances' })).toBeNull();
  });
});
