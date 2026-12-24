/**
 * SCR-S-10 A game that is played again (SPK-RESULT-001, SPK-RESULT-005): staff add the replay from
 * the game, and each of the two games opens the other and says which result the table counts.
 */
import type { FakeHandler } from '@sportspark/api-client/testing';
import { fakeResponse } from '@sportspark/api-client/testing';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { createTestApp, mePermissions } from '../../../testing/test-app';
import {
  ID,
  TEAM_ROUTES,
  created,
  division,
  fail,
  fixture,
  fixtureDetail,
  matchSheet,
  ok,
  page,
  readiness,
  seasonReadiness,
} from '../../../features/competition/__tests__/fixtures';

const REPLAY = '0192f1a0-0000-7000-8000-00000000f102';

const routes = (detail: FakeHandler, actions = ['competition.manage_fixtures']) => ({
  ...TEAM_ROUTES,
  'GET /me/permissions': mePermissions({ actions }),
  'GET /fixtures/{id}': detail,
  'GET /fixtures/{id}/readiness': ok(readiness()),
  'GET /fixtures/{id}/match-sheet': ok(matchSheet()),
  'GET /divisions/{id}': ok(division()),
});
const COUNTS = /The first game’s result counts until the replay has an official result/;

describe('SCR-S-10 FixtureScreen: replays (SPK-RESULT-005)', () => {
  it('SPK-RESULT-005: a played game gets its replay, linked to it, and the new game opens to be given a date', async () => {
    const user = userEvent.setup();
    const played = fixtureDetail({ status: 'played', round: 3 });
    const replay = fixtureDetail({
      id: REPLAY,
      status: 'unscheduled',
      scheduledStart: null,
      scheduledEnd: null,
      replayOfFixtureId: ID.fixture,
      replayOf: { id: ID.fixture, status: 'played', scheduledStart: played.scheduledStart },
    });
    const app = createTestApp({
      routes: {
        ...routes((request) => fakeResponse(200, request.params.id === REPLAY ? replay : played)),
        'POST /fixtures': created({
          fixture: fixture({ id: REPLAY, status: 'unscheduled', replayOfFixtureId: ID.fixture }),
          operationId: ID.operation,
          operationStatus: 'succeeded',
        }),
      },
    });
    render(app.at(`/leagues/fixtures/${ID.fixture}`));
    await user.click(await screen.findByRole('button', { name: 'Add the replay' }));
    await waitFor(() =>
      expect(app.fake.requests.find((r) => r.method === 'POST')?.body).toEqual({
        seasonId: ID.season,
        divisionId: ID.division,
        round: 3,
        homeEntryId: ID.entryRed,
        awayEntryId: ID.entryBlue,
        replayOfFixtureId: ID.fixture,
      }),
    );
    expect(await screen.findByText('This game has no date yet.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'the first game' })).toHaveAttribute(
      'href',
      `/leagues/fixtures/${ID.fixture}`,
    );
    expect(screen.getByText(COUNTS)).toBeInTheDocument();
    // An unplayed game has nothing to replay.
    expect(screen.queryByRole('button', { name: 'Add the replay' })).toBeNull();
  });

  it('SPK-RESULT-005: the first game opens its replay and offers no second one', async () => {
    const app = createTestApp({
      routes: routes(
        ok(
          fixtureDetail({
            status: 'played',
            replayedBy: { id: REPLAY, status: 'unscheduled', scheduledStart: null },
          }),
        ),
      ),
    });
    render(app.at(`/leagues/fixtures/${ID.fixture}`));
    expect(await screen.findByRole('link', { name: 'open the replay' })).toHaveAttribute(
      'href',
      `/leagues/fixtures/${REPLAY}`,
    );
    expect(screen.getByText(COUNTS)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add the replay' })).toBeNull();
  });

  it('SPK-UX-005: without the permission, or before the game was played, there is no replay to add', async () => {
    for (const app of [
      createTestApp({ routes: routes(ok(fixtureDetail({ status: 'played' })), []) }),
      createTestApp({ routes: routes(ok(fixtureDetail())) }),
    ]) {
      const { unmount } = render(app.at(`/leagues/fixtures/${ID.fixture}`));
      await screen.findByText('Availability (RSVP)');
      expect(screen.queryByRole('heading', { name: 'Replay' })).toBeNull();
      unmount();
    }
  });

  it('SPK-UX-008: a refused replay says why and stays on the game', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...routes(ok(fixtureDetail({ status: 'played' }))),
        'POST /fixtures': fail(409, 'RESOURCE_CONFLICT', 'reload', {
          message: 'This game already has a replay.',
        }),
      },
    });
    render(app.at(`/leagues/fixtures/${ID.fixture}`));
    await user.click(await screen.findByRole('button', { name: 'Add the replay' }));
    expect(await screen.findByText(/This game already has a replay\./)).toBeInTheDocument();
  });

  it('SPK-RESULT-005: the season’s list marks both games of the pair', async () => {
    const app = createTestApp({
      routes: {
        ...TEAM_ROUTES,
        'GET /divisions': ok([division()]),
        'GET /seasons/{id}/readiness': ok(seasonReadiness([])),
        'GET /seasons/{id}/fixtures': ok(
          page([
            fixture({ status: 'played', replayedByFixtureId: REPLAY }),
            fixture({ id: REPLAY, status: 'unscheduled', replayOfFixtureId: ID.fixture }),
          ]),
        ),
      },
    });
    render(app.at(`/leagues/seasons/${ID.season}/fixtures`));
    expect(await screen.findByText('· Played again')).toBeInTheDocument();
    expect(screen.getByText('· Replay')).toBeInTheDocument();
  });
});
