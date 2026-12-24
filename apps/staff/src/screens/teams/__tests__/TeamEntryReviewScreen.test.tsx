/**
 * SCR-S-16 Team entry review (SPK-COMP-004 approval, financial status, roster completion and
 * competition eligibility distinct, what is missing and who resolves it; SPK-AT-003) and the Teams
 * area home.
 */
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { fakeResponse, type FakeHandler } from '@sportspark/api-client/testing';
import { obligation } from '../../../features/registration-finance/__tests__/fixtures';
import { createTestApp, mePermissions } from '../../../testing/test-app';
import {
  ID,
  TEAM_ROUTES,
  competition,
  created,
  division,
  fail,
  ok,
  season,
  teamEntry,
} from '../../../features/competition/__tests__/fixtures';
import { getErrorCode } from '../../../testing/error-code';

/** The entry workspace with the given readiness issues (R2-JOURNEYS-05: the financial status). */
const workspace = (issues: unknown[]) => ({
  entry: teamEntry(),
  readiness: {
    approval: 'applied',
    financialStatusRef: null,
    rosterCount: 5,
    rosterMin: 8,
    rosterMax: 14,
    rosterComplete: false,
    eligiblePlayers: 5,
    pendingInvitations: 0,
    pendingJoinRequests: 0,
    issues,
  },
});
const unknownFinance = {
  code: 'financial_status_unknown',
  severity: 'warning',
  message: 'No financial obligation has been recorded for this entry yet.',
  responsibleRole: 'finance_operator',
  requiredAction: 'Record the team obligation in finance.',
};

const routes = {
  ...TEAM_ROUTES,
  'GET /divisions': ok([division()]),
  'GET /team-entries': ok([teamEntry()]),
  'GET /team-entries/{id}': ok(workspace([unknownFinance])),
};

describe('SCR-S-16 TeamEntryReviewScreen (SPK-COMP-004)', () => {
  it('keeps approval, financial status, roster completion and eligibility apart', async () => {
    const app = createTestApp({ routes });
    render(app.at(`/teams/seasons/${ID.season}/entries`));
    const list = await screen.findByRole('list', { name: 'Team entries' });
    expect(await within(list).findByText('Red')).toBeInTheDocument();
    const facets = within(list).getByLabelText('Entry facets');
    expect(within(facets).getByText('Entry applied')).toBeInTheDocument();
    expect(await within(facets).findByText('Financial status not confirmed')).toBeInTheDocument();
    expect(
      within(facets).getByText(
        /No financial obligation has been recorded for this entry yet\. Resolved by: Finance operator\./,
      ),
    ).toBeInTheDocument();
    expect(within(facets).getByText('Roster incomplete')).toBeInTheDocument();
    expect(within(facets).getByText('5 players (rule set 8 to 14)')).toBeInTheDocument();
    expect(within(facets).getByText('Eligibility review required')).toBeInTheDocument();
    // What is missing, and who can resolve it.
    expect(within(list).getByText(/Missing: 3 more players/)).toBeInTheDocument();
    const missing = within(list).getByRole('list', { name: 'What is missing' });
    expect(
      within(missing).getByText(
        'Resolved by: Captain. Required action: Add players to the roster.',
      ),
    ).toBeInTheDocument();
    expect(within(list).getByRole('link', { name: 'Roster' })).toHaveAttribute(
      'href',
      `/teams/entries/${ID.entryRed}/roster`,
    );
    // CMP-01: the entry carries its team's name; no per-team read.
    expect(app.fake.requests.some((r) => r.route === '/teams/{id}')).toBe(false);
  });

  it('never presents approved as paid or roster-complete', async () => {
    const app = createTestApp({
      routes: {
        ...routes,
        'GET /team-entries': ok([
          teamEntry({ status: 'approved', financialStatusRef: 'obl-1234567890' }),
        ]),
        'GET /team-entries/{id}': ok(
          workspace([
            {
              code: 'team_obligation_outstanding',
              severity: 'warning',
              message: '1 open team obligation with $300.00 outstanding, next due Nov 14, 2026.',
              responsibleRole: 'captain',
              requiredAction: 'Collect contributions or pay the team obligation.',
            },
          ]),
        ),
      },
    });
    render(app.at(`/teams/seasons/${ID.season}/entries`));
    const facets = await screen.findByLabelText('Entry facets');
    expect(within(facets).getByText('Entry approved')).toBeInTheDocument();
    // R2-JOURNEYS-05: finance's status, not the bare obligation reference
    expect(await within(facets).findByText('Open team balance')).toBeInTheDocument();
    expect(within(facets).getByText(/\$300\.00 outstanding/)).toBeInTheDocument();
    expect(within(facets).queryByText(/obl-1234/)).toBeNull();
    expect(within(facets).getByText('Roster incomplete')).toBeInTheDocument();
    expect(within(facets).queryByText(/paid/i)).toBeNull();
  });

  it('R2-JOURNEYS-05 / SPK-COMP-004: an entry finance reports clear reads Settled', async () => {
    const app = createTestApp({
      routes: {
        ...routes,
        'GET /team-entries': ok([teamEntry({ financialStatusRef: 'obl-1234567890' })]),
        'GET /team-entries/{id}': ok(workspace([])),
      },
    });
    render(app.at(`/teams/seasons/${ID.season}/entries`));
    const facets = await screen.findByLabelText('Entry facets');
    expect(await within(facets).findByText('Settled')).toBeInTheDocument();
  });

  it('declines only with a reason, then sends it with the expected revision', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...routes,
        'POST /team-entries/{id}/reject': ok(
          teamEntry({ status: 'rejected', rejectionReason: 'Late' }),
        ),
      },
    });
    render(app.at(`/teams/seasons/${ID.season}/entries`));
    await user.click(await screen.findByRole('button', { name: 'Decline' }));
    const form = screen.getByRole('form', { name: 'Decline the entry' });
    await user.click(within(form).getByRole('button', { name: 'Decline the entry' }));
    expect(
      within(form).getByText('A decline needs a reason the captain will see.'),
    ).toBeInTheDocument();
    expect(app.fake.requests.some((r) => r.method === 'POST')).toBe(false);
    await user.type(within(form).getByLabelText(/^Reason/), 'Registration closed.');
    await user.click(within(form).getByRole('button', { name: 'Decline the entry' }));
    expect(await screen.findByText('Entry rejected')).toBeInTheDocument();
    const post = app.fake.requests.find((r) => r.method === 'POST');
    expect(post?.body).toEqual({ expectedRevision: 3, reason: 'Registration closed.' });
    expect(post?.headers['idempotency-key']).toMatch(/^key-/);
  });

  it('approves and places the entry in a division, showing capacity in the choice', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...routes,
        'POST /team-entries/{id}/approve': ok(
          teamEntry({ status: 'approved', divisionId: ID.division }),
        ),
      },
    });
    render(app.at(`/teams/seasons/${ID.season}/entries`));
    await user.click(await screen.findByRole('button', { name: 'Approve' }));
    const form = screen.getByRole('form', { name: 'Approve the entry' });
    const select = within(form).getByLabelText('Place in division');
    expect(
      within(select).getByRole('option', { name: 'Division A (2 of 8 places used)' }),
    ).toBeInTheDocument();
    await user.selectOptions(select, ID.division);
    await user.click(within(form).getByRole('button', { name: 'Approve the entry' }));
    expect(await screen.findByText('Entry approved')).toBeInTheDocument();
    expect(app.fake.requests.find((r) => r.method === 'POST')?.body).toEqual({
      expectedRevision: 3,
      divisionId: ID.division,
    });
  });

  it('shows CAPACITY_UNAVAILABLE on placement with its code', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...routes,
        'POST /team-entries/{id}/approve': fail(
          409,
          'CAPACITY_UNAVAILABLE',
          'join_waitlist_or_choose_alternative',
          {
            message: 'The division is full.',
          },
        ),
      },
    });
    render(app.at(`/teams/seasons/${ID.season}/entries`));
    await user.click(await screen.findByRole('button', { name: 'Approve' }));
    const form = screen.getByRole('form', { name: 'Approve the entry' });
    await user.selectOptions(within(form).getByLabelText('Place in division'), ID.division);
    await user.click(within(form).getByRole('button', { name: 'Approve the entry' }));
    expect(await screen.findByText('The division is full.')).toBeInTheDocument();
    expect(getErrorCode(document.body, 'CAPACITY_UNAVAILABLE')).toBeInTheDocument();
  });

  it('Try again repeats the command that timed out, even after another form is opened', async () => {
    const user = userEvent.setup();
    let calls = 0;
    const app = createTestApp({
      routes: {
        ...routes,
        'POST /team-entries/{id}/approve': () => {
          calls += 1;
          if (calls === 1) throw new TypeError('network down');
          return new Response(JSON.stringify(teamEntry({ status: 'approved' })), { status: 200 });
        },
      },
    });
    render(app.at(`/teams/seasons/${ID.season}/entries`));
    await user.click(await screen.findByRole('button', { name: 'Approve' }));
    const form = screen.getByRole('form', { name: 'Approve the entry' });
    await user.click(within(form).getByRole('button', { name: 'Approve the entry' }));
    expect(await screen.findByText('Outcome not known yet')).toBeInTheDocument();
    // Opening the decline form does not turn "Try again" into a decline.
    await user.click(screen.getByRole('button', { name: 'Decline' }));
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Entry approved')).toBeInTheDocument();
    const posts = app.fake.requests.filter((r) => r.method === 'POST');
    expect(posts.map((r) => r.route)).toEqual([
      '/team-entries/{id}/approve',
      '/team-entries/{id}/approve',
    ]);
    expect(posts[1]?.headers['idempotency-key']).toBe(posts[0]?.headers['idempotency-key']);
  });

  it('shows the list as not available to an account without the permission', async () => {
    const app = createTestApp({
      routes: {
        ...routes,
        'GET /team-entries': fail(403, 'ACCESS_DENIED', 'contact_support_or_request_access'),
      },
    });
    render(app.at(`/teams/seasons/${ID.season}/entries`));
    expect(await screen.findByText('Not available')).toBeInTheDocument();
  });

  it('shows the empty state when no team applied', async () => {
    const app = createTestApp({ routes: { ...routes, 'GET /team-entries': ok([]) } });
    render(app.at(`/teams/seasons/${ID.season}/entries`));
    expect(await screen.findByRole('heading', { name: 'No entries' })).toBeInTheDocument();
  });
});

describe('SPK-PAY-004: the team fee is charged from the approved entry', () => {
  const CHARGE = 'finance.manage_obligations';
  const READ = 'finance.read_obligation';
  const captainOf = (personId: string) => ({
    ...workspace([unknownFinance]),
    season: { id: ID.season, name: 'Autumn 2026' },
    roles: [
      {
        id: ID.result1,
        teamEntryId: ID.entryRed,
        personId,
        role: 'captain',
        effectiveFrom: '2026-10-01T00:00:00.000Z',
        effectiveTo: null,
      },
    ],
  });
  const fee = (overrides: Parameters<typeof obligation>[0] = {}) =>
    obligation({
      debtor: { kind: 'team_entry', personId: null, teamEntryId: ID.entryRed },
      mode: 'team_with_contributions',
      source: { kind: 'team_fee', id: ID.season },
      orderId: null,
      description: 'Red: Autumn 2026 team fee',
      totals: {
        amountMinor: 60000,
        receivedMinor: 0,
        allocatedMinor: 0,
        remainingMinor: 60000,
        excessMinor: 0,
        currency: 'USD',
      },
      ...overrides,
    });
  const chargeRoutes = (extra: Record<string, FakeHandler> = {}) => ({
    ...routes,
    'GET /me/permissions': mePermissions({ actions: [CHARGE, READ, 'finance.record_tender'] }),
    'GET /team-entries': ok([teamEntry({ status: 'approved' })]),
    'GET /team-entries/{id}': ok(captainOf(ID.person)),
    'GET /obligations': ok({ items: [], nextCursor: null }),
    ...extra,
  });

  async function openForm(app: ReturnType<typeof createTestApp>) {
    const user = userEvent.setup();
    render(app.at(`/teams/seasons/${ID.season}/entries`));
    await user.click(await screen.findByRole('button', { name: 'Charge the team fee' }));
    const form = await screen.findByRole('form', { name: 'Charge the team fee: Red' });
    return { user, form: within(form) };
  }

  it('charges one responsible payer (the captain, already filled in) for a day at the facility, and never twice for the season', async () => {
    let charged = false;
    const app = createTestApp({
      routes: chargeRoutes({
        'GET /obligations': () =>
          fakeResponse(200, { items: charged ? [fee()] : [], nextCursor: null }),
        'POST /obligations': () => {
          charged = true;
          return fakeResponse(201, fee({ mode: 'single_team_payer' }));
        },
      }),
    });
    const { user, form } = await openForm(app);
    // No amount is suggested (the fee is the owner's to set), and nothing is sent without one.
    expect(form.getByLabelText(/^Amount/)).toHaveValue('');
    await user.click(form.getByRole('button', { name: 'Charge the team fee' }));
    expect(form.getByText('Enter an amount above zero.')).toBeInTheDocument();
    expect(form.getByText('Choose who pays.')).toBeInTheDocument();
    await user.type(form.getByLabelText(/^Amount/), '600');
    await user.type(form.getByLabelText(/^Last day to pay/), '2026-11-06');
    await user.selectOptions(form.getByLabelText(/^Who pays/), 'single_team_payer');
    await user.click(form.getByRole('button', { name: 'Charge the team fee' }));
    await waitFor(() =>
      expect(app.fake.requests.filter((r) => r.method === 'POST').map((r) => r.body)).toEqual([
        {
          debtor: { kind: 'team_entry', teamEntryId: ID.entryRed },
          mode: 'single_team_payer',
          responsiblePayerPersonId: ID.person,
          amountMinor: 60000,
          currency: 'USD',
          // The end of that day at the facility (PST), not midnight in UTC (SPK-SCHED-008).
          dueAt: '2026-11-07T07:59:00.000Z',
          description: 'Red: Autumn 2026 team fee',
          source: { kind: 'team_fee', id: ID.season },
        },
      ]),
    );
    // The entry now shows the charge with a way to take the payment, and no second charge button.
    const charges = await screen.findByRole('list', { name: 'Charges of Red' });
    expect(within(charges).getByText(/\$600\.00 left to pay/)).toBeInTheDocument();
    expect(within(charges).getByRole('link', { name: 'Take a payment' })).toHaveAttribute(
      'href',
      `/finance/obligations/${fee().id}`,
    );
    expect(screen.queryByRole('button', { name: 'Charge the team fee' })).toBeNull();
  });

  it('charges a fee the players share as one team debt', async () => {
    const app = createTestApp({
      routes: chargeRoutes({ 'POST /obligations': created(fee()) }),
    });
    const { user, form } = await openForm(app);
    await user.type(form.getByLabelText(/^Amount/), '600.50');
    await user.type(form.getByLabelText(/^Last day to pay/), '2026-11-06');
    await user.selectOptions(form.getByLabelText(/^Who pays/), 'team_with_contributions');
    await user.click(form.getByRole('button', { name: 'Charge the team fee' }));
    await waitFor(() =>
      expect(app.fake.requests.find((r) => r.method === 'POST')?.body).toMatchObject({
        mode: 'team_with_contributions',
        amountMinor: 60050,
        responsiblePayerPersonId: ID.person,
      }),
    );
  });

  it('SPK-PAY-004: a second fee for the season is said in words, with nothing charged', async () => {
    const app = createTestApp({
      routes: chargeRoutes({
        'POST /obligations': () =>
          fakeResponse(409, {
            code: 'RESOURCE_CONFLICT',
            message: 'This debtor already has an obligation for that source.',
            correlationId: 'c',
            nextAction: 'reload_and_retry',
            details: { code: 'DUPLICATE_OBLIGATION' },
          }),
      }),
    });
    const { user, form } = await openForm(app);
    await user.type(form.getByLabelText(/^Amount/), '600');
    await user.type(form.getByLabelText(/^Last day to pay/), '2026-11-06');
    await user.selectOptions(form.getByLabelText(/^Who pays/), 'team_with_contributions');
    await user.click(form.getByRole('button', { name: 'Charge the team fee' }));
    expect(
      await form.findByText('This team already has a fee for this season'),
    ).toBeInTheDocument();
    expect(form.getByText(/Nothing was charged again/)).toBeInTheDocument();
  });

  it('SPK-CAP-002: absent before approval and for staff who may not charge', async () => {
    const waiting = createTestApp({
      routes: chargeRoutes({ 'GET /team-entries': ok([teamEntry({ status: 'applied' })]) }),
    });
    const { unmount } = render(waiting.at(`/teams/seasons/${ID.season}/entries`));
    expect(await screen.findByText('Entry applied')).toBeInTheDocument();
    expect(waiting.fake.requests.some((r) => r.route === '/obligations')).toBe(false);
    unmount();
    const reader = createTestApp({
      routes: chargeRoutes({ 'GET /me/permissions': mePermissions({ actions: [READ] }) }),
    });
    render(reader.at(`/teams/seasons/${ID.season}/entries`));
    await waitFor(() =>
      expect(reader.fake.requests.some((r) => r.route === '/obligations')).toBe(true),
    );
    expect(await screen.findByText('Entry approved')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Charge the team fee' })).toBeNull();
  });
});

describe('Teams and placement area home (SPK-UX-005)', () => {
  it('lists the seasons of a chosen competition with links to their screens', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: { 'GET /competitions': ok([competition()]), 'GET /seasons': ok([season()]) },
    });
    render(app.at('/teams'));
    await user.selectOptions(await screen.findByLabelText('Competition'), ID.competition);
    const list = await screen.findByRole('list', { name: 'Seasons' });
    expect(within(list).getByRole('link', { name: 'Team entries of Autumn 2026' })).toHaveAttribute(
      'href',
      `/teams/seasons/${ID.season}/entries`,
    );
    expect(
      within(list).getByRole('link', { name: 'Placement board of Autumn 2026' }),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(app.fake.requests.find((r) => r.route === '/seasons')?.query).toEqual({
        competitionId: ID.competition,
      }),
    );
  });
});
