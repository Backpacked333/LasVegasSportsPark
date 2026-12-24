/**
 * SCR-S-09 Fixture generation (SPK-FIX-001 specification, SPK-FIX-002 completeness and remaining
 * obligations, SPK-FIX-003 hard constraints distinct from preferences, SPK-FIX-004 honest solver
 * outcomes, SPK-FIX-005 drafts only, SPK-AT-010, SPK-AT-011 no false optimality or feasibility).
 */
import { apiErrorBody, fakeResponse, type FakeHandler } from '@sportspark/api-client/testing';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { FACILITY_A, createTestApp, facilityDirectoryOf } from '../../../testing/test-app';
import {
  ID,
  TEAM_ROUTES,
  created,
  division,
  fail,
  ok,
  page,
  ruleSet,
  season,
  solverRun,
  specification,
  teamEntry,
} from '../../../features/competition/__tests__/fixtures';
import { expectNothingUndecided } from '../../../testing/decisions';
import { getErrorCode } from '../../../testing/error-code';

const entries = [
  teamEntry({ status: 'approved', divisionId: ID.division }),
  teamEntry({ id: ID.entryBlue, teamId: ID.teamBlue, status: 'approved', divisionId: ID.division }),
];

const specRoutes = {
  ...TEAM_ROUTES,
  'GET /fixture-specifications/{id}': ok(specification()),
  'GET /team-entries': ok(entries),
  'GET /schedule-drafts/{id}': ok({ id: ID.draft, status: 'editing' }),
};

describe('SCR-S-09 FixtureGenerationScreen (SPK-FIX-001, SPK-FIX-003)', () => {
  const routes = {
    ...TEAM_ROUTES,
    'GET /divisions/{id}': ok(division({ facilityId: FACILITY_A })),
    'GET /seasons/{id}': ok(season()),
    'GET /team-entries': ok(entries),
    'GET /resources': ok([
      { id: ID.resource, facilityId: FACILITY_A, kind: 'field', name: 'Field 1', status: 'active' },
    ]),
  };

  it('keeps hard constraints visibly apart from weighted preferences and lists the teams', async () => {
    const app = createTestApp({ routes });
    render(app.at(`/leagues/divisions/${ID.division}/fixture-generation`));
    expect(
      await screen.findByRole('heading', { name: 'Fixture generation: Division A' }),
    ).toBeInTheDocument();
    const teams = await screen.findByRole('list', { name: 'Teams in this specification' });
    expect(await within(teams).findByText('Red')).toBeInTheDocument();
    expect(screen.getByText('Hard constraints')).toBeInTheDocument();
    expect(screen.getByText('Fairness preferences')).toBeInTheDocument();
    expectNothingUndecided();
    // Season dates prefill the specification; nothing else is preset.
    expect(screen.getByLabelText(/^First day/)).toHaveValue('2026-11-01');
    expect(screen.getByLabelText(/^Games per team/)).toHaveValue('');
    expect(screen.getByLabelText(/^Byes allowed/)).toHaveValue('');
  });

  it('refuses an incomplete specification before sending, naming each missing input', async () => {
    const user = userEvent.setup();
    const app = createTestApp({ routes });
    render(app.at(`/leagues/divisions/${ID.division}/fixture-generation`));
    await user.click(await screen.findByRole('button', { name: 'Save specification' }));
    expect(screen.getByText('Enter the games each team plays.')).toBeInTheDocument();
    expect(screen.getByText('Say whether byes are allowed.')).toBeInTheDocument();
    expect(
      screen.getByText('Add at least one complete weekday and start time.'),
    ).toBeInTheDocument();
    expect(screen.getByText('Choose at least one resource.')).toBeInTheDocument();
    expect(app.fake.requests.some((r) => r.method === 'POST')).toBe(false);
  });

  it('SPK-SCHED-004: the form says the least rest the schedule accepts at the chosen facility', async () => {
    const app = createTestApp({
      routes: {
        ...routes,
        'GET /facilities/{id}/schedule-limits': ok({
          facilityId: FACILITY_A,
          teamRestMinutes: 45,
        }),
      },
    });
    render(app.at(`/leagues/divisions/${ID.division}/fixture-generation`));
    expect(
      await screen.findByLabelText(/^Minimum rest between a team's games/),
    ).toBeInTheDocument();
    expect(
      await screen.findByText(
        "The schedule accepts no less than 45 minutes between a team's games. A smaller number is planned as 45.",
      ),
    ).toBeInTheDocument();
  });

  it('requires an approval reference for a convenience preference (DEC-049)', async () => {
    const user = userEvent.setup();
    const app = createTestApp({ routes });
    render(app.at(`/leagues/divisions/${ID.division}/fixture-generation`));
    await user.click(await screen.findByRole('button', { name: 'Add a preference' }));
    const pref = screen.getByRole('group', { name: 'Preference 1' });
    await user.selectOptions(within(pref).getByLabelText('Preference'), 'approved_convenience');
    await user.selectOptions(within(pref).getByLabelText('Treat as'), 'preference');
    await user.click(screen.getByRole('button', { name: 'Save specification' }));
    expect(
      within(pref).getByText('A convenience preference needs the approval it rests on.'),
    ).toBeInTheDocument();
  });

  it('saves a complete specification and opens it', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...routes,
        'POST /divisions/{id}/fixture-specifications': created(specification()),
        'GET /fixture-specifications/{id}': ok(specification()),
      },
    });
    render(app.at(`/leagues/divisions/${ID.division}/fixture-generation`));
    await user.type(await screen.findByLabelText(/^Name/), 'Division A round robin');
    await user.type(screen.getByLabelText(/^Games per team/), '1');
    await user.type(screen.getByLabelText(/^Times each pair/), '1');
    await user.selectOptions(screen.getByLabelText(/^Byes allowed/), 'yes');
    await user.type(screen.getByLabelText(/^Minimum rest/), '1440');
    await user.click(screen.getByRole('button', { name: 'Add a start time' }));
    await user.selectOptions(screen.getByLabelText('Weekday 1'), '6');
    await user.type(screen.getByLabelText(/^Start time 1/), '10:00');
    await user.click(await screen.findByLabelText('Field 1'));
    await user.click(screen.getByRole('button', { name: 'Add a preference' }));
    const pref = screen.getByRole('group', { name: 'Preference 1' });
    await user.selectOptions(within(pref).getByLabelText('Preference'), 'no_consecutive_games');
    await user.selectOptions(within(pref).getByLabelText('Treat as'), 'hard');
    await user.click(screen.getByRole('button', { name: 'Save specification' }));
    expect(
      await screen.findByRole('heading', { name: 'Division A round robin' }),
    ).toBeInTheDocument();
    const post = app.fake.requests.find((r) => r.method === 'POST');
    expect(post?.params).toEqual({ id: ID.division });
    expect(post?.body).toEqual({
      name: 'Division A round robin',
      facilityId: FACILITY_A,
      gamesPerTeam: 1,
      opponentFrequency: 1,
      startsOn: '2026-11-01',
      endsOn: '2026-12-20',
      blackouts: [],
      byesAllowed: true,
      minimumRestMinutes: 1440,
      allowedStartTimes: [{ weekday: 6, time: '10:00' }],
      requiredResourceIds: [ID.resource],
      fairnessPreferences: [{ kind: 'no_consecutive_games', hard: true, weight: 1 }],
    });
  });

  it('shows a division the API will not show as not available', async () => {
    const app = createTestApp({
      routes: { 'GET /divisions/{id}': fail(404, 'NOT_FOUND', 'verify_reference') },
    });
    render(app.at(`/leagues/divisions/${ID.division}/fixture-generation`));
    expect(await screen.findByText('Not available')).toBeInTheDocument();
  });
});

describe('SCR-S-09 FixtureSpecificationScreen and solver outcomes (SPK-FIX-004, SPK-AT-011)', () => {
  async function generate(run: unknown, dryRun = true, more: Record<string, FakeHandler> = {}) {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...specRoutes,
        ...more,
        'POST /fixture-specifications/{id}/generate': created(run),
      },
    });
    render(app.at(`/leagues/fixture-specifications/${ID.spec}`));
    await screen.findByRole('heading', { name: 'Division A round robin' });
    if (!dryRun) await user.click(screen.getByLabelText(/^Check only/));
    await user.click(
      screen.getByRole('button', {
        name: dryRun ? 'Run a check' : 'Generate fixtures and a draft',
      }),
    );
    await screen.findByText('Run recorded.', { exact: false });
    return app;
  }

  it('summarizes the specification with hard constraints apart from weighted preferences', async () => {
    const app = createTestApp({ routes: specRoutes });
    render(app.at(`/leagues/fixture-specifications/${ID.spec}`));
    const hard = await screen.findByLabelText('Hard constraints');
    expect(within(hard).getByText('Saturday 10:00')).toBeInTheDocument();
    expect(within(hard).getByText('No consecutive games')).toBeInTheDocument();
    expect(screen.getByText('Preferences (weighted)')).toBeInTheDocument();
    expect(screen.getByText('Home and away balance, weight 2')).toBeInTheDocument();
  });

  it('labels a feasible proposal without claiming optimality', async () => {
    await generate(solverRun());
    expect(screen.getByText('Feasible proposal')).toBeInTheDocument();
    expect(screen.getByText(/not proven optimal/)).toBeInTheDocument();
    expect(screen.queryByText('Proven optimal proposal')).toBeNull();
    expect(screen.getByText('the candidate limit was reached')).toBeInTheDocument();
  });

  it('SPK-SCHED-004: the plan and its run say when the schedule needs more rest than the plan asks for', async () => {
    await generate(
      solverRun({
        explanation: {
          ...solverRun().explanation,
          teamRest: { specified: 15, required: 60, applied: 60 },
        },
      }),
      true,
      {
        'GET /fixture-specifications/{id}': ok(specification({ minimumRestMinutes: 15 })),
        'GET /facilities/{id}/schedule-limits': ok({
          facilityId: FACILITY_A,
          teamRestMinutes: 60,
        }),
      },
    );
    expect(
      await screen.findByText(
        /15 minutes, planned as 60: the schedule accepts no less between a team's games/,
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText('60 minutes (the plan asks for 15; the schedule accepts no less than 60)'),
    ).toBeInTheDocument();
  });

  it('SPK-SCHED-005: a run names the division whose unpublished schedule was planned around', async () => {
    await generate(
      solverRun({
        explanation: {
          ...solverRun().explanation,
          occupiedStartTimes: 0,
          plannedElsewhere: [
            {
              divisionId: ID.division2,
              divisionName: 'Division B',
              scheduleDraftId: ID.draft,
              startTimes: 6,
            },
          ],
        },
      }),
    );
    const entry = screen.getByText(/Division B: 6 left out for/);
    expect(within(entry).getByRole('link', { name: 'its unpublished schedule' })).toHaveAttribute(
      'href',
      `/schedule/drafts/${ID.draft}`,
    );
  });

  it('never labels a search that hit its limit as impossible', async () => {
    await generate(
      solverRun({
        outcome: 'no_proposal_within_limit',
        proposal: null,
        explanation: {
          ...solverRun().explanation,
          stoppedBy: 'time_limit',
          summary: 'No proposal met every hard constraint before the time limit.',
        },
      }),
    );
    expect(
      screen.getByText('No feasible proposal found within the search limit'),
    ).toBeInTheDocument();
    expect(screen.getByText(/This is not proof that a schedule is impossible/)).toBeInTheDocument();
    expect(screen.queryByText('Proven infeasible')).toBeNull();
    expect(screen.getByText('the time limit was reached')).toBeInTheDocument();
    expect(screen.getByText('No proposal: nothing was created.')).toBeInTheDocument();
  });

  it('shows proven infeasibility with the hard constraint that cannot be met', async () => {
    await generate(
      solverRun({
        outcome: 'proven_infeasible',
        proposal: null,
        explanation: {
          ...solverRun().explanation,
          stoppedBy: 'proof',
          hardViolations: [
            {
              constraint: 'allowed_start_times',
              hard: true,
              message: 'Two start times cannot hold six games per round.',
              gameKeys: [],
            },
          ],
        },
      }),
    );
    expect(screen.getByText('Proven infeasible')).toBeInTheDocument();
    expect(
      screen.getByText('Two start times cannot hold six games per round.'),
    ).toBeInTheDocument();
  });

  it('records an odd-team season’s byes and remaining obligations with owner and deadline (SPK-AT-010)', async () => {
    await generate(
      solverRun({
        completenessReport: {
          complete: false,
          expectedGames: 3,
          proposedGames: 3,
          scheduledGames: 2,
          byes: [{ teamEntryId: ID.entryRed, count: 1 }],
          issues: [
            {
              code: 'unscheduled_game',
              message: 'One game has no slot.',
              teamEntryIds: [],
              gameKeys: ['g3'],
            },
          ],
          remainingObligations: [
            {
              code: 'unscheduled_game',
              message: 'Schedule game g3.',
              owner: 'league_manager',
              deadline: '2026-10-31T12:00:00.000Z',
              gameKeys: ['g3'],
            },
          ],
        },
      }),
      false,
    );
    expect(screen.getByText('Incomplete season')).toBeInTheDocument();
    expect(screen.getByText('Unscheduled game')).toBeInTheDocument();
    const obligations = screen.getByRole('group', { name: 'Remaining obligations' });
    expect(within(obligations).getByText('Schedule game g3.')).toBeInTheDocument();
    expect(within(obligations).getByText(/Owner: League manager/)).toBeInTheDocument();
    expect(await screen.findByText(/: 1 bye/)).toBeInTheDocument();
  });

  it('opens a generated proposal as an unpublished draft', async () => {
    const app = await generate(
      solverRun({ dryRun: false, scheduleDraftId: ID.draft, fixtureIds: [ID.fixture] }),
      false,
    );
    expect(await screen.findByText('Draft, not published')).toBeInTheDocument();
    const run = screen.getByRole('region', { name: /^Solver run/ });
    expect(within(run).getByRole('link', { name: 'Review and publish the draft' })).toHaveAttribute(
      'href',
      `/schedule/drafts/${ID.draft}`,
    );
    const post = app.fake.requests.find((r) => r.method === 'POST');
    expect(post?.body).toEqual({ dryRun: false });
  });

  it('asks for all three search settings or none, and shows the limit while running', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...specRoutes,
        'POST /fixture-specifications/{id}/generate': () => new Promise<Response>(() => undefined),
      },
    });
    render(app.at(`/leagues/fixture-specifications/${ID.spec}`));
    await user.type(await screen.findByLabelText('Candidate limit'), '100');
    await user.click(screen.getByRole('button', { name: 'Run a check' }));
    expect(
      screen.getByText('Give all three search settings, or leave all three empty for the default.'),
    ).toBeInTheDocument();
    await user.type(screen.getByLabelText('Time limit (seconds)'), '5');
    await user.type(screen.getByLabelText('Seed'), '7');
    await user.click(screen.getByRole('button', { name: 'Run a check' }));
    expect(
      await screen.findByText('Searching for a proposal: up to 100 candidates or 5 seconds.'),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(app.fake.requests.find((r) => r.method === 'POST')?.body).toEqual({
        dryRun: true,
        searchSettings: { maxCandidates: 100, timeLimitMs: 5000, seed: 7 },
      }),
    );
  });

  it('shows the API’s specification error with its code', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...specRoutes,
        'POST /fixture-specifications/{id}/generate': fail(
          400,
          'VALIDATION_FAILED',
          'correct_input',
          {
            message: 'Games per team must equal (teams - 1) x frequency.',
          },
        ),
      },
    });
    render(app.at(`/leagues/fixture-specifications/${ID.spec}`));
    await user.click(await screen.findByRole('button', { name: 'Run a check' }));
    expect(
      await screen.findByText('Games per team must equal (teams - 1) x frequency.'),
    ).toBeInTheDocument();
    expect(getErrorCode(document.body, 'VALIDATION_FAILED')).toBeInTheDocument();
  });

  it('SPK-FIX-001 (walkthrough issue 11): a plan whose games per team no longer match its teams offers the matching number in place, sent with the expected revision', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...specRoutes,
        'POST /fixture-specifications/{id}/generate': fail(
          400,
          'VALIDATION_FAILED',
          'correct_input',
          {
            message: '5 teams meeting 2 times play 8 games each, not 6.',
            details: {
              code: 'games_per_team_inconsistent',
              teams: 5,
              opponentFrequency: 2,
              gamesPerTeam: 6,
              expectedGamesPerTeam: 8,
            },
          },
        ),
        'PATCH /fixture-specifications/{id}': ok(specification({ gamesPerTeam: 8 })),
      },
    });
    render(app.at(`/leagues/fixture-specifications/${ID.spec}`));
    await user.click(await screen.findByRole('button', { name: 'Run a check' }));
    await user.click(await screen.findByRole('button', { name: 'Set the plan to 8 games each' }));
    await waitFor(() => expect(app.fake.requests.some((r) => r.method === 'PATCH')).toBe(true));
    const patch = app.fake.requests.find((r) => r.method === 'PATCH');
    expect(patch?.body).toEqual({ gamesPerTeam: 8, expectedRevision: specification().revision });
    expect(patch?.headers['idempotency-key']).toBeTruthy();
  });

  it('SPK-FIX-002 / SPK-FIX-005: a division with generated, never published games offers to replace them, and the second run says so', async () => {
    const user = userEvent.setup();
    const refused = fail(409, 'RESOURCE_CONFLICT', 'choose_another_time', {
      message:
        'The division already has 6 generated fixtures that were never published. Replace them, or cancel them first.',
      details: {
        code: 'DIVISION_HAS_FIXTURES',
        divisionId: ID.division,
        replaceable: true,
        unpublishedCount: 6,
        scheduledCount: 0,
      },
    });
    const accepted = created(
      solverRun({ dryRun: false, scheduleDraftId: ID.draft, fixtureIds: [ID.fixture] }),
    );
    let calls = 0;
    const app = createTestApp({
      routes: {
        ...specRoutes,
        'POST /fixture-specifications/{id}/generate': (request) => {
          calls += 1;
          const handler = calls === 1 ? refused : accepted;
          return typeof handler === 'function'
            ? handler(request)
            : new Response(JSON.stringify(handler.body), {
                status: handler.status,
                headers: { 'content-type': 'application/json' },
              });
        },
      },
    });
    render(app.at(`/leagues/fixture-specifications/${ID.spec}`));
    await user.click(await screen.findByLabelText(/^Check only/));
    await user.click(screen.getByRole('button', { name: 'Generate fixtures and a draft' }));
    expect(
      await screen.findByText(/The 6 generated games of this division were never published/),
    ).toBeInTheDocument();
    // one explanation, not a general failure above it
    expect(screen.queryByText('Something went wrong')).not.toBeInTheDocument();
    expect(getErrorCode(document.body, 'RESOURCE_CONFLICT')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Replace the unpublished schedule' }));
    expect(await screen.findByText('Draft, not published')).toBeInTheDocument();
    const posts = app.fake.requests.filter((r) => r.method === 'POST');
    expect(posts.map((r) => r.body)).toEqual([
      { dryRun: false },
      { dryRun: false, replaceUnpublished: true },
    ]);
    expect(posts[0]?.headers['idempotency-key']).not.toBe(posts[1]?.headers['idempotency-key']);
  });

  it('SPK-FIX-005 / §4.9: "Try again" after a replacement whose answer never arrived sends the same replacement', async () => {
    const user = userEvent.setup();
    let calls = 0;
    const app = createTestApp({
      routes: {
        ...specRoutes,
        'POST /fixture-specifications/{id}/generate': () => {
          calls += 1;
          if (calls === 2) throw new TypeError('connection dropped');
          return calls === 1
            ? fakeResponse(
                409,
                apiErrorBody('RESOURCE_CONFLICT', {
                  nextAction: 'choose_another_time',
                  details: {
                    code: 'DIVISION_HAS_FIXTURES',
                    replaceable: true,
                    unpublishedCount: 6,
                    scheduledCount: 0,
                  },
                }),
              )
            : fakeResponse(
                201,
                solverRun({ dryRun: false, scheduleDraftId: ID.draft, fixtureIds: [ID.fixture] }),
              );
        },
      },
    });
    render(app.at(`/leagues/fixture-specifications/${ID.spec}`));
    await user.click(await screen.findByLabelText(/^Check only/));
    await user.click(screen.getByRole('button', { name: 'Generate fixtures and a draft' }));
    await user.click(
      await screen.findByRole('button', { name: 'Replace the unpublished schedule' }),
    );
    await user.click(await screen.findByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Draft, not published')).toBeInTheDocument();
    const [, replaced, again] = app.fake.requests.filter((r) => r.method === 'POST');
    expect(again?.body).toEqual({ dryRun: false, replaceUnpublished: true });
    expect(again?.headers['idempotency-key']).toBe(replaced?.headers['idempotency-key']);
  });

  it('SPK-FIX-005: a division whose games were published offers no replacement, only the way to its games', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...specRoutes,
        'POST /fixture-specifications/{id}/generate': fail(
          409,
          'RESOURCE_CONFLICT',
          'choose_another_time',
          {
            message: 'The division already has games that were published.',
            details: {
              code: 'DIVISION_HAS_FIXTURES',
              divisionId: ID.division,
              replaceable: false,
              unpublishedCount: 0,
              scheduledCount: 6,
            },
          },
        ),
      },
    });
    render(app.at(`/leagues/fixture-specifications/${ID.spec}`));
    await user.click(await screen.findByLabelText(/^Check only/));
    await user.click(screen.getByRole('button', { name: 'Generate fixtures and a draft' }));
    expect(await screen.findByText(/6 games of this division were published/)).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Replace the unpublished schedule' }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: "the season's games" })).toHaveAttribute(
      'href',
      `/leagues/seasons/${ID.season}/fixtures`,
    );
  });

  it('SPK-SCHED-008: proposed games are shown in the facility’s time, whatever zone the device is in', async () => {
    const run = solverRun();
    const app = createTestApp({
      routes: {
        ...specRoutes,
        'GET /fixture-specifications/{id}': ok(specification({ facilityId: FACILITY_A })),
        'GET /solver-runs/{id}': ok(run),
        'GET /facilities': facilityDirectoryOf([FACILITY_A], { timezone: 'Pacific/Honolulu' }),
      },
    });
    render(app.at(`/leagues/solver-runs/${run.id}`));
    // 18:00 UTC on November 7.
    expect(await screen.findByText('Sat, Nov 7, 2026, 8:00 AM HST')).toBeInTheDocument();
  });

  it('SPK-FIX-001 / SPK-SCHED-002: a run says how many start times the calendar already holds', async () => {
    const run = solverRun();
    await generate({ ...run, explanation: { ...run.explanation, occupiedStartTimes: 4 } });
    expect(screen.getByText('4 left out (other bookings, games or closures)')).toBeInTheDocument();
  });

  it('disables generation offline and says it needs a connection (offline state)', async () => {
    const app = createTestApp({ routes: specRoutes });
    render(app.at(`/leagues/fixture-specifications/${ID.spec}`));
    const run = await screen.findByRole('button', { name: 'Run a check' });
    expect(run).toBeEnabled();
    act(() => app.connectivity.set(false));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run a check' })).toBeDisabled());
    expect(screen.getByRole('button', { name: 'Run a check' })).toHaveAccessibleDescription(
      'Needs a connection.',
    );
  });

  it('shows a recorded solver run on its own page', async () => {
    const app = createTestApp({
      routes: {
        ...specRoutes,
        'GET /solver-runs/{id}': ok(solverRun({ outcome: 'proven_optimal' })),
        'GET /rule-sets/{id}': ok(ruleSet()),
      },
    });
    render(app.at(`/leagues/solver-runs/${ID.run}`));
    expect(await screen.findByText('Proven optimal proposal')).toBeInTheDocument();
    // The run keeps the rule-set version it ran under (SPK-FIX-004 input snapshot).
    expect(await screen.findByText('Indoor 6v6, version 1')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to the specification' })).toBeInTheDocument();
  });

  it.each([
    ['published', 'Published'],
    ['discarded', 'Draft discarded'],
  ])('SPK-FIX-005: an old run says its draft was %s', async (status, label) => {
    const app = createTestApp({
      routes: {
        ...specRoutes,
        'GET /schedule-drafts/{id}': ok({ id: ID.draft, status }),
        'GET /solver-runs/{id}': ok(solverRun({ dryRun: false, scheduleDraftId: ID.draft })),
        'GET /rule-sets/{id}': ok(ruleSet()),
      },
    });
    render(app.at(`/leagues/solver-runs/${ID.run}`));
    expect(await screen.findByText(label)).toBeInTheDocument();
    expect(screen.queryByText('Draft, not published')).not.toBeInTheDocument();
  });
});

describe('SCR-S-09 compressed play (CMP-15, §3.16 Tournaments, SPK-FIX-004)', () => {
  const routes = {
    ...TEAM_ROUTES,
    'GET /divisions/{id}': ok(division({ facilityId: FACILITY_A })),
    'GET /seasons/{id}': ok(season()),
    'GET /team-entries': ok(entries),
    'GET /divisions/{id}/fixture-specifications': ok({ items: [] }),
    'GET /resources': ok([
      { id: ID.resource, facilityId: FACILITY_A, kind: 'field', name: 'Field 1', status: 'active' },
    ]),
  };

  async function fillRequired(user: ReturnType<typeof userEvent.setup>) {
    await user.type(await screen.findByLabelText(/^Name/), 'Cup weekend');
    await user.type(screen.getByLabelText(/^Games per team/), '1');
    await user.type(screen.getByLabelText(/^Times each pair/), '1');
    await user.selectOptions(screen.getByLabelText(/^Byes allowed/), 'yes');
    await user.type(screen.getByLabelText(/^Minimum rest/), '60');
    await user.click(screen.getByRole('button', { name: 'Add a start time' }));
    await user.selectOptions(screen.getByLabelText('Weekday 1'), '6');
    await user.type(screen.getByLabelText(/^Start time 1/), '10:00');
    await user.click(await screen.findByLabelText('Field 1'));
  }

  it('leaves both compressed-play fields empty and unsent unless stated', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...routes,
        'POST /divisions/{id}/fixture-specifications': created(specification()),
        'GET /fixture-specifications/{id}': ok(specification()),
      },
    });
    render(app.at(`/leagues/divisions/${ID.division}/fixture-generation`));
    expect(await screen.findByLabelText(/^Most games per team on one day/)).toHaveValue('');
    expect(screen.getByLabelText(/^Referees each game needs/)).toHaveValue('');
    await fillRequired(user);
    await user.click(screen.getByRole('button', { name: 'Save specification' }));
    await screen.findByRole('heading', { name: 'Division A round robin' });
    const body = app.fake.requests.find((r) => r.method === 'POST')?.body as Record<
      string,
      unknown
    >;
    expect(body).not.toHaveProperty('maxGamesPerTeamPerDay');
    expect(body).not.toHaveProperty('officialsPerGame');
  });

  it('sends a daily cap and officials per game, and checks their ranges first', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...routes,
        'POST /divisions/{id}/fixture-specifications': created(specification()),
        'GET /fixture-specifications/{id}': ok(specification()),
      },
    });
    render(app.at(`/leagues/divisions/${ID.division}/fixture-generation`));
    await fillRequired(user);
    await user.type(screen.getByLabelText(/^Most games per team on one day/), '30');
    await user.type(screen.getByLabelText(/^Referees each game needs/), '11');
    await user.click(screen.getByRole('button', { name: 'Save specification' }));
    expect(
      screen.getByText('Enter 1 to 20 games, or leave empty for no daily cap.'),
    ).toBeInTheDocument();
    expect(screen.getByText('Enter 0 to 10 referees, or leave empty.')).toBeInTheDocument();
    expect(app.fake.requests.some((r) => r.method === 'POST')).toBe(false);
    await user.clear(screen.getByLabelText(/^Most games per team on one day/));
    await user.type(screen.getByLabelText(/^Most games per team on one day/), '2');
    await user.clear(screen.getByLabelText(/^Referees each game needs/));
    await user.type(screen.getByLabelText(/^Referees each game needs/), '3');
    await user.click(screen.getByRole('button', { name: 'Save specification' }));
    await screen.findByRole('heading', { name: 'Division A round robin' });
    expect(app.fake.requests.find((r) => r.method === 'POST')?.body).toMatchObject({
      maxGamesPerTeamPerDay: 2,
      officialsPerGame: 3,
    });
  });

  it('SPK-READY-001: a plan whose games need no referee says 0, not "not stated"', async () => {
    const user = userEvent.setup();
    const none = specification({ officialsPerGame: 0 });
    const app = createTestApp({
      routes: {
        ...routes,
        'POST /divisions/{id}/fixture-specifications': created(none),
        'GET /fixture-specifications/{id}': ok(none),
      },
    });
    render(app.at(`/leagues/divisions/${ID.division}/fixture-generation`));
    await fillRequired(user);
    await user.type(screen.getByLabelText(/^Referees each game needs/), '0');
    await user.click(screen.getByRole('button', { name: 'Save specification' }));
    expect(await screen.findByTestId('officials-per-game')).toHaveTextContent(
      'Referees each game needs: 0',
    );
    expect(app.fake.requests.find((r) => r.method === 'POST')?.body).toMatchObject({
      officialsPerGame: 0,
    });
  });

  it('summarizes compressed play and reports the per-day demand of a run', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...specRoutes,
        'GET /fixture-specifications/{id}': ok(
          specification({ maxGamesPerTeamPerDay: 2, officialsPerGame: 3 }),
        ),
        'POST /fixture-specifications/{id}/generate': created(
          solverRun({
            explanation: {
              ...solverRun().explanation,
              dailyDemand: [
                {
                  date: '2026-11-07',
                  games: 6,
                  peakConcurrentGames: 2,
                  officialAssignments: 18,
                  peakConcurrentOfficials: 6,
                },
              ],
            },
          }),
        ),
      },
    });
    render(app.at(`/leagues/fixture-specifications/${ID.spec}`));
    const hard = await screen.findByLabelText('Hard constraints');
    expect(within(hard).getByText('2 (facility-local day)')).toBeInTheDocument();
    expect(screen.getByTestId('officials-per-game')).toHaveTextContent(
      'Referees each game needs: 3',
    );
    await user.click(screen.getByRole('button', { name: 'Run a check' }));
    const table = await screen.findByRole('table', { name: 'Demand per facility-local day' });
    const row = within(table).getAllByRole('row')[1] as HTMLElement;
    // A facility-local date, shown without any time-zone shift.
    expect(within(row).getByText(/Nov/)).toHaveTextContent(/7/);
    expect(within(row).getByText('18')).toBeInTheDocument();
    expect(within(row).getByText('6', { selector: 'td:last-child' })).toBeInTheDocument();
  });
});

describe('SCR-S-09 changing a saved specification (CMP-12, SPK-FIX-001)', () => {
  const editRoutes = {
    ...specRoutes,
    'GET /divisions/{id}': ok(division({ facilityId: FACILITY_A })),
    'GET /seasons/{id}': ok(season()),
    'GET /resources': ok([
      { id: ID.resource, facilityId: FACILITY_A, kind: 'field', name: 'Field 1', status: 'active' },
    ]),
  };

  it('starts from the saved values and sends the change with the expected revision', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...editRoutes,
        'GET /fixture-specifications/{id}': ok(specification({ facilityId: FACILITY_A })),
        'PATCH /fixture-specifications/{id}': ok(
          specification({ facilityId: FACILITY_A, gamesPerTeam: 2, revision: 2 }),
        ),
      },
    });
    render(app.at(`/leagues/fixture-specifications/${ID.spec}`));
    await user.click(await screen.findByRole('button', { name: 'Change the specification' }));
    const form = await screen.findByRole('form', { name: 'Change the fixture specification' });
    expect(within(form).getByLabelText(/^Name/)).toHaveValue('Division A round robin');
    expect(within(form).getByLabelText(/^Games per team/)).toHaveValue('1');
    expect(within(form).getByLabelText(/^Byes allowed/)).toHaveValue('yes');
    // Saved preferences keep their hard or weighted choice.
    const treatAs = within(form).getAllByLabelText('Treat as');
    expect(treatAs[0]).toHaveValue('hard');
    expect(treatAs[1]).toHaveValue('preference');
    await user.clear(within(form).getByLabelText(/^Games per team/));
    await user.type(within(form).getByLabelText(/^Games per team/), '2');
    await user.click(within(form).getByRole('button', { name: 'Save the changes' }));
    expect(await screen.findByText('Specification saved (revision 2)')).toBeInTheDocument();
    const patch = app.fake.requests.find((r) => r.method === 'PATCH');
    expect(patch?.params).toEqual({ id: ID.spec });
    expect(patch?.headers['idempotency-key']).toBeTruthy();
    expect(patch?.body).toEqual({
      name: 'Division A round robin',
      facilityId: FACILITY_A,
      gamesPerTeam: 2,
      opponentFrequency: 1,
      startsOn: '2026-11-01',
      endsOn: '2026-12-20',
      blackouts: [],
      byesAllowed: true,
      minimumRestMinutes: 1440,
      allowedStartTimes: [{ weekday: 6, time: '10:00' }],
      matchDurationMinutes: 60,
      requiredResourceIds: [ID.resource],
      fairnessPreferences: [
        { kind: 'no_consecutive_games', hard: true, weight: 1 },
        { kind: 'home_away_balance', hard: false, weight: 2 },
      ],
      playoffStructure: null,
      maxGamesPerTeamPerDay: null,
      officialsPerGame: null,
      expectedRevision: 1,
    });
  });

  it('explains SPECIFICATION_IN_USE instead of calling it a changed record', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...editRoutes,
        'GET /fixture-specifications/{id}': ok(specification({ facilityId: FACILITY_A })),
        'PATCH /fixture-specifications/{id}': fail(409, 'INVALID_TRANSITION', 'reload_and_retry', {
          message:
            'A schedule draft generated from this specification is still open; publish or discard it first.',
          details: { code: 'SPECIFICATION_IN_USE', scheduleDraftId: ID.draft, draftStatus: 'open' },
        }),
      },
    });
    render(app.at(`/leagues/fixture-specifications/${ID.spec}`));
    await user.click(await screen.findByRole('button', { name: 'Change the specification' }));
    const form = await screen.findByRole('form', { name: 'Change the fixture specification' });
    await user.click(within(form).getByRole('button', { name: 'Save the changes' }));
    expect(await within(form).findByTestId('specification-in-use')).toHaveTextContent(
      /Publish or discard that draft/,
    );
    expect(within(form).getByRole('link', { name: 'that draft' })).toHaveAttribute(
      'href',
      `/schedule/drafts/${ID.draft}`,
    );
    expect(within(form).queryByText('This record changed')).toBeNull();
  });

  it('offers Reload when someone else changed the specification first (STALE_REVISION)', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...editRoutes,
        'GET /fixture-specifications/{id}': ok(specification({ facilityId: FACILITY_A })),
        'PATCH /fixture-specifications/{id}': fail(409, 'STALE_REVISION', 'reload_and_retry'),
      },
    });
    render(app.at(`/leagues/fixture-specifications/${ID.spec}`));
    await user.click(await screen.findByRole('button', { name: 'Change the specification' }));
    const form = await screen.findByRole('form', { name: 'Change the fixture specification' });
    await user.click(within(form).getByRole('button', { name: 'Save the changes' }));
    expect(await within(form).findByText('This record changed')).toBeInTheDocument();
    const reads = () =>
      app.fake.requests.filter(
        (r) => r.route === '/fixture-specifications/{id}' && r.method === 'GET',
      ).length;
    const before = reads();
    await user.click(within(form).getByRole('button', { name: 'Reload' }));
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
  });
});

describe('SCR-S-09 saved specifications and facility choice (CMP-05, K-04)', () => {
  const routes = {
    ...TEAM_ROUTES,
    'GET /divisions/{id}': ok(division({ facilityId: null })),
    'GET /seasons/{id}': ok(season()),
    'GET /team-entries': ok(entries),
    'GET /resources': ok([]),
  };

  it('lists the division’s saved specifications with a link to each', async () => {
    const app = createTestApp({
      routes: {
        ...routes,
        'GET /divisions/{id}/fixture-specifications': ok({ items: [specification()] }),
      },
    });
    render(app.at(`/leagues/divisions/${ID.division}/fixture-generation`));
    const list = await screen.findByRole('list', { name: 'Saved specifications' });
    expect(within(list).getByRole('link', { name: 'Division A round robin' })).toHaveAttribute(
      'href',
      `/leagues/fixture-specifications/${ID.spec}`,
    );
    expect(within(list).getByText(/2 teams · 1 games per team/)).toBeInTheDocument();
  });

  it('shows the empty state for a division without a specification', async () => {
    const app = createTestApp({
      routes: { ...routes, 'GET /divisions/{id}/fixture-specifications': ok({ items: [] }) },
    });
    render(app.at(`/leagues/divisions/${ID.division}/fixture-generation`));
    expect(await screen.findByRole('heading', { name: 'No specification yet' })).toBeVisible();
  });

  it('offers only the facilities the directory marks in the staff member’s scope', async () => {
    const app = createTestApp({
      routes: {
        ...routes,
        'GET /divisions/{id}/fixture-specifications': ok({ items: [] }),
        'GET /facilities': ok({
          items: [
            {
              id: FACILITY_A,
              slug: 'north',
              name: 'North Park',
              timezone: 'America/Los_Angeles',
              status: 'active',
              address: null,
              inStaffScope: true,
            },
            {
              id: '0192f1a0-0000-7000-8000-00000000fa09',
              slug: 'east',
              name: 'East Fields',
              timezone: 'America/Los_Angeles',
              status: 'active',
              address: null,
              inStaffScope: false,
            },
          ],
        }),
      },
    });
    render(app.at(`/leagues/divisions/${ID.division}/fixture-generation`));
    await waitFor(() => expect(screen.getByRole('option', { name: 'North Park' })).toBeVisible());
    expect(screen.queryByRole('option', { name: 'East Fields' })).toBeNull();
    expect(app.fake.requests.some((r) => r.route === '/facilities')).toBe(true);
  });
});

describe('SCR-S-09 earlier solver runs (CMP-05, SPK-FIX-004, SPK-AT-011)', () => {
  it('lists earlier runs newest first in honest words, with Load more', async () => {
    const app = createTestApp({
      routes: {
        ...specRoutes,
        'GET /fixture-specifications/{id}/solver-runs': ok(
          page(
            [
              solverRun({ id: ID.run, outcome: 'no_proposal_within_limit', proposal: null }),
              solverRun({
                id: ID.draft,
                outcome: 'feasible',
                dryRun: false,
                scheduleDraftId: ID.operation,
                fixtureIds: [ID.fixture, ID.fixture2],
              }),
              solverRun({
                id: ID.exception,
                outcome: 'proven_infeasible',
                dryRun: false,
                proposal: null,
                scheduleDraftId: null,
                fixtureIds: [],
              }),
            ],
            'more-runs',
          ),
        ),
      },
    });
    render(app.at(`/leagues/fixture-specifications/${ID.spec}`));
    const list = await screen.findByRole('list', { name: 'Earlier runs' });
    const items = within(list).getAllByRole('listitem');
    expect(
      within(items[0] as HTMLElement).getByText(
        'No feasible proposal found within the search limit',
      ),
    ).toBeInTheDocument();
    expect(
      within(items[0] as HTMLElement).getByText(/not proof that a schedule is impossible/),
    ).toBeInTheDocument();
    expect(within(items[1] as HTMLElement).getByText('Feasible proposal')).toBeInTheDocument();
    expect(within(items[1] as HTMLElement).getByText(/not proven optimal/)).toBeInTheDocument();
    // What a run created comes from the recorded draft and fixtures, never from dryRun alone.
    expect(
      within(items[0] as HTMLElement).getByText(/Check only: no fixtures or draft/),
    ).toBeVisible();
    expect(
      within(items[1] as HTMLElement).getByText(/Created 2 fixtures in a schedule draft/),
    ).toBeVisible();
    expect(within(items[2] as HTMLElement).getByText('Proven infeasible')).toBeInTheDocument();
    expect(within(items[2] as HTMLElement).getByText(/No fixtures or draft created/)).toBeVisible();
    expect(within(items[2] as HTMLElement).queryByText(/Created|Generated/)).toBeNull();
    expect(within(items[0] as HTMLElement).getByRole('link')).toHaveAttribute(
      'href',
      `/leagues/solver-runs/${ID.run}`,
    );
    expect(screen.getByRole('button', { name: 'Load more runs' })).toBeVisible();
  });

  it('shows the empty state for a specification never run', async () => {
    const app = createTestApp({
      routes: { ...specRoutes, 'GET /fixture-specifications/{id}/solver-runs': ok(page([])) },
    });
    render(app.at(`/leagues/fixture-specifications/${ID.spec}`));
    expect(await screen.findByRole('heading', { name: 'No runs yet' })).toBeVisible();
  });

  it('shows an unreadable run list as not available', async () => {
    const denied = createTestApp({
      routes: {
        ...specRoutes,
        'GET /fixture-specifications/{id}/solver-runs': fail(
          403,
          'ACCESS_DENIED',
          'contact_support_or_request_access',
        ),
      },
    });
    render(denied.at(`/leagues/fixture-specifications/${ID.spec}`));
    const panel = await screen.findByRole('region', { name: 'Earlier runs' });
    expect(await within(panel).findByText('Not available')).toBeVisible();
  });
});
