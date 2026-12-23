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

  it('SPK-SCHED-002: a clash says what is in the way, links the event and keeps the form', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...routes(onField),
        'PATCH /fixtures/{id}': fail(409, 'RESOURCE_CONFLICT', 'choose_another_time', {
          message: 'The requested time conflicts with the published schedule.',
          details: {
            issues: [
              { code: 'overlap', severity: 'error', message: 'Field 1 is taken by "Rental" then.' },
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
    expect(within(inTheWay).getByText('Field 1 is taken by "Rental" then.')).toBeInTheDocument();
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
