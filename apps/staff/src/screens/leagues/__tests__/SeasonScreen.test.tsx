/**
 * SCR-S-08 season and divisions (SPK-COMP-001, SPK-COMP-003, SPK-UX-008): the season machine with
 * expectedRevision, STALE_REVISION with "Reload", divisions with documented criteria and the
 * pending DEC-048 note.
 */
import { apiErrorBody, fakeResponse } from '@sportspark/api-client/testing';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { createTestApp, mePermissions } from '../../../testing/test-app';
import {
  OFFERING_ID,
  PROGRAM_ID,
  offering,
  program,
} from '../../../features/registration-finance/__tests__/fixtures';
import {
  ID,
  competition,
  created,
  division,
  facilities,
  fail,
  fixture,
  ok,
  page,
  ruleSet,
  season,
  teamEntry,
} from '../../../features/competition/__tests__/fixtures';
import { describeCriteria } from '../SeasonScreen';
import { expectNothingUndecided } from '../../../testing/decisions';
import { getErrorCode } from '../../../testing/error-code';

const EAST = '0192f1a0-0000-7000-8000-0000000000e2';
const MANAGE = 'competition.manage_competitions';
const routes = {
  'GET /me/permissions': mePermissions({ actions: [MANAGE] }),
  'GET /seasons/{id}': ok(season()),
  'GET /divisions': ok([division()]),
  'GET /rule-sets/{id}': ok(ruleSet()),
};

describe('SCR-S-08 SeasonScreen (SPK-COMP-003)', () => {
  it('shows the season, its rule-set version and divisions with documented criteria', async () => {
    const app = createTestApp({ routes });
    render(app.at(`/leagues/seasons/${ID.season}`));
    expect(await screen.findByRole('heading', { name: 'Autumn 2026' })).toBeInTheDocument();
    expect(await screen.findByText('Indoor 6v6, version 1')).toBeInTheDocument();
    const list = await screen.findByRole('list', { name: 'Divisions' });
    expect(within(list).getByText('Ages 18 and over · Level: Open')).toBeInTheDocument();
    expect(within(list).getByText(/Teams placed: 2 of 8/)).toBeInTheDocument();
    expect(
      within(list).getByRole('link', { name: 'Generate fixtures for Division A' }),
    ).toHaveAttribute('href', `/leagues/divisions/${ID.division}/fixture-generation`);
    // DEC-048 approved combinations are pending: named, not invented.
    expectNothingUndecided();
    expect(screen.getByRole('navigation', { name: 'Season screens' })).toBeInTheDocument();
  });

  it('names a division’s facility from the directory and links its tournament pools', async () => {
    const app = createTestApp({
      routes: {
        ...routes,
        'GET /divisions': ok([division({ facilityId: ID.facility })]),
        'GET /facilities': ok(facilities()),
      },
    });
    render(app.at(`/leagues/seasons/${ID.season}`));
    const list = await screen.findByRole('list', { name: 'Divisions' });
    expect(await within(list).findByText(/· North Park/)).toBeInTheDocument();
    expect(
      within(list).getByRole('link', { name: 'Tournament pools of Division A' }),
    ).toHaveAttribute('href', `/leagues/divisions/${ID.division}/pools`);
    expect(screen.getByRole('link', { name: 'Result revisions' })).toHaveAttribute(
      'href',
      `/leagues/seasons/${ID.season}/results`,
    );
  });

  it('opens the season with the expected revision and an idempotency key', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: { ...routes, 'PATCH /seasons/{id}': ok(season({ status: 'open', revision: 5 })) },
    });
    render(app.at(`/leagues/seasons/${ID.season}`));
    await user.click(await screen.findByRole('button', { name: 'Open the season' }));
    expect(await screen.findByText('Season open')).toBeInTheDocument();
    const patch = app.fake.requests.find((r) => r.method === 'PATCH');
    expect(patch?.body).toEqual({ expectedRevision: 4, status: 'open' });
    expect(patch?.headers['idempotency-key']).toMatch(/^key-/);
  });

  it('§4.14 / SPK-UX-008: staff who may not change the season read its registration and get no control for it', async () => {
    const app = createTestApp({
      routes: {
        ...routes,
        'GET /me/permissions': mePermissions({ actions: [] }),
        'GET /seasons/{id}': ok(season({ registrationOfferingRef: null })),
      },
    });
    render(app.at(`/leagues/seasons/${ID.season}`));
    const card = await screen.findByRole('region', { name: 'Registration and waivers' });
    expect(within(card).getByText(/No registration offering is chosen/)).toBeInTheDocument();
    await screen.findByRole('list', { name: 'Divisions' });
    expect(within(card).queryByRole('button')).toBeNull();
  });

  it('SPK-REG-011: with no registration offering it says nothing is checked; one is chosen by program and saved with the revision', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...routes,
        'GET /me/permissions': mePermissions({ actions: ['competition.manage_competitions'] }),
        'GET /seasons/{id}': ok(season({ registrationOfferingRef: null })),
        'GET /programs': ok({ items: [program()], nextCursor: null }),
        'GET /programs/{id}/offerings': ok({
          items: [offering({ name: 'Autumn teams' })],
          nextCursor: null,
        }),
        'PATCH /seasons/{id}': ok(season({ registrationOfferingRef: OFFERING_ID, revision: 5 })),
      },
    });
    render(app.at(`/leagues/seasons/${ID.season}`));
    const card = await screen.findByRole('region', { name: 'Registration and waivers' });
    expect(within(card).getByText(/no waiver or form is checked/)).toBeInTheDocument();
    await user.click(within(card).getByRole('button', { name: 'Choose the offering' }));
    const programs = await within(card).findByRole('combobox', { name: 'Registration: program' });
    await waitFor(() => expect(programs).toBeEnabled());
    await user.selectOptions(programs, PROGRAM_ID);
    const offerings = within(card).getByRole('combobox', { name: 'Registration: offering' });
    await waitFor(() => expect(offerings).toBeEnabled());
    await user.selectOptions(offerings, OFFERING_ID);
    await user.click(within(card).getByRole('button', { name: 'Use this offering' }));
    await waitFor(() =>
      expect(app.fake.requests.find((r) => r.method === 'PATCH')?.body).toEqual({
        expectedRevision: 4,
        registrationOfferingRef: OFFERING_ID,
      }),
    );
  });

  it('SPK-REG-011: names the waivers the chosen offering requires, or says there are none', async () => {
    const withWaivers = (waivers: unknown[]) =>
      createTestApp({
        routes: {
          ...routes,
          'GET /me/permissions': mePermissions({ enabled: ['liability_waivers'] }),
          'GET /seasons/{id}': ok(season({ registrationOfferingRef: OFFERING_ID })),
          'GET /offerings/{id}': ok(offering({ name: 'Autumn teams' })),
          'GET /offerings/{id}/required-waivers': ok({ offeringId: OFFERING_ID, waivers }),
        },
      });
    const { unmount } = render(
      withWaivers([
        {
          policyKey: 'adult-league',
          enforcement: 'block',
          currentVersion: {
            policyVersionId: OFFERING_ID,
            version: 1,
            title: 'Adult league waiver',
            effectiveFrom: '2026-10-01T00:00:00.000Z',
          },
        },
      ]).at(`/leagues/seasons/${ID.season}`),
    );
    const list = await screen.findByRole('list', { name: 'Waivers players sign' });
    expect(within(list).getByText('Adult league waiver')).toBeInTheDocument();
    expect(
      within(list).getByText('A player without it is not cleared to play.'),
    ).toBeInTheDocument();
    unmount();
    render(withWaivers([]).at(`/leagues/seasons/${ID.season}`));
    expect(await screen.findByText('No waiver is required for this season.')).toBeInTheDocument();
  });

  it('archiving asks for confirmation, names the consequence and sends the reason (irreversible)', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: { ...routes, 'PATCH /seasons/{id}': ok(season({ status: 'archived' })) },
    });
    render(app.at(`/leagues/seasons/${ID.season}`));
    await user.click(await screen.findByRole('button', { name: 'Archive' }));
    const confirm = screen.getByRole('group', { name: 'Confirm: Archive' });
    expect(
      within(confirm).getByText(
        /Archiving cannot be undone.*Its public pages, with the final table, are taken down\./,
      ),
    ).toBeInTheDocument();
    expect(app.fake.requests.some((r) => r.method === 'PATCH')).toBe(false);
    await user.type(within(confirm).getByLabelText(/^Reason/), 'Season cancelled by the league.');
    await user.click(within(confirm).getByRole('button', { name: 'Confirm: Archive' }));
    await waitFor(() =>
      expect(app.fake.requests.find((r) => r.method === 'PATCH')?.body).toEqual({
        expectedRevision: season().revision,
        status: 'archived',
        reason: 'Season cancelled by the league.',
      }),
    );
  });

  it('SPK-FIX-002: completing the season says which games have no result or no date', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...routes,
        'GET /seasons/{id}': ok(season({ status: 'active' })),
        'GET /seasons/{id}/fixtures': (req) => {
          const games = req.query.needsDate
            ? [fixture()]
            : [fixture(), fixture({ id: ID.fixture2 })];
          return new Response(JSON.stringify(page(games)), { status: 200 });
        },
      },
    });
    render(app.at(`/leagues/seasons/${ID.season}`));
    await user.click(await screen.findByRole('button', { name: 'Complete the season' }));
    const confirm = screen.getByRole('group', { name: 'Confirm: Complete the season' });
    expect(
      await within(confirm).findByText(/2 games have no official result\. 1 game has no date\./),
    ).toBeInTheDocument();
  });

  it('reports STALE_REVISION with "Reload", which fetches the current season', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...routes,
        'PATCH /seasons/{id}': fail(409, 'STALE_REVISION', 'reload_and_retry'),
      },
    });
    render(app.at(`/leagues/seasons/${ID.season}`));
    await user.click(await screen.findByRole('button', { name: 'Open the season' }));
    expect(await screen.findByText('This record changed')).toBeInTheDocument();
    expect(getErrorCode(document.body, 'STALE_REVISION')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Reload' }));
    await waitFor(() =>
      expect(
        app.fake.requests.filter((r) => r.route === '/seasons/{id}' && r.method === 'GET'),
      ).toHaveLength(2),
    );
  });

  it('retries a timed-out transition with the same idempotency key', async () => {
    const user = userEvent.setup();
    let calls = 0;
    const app = createTestApp({
      routes: {
        ...routes,
        'PATCH /seasons/{id}': () => {
          calls += 1;
          if (calls === 1) throw new TypeError('network down');
          return new Response(JSON.stringify(season({ status: 'open' })), { status: 200 });
        },
      },
    });
    render(app.at(`/leagues/seasons/${ID.season}`));
    await user.click(await screen.findByRole('button', { name: 'Open the season' }));
    expect(await screen.findByText('Outcome not known yet')).toBeInTheDocument();
    expect(screen.queryByText(/Not sent/)).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(calls).toBe(2));
    const keys = app.fake.requests
      .filter((r) => r.method === 'PATCH')
      .map((r) => r.headers['idempotency-key']);
    expect(keys[0]).toBeDefined();
    expect(keys[1]).toBe(keys[0]);
  });

  it('creates a division with documented criteria and validates the age band', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: { ...routes, 'POST /divisions': created(division({ name: 'Division B' })) },
    });
    render(app.at(`/leagues/seasons/${ID.season}`));
    await user.click(await screen.findByRole('button', { name: 'New division' }));
    const form = screen.getByRole('form', { name: 'New division' });
    await user.type(within(form).getByLabelText(/^Division name/), 'Division B');
    await user.type(within(form).getByLabelText('Minimum age'), '30');
    await user.type(within(form).getByLabelText('Maximum age'), '20');
    await user.click(within(form).getByRole('button', { name: 'Create division' }));
    expect(within(form).getByText('The maximum age is below the minimum.')).toBeInTheDocument();
    await user.clear(within(form).getByLabelText('Maximum age'));
    await user.type(within(form).getByLabelText('Playing level'), 'Recreational');
    await user.click(within(form).getByRole('button', { name: 'Create division' }));
    expect(await within(form).findByText('Division B created')).toBeInTheDocument();
    const post = app.fake.requests.find((r) => r.route === '/divisions' && r.method === 'POST');
    expect(post?.body).toEqual({
      seasonId: ID.season,
      name: 'Division B',
      criteria: {
        ageBand: { minAge: 30, maxAge: null },
        level: 'Recreational',
        category: null,
        format: null,
      },
    });
  });

  it('SPK-COMP-003 / §4.9: a division is corrected with only the changed fields and its revision; a capacity below the placed teams is refused in the API’s words', async () => {
    const user = userEvent.setup();
    const refusal = apiErrorBody('VALIDATION_FAILED', {
      nextAction: 'correct_input',
      message: 'Capacity 1 is below the 2 entries already placed in this division.',
    });
    const app = createTestApp({
      routes: {
        ...routes,
        'GET /facilities': ok(facilities()),
        'PATCH /divisions/{id}': (request) =>
          (request.body as { capacityTeamEntries?: number }).capacityTeamEntries === 1
            ? fakeResponse(400, refusal)
            : fakeResponse(
                200,
                division({ capacityTeamEntries: 6, facilityId: ID.facility, revision: 2 }),
              ),
      },
    });
    render(app.at(`/leagues/seasons/${ID.season}`));
    await user.click(await screen.findByRole('button', { name: 'Edit Division A' }));
    const form = screen.getByRole('form', { name: 'Edit Division A' });
    expect(within(form).getByLabelText('Minimum age')).toHaveValue('18');
    expect(
      within(form).getByText('Adult leagues need 18 or more to appear on the public page.'),
    ).toBeInTheDocument();
    // Saving without a change sends nothing.
    await user.click(within(form).getByRole('button', { name: 'Save the division' }));
    expect(within(form).getByText('Nothing has changed yet.')).toBeInTheDocument();
    expect(app.fake.requests.some((r) => r.method === 'PATCH')).toBe(false);

    const capacity = within(form).getByLabelText('Team capacity');
    await user.clear(capacity);
    await user.type(capacity, '1');
    await user.click(within(form).getByRole('button', { name: 'Save the division' }));
    expect(
      await within(form).findByText(/Capacity 1 is below the 2 entries already placed/),
    ).toBeInTheDocument();

    await user.clear(capacity);
    await user.type(capacity, '6');
    await user.selectOptions(within(form).getByLabelText('Facility'), ID.facility);
    await user.click(within(form).getByRole('button', { name: 'Save the division' }));
    expect(await screen.findByText('Division A saved')).toBeInTheDocument();
    expect(screen.queryByRole('form', { name: 'Edit Division A' })).toBeNull();
    const last = app.fake.requests.filter((r) => r.method === 'PATCH').at(-1);
    expect(last?.route).toBe('/divisions/{id}');
    expect(last?.body).toEqual({
      capacityTeamEntries: 6,
      facilityId: ID.facility,
      expectedRevision: 1,
    });
  });

  it('SPK-UX-005 / §4.14: a role that may only read the season is offered no change to it, not even by the link to a form', async () => {
    const app = createTestApp({
      routes: {
        ...routes,
        'GET /me/permissions': mePermissions({ actions: ['competition.read_competitions'] }),
      },
    });
    render(app.at(`/leagues/seasons/${ID.season}?edit=season`));
    const list = await screen.findByRole('list', { name: 'Divisions' });
    expect(within(list).getByText('Division A')).toBeInTheDocument();
    for (const name of [/^Edit /, 'New division', 'Open the season', 'Archive']) {
      expect(screen.queryByRole('button', { name })).toBeNull();
    }
    expect(screen.queryByRole('form', { name: 'Edit Autumn 2026' })).toBeNull();
  });

  it('SPK-SCHED-010: while the competition is public, a new division without a minimum age of 18 warns that its season is not shown', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...routes,
        'GET /me/permissions': mePermissions({ enabled: ['public_schedule'], actions: [MANAGE] }),
        'GET /competitions/{id}/publication': ok({
          competitionId: ID.competition,
          visibility: 'public',
          organizationSlug: 'desert-park',
          publicCode: 'code0123456789abcdef',
          changedAt: null,
          seasons: [],
          blockers: [],
          minorDivisions: [],
          revision: 5,
        }),
      },
    });
    render(app.at(`/leagues/seasons/${ID.season}`));
    await user.click(await screen.findByRole('button', { name: 'New division' }));
    const form = screen.getByRole('form', { name: 'New division' });
    expect(await within(form).findByText('Not shown publicly')).toBeInTheDocument();
    await user.type(within(form).getByLabelText('Minimum age'), '18');
    expect(within(form).queryByText('Not shown publicly')).toBeNull();
    await user.clear(within(form).getByLabelText('Minimum age'));
    await user.type(within(form).getByLabelText('Minimum age'), '16');
    expect(within(form).getByText('Not shown publicly')).toBeInTheDocument();
  });

  it('SPK-COMP-001 / §4.9: the season’s name and dates are corrected with its revision; its rule set only while it is a draft', async () => {
    const user = userEvent.setup();
    const running = season({ status: 'open', revision: 6 });
    const app = createTestApp({
      routes: {
        ...routes,
        'GET /seasons/{id}': ok(running),
        'GET /competitions/{id}': ok(competition()),
        'PATCH /seasons/{id}': ok({ ...running, endsOn: '2026-12-27', revision: 7 }),
      },
    });
    const first = render(app.at(`/leagues/seasons/${ID.season}`));
    await user.click(await screen.findByRole('button', { name: 'Edit season details' }));
    const form = await screen.findByRole('form', { name: 'Edit Autumn 2026' });
    expect(within(form).queryByLabelText(/^Rule-set version/)).toBeNull();
    await user.clear(within(form).getByLabelText(/^Last day/));
    await user.type(within(form).getByLabelText(/^Last day/), '2026-10-01');
    await user.click(within(form).getByRole('button', { name: 'Save the season' }));
    expect(within(form).getByText('The last day is before the first.')).toBeInTheDocument();
    await user.clear(within(form).getByLabelText(/^Last day/));
    await user.type(within(form).getByLabelText(/^Last day/), '2026-12-27');
    await user.click(within(form).getByRole('button', { name: 'Save the season' }));
    expect(await screen.findByText('Season saved')).toBeInTheDocument();
    const patch = app.fake.requests.find((r) => r.method === 'PATCH');
    expect(patch?.body).toEqual({ endsOn: '2026-12-27', expectedRevision: 6 });
    first.unmount();

    const draft = createTestApp({
      routes: {
        ...routes,
        'GET /competitions/{id}': ok(competition()),
        'GET /rule-sets': ok([ruleSet()]),
      },
    });
    render(draft.at(`/leagues/seasons/${ID.season}?edit=season`));
    const drafted = await screen.findByRole('form', { name: 'Edit Autumn 2026' });
    await waitFor(() =>
      expect(within(drafted).getByLabelText(/^Rule-set version/)).toHaveValue(ID.ruleSet),
    );
  });

  it('SPK-SCHED-008: the registration window is shown and corrected in the zone the divisions play in; without one the device’s zone is named', async () => {
    const user = userEvent.setup();
    const east = {
      ...facilities().items[0]!,
      id: EAST,
      name: 'East Park',
      timezone: 'America/New_York',
    };
    const open = season({
      registrationOpensAt: '2026-10-01T16:00:00.000Z',
      registrationClosesAt: '2026-10-31T16:00:00.000Z',
    });
    const reads = {
      ...routes,
      'GET /seasons/{id}': ok(open),
      'GET /competitions/{id}': ok(competition()),
      'GET /rule-sets': ok([ruleSet()]),
      'GET /facilities': ok({ items: [...facilities().items, east] }),
    };
    const app = createTestApp({
      routes: {
        ...reads,
        'GET /divisions': ok([division({ facilityId: EAST })]),
        'PATCH /seasons/{id}': ok({ ...open, revision: 5 }),
      },
    });
    const first = render(app.at(`/leagues/seasons/${ID.season}?edit=season`));
    const form = await screen.findByRole('form', { name: 'Edit Autumn 2026' });
    expect(
      await screen.findByText(/Oct 1, 2026, 12:00 PM EDT to .*Oct 31, 2026, 12:00 PM EDT/),
    ).toBeInTheDocument();
    const closes = within(form).getByLabelText('Registration closes');
    expect(within(form).getByLabelText('Registration opens')).toHaveValue('2026-10-01T12:00');
    expect(closes).toHaveValue('2026-10-31T12:00');
    expect(closes).toHaveAccessibleDescription('Facility time (America/New_York).');
    fireEvent.change(closes, { target: { value: '2026-10-31T18:00' } });
    await user.click(within(form).getByRole('button', { name: 'Save the season' }));
    await waitFor(() =>
      expect(app.fake.requests.find((r) => r.method === 'PATCH')?.body).toEqual({
        registrationClosesAt: '2026-10-31T22:00:00.000Z',
        expectedRevision: open.revision,
      }),
    );
    first.unmount();

    const undecided = createTestApp({ routes: { ...reads, 'GET /divisions': ok([]) } });
    render(undecided.at(`/leagues/seasons/${ID.season}?edit=season`));
    const named = await screen.findByRole('form', { name: 'Edit Autumn 2026' });
    expect(within(named).getByLabelText('Registration opens')).toHaveAccessibleDescription(
      /^Your device's time zone \(.+\)\.$/,
    );
  });

  it('§4.6: no division is added to a season that is over, and an archived one is not edited', async () => {
    const app = createTestApp({
      routes: { ...routes, 'GET /seasons/{id}': ok(season({ status: 'archived' })) },
    });
    render(app.at(`/leagues/seasons/${ID.season}`));
    await screen.findByRole('list', { name: 'Divisions' });
    expect(screen.queryByRole('button', { name: 'New division' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Edit Division A' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Edit season details' })).toBeNull();
  });

  it('shows a season the viewer may not read as not available', async () => {
    const app = createTestApp({
      routes: {
        'GET /seasons/{id}': fail(403, 'ACCESS_DENIED', 'contact_support_or_request_access'),
      },
    });
    render(app.at(`/leagues/seasons/${ID.season}`));
    expect(await screen.findByText('Not available')).toBeInTheDocument();
  });

  it('SPK-COMP-004: teams that applied wait in "Needs your call" and open the entries to decide', async () => {
    const app = createTestApp({
      routes: {
        ...routes,
        'GET /me/permissions': mePermissions({ actions: ['competition.approve_team_entry'] }),
        'GET /team-entries': ok([teamEntry()]),
      },
    });
    render(app.at(`/leagues/seasons/${ID.season}`));
    expect(await screen.findByText('1 team applied')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Review the teams' })).toHaveAttribute(
      'href',
      `/teams/seasons/${ID.season}/entries?show=applied`,
    );
    expect(screen.queryByText('Nothing waiting')).toBeNull();
  });

  it('describes criteria in words and says when none are documented', () => {
    expect(
      describeCriteria({
        ageBand: { minAge: 8, maxAge: 10 },
        level: null,
        category: 'Girls',
        format: '7v7',
      }),
    ).toBe('Ages 8 to 10 · Category: Girls · Format: 7v7');
    expect(describeCriteria({ ageBand: null, level: null, category: null, format: null })).toBe(
      'No documented criteria',
    );
  });
});
