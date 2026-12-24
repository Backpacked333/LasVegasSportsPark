/**
 * SCR-S-10 The commands of one game (SPK-FIX-002, SPK-FIX-005, SPK-SCHED-002, SPK-SCHED-008,
 * SPK-UX-008): a game without a date gets one, a scheduled game is moved, postponed or called off,
 * each with the game's revision; a clash says what is in the way and keeps what was typed.
 */
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { FACILITY_A, createTestApp, mePermissions } from '../../../testing/test-app';
import {
  ID,
  TEAM_ROUTES,
  division,
  fail,
  fixture,
  fixtureDetail,
  matchSheet,
  ok,
  page,
  readiness,
  season,
  seasonReadiness,
  specification,
  venue,
} from '../../../features/competition/__tests__/fixtures';

const FIELD_2 = '0192f1a0-0000-7000-8000-00000000d702';
const EVENT = '0192f1a0-0000-7000-8000-00000000e101';

const resource = (id: string, name: string) => ({
  id,
  facilityId: FACILITY_A,
  kind: 'pitch',
  name,
  parentResourceId: null,
  status: 'active',
  conflictUnitIds: [id],
});

const routes = (detail: unknown) => ({
  ...TEAM_ROUTES,
  'GET /me/permissions': mePermissions({ actions: ['competition.manage_fixtures'] }),
  'GET /fixtures/{id}': ok(detail),
  'GET /fixtures/{id}/readiness': ok(readiness()),
  'GET /fixtures/{id}/match-sheet': ok(matchSheet()),
  'GET /divisions/{id}': ok(division({ facilityId: FACILITY_A })),
  'GET /divisions/{id}/fixture-specifications': ok(
    page([specification({ matchDurationMinutes: 75 })]),
  ),
  'GET /resources': ok([resource(ID.resource, 'Field 1'), resource(FIELD_2, 'Field 2')]),
  // Saturday, November 14, 2026 in Los Angeles (UTC-8).
  'GET /resource-availability': ok({
    facilityId: FACILITY_A,
    window: { start: '2026-11-14T08:00:00.000Z', end: '2026-11-15T08:00:00.000Z' },
    durationMinutes: 75,
    stepMinutes: 30,
    resources: [
      {
        resourceId: ID.resource,
        name: 'Field 1',
        kind: 'pitch',
        parentResourceId: null,
        slots: [
          { start: '2026-11-14T18:00:00.000Z', end: '2026-11-14T19:15:00.000Z' },
          { start: '2026-11-14T18:30:00.000Z', end: '2026-11-14T19:45:00.000Z' },
        ],
      },
    ],
  }),
});

const without = fixtureDetail({
  status: 'postponed',
  scheduledStart: null,
  scheduledEnd: null,
  revision: 4,
});
const onField = fixtureDetail({
  revision: 2,
  schedulingEventId: EVENT,
  venue: venue({ facilityId: FACILITY_A, resources: [{ id: ID.resource, name: 'Field 1' }] }),
});
const patchBody = (app: ReturnType<typeof createTestApp>) =>
  app.fake.requests.find((r) => r.method === 'PATCH')?.body;

describe('SCR-S-10 FixtureScreen: the date and field of a game (SPK-FIX-002, SPK-SCHED-008)', () => {
  it('SPK-FIX-002: a postponed game gets a new date: length and field come from the division’s plan, a free time is one tap, and the revision is sent', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...routes(without),
        'PATCH /fixtures/{id}': ok({
          fixture: fixture({
            status: 'scheduled',
            scheduledStart: '2026-11-14T18:30:00.000Z',
            scheduledEnd: '2026-11-14T19:45:00.000Z',
          }),
          operationId: ID.operation,
          operationStatus: 'succeeded',
        }),
      },
    });
    render(app.at(`/leagues/fixtures/${ID.fixture}`));
    expect(await screen.findByText('This game has no date yet.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Set date and field' }));
    const form = await screen.findByRole('form', { name: 'Set date and field' });
    expect(within(form).getByLabelText(/^Length of the game/)).toHaveValue('75');
    expect(await within(form).findByRole('checkbox', { name: /^Field 1/ })).toBeChecked();

    // Nothing is sent without a day and a time.
    await user.click(within(form).getByRole('button', { name: 'Save the date' }));
    expect(within(form).getByText('Enter a date and a time.')).toBeInTheDocument();
    expect(patchBody(app)).toBeUndefined();

    await user.type(within(form).getByLabelText('Date'), '2026-11-14');
    const free = await within(form).findByRole('group', { name: /^Free start times on/ });
    await user.click(within(free).getByRole('button', { name: '10:30 AM' }));
    await user.type(within(form).getByLabelText(/^Reason/), 'Rained off');
    // a first date goes out without the reason
    expect(within(form).queryByText('Both teams read this in their notice.')).toBeNull();
    await user.click(within(form).getByRole('button', { name: 'Save the date' }));
    expect(await screen.findByTestId('command-success')).toHaveTextContent(/Game set for/);
    expect(patchBody(app)).toEqual({
      action: 'schedule',
      expectedRevision: 4,
      reason: 'Rained off',
      schedule: {
        facilityId: FACILITY_A,
        resourceIds: [ID.resource],
        scheduledStart: '2026-11-14T18:30:00.000Z',
        scheduledEnd: '2026-11-14T19:45:00.000Z',
        publish: true,
      },
    });
  });

  it('SPK-FIX-002: a date in the past, such as a mistyped year, is pointed out before both teams are told it', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes(without),
      now: () => new Date('2026-11-01T12:00:00.000Z'),
    });
    render(app.at(`/leagues/fixtures/${ID.fixture}`));
    await user.click(await screen.findByRole('button', { name: 'Set date and field' }));
    const form = await screen.findByRole('form', { name: 'Set date and field' });
    await user.type(within(form).getByLabelText('Date'), '2025-11-14');
    await user.type(within(form).getByLabelText('Time'), '10:30');
    expect(within(form).getByText('This time is in the past')).toBeInTheDocument();
    await user.clear(within(form).getByLabelText('Date'));
    await user.type(within(form).getByLabelText('Date'), '2026-11-14');
    expect(within(form).queryByText('This time is in the past')).toBeNull();
  });

  it('SPK-FIX-002: a date outside the season is pointed out with the season’s days, and can still be saved', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...routes(without),
        'GET /seasons/{id}': ok(season()),
        'PATCH /fixtures/{id}': ok({
          fixture: fixture({ status: 'scheduled' }),
          operationId: ID.operation,
          operationStatus: 'succeeded',
        }),
      },
      now: () => new Date('2026-10-01T12:00:00.000Z'),
    });
    render(app.at(`/leagues/fixtures/${ID.fixture}`));
    await user.click(await screen.findByRole('button', { name: 'Set date and field' }));
    const form = await screen.findByRole('form', { name: 'Set date and field' });
    const outside = () => within(form).queryByText('This date is outside the season');
    const date = within(form).getByLabelText('Date');
    await user.type(date, '2026-12-20');
    await user.type(within(form).getByLabelText('Time'), '10:30');
    expect(outside()).toBeNull();
    // The day before the season starts, and a year mistyped into the past: both are named.
    await user.clear(date);
    await user.type(date, '2026-10-31');
    expect(outside()).toBeInTheDocument();
    expect(within(form).queryByText('This time is in the past')).toBeNull();
    expect(
      within(form).getByText('Autumn 2026 runs from Nov 1, 2026 to Dec 20, 2026.'),
    ).toBeInTheDocument();
    await user.clear(date);
    await user.type(date, '2025-11-14');
    expect(outside()).toBeInTheDocument();
    expect(within(form).getByText('This time is in the past')).toBeInTheDocument();
    // The day after the season ends is warned about and never refused.
    await user.clear(date);
    await user.type(date, '2026-12-21');
    expect(outside()).toBeInTheDocument();
    await user.click(within(form).getByRole('button', { name: 'Save the date' }));
    expect(await screen.findByTestId('command-success')).toHaveTextContent(/Game set for/);
    expect(patchBody(app)).toMatchObject({
      action: 'schedule',
      schedule: { scheduledStart: '2026-12-21T18:30:00.000Z' },
    });
  });

  it('SPK-SCHED-002: a clash says what is in the way, links the event and keeps the form', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...routes(onField),
        'PATCH /fixtures/{id}': fail(409, 'RESOURCE_CONFLICT', 'choose_another_time', {
          message: 'The proposed schedule conflicts with existing commitments.',
          // As the API answers a command on one game (scheduling event-writer `conflictError`).
          details: {
            conflicts: [
              {
                key: 'new',
                code: 'physical_overlap',
                message:
                  'The space is already reserved for an overlapping interval (buffers included).',
                conflictUnitId: ID.resource,
                conflictingEventIds: [EVENT],
              },
              {
                key: 'new',
                code: 'insufficient_rest',
                message: 'The team needs 60 minutes of rest between commitments.',
                party: { partyType: 'team', partyId: ID.entryRed },
                conflictingEventIds: [EVENT],
              },
            ],
            conflictingEventIds: [EVENT],
          },
        }),
      },
    });
    render(app.at(`/leagues/fixtures/${ID.fixture}`));
    await user.click(await screen.findByRole('button', { name: 'Move' }));
    const form = await screen.findByRole('form', { name: 'Move' });
    // It starts from the game's own time (10:00 in Los Angeles), field and length.
    expect(within(form).getByLabelText('Date')).toHaveValue('2026-11-07');
    expect(within(form).getByLabelText('Time')).toHaveValue('10:00');
    expect(within(form).getByLabelText(/^Length of the game/)).toHaveValue('60');
    await user.clear(within(form).getByLabelText('Time'));
    await user.type(within(form).getByLabelText('Time'), '12:00');
    await user.click(within(form).getByRole('button', { name: 'Move the game' }));
    const inTheWay = await within(form).findByRole('group', { name: 'In the way' });
    expect(
      within(inTheWay).getByText('The field is taken at that time, setup and cleanup included.'),
    ).toBeInTheDocument();
    expect(
      within(inTheWay).getByText('Red: The team needs 60 minutes of rest between commitments.'),
    ).toBeInTheDocument();
    expect(within(inTheWay).getByRole('link', { name: 'open the event' })).toHaveAttribute(
      'href',
      `/schedule/events/${EVENT}`,
    );
    expect(within(form).getByLabelText('Time')).toHaveValue('12:00');
    expect(patchBody(app)).toMatchObject({
      action: 'reschedule',
      expectedRevision: 2,
      schedule: { scheduledStart: '2026-11-07T20:00:00.000Z' },
    });
  });

  it('SPK-FIX-002: postponing and calling off need a reason and send it with the revision', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...routes(onField),
        'PATCH /fixtures/{id}': ok({
          fixture: fixture({ status: 'postponed', scheduledStart: null, scheduledEnd: null }),
          operationId: ID.operation,
          operationStatus: 'succeeded',
        }),
      },
    });
    render(app.at(`/leagues/fixtures/${ID.fixture}`));
    await user.click(await screen.findByRole('button', { name: 'Postpone' }));
    const form = screen.getByRole('form', { name: 'Postpone' });
    await user.click(within(form).getByRole('button', { name: 'Postpone the game' }));
    expect(within(form).getByText('Say why.')).toBeInTheDocument();
    expect(patchBody(app)).toBeUndefined();
    await user.type(within(form).getByLabelText(/^Reason/), 'Field flooded');
    await user.click(within(form).getByRole('button', { name: 'Postpone the game' }));
    expect(await screen.findByTestId('command-success')).toHaveTextContent('Game postponed');
    expect(patchBody(app)).toEqual({
      action: 'postpone',
      expectedRevision: 2,
      reason: 'Field flooded',
    });
  });

  it('§4.14: teams and families read the reason staff chose for them instead of the staff reason', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...routes(onField),
        'PATCH /fixtures/{id}': {
          status: 200,
          body: { fixture: { id: ID.fixture }, operationId: 'op', operationStatus: 'succeeded' },
        },
      },
    });
    render(app.at(`/leagues/fixtures/${ID.fixture}`));
    await user.click(await screen.findByRole('button', { name: 'Call off this game' }));
    const choice = screen.getByLabelText(/^What teams and families read about why/);
    expect(choice).toHaveAccessibleDescription(
      'Once you choose, they read this choice and never the reason you write below.',
    );
    await user.selectOptions(choice, 'Weather');
    expect(screen.queryByText('Both teams read this in their notice.')).toBeNull();
    expect(screen.getByText('This stays with staff.')).toBeInTheDocument();
    await user.type(screen.getByLabelText(/^Reason/), 'Lightning detector');
    await user.click(screen.getByRole('button', { name: 'Call off the game' }));
    await screen.findByTestId('command-success');
    expect(patchBody(app)).toEqual({
      action: 'cancel',
      expectedRevision: 2,
      reason: 'Lightning detector',
      familyReason: 'weather',
    });
  });

  it('§4.9: a game someone else changed first offers Reload (STALE_REVISION)', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...routes(onField),
        'PATCH /fixtures/{id}': fail(409, 'STALE_REVISION', 'reload', {
          message: 'The record changed since it was read.',
        }),
      },
    });
    render(app.at(`/leagues/fixtures/${ID.fixture}`));
    await user.click(await screen.findByRole('button', { name: 'Call off this game' }));
    // SPK-COMMS-005: the notice of a published game carries the reason, so staff know who reads it
    expect(screen.getByText('Both teams read this in their notice.')).toBeInTheDocument();
    await user.type(screen.getByLabelText(/^Reason/), 'Team withdrew');
    await user.click(screen.getByRole('button', { name: 'Call off the game' }));
    const reads = app.fake.requests.filter((r) => r.route === '/fixtures/{id}').length;
    await user.click(await screen.findByRole('button', { name: 'Reload' }));
    await waitFor(() =>
      expect(app.fake.requests.filter((r) => r.route === '/fixtures/{id}').length).toBeGreaterThan(
        reads,
      ),
    );
  });

  it('SPK-UX-005: a played game, a bye and a role that may not change games have no commands', async () => {
    for (const [detail, permissions] of [
      [fixtureDetail({ status: 'played' }), undefined],
      [fixtureDetail({ status: 'unscheduled', awayEntryId: null, away: null }), undefined],
      [onField, mePermissions()],
    ] as const) {
      const app = createTestApp({
        routes: {
          ...routes(detail),
          ...(permissions ? { 'GET /me/permissions': permissions } : {}),
        },
      });
      const view = render(app.at(`/leagues/fixtures/${ID.fixture}`));
      await screen.findByText('Availability (RSVP)');
      await waitFor(() =>
        expect(screen.queryByRole('button', { name: /^(Move|Set date and field)$/ })).toBeNull(),
      );
      view.unmount();
    }
  });
});

describe('SCR-S-10 FixtureScreen: the officials of a game (SPK-STAFF-002, SPK-READY-001)', () => {
  const REQUIREMENT = '0192f1a0-0000-7000-8000-00000000e201';
  const REFEREE = '0192f1a0-0000-7000-8000-00000000e301';
  const requirement = (overrides: Record<string, unknown> = {}) => ({
    id: REQUIREMENT,
    facilityId: FACILITY_A,
    targetType: 'fixture',
    targetId: ID.fixture,
    offeringId: null,
    kind: 'official',
    role: 'referee',
    requiredCount: 1,
    mustBeAccepted: true,
    requiredQualifications: [],
    coverage: { accepted: 0, offered: 0, proposed: 0, uncoveredSlots: [1] },
    revision: 1,
    createdAt: '2026-10-20T12:00:00.000Z',
    ...overrides,
  });
  const allowed = mePermissions({
    actions: [
      'competition.manage_fixtures',
      'workforce.view_assignments',
      'workforce.manage_requirements',
      'workforce.propose_assignment',
    ],
  });

  it('SPK-STAFF-002: a game says how many referees are still needed, and one is found and asked here', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...routes(onField),
        'GET /me/permissions': allowed,
        'GET /assignment-requirements': ok([requirement()]),
        'GET /assignments': ok(page([])),
        'GET /assignment-requirements/{id}/candidates': ok({
          requirementId: REQUIREMENT,
          targetType: 'fixture',
          targetId: ID.fixture,
          offeringId: null,
          kind: 'official',
          role: 'referee',
          requiredCount: 1,
          covered: 0,
          requiredQualifications: [],
          evaluatedAt: '2026-10-24T11:58:00.000Z',
          candidates: [
            { personId: REFEREE, displayName: 'Ana Ortiz', eligible: true, score: 1, reasons: [] },
          ],
        }),
        'POST /assignments': fail(409, 'RESOURCE_CONFLICT', 'choose_another_time', {
          message: 'Ana Ortiz already holds another game at that time.',
        }),
      },
    });
    render(app.at(`/leagues/fixtures/${ID.fixture}`));
    const needed = await screen.findByRole('list', { name: 'Officials needed' });
    expect(within(needed).getByText('1 still needed')).toBeInTheDocument();
    expect(within(needed).getByText('0 of 1 accepted')).toBeInTheDocument();
    expect(await screen.findByText('Nobody has been asked yet.')).toBeInTheDocument();
    await user.click(within(needed).getByRole('button', { name: 'Find a referee' }));
    await user.click(await screen.findByRole('button', { name: 'Offer the slot to Ana Ortiz' }));
    await waitFor(() =>
      expect(
        app.fake.requests.find((r) => r.method === 'POST' && r.route === '/assignments')?.body,
      ).toMatchObject({
        personId: REFEREE,
        kind: 'official',
        role: 'referee',
        targetType: 'fixture',
        targetId: ID.fixture,
        offer: true,
      }),
    );
    expect(await screen.findByText(/already holds another game/)).toBeInTheDocument();
  });

  it('SPK-STAFF-002: the number is set for a game that has none, and changed with the revision for one that has', async () => {
    const user = userEvent.setup();
    let stored: unknown[] = [];
    const app = createTestApp({
      routes: {
        ...routes(onField),
        'GET /me/permissions': allowed,
        'GET /assignment-requirements': () => Response.json(stored),
        'GET /assignments': ok(page([])),
        'POST /assignment-requirements': () => {
          stored = [requirement()];
          return Response.json(stored[0], { status: 201 });
        },
        'PATCH /assignment-requirements/{id}': ok(requirement({ requiredCount: 2, revision: 2 })),
      },
    });
    render(app.at(`/leagues/fixtures/${ID.fixture}`));
    const field = await screen.findByRole('textbox', { name: /^Referees needed/ });
    expect(screen.getByText(/a missing referee is not flagged/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Save the number' }));
    expect(screen.getByText('Enter 0 to 10 referees.')).toBeInTheDocument();
    await user.type(field, '1');
    await user.click(screen.getByRole('button', { name: 'Save the number' }));
    await screen.findByRole('list', { name: 'Officials needed' });
    expect(
      app.fake.requests.find((r) => r.method === 'POST' && r.route === '/assignment-requirements')
        ?.body,
    ).toEqual({
      targetType: 'fixture',
      targetId: ID.fixture,
      kind: 'official',
      role: 'referee',
      requiredCount: 1,
    });
    expect(await screen.findByTestId('command-success')).toHaveTextContent(
      'Referees needed: saved',
    );
    const again = screen.getByRole('textbox', { name: /^Referees needed/ });
    await user.clear(again);
    await user.type(again, '2');
    await user.click(screen.getByRole('button', { name: 'Save the number' }));
    await waitFor(() =>
      expect(app.fake.requests.find((r) => r.method === 'PATCH')?.body).toEqual({
        requiredCount: 2,
        expectedRevision: 1,
      }),
    );
  });

  it('SPK-READY-001: a game that needs no referee is saved with 0 and says that none is needed', async () => {
    const user = userEvent.setup();
    let stored = requirement();
    const app = createTestApp({
      routes: {
        ...routes(onField),
        'GET /me/permissions': allowed,
        'GET /assignment-requirements': () => Response.json([stored]),
        'GET /assignments': ok(page([])),
        'PATCH /assignment-requirements/{id}': () => {
          stored = requirement({
            requiredCount: 0,
            revision: 2,
            coverage: { accepted: 0, offered: 0, proposed: 0, uncoveredSlots: [] },
          });
          return Response.json(stored);
        },
      },
    });
    render(app.at(`/leagues/fixtures/${ID.fixture}`));
    const field = await screen.findByRole('textbox', { name: /^Referees needed/ });
    await user.clear(field);
    await user.type(field, '0');
    await user.click(screen.getByRole('button', { name: 'Save the number' }));
    const needed = await screen.findByRole('list', { name: 'Officials needed' });
    expect(await within(needed).findByText('None needed')).toBeInTheDocument();
    expect(within(needed).queryByRole('button', { name: 'Find a referee' })).toBeNull();
    expect(app.fake.requests.find((r) => r.method === 'PATCH')?.body).toEqual({
      requiredCount: 0,
      expectedRevision: 1,
    });
  });

  it('SPK-UX-005: a role that may not read assignments sees no officials panel and sends no read', async () => {
    const app = createTestApp({ routes: routes(onField) });
    render(app.at(`/leagues/fixtures/${ID.fixture}`));
    await screen.findByText('Availability (RSVP)');
    expect(screen.queryByRole('heading', { name: 'Referees and other officials' })).toBeNull();
    expect(app.fake.requests.some((r) => r.route === '/assignment-requirements')).toBe(false);
  });
});

describe('SCR-S-10 FixturesScreen: games that need a date (SPK-FIX-002)', () => {
  it('SPK-FIX-002: the follow-up’s link opens the list of games without a date', async () => {
    const app = createTestApp({
      routes: {
        ...TEAM_ROUTES,
        'GET /divisions': ok([division()]),
        'GET /seasons/{id}/readiness': ok(seasonReadiness([])),
        'GET /seasons/{id}/fixtures': ok(
          page([fixture({ status: 'postponed', scheduledStart: null, scheduledEnd: null })]),
        ),
      },
    });
    render(app.at(`/leagues/seasons/${ID.season}/fixtures?show=needs-date`));
    expect(await screen.findByLabelText('Fixture state')).toHaveValue('needs-date');
    expect(await screen.findByRole('link', { name: 'Red v Blue' })).toBeInTheDocument();
    const reads = app.fake.requests.filter((r) => r.route === '/seasons/{id}/fixtures');
    expect(reads[0]?.query).toMatchObject({ needsDate: 'true' });
    expect(reads[0]?.query).not.toHaveProperty('status');
  });
});
