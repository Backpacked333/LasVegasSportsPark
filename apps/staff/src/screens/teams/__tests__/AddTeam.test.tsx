/**
 * SCR-S-16 Entering a team for its captain and renaming a team (SPK-CAP-001, SPK-COMP-004,
 * SPK-COMP-006, §4.9): what is sent, the refusals in plain words, and who is offered the forms.
 */
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import {
  ID,
  created,
  division,
  fail,
  ok,
  page,
  personSearchResult,
  season,
  team,
  teamEntry,
} from '../../../features/competition/__tests__/fixtures';
import { createTestApp, mePermissions } from '../../../testing/test-app';

const NEW_ENTRY = '0192f1a0-0000-7000-8000-00000000c5aa';
const NEW_TEAM = '0192f1a0-0000-7000-8000-00000000c4aa';
const LEAGUE = mePermissions({
  actions: [
    'competition.create_team_entry',
    'competition.approve_team_entry',
    'competition.manage_team',
    'identity.lookup_person',
  ],
});
const entered = (overrides: Record<string, unknown> = {}) => ({
  ...teamEntry({
    id: NEW_ENTRY,
    teamId: NEW_TEAM,
    divisionId: ID.division,
    status: 'applied',
    revision: 1,
    ...overrides,
  }),
  teamName: 'Green Rovers',
});
const answer = (entry: unknown) =>
  created({
    entry,
    team: team(NEW_TEAM, 'Green Rovers'),
    operationId: ID.operation,
    operationStatus: 'succeeded',
  });

const routes = {
  'GET /me/permissions': LEAGUE,
  'GET /seasons/{id}': ok(season()),
  'GET /divisions': ok([division({ capacityTeamEntries: 8, entryCount: 5 })]),
  'GET /team-entries': ok([teamEntry()]),
  'GET /people': ok(page([personSearchResult(ID.person, 'Casey', 'Captain')])),
};

async function fill(user: ReturnType<typeof userEvent.setup>, name: string) {
  const form = await screen.findByRole('form', { name: 'Add a team' });
  await user.type(within(form).getByLabelText(/^Team name/), name);
  if (!within(form).queryByTestId('chosen-person')) {
    await user.type(within(form).getByRole('textbox', { name: /^Captain/ }), 'Casey');
    await user.click(within(form).getByRole('button', { name: 'Search' }));
    await user.click(
      await within(form).findByRole('button', { name: 'Choose Casey Captain as captain' }),
    );
  }
  return form;
}

describe('SCR-S-16 Add a team (SPK-CAP-001)', () => {
  it('SPK-CAP-001: enters the team with its captain and division, then accepts it', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...routes,
        'POST /team-entries': answer(entered()),
        'POST /team-entries/{id}/approve': ok(entered({ status: 'approved', revision: 2 })),
      },
    });
    render(app.at(`/teams/seasons/${ID.season}/entries`));
    await user.click(await screen.findByRole('button', { name: 'Add a team' }));
    const form = await fill(user, 'Green Rovers');
    await user.selectOptions(within(form).getByLabelText('Division'), ID.division);
    expect(within(form).getByRole('option', { name: /5 of 8 places used/ })).toBeInTheDocument();
    await user.click(within(form).getByRole('button', { name: 'Add the team' }));
    expect(await screen.findByTestId('command-success')).toHaveTextContent(
      'Green Rovers is entered and accepted',
    );
    expect(app.fake.requests.find((r) => r.method === 'POST')?.body).toEqual({
      seasonId: ID.season,
      team: { name: 'Green Rovers' },
      captainPersonId: ID.person,
      divisionId: ID.division,
    });
    const approve = app.fake.requests.find((r) => r.route === '/team-entries/{id}/approve');
    expect(approve?.params).toEqual({ id: NEW_ENTRY });
    expect(approve?.body).toEqual({ expectedRevision: 1 });
    expect(screen.getByRole('link', { name: 'Open the roster of Green Rovers' })).toHaveAttribute(
      'href',
      `/teams/entries/${NEW_ENTRY}/roster`,
    );
  });

  it('refuses a missing name, a missing captain and a name already used in the season, without sending', async () => {
    const user = userEvent.setup();
    const app = createTestApp({ routes });
    render(app.at(`/teams/seasons/${ID.season}/entries?add=team`));
    const form = await screen.findByRole('form', { name: 'Add a team' });
    await user.click(within(form).getByRole('button', { name: 'Add the team' }));
    expect(within(form).getByText('Enter the team name.')).toBeInTheDocument();
    expect(within(form).getByText('Choose the captain.')).toBeInTheDocument();
    await fill(user, ' red ');
    await user.click(within(form).getByRole('button', { name: 'Add the team' }));
    expect(
      within(form).getByText(/A team with this name is already entered in this season/),
    ).toBeInTheDocument();
    expect(app.fake.requests.some((r) => r.method === 'POST')).toBe(false);
  });

  it('SPK-COMP-006: a full division is refused in words, or says the team is on the waiting list', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...routes,
        'POST /team-entries': fail(409, 'CAPACITY_UNAVAILABLE', 'join_waitlist_or_choose_another', {
          message: 'The division is full.',
        }),
      },
    });
    render(app.at(`/teams/seasons/${ID.season}/entries?add=team`));
    const form = await fill(user, 'Green Rovers');
    await user.selectOptions(within(form).getByLabelText('Division'), ID.division);
    await user.click(within(form).getByRole('button', { name: 'Add the team' }));
    expect(await within(form).findByText(/The division is full\./)).toBeInTheDocument();
    // What was typed stays, so another division is one change away.
    expect(within(form).getByLabelText(/^Team name/)).toHaveValue('Green Rovers');

    app.fake.set(
      'POST /team-entries',
      answer(entered({ status: 'waiting', divisionId: null, waitingDivisionId: ID.division })),
    );
    await user.click(within(form).getByRole('button', { name: 'Add the team' }));
    expect(await screen.findByTestId('command-success')).toHaveTextContent(
      'The division is full: Green Rovers is on the waiting list',
    );
    // A waiting team is never accepted past the line.
    expect(app.fake.requests.some((r) => r.route === '/team-entries/{id}/approve')).toBe(false);
  });

  it('a refused acceptance says the team is entered but not accepted yet, and sends no second team', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...routes,
        'POST /team-entries': answer(entered({ divisionId: null })),
        'POST /team-entries/{id}/approve': fail(503, 'DEPENDENCY_UNAVAILABLE', 'retry_later'),
      },
    });
    render(app.at(`/teams/seasons/${ID.season}/entries?add=team`));
    const form = await fill(user, 'Green Rovers');
    await user.click(within(form).getByRole('button', { name: 'Add the team' }));
    expect(await screen.findByTestId('command-success')).toHaveTextContent(
      'Green Rovers is entered and waits to be accepted',
    );
    app.fake.set(
      'POST /team-entries/{id}/approve',
      ok(entered({ status: 'approved', revision: 2 })),
    );
    await user.click(await within(form).findByRole('button', { name: /try again/i }));
    expect(await screen.findByText('Green Rovers is entered and accepted')).toBeInTheDocument();
    expect(
      app.fake.requests.filter((r) => r.route === '/team-entries' && r.method === 'POST'),
    ).toHaveLength(1);
  });

  it('a front desk without placement authority names no division and does not accept', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...routes,
        'GET /me/permissions': mePermissions({
          actions: ['competition.create_team_entry', 'identity.lookup_person'],
        }),
        'POST /team-entries': answer(entered({ divisionId: null })),
      },
    });
    render(app.at(`/teams/seasons/${ID.season}/entries?add=team`));
    const form = await fill(user, 'Green Rovers');
    expect(within(form).queryByLabelText('Division')).toBeNull();
    expect(within(form).queryByLabelText(/Accept the team now/)).toBeNull();
    await user.click(within(form).getByRole('button', { name: 'Add the team' }));
    expect(await screen.findByTestId('command-success')).toHaveTextContent(/waits to be accepted/);
    expect(app.fake.requests.some((r) => r.route === '/team-entries/{id}/approve')).toBe(false);
    expect(screen.queryByRole('button', { name: /^Rename/ })).toBeNull();
  });

  it('is not offered to a role that may not enter teams, nor for a season that is over', async () => {
    const denied = createTestApp({
      routes: { ...routes, 'GET /me/permissions': mePermissions({ actions: [] }) },
    });
    const view = render(denied.at(`/teams/seasons/${ID.season}/entries?add=team`));
    await screen.findByRole('list', { name: 'Team entries' });
    expect(screen.queryByRole('button', { name: 'Add a team' })).toBeNull();
    expect(screen.queryByRole('form', { name: 'Add a team' })).toBeNull();
    view.unmount();
    const over = createTestApp({
      routes: { ...routes, 'GET /seasons/{id}': ok(season({ status: 'completed' })) },
    });
    render(over.at(`/teams/seasons/${ID.season}/entries?add=team`));
    await screen.findByRole('list', { name: 'Team entries' });
    expect(screen.queryByRole('form', { name: 'Add a team' })).toBeNull();
  });
});

describe('SCR-S-16 Rename team (SPK-CAP-001, §4.9)', () => {
  it('sends the new name with the team’s own revision', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...routes,
        'GET /teams/{id}': ok({ ...team(ID.teamRed, 'Red'), revision: 4 }),
        'PATCH /teams/{id}': ok({ ...team(ID.teamRed, 'Red Lions'), revision: 5 }),
      },
    });
    render(app.at(`/teams/seasons/${ID.season}/entries`));
    await user.click(await screen.findByRole('button', { name: 'Rename Red' }));
    const form = await screen.findByRole('form', { name: 'Rename Red' });
    await user.click(within(form).getByRole('button', { name: 'Save the name' }));
    expect(within(form).getByText('This is already the name of the team.')).toBeInTheDocument();
    await user.type(within(form).getByLabelText(/^New team name/), ' Lions');
    await user.click(within(form).getByRole('button', { name: 'Save the name' }));
    expect(await screen.findByTestId('command-success')).toHaveTextContent(
      'The team is now called Red Lions',
    );
    const sent = app.fake.requests.find((r) => r.method === 'PATCH');
    expect(sent?.params).toEqual({ id: ID.teamRed });
    expect(sent?.body).toEqual({ name: 'Red Lions', expectedRevision: 4 });
  });

  it('§4.9: a team changed meanwhile is not overwritten; Reload shows its name now', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...routes,
        'GET /teams/{id}': ok(team(ID.teamRed, 'Red')),
        'PATCH /teams/{id}': fail(409, 'STALE_REVISION', 'reload_and_retry'),
      },
    });
    render(app.at(`/teams/seasons/${ID.season}/entries`));
    await user.click(await screen.findByRole('button', { name: 'Rename Red' }));
    const form = await screen.findByRole('form', { name: 'Rename Red' });
    await user.type(within(form).getByLabelText(/^New team name/), ' Lions');
    await user.click(within(form).getByRole('button', { name: 'Save the name' }));
    app.fake.set('GET /teams/{id}', ok({ ...team(ID.teamRed, 'Crimson'), revision: 2 }));
    await user.click(await within(form).findByRole('button', { name: /reload/i }));
    const again = await screen.findByRole('form', { name: 'Rename Crimson' });
    expect(within(again).getByLabelText(/^New team name/)).toHaveValue('Crimson');
  });
});
