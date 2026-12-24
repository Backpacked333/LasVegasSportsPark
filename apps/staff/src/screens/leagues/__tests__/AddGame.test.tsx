/**
 * SCR-S-10 Adding one game by hand (SPK-FIX-001, SPK-FIX-002, SPK-SCHED-002): what is sent, a taken
 * field that keeps the saved game, and who is offered the form.
 */
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import {
  ID,
  TEAM_ROUTES,
  created,
  division,
  fail,
  fixture,
  ok,
  page,
  season,
  seasonReadiness,
  specification,
  teamEntry,
} from '../../../features/competition/__tests__/fixtures';
import { FACILITY_A, createTestApp, mePermissions } from '../../../testing/test-app';

const NEW_GAME = '0192f1a0-0000-7000-8000-00000000c6aa';
const undated = fixture({
  id: NEW_GAME,
  status: 'unscheduled',
  scheduledStart: null,
  scheduledEnd: null,
});
const saved = (body: unknown) => ({
  fixture: body,
  operationId: ID.operation,
  operationStatus: 'succeeded',
});
const routes = {
  ...TEAM_ROUTES,
  'GET /me/permissions': mePermissions({ actions: ['competition.manage_fixtures'] }),
  'GET /seasons/{id}': ok(season()),
  'GET /seasons/{id}/fixtures': ok(page([fixture()])),
  'GET /seasons/{id}/readiness': ok(seasonReadiness([])),
  'GET /divisions': ok([division({ facilityId: FACILITY_A })]),
  'GET /divisions/{id}': ok(division({ facilityId: FACILITY_A })),
  'GET /divisions/{id}/fixture-specifications': ok(
    page([specification({ matchDurationMinutes: 75, requiredResourceIds: [ID.resource] })]),
  ),
  'GET /resources': ok([
    {
      id: ID.resource,
      facilityId: FACILITY_A,
      kind: 'pitch',
      name: 'Field 1',
      parentResourceId: null,
      status: 'active',
      conflictUnitIds: [ID.resource],
    },
  ]),
  'GET /resource-availability': ok({
    facilityId: FACILITY_A,
    window: { start: '2026-11-14T08:00:00.000Z', end: '2026-11-15T08:00:00.000Z' },
    durationMinutes: 75,
    stepMinutes: 30,
    resources: [],
  }),
  'GET /team-entries': ok([
    teamEntry({ status: 'approved', divisionId: ID.division }),
    teamEntry({
      id: ID.entryBlue,
      teamId: ID.teamBlue,
      status: 'approved',
      divisionId: ID.division,
    }),
    teamEntry({
      id: '0192f1a0-0000-7000-8000-00000000c5bb',
      status: 'approved',
      divisionId: ID.division2,
      teamName: 'Elsewhere',
    }),
  ]),
};
const open = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(await screen.findByRole('button', { name: 'Add a game' }));
  return screen.findByRole('form', { name: 'Add a game' });
};
const sent = (app: ReturnType<typeof createTestApp>, method: string) =>
  app.fake.requests.filter((r) => r.method === method);

describe('SCR-S-10 Add a game (SPK-FIX-001)', () => {
  it('SPK-FIX-001: adds a game between two accepted teams of the division, without a date', async () => {
    const user = userEvent.setup();
    const app = createTestApp({ routes: { ...routes, 'POST /fixtures': created(saved(undated)) } });
    render(app.at(`/leagues/seasons/${ID.season}/fixtures`));
    const form = await open(user);
    // The season's only division is chosen, and only its teams are offered.
    expect(within(form).getByLabelText(/^Division/)).toHaveValue(ID.division);
    const home = within(form).getByLabelText(/^Home team/);
    await within(home).findByRole('option', { name: 'Red' });
    expect(within(home).queryByRole('option', { name: 'Elsewhere' })).toBeNull();
    await user.click(within(form).getByRole('button', { name: 'Add the game' }));
    expect(within(form).getByText('Choose the home team.')).toBeInTheDocument();
    expect(within(form).getByText('Choose the away team.')).toBeInTheDocument();
    expect(sent(app, 'POST')).toHaveLength(0);

    await user.selectOptions(home, ID.entryRed);
    const away = within(form).getByLabelText(/^Away team/);
    // A team cannot play itself.
    expect(within(away).queryByRole('option', { name: 'Red' })).toBeNull();
    await user.selectOptions(away, ID.entryBlue);
    await user.type(within(form).getByLabelText(/^Round/), '3');
    await user.click(within(form).getByRole('button', { name: 'Add the game' }));
    expect(await screen.findByTestId('command-success')).toHaveTextContent(
      'Game added without a date',
    );
    expect(sent(app, 'POST')[0]?.body).toEqual({
      seasonId: ID.season,
      divisionId: ID.division,
      homeEntryId: ID.entryRed,
      awayEntryId: ID.entryBlue,
      round: 3,
    });
    expect(sent(app, 'PATCH')).toHaveLength(0);
    expect(screen.getByRole('link', { name: 'Open Red v Blue' })).toHaveAttribute(
      'href',
      `/leagues/fixtures/${NEW_GAME}`,
    );
  });

  it('SPK-SCHED-002: a clash keeps the saved game; another time is set on it and no second game is made', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...routes,
        'POST /fixtures': created(saved(undated)),
        'PATCH /fixtures/{id}': fail(409, 'RESOURCE_CONFLICT', 'choose_another_time', {
          message: 'The proposed schedule conflicts with existing commitments.',
          // As the API answers a command on one game (scheduling event-writer `conflictError`).
          details: {
            conflicts: [
              {
                key: 'new',
                code: 'party_overlap',
                message: 'The team is already committed to an overlapping event.',
                party: { partyType: 'team', partyId: ID.entryBlue },
                conflictingEventIds: [],
              },
            ],
            conflictingEventIds: [],
          },
        }),
      },
    });
    render(app.at(`/leagues/seasons/${ID.season}/fixtures`));
    const form = await open(user);
    await user.selectOptions(await within(form).findByLabelText(/^Home team/), ID.entryRed);
    await user.selectOptions(within(form).getByLabelText(/^Away team/), ID.entryBlue);
    await user.click(within(form).getByLabelText(/^Set the date and field now/));
    expect(await within(form).findByLabelText(/^Length of the game/)).toHaveValue('75');
    await user.type(within(form).getByLabelText('Date'), '2026-11-14');
    await user.type(within(form).getByLabelText('Time'), '10:00');
    await user.click(within(form).getByRole('button', { name: 'Add the game' }));
    expect(
      await within(form).findByText('Blue: The team is already committed to an overlapping event.'),
    ).toBeInTheDocument();
    expect(within(form).getByText(/Red v Blue is saved without a date/)).toBeInTheDocument();

    app.fake.set(
      'PATCH /fixtures/{id}',
      ok(
        saved(
          fixture({
            id: NEW_GAME,
            scheduledStart: '2026-11-14T20:00:00.000Z',
            scheduledEnd: '2026-11-14T21:15:00.000Z',
          }),
        ),
      ),
    );
    await user.clear(within(form).getByLabelText('Time'));
    await user.type(within(form).getByLabelText('Time'), '12:00');
    await user.click(within(form).getByRole('button', { name: 'Save the date' }));
    expect(await screen.findByTestId('command-success')).toHaveTextContent(/Game added for/);
    expect(sent(app, 'POST')).toHaveLength(1);
    const patches = sent(app, 'PATCH');
    expect(patches).toHaveLength(2);
    expect(patches[1]?.params).toEqual({ id: NEW_GAME });
    expect(patches[1]?.body).toEqual({
      action: 'schedule',
      expectedRevision: 1,
      schedule: {
        facilityId: FACILITY_A,
        resourceIds: [ID.resource],
        scheduledStart: '2026-11-14T20:00:00.000Z',
        scheduledEnd: '2026-11-14T21:15:00.000Z',
        publish: true,
      },
    });
  });

  it('is not offered without the permission, nor for a season that is over', async () => {
    const denied = createTestApp({
      routes: { ...routes, 'GET /me/permissions': mePermissions({ actions: [] }) },
    });
    const view = render(denied.at(`/leagues/seasons/${ID.season}/fixtures`));
    await screen.findByRole('heading', { level: 2 });
    await screen.findAllByText(/Red/);
    expect(screen.queryByRole('button', { name: 'Add a game' })).toBeNull();
    view.unmount();
    const over = createTestApp({
      routes: { ...routes, 'GET /seasons/{id}': ok(season({ status: 'archived' })) },
    });
    render(over.at(`/leagues/seasons/${ID.season}/fixtures`));
    await screen.findAllByText(/Red/);
    expect(screen.queryByRole('button', { name: 'Add a game' })).toBeNull();
  });
});
