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
  bracketNode,
  created,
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
} from '../../../features/competition/__tests__/fixtures';

const REPLAY = '0192f1a0-0000-7000-8000-00000000f102';

const routes = (detail: FakeHandler, actions = ['competition.manage_fixtures']) => ({
  ...TEAM_ROUTES,
  'GET /me/permissions': mePermissions({ actions }),
  'GET /fixtures/{id}': detail,
  'GET /fixtures/{id}/readiness': ok(readiness()),
  'GET /fixtures/{id}/match-sheet': ok(matchSheet()),
  'GET /divisions/{id}': ok(division()),
  'GET /seasons/{id}': ok(season({ status: 'active' })),
  'GET /seasons/{id}/bracket-nodes': ok([]),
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
    expect(await screen.findByText(COUNTS)).toBeInTheDocument();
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
    expect(await screen.findByText(COUNTS)).toBeInTheDocument();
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

  it('SPK-UX-005: a season that is over takes no more games, so its games offer no replay', async () => {
    for (const status of ['completed', 'archived']) {
      const app = createTestApp({
        routes: {
          ...routes(ok(fixtureDetail({ status: 'played' }))),
          'GET /seasons/{id}': ok(season({ status })),
        },
      });
      const { unmount } = render(app.at(`/leagues/fixtures/${ID.fixture}`));
      await waitFor(() =>
        expect(app.fake.requests.some((r) => r.route === '/seasons/{id}/bracket-nodes')).toBe(true),
      );
      await screen.findByText('Availability (RSVP)');
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(screen.queryByRole('button', { name: 'Add the replay' })).toBeNull();
      unmount();
    }
  });

  it('SPK-COMP-001: a playoff game says that its replay decides who goes through', async () => {
    const app = createTestApp({
      routes: {
        ...routes(ok(fixtureDetail({ status: 'played' }))),
        'GET /seasons/{id}/bracket-nodes': ok([bracketNode({ winnerEntryId: ID.entryRed })]),
      },
    });
    render(app.at(`/leagues/fixtures/${ID.fixture}`));
    expect(
      await screen.findByText(
        /As soon as you add it, nobody goes through from this game until the replay has an official result/,
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add the replay' })).toBeInTheDocument();
    expect(screen.queryByText(/which counts until the replay/)).toBeNull();
  });

  it('SPK-COMP-001: a playoff game the next round already builds on offers no replay and says what to do', async () => {
    const app = createTestApp({
      routes: {
        ...routes(ok(fixtureDetail({ status: 'played' }))),
        'GET /seasons/{id}/bracket-nodes': ok([
          bracketNode({ winnerEntryId: ID.entryRed }),
          bracketNode({
            id: ID.node2,
            name: 'Final',
            round: 2,
            sourceRule: { home: { kind: 'winner_of', nodeId: ID.node1 }, away: { kind: 'bye' } },
            fixtureId: null,
            winnerEntryId: null,
            published: true,
          }),
        ]),
      },
    });
    render(app.at(`/leagues/fixtures/${ID.fixture}`));
    expect(
      await screen.findByText(/The next playoff round already builds on this result/),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Correct the result' })).toHaveAttribute(
      'href',
      `/leagues/fixtures/${ID.fixture}/results`,
    );
    expect(screen.queryByRole('button', { name: 'Add the replay' })).toBeNull();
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
