/**
 * SCR-S-08 Competition, season and division setup: competitions list and creation, a competition's
 * lifecycle and seasons (SPK-COMP-001, SPK-COMP-002, SPK-UX-008, §4.9 Idempotency-Key and
 * expectedRevision, §4.10 error contract).
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { createTestApp, mePermissions } from '../../../testing/test-app';
import {
  ID,
  competition,
  created,
  facilities,
  fail,
  ok,
  page,
  resultRevision,
  ruleSet,
  season,
} from '../../../features/competition/__tests__/fixtures';
import { findErrorCode } from '../../../testing/error-code';

/** A league manager: the role that creates and changes competitions and seasons. */
const LEAGUE = mePermissions({ actions: ['competition.manage_competitions'] });

describe('SCR-S-08 LeaguesScreen (SPK-COMP-001)', () => {
  it('lists competitions with kind, format and status in words', async () => {
    const app = createTestApp({ routes: { 'GET /competitions': ok([competition()]) } });
    render(app.at('/leagues'));
    const list = await screen.findByRole('list', { name: 'Competitions' });
    expect(within(list).getByRole('link', { name: 'Autumn League' })).toHaveAttribute(
      'href',
      `/leagues/competitions/${ID.competition}`,
    );
    expect(within(list).getByText('League · Boarded indoor soccer')).toBeInTheDocument();
    expect(within(list).getByText('Competition draft')).toBeInTheDocument();
    expect(
      screen.getByRole('navigation', { name: 'Leagues and tournaments screens' }),
    ).toBeInTheDocument();
  });

  it('SPK-RESULT-001 (walkthrough issue 3): the league home lists the results submitted in the seasons in play, never "Nothing waiting" beside them', async () => {
    const app = createTestApp({
      routes: {
        'GET /competitions': ok([competition({ status: 'active' })]),
        'GET /seasons': ok([season({ status: 'active' })]),
        'GET /exceptions': ok(page([])),
        'GET /seasons/{id}/result-revisions': ok(page([resultRevision()])),
      },
    });
    render(app.at('/leagues'));
    const calls = await screen.findByRole('list', { name: 'Decisions waiting' });
    expect(await within(calls).findByText('Result submitted')).toBeInTheDocument();
    expect(within(calls).queryByText('Nothing waiting')).toBeNull();
    const read = app.fake.requests.find((r) => r.route === '/seasons/{id}/result-revisions');
    expect(read?.params['id']).toBe(ID.season);
    expect(read?.query).toMatchObject({ status: 'submitted' });
  });

  it('SPK-UX-005: the front desk sees the submitted results, and is not sent to the league managers’ review tasks', async () => {
    const app = createTestApp({
      routes: {
        'GET /me/permissions': mePermissions({ staffRoles: ['front_desk'] }),
        'GET /competitions': ok([competition({ status: 'active' })]),
        'GET /seasons': ok([season({ status: 'active' })]),
        'GET /seasons/{id}/result-revisions': ok(page([resultRevision()])),
      },
    });
    render(app.at('/leagues'));
    const calls = await screen.findByRole('list', { name: 'Decisions waiting' });
    expect(await within(calls).findByText('Result submitted')).toBeInTheDocument();
    expect(within(calls).queryByText(/not available/i)).toBeNull();
    expect(screen.queryByRole('link', { name: /result review tasks/i })).toBeNull();
    expect(app.fake.requests.some((r) => r.route === '/exceptions')).toBe(false);
  });

  it('shows the empty state with the way to create one', async () => {
    const app = createTestApp({ routes: { 'GET /competitions': ok([]) } });
    render(app.at('/leagues'));
    expect(await screen.findByRole('heading', { name: 'No competitions' })).toBeInTheDocument();
  });

  it('shows the API error code and a recovery action when the list fails', async () => {
    const app = createTestApp({
      routes: { 'GET /competitions': fail(500, 'INTERNAL_ERROR', 'retry_or_contact_support') },
    });
    render(app.at('/leagues'));
    expect(await findErrorCode(document.body, 'INTERNAL_ERROR')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('validates a new competition before sending, then creates it with an idempotency key', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        'GET /me/permissions': LEAGUE,
        'GET /competitions': ok([]),
        'POST /competitions': created(competition()),
        'GET /competitions/{id}': ok(competition()),
        'GET /seasons': ok([]),
      },
    });
    render(app.at('/leagues'));
    await user.click(await screen.findByRole('button', { name: 'New competition' }));
    const form = screen.getByRole('form', { name: 'New competition' });
    await user.click(within(form).getByRole('button', { name: 'Create competition' }));
    expect(within(form).getByText('Enter the competition name.')).toBeInTheDocument();
    expect(within(form).getByText('Choose the soccer format.')).toBeInTheDocument();
    expect(app.fake.requests.some((r) => r.method === 'POST')).toBe(false);

    await user.type(within(form).getByLabelText(/^Name/), 'Autumn League');
    await user.selectOptions(within(form).getByLabelText(/^Kind/), 'league');
    await user.selectOptions(within(form).getByLabelText(/^Soccer format/), 'indoor_boarded');
    await user.click(within(form).getByRole('button', { name: 'Create competition' }));
    await waitFor(() =>
      expect(
        app.fake.requests.some((r) => r.route === '/competitions' && r.method === 'POST'),
      ).toBe(true),
    );
    const post = app.fake.requests.find((r) => r.route === '/competitions' && r.method === 'POST');
    expect(post?.body).toEqual({
      name: 'Autumn League',
      kind: 'league',
      sportFormat: 'indoor_boarded',
    });
    expect(post?.headers['idempotency-key']).toMatch(/^key-\d{8}$/);
    expect(await screen.findByRole('heading', { name: 'Autumn League' })).toBeInTheDocument();
  });

  it('shows ACCESS_DENIED on create as not available to this account', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        'GET /me/permissions': LEAGUE,
        'GET /competitions': ok([]),
        'POST /competitions': fail(403, 'ACCESS_DENIED', 'contact_support_or_request_access', {
          message: 'Missing competition.manage_competitions.',
        }),
      },
    });
    render(app.at('/leagues'));
    await user.click(await screen.findByRole('button', { name: 'New competition' }));
    const form = screen.getByRole('form', { name: 'New competition' });
    await user.type(within(form).getByLabelText(/^Name/), 'X');
    await user.selectOptions(within(form).getByLabelText(/^Kind/), 'league');
    await user.selectOptions(within(form).getByLabelText(/^Soccer format/), 'futsal');
    await user.click(within(form).getByRole('button', { name: 'Create competition' }));
    expect(await screen.findByText('Not available to you')).toBeInTheDocument();
    expect(screen.getByText(/Missing competition.manage_competitions/)).toBeInTheDocument();
  });
});

describe('SCR-S-08 CompetitionScreen (SPK-COMP-001, SPK-COMP-002)', () => {
  const routes = {
    'GET /me/permissions': LEAGUE,
    'GET /competitions/{id}': ok(competition()),
    'GET /seasons': ok([season()]),
    'GET /rule-sets': ok([ruleSet()]),
  };

  it('moves the competition through its machine with the expected revision', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...routes,
        'PATCH /competitions/{id}': ok(competition({ status: 'active', revision: 3 })),
      },
    });
    render(app.at(`/leagues/competitions/${ID.competition}`));
    await user.click(await screen.findByRole('button', { name: 'Activate' }));
    expect(await screen.findByText('Competition active')).toBeInTheDocument();
    const patch = app.fake.requests.find((r) => r.method === 'PATCH');
    expect(patch?.body).toEqual({ expectedRevision: 2, status: 'active' });
  });

  it('SPK-UX-005 / §4.14: a role that may only read competitions is offered no change to one', async () => {
    const readsOnly = mePermissions({ actions: ['competition.read_competitions'] });
    const app = createTestApp({
      routes: {
        ...routes,
        'GET /me/permissions': readsOnly,
        'GET /competitions': ok([competition()]),
        'GET /seasons': ok([]),
      },
    });
    const view = render(app.at(`/leagues/competitions/${ID.competition}`));
    expect(
      await screen.findByText(
        'Seasons of this competition appear here once a league manager adds one.',
      ),
    ).toBeInTheDocument();
    for (const name of ['Edit name and description', 'Activate', 'Archive', 'New season']) {
      expect(screen.queryByRole('button', { name })).toBeNull();
    }
    view.unmount();
    render(app.at('/leagues'));
    await screen.findByRole('list', { name: 'Competitions' });
    expect(screen.queryByRole('button', { name: 'New competition' })).toBeNull();
  });

  it('SPK-COMP-001 / §4.9: the competition is renamed with its revision; its description is kept', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        'GET /me/permissions': LEAGUE,
        'GET /competitions/{id}': ok(competition({ description: 'Sunday evenings' })),
        'GET /seasons': ok([]),
        'PATCH /competitions/{id}': ok(competition({ name: 'Sunday League', revision: 3 })),
      },
    });
    render(app.at(`/leagues/competitions/${ID.competition}`));
    await user.click(await screen.findByRole('button', { name: 'Edit name and description' }));
    const form = screen.getByRole('form', { name: 'Edit Autumn League' });
    await user.clear(within(form).getByLabelText(/^Competition name/));
    await user.type(within(form).getByLabelText(/^Competition name/), 'Sunday League');
    await user.click(within(form).getByRole('button', { name: 'Save the competition' }));
    expect(await screen.findByText('Competition saved')).toBeInTheDocument();
    expect(app.fake.requests.find((r) => r.method === 'PATCH')?.body).toEqual({
      name: 'Sunday League',
      expectedRevision: 2,
    });
  });

  it('SPK-UX-009: lists seasons, and offers no copy of a season, which the system cannot make', async () => {
    const app = createTestApp({ routes });
    render(app.at(`/leagues/competitions/${ID.competition}`));
    const seasons = await screen.findByRole('list', { name: 'Seasons' });
    expect(within(seasons).getByRole('link', { name: 'Autumn 2026' })).toBeInTheDocument();
    expect(within(seasons).getByText('Season draft')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Copy a season/ })).toBeNull();
  });

  it('creates a season against the latest rule-set version of the competition’s format; its registration window names the time zone (SPK-SCHED-008)', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...routes,
        'POST /seasons': created(season()),
        'GET /seasons/{id}': ok(season()),
        'GET /divisions': ok([]),
        'GET /rule-sets/{id}': ok(ruleSet()),
      },
    });
    render(app.at(`/leagues/competitions/${ID.competition}`));
    await user.click(await screen.findByRole('button', { name: 'New season' }));
    const form = await screen.findByRole('form', { name: 'New season' });
    await user.type(within(form).getByLabelText(/^Season name/), 'Autumn 2026');
    await user.selectOptions(within(form).getByLabelText(/^Rule-set version/), ID.ruleSet);
    await user.type(within(form).getByLabelText(/^First day/), '2026-11-01');
    await user.type(within(form).getByLabelText(/^Last day/), '2026-12-20');
    // SPK-SCHED-008: the organization's only facility decides the clock, not the device.
    for (const label of ['Registration opens', 'Registration closes']) {
      expect(within(form).getByLabelText(label)).toHaveAccessibleDescription(
        'Facility time (America/Los_Angeles).',
      );
    }
    await user.click(within(form).getByRole('button', { name: 'Create season (draft)' }));
    await waitFor(() =>
      expect(app.fake.requests.some((r) => r.route === '/seasons' && r.method === 'POST')).toBe(
        true,
      ),
    );
    const rules = app.fake.requests.find((r) => r.route === '/rule-sets');
    expect(rules?.query).toEqual({ format: 'indoor_boarded', latestOnly: 'true' });
    const post = app.fake.requests.find((r) => r.route === '/seasons' && r.method === 'POST');
    expect(post?.body).toEqual({
      competitionId: ID.competition,
      name: 'Autumn 2026',
      ruleSetId: ID.ruleSet,
      startsOn: '2026-11-01',
      endsOn: '2026-12-20',
    });
  });

  it('SPK-SCHED-008: the registration window of a new season is read in the organization’s facility time, whatever zone the device is in', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...routes,
        'GET /facilities': ok(facilities()),
        'POST /seasons': created(season()),
        'GET /seasons/{id}': ok(season()),
        'GET /divisions': ok([]),
        'GET /rule-sets/{id}': ok(ruleSet()),
      },
    });
    render(app.at(`/leagues/competitions/${ID.competition}`));
    await user.click(await screen.findByRole('button', { name: 'New season' }));
    const form = await screen.findByRole('form', { name: 'New season' });
    await user.type(within(form).getByLabelText(/^Season name/), 'Autumn 2026');
    await user.selectOptions(within(form).getByLabelText(/^Rule-set version/), ID.ruleSet);
    await user.type(within(form).getByLabelText(/^First day/), '2026-11-01');
    await user.type(within(form).getByLabelText(/^Last day/), '2026-12-20');
    const opens = within(form).getByLabelText('Registration opens');
    expect(opens).toHaveAccessibleDescription('Facility time (America/Los_Angeles).');
    // The hour that happens twice when the clocks go back is asked about, never guessed.
    fireEvent.change(opens, { target: { value: '2026-11-01T01:30' } });
    await user.click(within(form).getByRole('button', { name: 'Create season (draft)' }));
    expect(opens).toHaveAccessibleDescription(/01:30 happens twice on this date/);
    fireEvent.change(opens, { target: { value: '2026-10-01T09:00' } });
    fireEvent.change(within(form).getByLabelText('Registration closes'), {
      target: { value: '2026-11-15T23:59' },
    });
    await user.click(within(form).getByRole('button', { name: 'Create season (draft)' }));
    await waitFor(() =>
      expect(
        app.fake.requests.find((r) => r.route === '/seasons' && r.method === 'POST')?.body,
      ).toMatchObject({
        registrationOpensAt: '2026-10-01T16:00:00.000Z',
        registrationClosesAt: '2026-11-16T07:59:00.000Z',
      }),
    );
  });

  it('shows a competition the API will not show as not available', async () => {
    const app = createTestApp({
      routes: { 'GET /competitions/{id}': fail(404, 'NOT_FOUND', 'verify_reference') },
    });
    render(app.at(`/leagues/competitions/${ID.competition}`));
    expect(await screen.findByText('Not available')).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Seasons' })).toBeNull();
  });
});
