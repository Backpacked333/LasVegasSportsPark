/**
 * SCR-S-16 Team entry review (SPK-COMP-004 approval, financial status, roster completion and
 * competition eligibility distinct, what is missing and who resolves it; SPK-AT-003) and the Teams
 * area home.
 */
import { fakeResponse } from '@sportspark/api-client/testing';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { createTestApp, mePermissions } from '../../../testing/test-app';
import {
  ID,
  TEAM_ROUTES,
  competition,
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

  it('SPK-COMP-004: a team accepted without a division is placed in one later', async () => {
    const approved = teamEntry({ status: 'approved', revision: 2, divisionId: null });
    const app = createTestApp({
      routes: {
        ...routes,
        'GET /me/permissions': mePermissions({ actions: ['competition.approve_team_entry'] }),
        'GET /team-entries': ok([approved]),
        'POST /team-entries/{id}/division': ok({ ...approved, divisionId: ID.division }),
      },
    });
    render(app.at(`/teams/seasons/${ID.season}/entries`));
    await userEvent.click(await screen.findByRole('button', { name: 'Place in a division: Red' }));
    const form = screen.getByRole('form', { name: 'Place in a division: Red' });
    await userEvent.click(within(form).getByRole('button', { name: 'Place the team' }));
    expect(within(form).getByText('Choose the division.')).toBeInTheDocument();
    expect(within(form).queryByLabelText(/^Reason/)).not.toBeInTheDocument();
    await userEvent.selectOptions(within(form).getByLabelText(/^Division/), ID.division);
    await userEvent.click(within(form).getByRole('button', { name: 'Place the team' }));
    expect(await screen.findByText(`Red is now in ${division().name}`)).toBeInTheDocument();
    const sent = app.fake.requests.find((r) => r.route === '/team-entries/{id}/division');
    expect(sent?.body).toEqual({ divisionId: ID.division, expectedRevision: 2 });
  });

  it('SPK-COMP-004 / §4.9: "Try again" after a placement whose answer never arrived sends the same placement', async () => {
    const approved = teamEntry({ status: 'approved', revision: 2, divisionId: null });
    const placed = { ...approved, divisionId: ID.division, revision: 3 };
    let calls = 0;
    const app = createTestApp({
      routes: {
        ...routes,
        'GET /me/permissions': mePermissions({ actions: ['competition.approve_team_entry'] }),
        'GET /divisions': ok([
          division(),
          division({ id: '0190a000-0000-7000-8000-00000000d002', name: 'Silver' }),
        ]),
        // The placement took effect, so the list read again shows the team in its division.
        'GET /team-entries': () => fakeResponse(200, [calls === 0 ? approved : placed]),
        'POST /team-entries/{id}/division': () => {
          calls += 1;
          if (calls === 1) throw new TypeError('connection dropped');
          return fakeResponse(200, placed);
        },
      },
    });
    render(app.at(`/teams/seasons/${ID.season}/entries`));
    await userEvent.click(await screen.findByRole('button', { name: 'Place in a division: Red' }));
    const form = screen.getByRole('form', { name: 'Place in a division: Red' });
    await userEvent.selectOptions(within(form).getByLabelText(/^Division/), ID.division);
    await userEvent.click(within(form).getByRole('button', { name: 'Place the team' }));
    await screen.findByRole('form', { name: 'Move to another division: Red' });
    await userEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    expect(await screen.findByText(`Red is now in ${division().name}`)).toBeInTheDocument();
    const [first, again] = app.fake.requests.filter((r) => r.method === 'POST');
    expect(again?.body).toEqual({ divisionId: ID.division, expectedRevision: 2 });
    expect(again?.headers['idempotency-key']).toBe(first?.headers['idempotency-key']);
  });

  it('SPK-COMP-004: a team moves to another division with a reason, and not while it has games', async () => {
    const approved = teamEntry({ status: 'approved', revision: 3, divisionId: ID.division });
    const other = division({ id: '0190a000-0000-7000-8000-00000000d002', name: 'Silver' });
    const app = createTestApp({
      routes: {
        ...routes,
        'GET /divisions': ok([division(), other]),
        'GET /me/permissions': mePermissions({ actions: ['competition.approve_team_entry'] }),
        'GET /team-entries': ok([approved]),
        'POST /team-entries/{id}/division': fail(
          409,
          'INVALID_TRANSITION',
          'Call them off or replace them before moving it.',
          {
            message: 'The team has games in its division.',
            details: { code: 'ENTRY_HAS_GAMES', games: 3 },
          },
        ),
      },
    });
    render(app.at(`/teams/seasons/${ID.season}/entries`));
    const open = await screen.findByRole('button', { name: 'Move to another division: Red' });
    await userEvent.click(open);
    const form = screen.getByRole('form', { name: 'Move to another division: Red' });
    // the division it is in is not offered
    expect(within(form).queryByRole('option', { name: division().name })).not.toBeInTheDocument();
    await userEvent.selectOptions(within(form).getByLabelText(/^Division/), other.id);
    await userEvent.click(within(form).getByRole('button', { name: 'Move the team' }));
    expect(within(form).getByText('Say why the team moves.')).toBeInTheDocument();
    await userEvent.type(within(form).getByLabelText(/^Reason/), 'Wrong level');
    await userEvent.click(within(form).getByRole('button', { name: 'Move the team' }));
    expect(await within(form).findByText(/The team has games in its division/)).toBeInTheDocument();
    const sent = app.fake.requests.find((r) => r.route === '/team-entries/{id}/division');
    expect(sent?.body).toEqual({
      divisionId: other.id,
      expectedRevision: 3,
      reason: 'Wrong level',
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

describe('SPK-COMP-004 / SPK-UX-006 team applications waiting for a decision', () => {
  const decider = mePermissions({ actions: ['competition.approve_team_entry'] });

  it('SPK-COMP-004: the season card names how many teams applied and opens the entries showing only those', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...routes,
        'GET /me/permissions': decider,
        'GET /competitions': ok([competition()]),
        'GET /seasons': ok([season()]),
        'GET /team-entries': ok([teamEntry(), teamEntry({ id: ID.entryBlue })]),
      },
    });
    render(app.at('/teams'));
    await user.selectOptions(await screen.findByLabelText('Competition'), ID.competition);
    await user.click(await screen.findByRole('link', { name: '2 teams applied to Autumn 2026' }));
    await screen.findByRole('heading', { name: 'Team entries' });
    expect(screen.getByLabelText('Approval')).toHaveValue('applied');
    expect(app.fake.requests.filter((r) => r.route === '/team-entries').at(-1)?.query).toEqual({
      seasonId: ID.season,
      status: 'applied',
    });
  });

  it('SPK-COMP-004: staff who cannot decide are shown no number and no read is made for it', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: { 'GET /competitions': ok([competition()]), 'GET /seasons': ok([season()]) },
    });
    render(app.at('/teams'));
    await user.selectOptions(await screen.findByLabelText('Competition'), ID.competition);
    await screen.findByRole('list', { name: 'Seasons' });
    expect(screen.queryByText(/applied/)).toBeNull();
    expect(app.fake.requests.some((r) => r.route === '/team-entries')).toBe(false);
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
