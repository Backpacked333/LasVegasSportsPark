/**
 * Handoff M 1i Game day (INTERACTIONS 1i rows 1 to 5; SPK-CAP-003, SPK-RESULT-001, SPK-RESULT-003,
 * SPK-SCHED-008, SPK-UX-009): the scoreboard band, who's playing with the household child's shared
 * answer, check in with the child's pass, team chat proposed, and the standings card that opens
 * the full table.
 */
import { apiErrorBody, fakeResponse, type FakeHandler } from '@sportspark/api-client/testing';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import { Linking, Share } from 'react-native';
import { standings } from '../../../features/teams/testing/fixtures';
import {
  AWAY_ENTRY,
  CHILD,
  FIXTURE,
  fixtureDetail,
  HOME_ENTRY,
  myTeamEntry,
  inboxPage,
  me,
  names,
  ok,
  readiness,
  result,
  teamWorkspace,
} from '../../../features/today/__tests__/fixtures';
import { createTestApp, mePermissions } from '../../../testing/test-app';
import { FixtureDetailScreen } from '../FixtureDetailScreen';
import {
  enoughToPlay,
  ordinal,
  recordLine,
  selfAnswerWords,
  shortTeamName,
  teamInitials,
} from '../GameDay';

jest.mock('../../../features/today/device-time-zone', () => ({
  deviceTimeZone: () => 'America/Los_Angeles',
}));

const mockPush = jest.fn();
jest.mock('expo-router', () => ({
  ...jest.requireActual('expo-router'),
  useRouter: () => ({
    push: mockPush,
    replace: jest.fn(),
    back: jest.fn(),
    canGoBack: () => true,
  }),
}));

beforeEach(() => mockPush.mockClear());

const SEASON = '0192f1a0-0000-7000-8000-00000000f301';
const PLAYED = '0192f1a0-0000-7000-8000-00000000f1a1';

/** Lions (the viewer's child's team) second of four, the playoff cut after second place. */
const TABLE = standings({
  seasonId: SEASON,
  rows: [
    {
      ...standings().rows[0]!,
      position: 1,
      teamEntryId: AWAY_ENTRY,
      teamName: 'Tigers',
      points: 18,
    },
    {
      ...standings().rows[0]!,
      position: 2,
      teamEntryId: HOME_ENTRY,
      teamName: 'Lions',
      won: 5,
      drawn: 1,
      lost: 1,
      goalDifference: 8,
      points: 16,
    },
    { ...standings().rows[0]!, position: 3, teamEntryId: PLAYED, teamName: 'Comets', points: 12 },
  ],
  playoffLine: {
    specificationId: PLAYED,
    kind: 'single_elimination',
    qualifyingTeams: 2,
    cutPosition: 2,
  },
});

function routes(overrides: Record<string, FakeHandler> = {}): Record<string, FakeHandler> {
  const workspace = { ...teamWorkspace('Lions U9'), roster: [{ personId: CHILD }] };
  return {
    'GET /fixtures/{id}': ok(
      fixtureDetail({
        round: 7,
        responses: [
          { personId: CHILD, state: 'available', revision: 1, respondedAt: '2026-10-23T12:00:00Z' },
        ],
      }),
    ),
    'GET /fixtures/{id}/readiness': ok(readiness()),
    'GET /fixtures/{id}/results': (req) =>
      fakeResponse(200, req.params.id === PLAYED ? [result({ fixtureId: PLAYED })] : []),
    'GET /team-entries/{id}': (req) =>
      req.params.id === HOME_ENTRY
        ? fakeResponse(200, workspace)
        : fakeResponse(404, apiErrorBody('NOT_FOUND')),
    'GET /me/team-entries': ok([myTeamEntry({ members: [CHILD] })]),
    'GET /me': ok(me([{ subjectPersonId: CHILD, permissions: ['view', 'register'] }])),
    'GET /person-names': names({ [CHILD]: 'Maya' }),
    'GET /me/inbox': inboxPage([]),
    'GET /seasons/{id}/standings': ok(TABLE),
    'GET /seasons/{id}/fixtures': ok({ items: [], nextCursor: null }),
    ...overrides,
  };
}

function renderGame(overrides: Record<string, FakeHandler> = {}) {
  const app = createTestApp({ routes: routes(overrides) });
  render(<FixtureDetailScreen fixtureId={FIXTURE} />, { wrapper: app.wrapper });
  return app;
}

describe('handoff M 1i Game day', () => {
  it('the band names the season, division and week, both teams with their place and record, and the kickoff', async () => {
    renderGame();
    const band = await screen.findByTestId('game-day');
    // The team's entry is read once `GET /v1/me/team-entries` names the side (tour issue 14).
    expect(
      await within(band).findByRole('header', { name: 'Fall 2026 · Division 2 · Week 7' }),
    ).toBeTruthy();
    expect(
      await within(band).findByLabelText('Lions, your team, 2nd place, 5 won, 1 drawn, 1 lost'),
    ).toBeOnTheScreen();
    expect(within(band).getByText('2nd · 5-1-1')).toBeOnTheScreen();
    // Kickoff on the venue's clock (10:00 AM in Los Angeles).
    expect(within(band).getByLabelText(/^Kickoff 10:00 AM/)).toBeOnTheScreen();
    expect(within(band).getByRole('button', { name: 'Map' })).toBeOnTheScreen();
  });

  it('SPK-CAP-003: a child’s answer from before the game moved is not shown as an answer; the guardian is asked again', async () => {
    renderGame({
      'GET /fixtures/{id}': ok(
        fixtureDetail({
          responses: [
            {
              personId: CHILD,
              state: 'no_response',
              revision: 1,
              respondedAt: '2026-10-23T12:00:00Z',
              outdated: true,
            },
          ],
        }),
      ),
    });
    expect(await screen.findByTestId('game-day-answer')).toBeOnTheScreen();
    expect(screen.queryByTestId('game-day-my-answer')).toBeNull();
    expect(
      screen.getByText('Maya answered before the time changed. Please answer again.'),
    ).toBeOnTheScreen();
  });

  it('handoff M 1b, INTERACTIONS 1b row 4: with a gate recorded for the field the card names it and Map opens its pin', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
    const game = fixtureDetail();
    const field = game.venue!.resources[0]!;
    renderGame({
      'GET /facilities/{id}/wayfinding': ok({
        facilityId: game.venue!.facilityId,
        gates: [
          {
            id: 'gate-b',
            facilityId: game.venue!.facilityId,
            name: 'Gate B',
            latitude: 36.1146,
            longitude: -115.1728,
            revision: 1,
          },
        ],
        spaces: [{ resourceId: field.id, name: field.name, gateId: 'gate-b', gateRevision: 1 }],
        walkTimes: [],
        availableActions: [],
      }),
    });
    const band = await screen.findByTestId('game-day');
    expect(await within(band).findByText('Pitch 3, Main Park · Gate B')).toBeOnTheScreen();
    const map = within(band).getByRole('button', { name: 'Map' });
    expect(map.props.accessibilityHint).toBe('Opens your maps app at Gate B, Main Park');
    fireEvent.press(map);
    expect(openURL).toHaveBeenCalledWith(
      'maps:0,0?ll=36.1146,-115.1728&q=Gate%20B%2C%20Main%20Park',
    );
    openURL.mockRestore();
  });

  it('with no gate recorded the card names the field and facility only and Map opens the facility', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
    renderGame();
    const band = await screen.findByTestId('game-day');
    expect(within(band).getByText('Pitch 3, Main Park')).toBeOnTheScreen();
    const map = within(band).getByRole('button', { name: 'Map' });
    expect(map.props.accessibilityHint).toBe('Opens your maps app at the facility');
    fireEvent.press(map);
    expect(openURL).toHaveBeenCalledWith(expect.stringMatching(/^maps:0,0\?q=/));
    openURL.mockRestore();
  });

  it("INTERACTIONS 1i row 2: who is playing, in a bar and in words, with the child's answer and Change", async () => {
    renderGame();
    const card = await screen.findByTestId('game-day-playing');
    expect(
      within(card).getByLabelText('5 going, 0 maybe, 1 not going, 4 no answer'),
    ).toBeOnTheScreen();
    // The API states no players-needed number while `enough_to_play` is off: nothing is shown.
    expect(within(card).queryByTestId('game-day-enough')).toBeNull();
    expect(await within(card).findByText('Maya is going')).toBeOnTheScreen();
    fireEvent.press(within(card).getByRole('button', { name: "Change Maya's answer" }));
    // The shared answer control (the same as Home's).
    expect(await within(card).findByTestId('game-day-answer')).toBeOnTheScreen();
  });

  it('SPK-CAP-006 (PA-15): "Enough to play" once the going answers reach the players the API says a game needs', async () => {
    renderGame({
      'GET /fixtures/{id}': ok(fixtureDetail({ round: 7, playersNeeded: 5 })),
    });
    const card = await screen.findByTestId('game-day-playing');
    const enough = within(card).getByTestId('game-day-enough');
    expect(enough).toHaveTextContent('✓ Enough to play');
    expect(within(card).getByLabelText('Enough to play: 5 going, 5 needed')).toBeOnTheScreen();
  });

  it('SPK-CAP-006 (PA-15): the plain shortfall while too few are going; nothing once the game has started', async () => {
    renderGame({
      'GET /fixtures/{id}': ok(fixtureDetail({ round: 7, playersNeeded: 7 })),
    });
    const card = await screen.findByTestId('game-day-playing');
    expect(within(card).getByTestId('game-day-enough')).toHaveTextContent('▲ 2 more needed');
    expect(
      within(card).getByLabelText('2 more players needed: 5 going, 7 needed'),
    ).toBeOnTheScreen();
    expect(enoughToPlay(4, 5, false)).toMatchObject({ short: 1, words: '▲ 1 more needed' });
    expect(enoughToPlay(4, 5, false)?.label).toBe('1 more player needed: 4 going, 5 needed');
    // An answer is not attendance (SPK-CAP-003): after kickoff the line leaves.
    expect(enoughToPlay(9, 5, true)).toBeNull();
    expect(enoughToPlay(9, null, false)).toBeNull();
  });

  it('PA-14 (DEC-064): "Maybe" is offered only while the organization has the tentative answer turned on', async () => {
    const unanswered = ok(fixtureDetail({ round: 7, responses: [] }));
    const off = renderGame({ 'GET /fixtures/{id}': unanswered });
    const control = await screen.findByTestId('game-day-answer');
    expect(within(control).getByRole('radio', { name: 'Going' })).toBeOnTheScreen();
    expect(within(control).getByRole('radio', { name: 'Not going' })).toBeOnTheScreen();
    expect(within(control).queryByRole('radio', { name: 'Maybe' })).toBeNull();
    expect(off.fake.requests.some((r) => r.path === '/me/permissions')).toBe(true);
    screen.unmount();

    renderGame({
      'GET /fixtures/{id}': unanswered,
      'GET /me/permissions': mePermissions({ enabled: ['tentative_rsvp'] }),
    });
    const on = await screen.findByTestId('game-day-answer');
    expect(await within(on).findByRole('radio', { name: 'Maybe' })).toBeOnTheScreen();
  });

  it('PA-14: an answer already recorded as Maybe still reads while the switch is off', async () => {
    renderGame({
      'GET /fixtures/{id}': ok(
        fixtureDetail({
          round: 7,
          responses: [
            {
              personId: CHILD,
              state: 'tentative',
              revision: 2,
              respondedAt: '2026-10-23T12:00:00Z',
            },
          ],
        }),
      ),
    });
    const card = await screen.findByTestId('game-day-playing');
    expect(await within(card).findByText('Maya is a maybe')).toBeOnTheScreen();
    fireEvent.press(within(card).getByRole('button', { name: "Change Maya's answer" }));
    const control = await within(card).findByTestId('game-day-answer');
    expect(within(control).getByRole('radio', { name: 'Maybe', checked: true })).toBeOnTheScreen();
  });

  it('INTERACTIONS 1i row 4: check in opens the pass on the child; team chat is not offered while messages with the coach are turned off; the coach is a message away', async () => {
    renderGame();
    fireEvent.press(await screen.findByRole('button', { name: "Check in with Maya's pass" }));
    expect(mockPush).toHaveBeenLastCalledWith({ pathname: '/pass', params: { person: CHILD } });
    // Off (as every switch starts, DEC-016): no control and no mock of one.
    expect(screen.queryByTestId('game-day-team-chat')).toBeNull();
    expect(screen.queryByText('Proposed')).toBeNull();
    fireEvent.press(screen.getByRole('link', { name: 'Message the coach' }));
    expect(mockPush).toHaveBeenLastCalledWith({
      pathname: '/messages/coach',
      params: { fixtureId: FIXTURE },
    });
  });

  it('SPK-COMMS-010 (proposed): with messages with the coach turned on, Team chat opens the thread of the side the family plays on', async () => {
    renderGame({ 'GET /me/permissions': mePermissions({ enabled: ['coach_messaging'] }) });
    const chat = await screen.findByTestId('game-day-team-chat');
    fireEvent.press(within(chat).getByRole('button', { name: 'Team chat' }));
    expect(mockPush).toHaveBeenLastCalledWith({
      pathname: '/messages/team',
      params: { teamEntryId: HOME_ENTRY },
    });
  });

  it('INTERACTIONS 1i row 5: standings with the playoff cut as a dashed line; the card opens the full table', async () => {
    renderGame();
    const card = await screen.findByTestId('game-day-standings');
    expect(within(card).getByText('Tigers')).toBeOnTheScreen();
    expect(within(card).getByText('Dashed line: playoff cut')).toBeOnTheScreen();
    expect(
      within(card).getByLabelText(
        'Playoff line: the top 2 teams qualify if the table ends as it stands',
      ),
    ).toBeOnTheScreen();
    fireEvent.press(card);
    expect(mockPush).toHaveBeenLastCalledWith(`/team/${HOME_ENTRY}/standings`);
  });

  it('a game with a result shows the score in the band', async () => {
    renderGame({
      'GET /fixtures/{id}/results': ok([
        result({ fixtureId: FIXTURE, homeScore: 3, awayScore: 1 }),
      ]),
    });
    expect(await screen.findByLabelText('Score 3 – 1')).toBeOnTheScreen();
    expect(screen.getByText('Final')).toBeOnTheScreen();
  });

  it('Share sends the game, its time and its place to the system share sheet', async () => {
    const share = jest.spyOn(Share, 'share').mockResolvedValue({ action: 'sharedAction' });
    renderGame();
    fireEvent.press(await screen.findByRole('button', { name: 'Share the game' }));
    await waitFor(() => expect(share).toHaveBeenCalled());
    expect(share.mock.calls[0]?.[0]).toEqual({
      message: expect.stringMatching(/^Lions vs Tigers · .*10:00/),
    });
    share.mockRestore();
  });
});

describe('Game day words', () => {
  it('names a place, a record and a team without its age group', () => {
    expect([1, 2, 3, 4, 11, 12, 13, 21, 22].map(ordinal)).toEqual([
      '1st',
      '2nd',
      '3rd',
      '4th',
      '11th',
      '12th',
      '13th',
      '21st',
      '22nd',
    ]);
    expect(recordLine(TABLE.rows[1])).toBe('2nd · 5-1-1');
    expect(shortTeamName('Desert Foxes U9')).toBe('Desert Foxes');
    expect(shortTeamName('U9')).toBe('U9');
    expect(teamInitials('Desert Foxes U9')).toBe('DF');
    expect(teamInitials('Lions U9')).toBe('LI');
  });
});

describe('family walkthrough issue 38: a viewer who plays is told where to answer', () => {
  it('SPK-CAP-003: with no child of theirs playing, the band says the viewer\'s answer and that "Your availability" below changes it', async () => {
    renderGame({
      'GET /me': ok(me([])),
      'GET /me/team-entries': ok([myTeamEntry({ members: [] })]),
      'GET /fixtures/{id}': ok(fixtureDetail({ round: 7, responses: [], myResponse: 'tentative' })),
    });
    const band = await screen.findByTestId('game-day');
    expect(await within(band).findByTestId('game-day-self-answer')).toHaveTextContent(
      'You\'re a maybe. Change it under "Your availability" below.',
    );
    expect(await screen.findByTestId('rsvp')).toBeOnTheScreen();
  });

  it('the words with and without an answer', () => {
    expect(selfAnswerWords('available')).toBe(
      'You\'re going. Change it under "Your availability" below.',
    );
    expect(selfAnswerWords(null)).toBe('Answer for yourself under "Your availability" below.');
  });
});
