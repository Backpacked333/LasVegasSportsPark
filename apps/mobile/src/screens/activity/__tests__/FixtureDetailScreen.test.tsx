/**
 * SCR-C-20 fixture detail, the game page: Game day on top (handoff M 1i, see GameDay.test.tsx),
 * then the details with key facts as tags and the SCR-C-04 RSVP (SPK-UX-004, SPK-CAP-002, SPK-CAP-003, SPK-READY-002, SPK-RESULT-001,
 * SPK-COMMS-005, SPK-SCHED-008, SPK-UX-008, SPK-UX-009, §4.9, §4.10, §4.15; PA-11, ADR-008).
 */
import { apiErrorBody, fakeResponse, type FakeHandler } from '@sportspark/api-client/testing';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import {
  AWAY_ENTRY,
  CHILD,
  DENVER,
  eventDetails,
  me,
  names,
  SELF,
  SELF_CAPTAIN,
  fail,
  FIXTURE,
  fixtureDetail,
  HOME_ENTRY,
  myTeamEntry,
  inboxPage,
  ok,
  readiness,
  result,
  scheduleChange,
  teamWorkspace,
} from '../../../features/today/__tests__/fixtures';
import { createTestApp, dropAnswers, waitForAbsent } from '../../../testing/test-app';
import { FixtureDetailScreen } from '../FixtureDetailScreen';
import { openSupportDetails } from '../../../testing/ui-surfaces';

jest.mock('../../../features/today/device-time-zone', () => ({
  deviceTimeZone: () => 'America/Los_Angeles',
}));

const mockPush = jest.fn();
jest.mock('expo-router', () => ({
  ...jest.requireActual('expo-router'),
  useRouter: () => ({ push: mockPush, replace: jest.fn(), back: jest.fn() }),
}));

beforeEach(() => mockPush.mockClear());

/** A notice moving the fixture to Pitch 2 on Sunday 10:00 (the fixture's own time). */
const MOVED = scheduleChange({
  title: 'Schedule changed: Lions vs Tigers',
  detailsBefore: eventDetails({
    title: 'Lions vs Tigers',
    scheduledStart: '2026-10-25T16:00:00.000Z',
    scheduledEnd: '2026-10-25T17:30:00.000Z',
    resources: [{ id: '0192f1a0-0000-7000-8000-00000000b702', name: 'Pitch 1' }],
  }),
  detailsAfter: eventDetails({
    title: 'Lions vs Tigers',
    scheduledStart: '2026-10-25T17:00:00.000Z',
    scheduledEnd: '2026-10-25T18:30:00.000Z',
  }),
});

function routes(overrides: Record<string, FakeHandler> = {}): Record<string, FakeHandler> {
  return {
    'GET /fixtures/{id}': ok(fixtureDetail()),
    'GET /fixtures/{id}/readiness': ok(readiness()),
    'GET /fixtures/{id}/results': ok([]),
    // The person may read the home entry (their team) but not the opponent's.
    // The viewer captains the home entry (readiness detail is for captains, SCR-C-20).
    'GET /team-entries/{id}': (req) =>
      req.params.id === HOME_ENTRY
        ? fakeResponse(200, teamWorkspace('Lions', SELF_CAPTAIN))
        : fakeResponse(404, apiErrorBody('NOT_FOUND')),
    'GET /me/team-entries': ok([myTeamEntry()]),
    'GET /me': ok(me()),
    'GET /me/inbox': inboxPage([MOVED]),
    ...overrides,
  };
}

function renderFixture(
  overrides: Record<string, FakeHandler> = {},
  options: { dropAnswer?: boolean } = {},
) {
  const app = createTestApp({ routes: routes(overrides) });
  // Lose the answer of the first RSVP sent, after the fake API recorded it.
  if (options.dropAnswer) dropAnswers(app, 'POST', /\/availability$/);
  render(<FixtureDetailScreen fixtureId={FIXTURE} />, { wrapper: app.wrapper });
  return app;
}

describe('SCR-C-20 FixtureDetailScreen', () => {
  it('SPK-UX-004: shows the team, opponent, field and time in the facility zone, status and the change', async () => {
    renderFixture();
    const card = await screen.findByTestId('fixture-card');
    expect(within(card).getByRole('header', { name: 'Lions vs Tigers' })).toBeOnTheScreen();
    expect(
      await within(card).findByLabelText(
        'For: Lions. Against: Tigers. When: Sun, Oct 25, 10:00 AM to 11:30 AM PDT. Where: Main Park, Pitch 2',
      ),
    ).toBeOnTheScreen();
    expect(within(card).getByLabelText('Scheduled')).toBeOnTheScreen();
    expect(within(card).getByTestId('fixture-card-change')).toHaveProp(
      'accessibilityLabel',
      'Changed. Was: Sun, Oct 25, 9:00 AM to 10:30 AM PDT at Pitch 1. Now: Sun, Oct 25, 10:00 AM to 11:30 AM PDT at Pitch 2',
    );
    expect(screen.getByText(/Adult 7v7 \(version 2\), Fall 2026, Division 2\./)).toBeOnTheScreen();
    expect(screen.getByText(/Lions: Going 5, Maybe 0, Not going 1, No answer 4/)).toBeOnTheScreen();
    expect(
      screen.getByLabelText(
        'Arrival guidance for this activity. Check in at the front desk when you arrive.',
      ),
    ).toBeOnTheScreen();
    await openSupportDetails(screen);
    expect(screen.getByText('Decision: POL-046')).toBeOnTheScreen();
  });

  it('handoff M 1i: the game page opens with Game day; the details below keep the key facts as tags and the status', async () => {
    renderFixture();
    // Game day's band is the page's picture: the details card draws none of its own.
    expect(await screen.findByTestId('game-day')).toBeOnTheScreen();
    const card = await screen.findByTestId('fixture-card');
    expect(
      within(card).queryByTestId('fixture-card-art', { includeHiddenElements: true }),
    ).toBeNull();
    // The facts are drawn as tags and read once, as one element.
    const facts = await within(card).findByLabelText(
      'For: Lions. Against: Tigers. When: Sun, Oct 25, 10:00 AM to 11:30 AM PDT. Where: Main Park, Pitch 2',
    );
    expect(within(facts).getByText(/^Sun, Oct 25, 10:00\sAM to 11:30\sAM PDT$/)).toBeTruthy();
    for (const tag of ['Main Park, Pitch 2', 'For Lions', 'vs Tigers']) {
      expect(within(facts).getByText(tag)).toBeTruthy();
    }
    expect(screen.getByTestId('fixture-card-status')).toHaveProp('accessibilityLabel', 'Scheduled');
  });

  it('SPK-READY-002 / SPK-CAP-002: readiness as an assessment with responsible role and action, counts only', async () => {
    renderFixture();
    expect(await screen.findByTestId('readiness-status')).toHaveProp(
      'accessibilityLabel',
      'Match readiness: needs attention',
    );
    expect(screen.getByTestId('readiness-issue-0')).toHaveProp(
      'accessibilityLabel',
      'Warning. Lions have 6 eligible players; the rule set needs 7. Responsible: Captain. Action: Invite or confirm another eligible player.',
    );
    expect(
      screen.getByText(/Lions: 6 of 10 rostered players eligible, 1 not yet known; at least 7/),
    ).toBeOnTheScreen();
  });

  it("tour issue 14 (§4.10): Game day reads only the viewer's own team entry, never the opponent's", async () => {
    const app = renderFixture();
    expect(
      await screen.findByText(/Adult 7v7 \(version 2\), Fall 2026, Division 2\./),
    ).toBeOnTheScreen();
    const entryReads = app.fake.requests.filter((r) => r.route === '/team-entries/{id}');
    expect(entryReads.map((r) => r.path)).toEqual([`/team-entries/${HOME_ENTRY}`]);
  });

  it("SPK-CAP-002: a player who is not captain sees no readiness detail, and only their own side's availability", async () => {
    renderFixture({
      'GET /team-entries/{id}': (req) =>
        req.params.id === HOME_ENTRY
          ? fakeResponse(200, teamWorkspace('Lions'))
          : fakeResponse(404, apiErrorBody('NOT_FOUND')),
    });
    expect(await screen.findByTestId('fixture-availability')).toBeOnTheScreen();
    expect(screen.queryByTestId('fixture-readiness')).toBeNull();
    expect(screen.queryByText(/eligible players/)).toBeNull();
    // The opponent's answers (3 available) are not shown.
    expect(screen.queryByText(/3 available/)).toBeNull();
  });

  it("SPK-CAP-002: a captain sees only their side and issues about it, never the opponent's roster issues", async () => {
    renderFixture({
      'GET /fixtures/{id}/readiness': ok(
        readiness({
          issues: [
            ...readiness().issues,
            {
              code: 'ROSTER_BELOW_MINIMUM',
              severity: 'warning',
              message: 'Tigers have 5 eligible players; the rule set needs 7.',
              source: { type: 'team_entry', id: AWAY_ENTRY },
              responsibleRole: 'captain',
              requiredAction: 'Invite or confirm another eligible player.',
              lastEvaluatedAt: '2026-10-24T11:30:00.000Z',
              deadline: null,
            },
            {
              code: 'PLAYER_SUSPENDED',
              severity: 'blocking',
              message: "A player on Tigers' roster is suspended for this fixture.",
              source: { type: 'suspension', id: '0192f1a0-0000-7000-8000-00000000fa01' },
              responsibleRole: 'league_manager',
              requiredAction: 'Remove the player from the lineup.',
              lastEvaluatedAt: '2026-10-24T11:30:00.000Z',
              deadline: null,
            },
          ],
          sides: [
            ...readiness().sides,
            {
              teamEntryId: AWAY_ENTRY,
              teamName: 'Tigers',
              entryStatus: 'approved',
              rosterSize: 9,
              eligiblePlayers: 5,
              unknownPlayers: 0,
              minimumPlayers: 7,
            },
          ],
        }),
      ),
    });
    expect(await screen.findByTestId('readiness-issue-0')).toBeOnTheScreen();
    expect(screen.queryByTestId('readiness-issue-1')).toBeNull();
    expect(screen.queryByText(/Tigers have 5/)).toBeNull();
    expect(screen.queryByText(/suspended/)).toBeNull();
    expect(screen.queryByText(/Tigers: 5 of 9/)).toBeNull();
  });

  it('§4.10: after a 200, a refetch answering NOT_FOUND removes the fixture and its RSVP from the screen', async () => {
    let gone = false;
    const app = renderFixture({
      'GET /fixtures/{id}': () =>
        gone
          ? fakeResponse(404, apiErrorBody('NOT_FOUND', { nextAction: 'verify_reference' }))
          : fakeResponse(200, fixtureDetail()),
    });
    expect(await screen.findByRole('radio', { name: 'Going' })).toBeOnTheScreen();
    gone = true;
    await act(async () => {
      await app.queryClient.invalidateQueries({ queryKey: ['api', '/fixtures/{id}'] });
    });
    expect(
      await screen.findByText(
        'This game is not available. Check the link, or contact the front desk if you expected to see it.',
      ),
    ).toBeOnTheScreen();
    expect(screen.queryByRole('radio', { name: 'Going' })).toBeNull();
    expect(screen.queryByTestId('fixture-card')).toBeNull();
  });

  it('SPK-UX-009: the RSVP choices are a named radio group', async () => {
    renderFixture();
    // The group is a container (not one accessibility element), so the radios stay focusable.
    const group = await screen.findByLabelText('Your availability for this game');
    expect(group).toHaveProp('accessibilityRole', 'radiogroup');
    expect(within(group).getByRole('radio', { name: 'Going' })).toBeOnTheScreen();
  });

  it('SPK-RESULT-001: an official result, and a provisional one that does not count yet', async () => {
    renderFixture({ 'GET /fixtures/{id}/results': ok([result()]) });
    const official = await screen.findByLabelText('Lions 2, Tigers 1. Official');
    expect(official).toBeOnTheScreen();
    // SCR-C-29: the captain acting for the side opens dispute submission for that entry.
    fireEvent.press(await screen.findByRole('button', { name: 'Dispute this result' }));
    expect(mockPush).toHaveBeenLastCalledWith(`/team/${HOME_ENTRY}/disputes/${FIXTURE}`);

    screen.unmount();
    renderFixture({ 'GET /fixtures/{id}/results': ok([result({ status: 'submitted' })]) });
    expect(await screen.findByLabelText('Lions 2, Tigers 1. Provisional')).toBeOnTheScreen();
    expect(screen.getByText(/do not count in the standings until official/)).toBeOnTheScreen();
    // Only an official result is disputed.
    expect(screen.queryByRole('button', { name: 'Dispute this result' })).toBeNull();
  });

  it('SPK-RESULT-005: a game that is played again says which result counts, and is not disputed any more', async () => {
    const replay = (status: string, scheduledStart: string | null) => ({
      'GET /fixtures/{id}/results': ok([result()]),
      'GET /fixtures/{id}': ok(
        fixtureDetail({
          replayedBy: { id: '0192f1a0-0000-7000-8000-0000000000fa', status, scheduledStart },
        }),
      ),
    });
    renderFixture(replay('unscheduled', null));
    expect(
      await screen.findByText(
        'This game is played again, the date is not set yet. This result counts until then.',
      ),
    ).toBeOnTheScreen();
    expect(screen.queryByRole('button', { name: 'Dispute this result' })).toBeNull();
    screen.unmount();
    renderFixture(replay('played', '2026-11-10T03:00:00.000Z'));
    expect(
      await screen.findByText(/^This game was played again on .+\. Only the later game counts\.$/),
    ).toBeOnTheScreen();
  });

  it('SPK-CAP-003: records an RSVP with an idempotency key; a different answer is a new intent', async () => {
    let state: string | null = null;
    let revision = 0;
    const app = renderFixture({
      'GET /fixtures/{id}': () =>
        fakeResponse(
          200,
          fixtureDetail({
            myResponse: state,
            responses: state
              ? [{ personId: SELF, state, revision, respondedAt: '2026-10-24T12:00:00.000Z' }]
              : [],
          }),
        ),
      'POST /fixtures/{id}/availability': (req) => {
        state = (req.body as { state: string }).state;
        revision += 1;
        return fakeResponse(200, {
          id: '0192f1a0-0000-7000-8000-00000000fa01',
          fixtureId: FIXTURE,
          teamEntryId: HOME_ENTRY,
          personId: SELF,
          state,
          respondedAt: '2026-10-24T12:00:00.000Z',
          note: null,
          revision,
        });
      },
    });
    expect(await screen.findByLabelText('No answer')).toBeOnTheScreen();
    // Tentative is not offered while DEC-064 is pending.
    expect(screen.getAllByRole('radio').map((r) => r.props.accessibilityLabel)).toEqual([
      'Going',
      'Not going',
    ]);
    expect(
      screen.getByText('"Maybe" isn\'t offered yet. Answer Going or Not going for now.'),
    ).toBeOnTheScreen();

    fireEvent.press(screen.getByRole('radio', { name: 'Going' }));
    expect(await screen.findByTestId('rsvp-recorded')).toHaveTextContent('Answer recorded: Going.');
    expect(screen.getByRole('radio', { name: 'Going' })).toHaveProp(
      'accessibilityState',
      expect.objectContaining({ checked: true }),
    );
    fireEvent.press(screen.getByRole('radio', { name: 'Not going' }));
    expect(await screen.findByText('Answer recorded: Not going.')).toBeOnTheScreen();

    const posts = app.fake.requests.filter((r) => r.route === '/fixtures/{id}/availability');
    // CMP-04 (§4.9): the first answer names no revision; changing it sends the one it returned.
    expect(posts.map((p) => p.body)).toEqual([
      { state: 'available' },
      { state: 'unavailable', expectedRevision: 1 },
    ]);
    expect(posts[0]?.headers['idempotency-key']).not.toBe(posts[1]?.headers['idempotency-key']);
    expect(screen.getByText(/not a check-in and does not affect eligibility/)).toBeOnTheScreen();
  });

  it('a 503 INTEGRATION_UNAVAILABLE RSVP is "No answer yet"; "Check again" reuses its key (§4.9)', async () => {
    let calls = 0;
    const app = renderFixture({
      'POST /fixtures/{id}/availability': () => {
        calls += 1;
        return calls === 1
          ? fakeResponse(
              503,
              apiErrorBody('INTEGRATION_UNAVAILABLE', { nextAction: 'retry_later' }),
            )
          : fakeResponse(200, { state: 'available' });
      },
    });
    fireEvent.press(await screen.findByRole('radio', { name: 'Going' }));
    expect(
      await screen.findByLabelText('No answer yet: this may already have been recorded'),
    ).toBeOnTheScreen();
    expect(screen.queryByLabelText('Something went wrong')).toBeNull();
    fireEvent.press(await screen.findByRole('button', { name: 'Check again' }));
    expect(await screen.findByText('Answer recorded: Going.')).toBeOnTheScreen();
    const keys = app.fake.requests
      .filter((r) => r.route === '/fixtures/{id}/availability')
      .map((r) => r.headers['idempotency-key']);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
  });

  it('SPK-UX-008 / §4.9: an RSVP whose answer was lost reads "No answer yet", never "Something went wrong"; "Check again" resends the same answer and revision under the same key', async () => {
    const app = renderFixture(
      {
        'GET /fixtures/{id}': ok(
          fixtureDetail({
            responses: [
              {
                personId: SELF,
                state: 'available',
                revision: 4,
                respondedAt: '2026-10-23T12:00:00.000Z',
              },
            ],
          }),
        ),
        'POST /fixtures/{id}/availability': ok({ state: 'unavailable', revision: 5 }),
      },
      { dropAnswer: true },
    );
    fireEvent.press(await screen.findByRole('radio', { name: 'Not going' }));
    expect(
      await screen.findByLabelText('No answer yet: this may already have been recorded'),
    ).toBeOnTheScreen();
    expect(screen.queryByLabelText('Something went wrong')).toBeNull();
    fireEvent.press(screen.getByRole('button', { name: 'Check again' }));
    expect(await screen.findByText('Answer recorded: Not going.')).toBeOnTheScreen();
    const answers = app.fake.requests.filter((r) => r.route === '/fixtures/{id}/availability');
    expect(answers.map((r) => r.headers['idempotency-key'])).toEqual([
      answers[0]?.headers['idempotency-key'],
      answers[0]?.headers['idempotency-key'],
    ]);
    expect(answers.map((r) => r.body)).toEqual([
      { state: 'unavailable', expectedRevision: 4 },
      { state: 'unavailable', expectedRevision: 4 },
    ]);
  });

  it('shows the API answers for an RSVP: not on the roster, no authority, closed fixture', async () => {
    renderFixture({
      'POST /fixtures/{id}/availability': fail(
        400,
        'VALIDATION_FAILED',
        'The person is not on a roster of this fixture.',
      ),
    });
    fireEvent.press(await screen.findByRole('radio', { name: 'Going' }));
    expect(
      await screen.findByText('The person is not on a roster of this fixture.'),
    ).toBeOnTheScreen();
    await openSupportDetails(screen);
    expect(screen.getByText(/Error code: VALIDATION_FAILED/)).toBeOnTheScreen();

    screen.unmount();
    renderFixture({
      'POST /fixtures/{id}/availability': fail(403, 'PARTICIPANT_AUTHORITY_REQUIRED'),
    });
    fireEvent.press(await screen.findByRole('radio', { name: 'Going' }));
    expect(await screen.findByLabelText('Responding is not available')).toBeOnTheScreen();
    expect(
      screen.getByText(
        "You can't answer for this person. Tell your team manager whether your child can come.",
      ),
    ).toBeOnTheScreen();
    await openSupportDetails(screen);
    expect(screen.getByText('Decision: DEC-090')).toBeOnTheScreen();

    screen.unmount();
    let reads = 0;
    renderFixture({
      'GET /fixtures/{id}': () => {
        reads += 1;
        return fakeResponse(200, fixtureDetail());
      },
      'POST /fixtures/{id}/availability': fail(409, 'INVALID_TRANSITION'),
    });
    fireEvent.press(await screen.findByRole('radio', { name: 'Going' }));
    const reload = await screen.findByRole('button', { name: 'Reload' });
    await openSupportDetails(screen);
    const before = reads;
    fireEvent.press(reload);
    // The mutation reset and the refetch notify through TanStack Query's batched (timer-based)
    // notifier, so wait for the re-render instead of assuming it lands within one act() flush.
    await waitFor(() => expect(reads).toBe(before + 1));
    // The stale answer is cleared with the reload (no lingering "Something went wrong").
    await waitForAbsent(() => screen.queryByRole('button', { name: 'Reload' }), 'Reload');
    expect(screen.queryByText(/Error code: INVALID_TRANSITION/)).toBeNull();
  });

  it('SPK-CAP-003: an answer from before the game moved reads as no answer with the reason, until the person answers again', async () => {
    const app = renderFixture({
      'GET /fixtures/{id}': ok(
        fixtureDetail({
          myResponse: 'no_response',
          responses: [
            {
              personId: SELF,
              state: 'no_response',
              revision: 4,
              respondedAt: '2026-10-20T12:00:00.000Z',
              outdated: true,
            },
          ],
        }),
      ),
      'POST /fixtures/{id}/availability': ok({
        id: '0192f1a0-0000-7000-8000-00000000a777',
        fixtureId: FIXTURE,
        teamEntryId: HOME_ENTRY,
        personId: SELF,
        state: 'available',
        respondedAt: '2026-10-24T12:00:00.000Z',
        note: null,
        revision: 5,
      }),
    });
    expect(await screen.findByTestId('rsvp-outdated')).toHaveTextContent(
      'You answered before the time changed. Please answer again.',
    );
    expect(screen.getByTestId('rsvp-current')).toHaveProp('accessibilityLabel', 'No answer');
    fireEvent.press(screen.getByRole('radio', { name: 'Going' }));
    await waitFor(() =>
      expect(screen.getByTestId('rsvp-current')).toHaveProp('accessibilityLabel', 'Going'),
    );
    expect(screen.queryByTestId('rsvp-outdated')).toBeNull();
    expect(app.fake.requests.find((r) => r.method === 'POST')?.body).toEqual({
      state: 'available',
      expectedRevision: 4,
    });
  });

  it('a played fixture takes no answers; offline, answering is disabled and nothing is queued', async () => {
    renderFixture({
      'GET /fixtures/{id}': ok(fixtureDetail({ status: 'played', myResponse: 'available' })),
    });
    expect(
      await screen.findByText('This game no longer takes availability answers.'),
    ).toBeOnTheScreen();
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.getByTestId('rsvp-current')).toHaveProp('accessibilityLabel', 'Going');

    screen.unmount();
    const app = renderFixture();
    expect(await screen.findByRole('radio', { name: 'Going' })).toBeOnTheScreen();
    act(() => app.sources.setReachable(false));
    expect(screen.getByRole('radio', { name: 'Going' })).toBeDisabled();
    expect(screen.getByText(/Answering needs a connection\. Nothing is saved/)).toBeOnTheScreen();
    expect(app.fake.requests.filter((r) => r.method === 'POST')).toHaveLength(0);
  });

  it('§4.10: a fixture the person may not see is "not available"; a readiness denial hides only that section', async () => {
    renderFixture({ 'GET /fixtures/{id}': fail(404, 'NOT_FOUND') });
    expect(
      await screen.findByText(
        'This game is not available. Check the link, or contact the front desk if you expected to see it.',
      ),
    ).toBeOnTheScreen();
    expect(screen.queryByText(/NOT_FOUND/)).toBeNull();

    screen.unmount();
    renderFixture({ 'GET /fixtures/{id}/readiness': fail(404, 'NOT_FOUND') });
    expect(await screen.findByText('Match readiness is not available to you.')).toBeOnTheScreen();
    expect(screen.getByTestId('fixture-card')).toBeOnTheScreen();
  });

  it('names the teams as stated when no team entry is readable (bye and unknown side)', async () => {
    renderFixture({
      'GET /fixtures/{id}': ok(fixtureDetail({ away: null, awayEntryId: null })),
      'GET /team-entries/{id}': fail(404, 'NOT_FOUND'),
      'GET /me/inbox': inboxPage([]),
    });
    const card = await screen.findByTestId('fixture-card');
    expect(within(card).getByRole('header', { name: 'Lions (bye)' })).toBeOnTheScreen();
    expect(
      await within(card).findByLabelText(
        'For: Your team. When: Sun, Oct 25, 10:00 AM to 11:30 AM PDT. Where: Main Park, Pitch 3',
      ),
    ).toBeOnTheScreen();
    expect(
      await screen.findByText('The rule set summary is shown to team members.'),
    ).toBeOnTheScreen();
    // The venue states its zone (CMP-04): no device-clock caveat.
    expect(screen.queryByText(/device's time zone/)).toBeNull();
  });

  it("SPK-SCHED-008: shows the time on the venue's clock; without a venue, on the device clock and says so", async () => {
    renderFixture({
      'GET /fixtures/{id}': ok(
        fixtureDetail({
          venue: {
            facilityId: '0192f1a0-0000-7000-8000-00000000b802',
            facilityName: 'North Complex',
            timezone: DENVER,
            resources: [{ id: '0192f1a0-0000-7000-8000-00000000b709', name: 'Field 1' }],
          },
        }),
      ),
      'GET /me/inbox': inboxPage([]),
    });
    expect(
      await screen.findByLabelText(
        'For: Lions. Against: Tigers. When: Sun, Oct 25, 11:00 AM to 12:30 PM MDT. Where: North Complex, Field 1',
      ),
    ).toBeOnTheScreen();

    screen.unmount();
    renderFixture({
      'GET /fixtures/{id}': ok(fixtureDetail({ venue: null })),
      'GET /me/inbox': inboxPage([]),
    });
    expect(
      await screen.findByLabelText(
        'For: Lions. Against: Tigers. When: Sun, Oct 25, 10:00 AM to 11:30 AM PDT. Where: Place not shown yet',
      ),
    ).toBeOnTheScreen();
    expect(screen.getByText(/Times are in this device's time zone \(PDT\)/)).toBeOnTheScreen();
  });

  it('SPK-CAP-003 (CMP-04): changing a recorded answer sends its revision; STALE_REVISION offers "Reload"', async () => {
    const app = renderFixture({
      'GET /fixtures/{id}': ok(
        fixtureDetail({
          responses: [
            {
              personId: SELF,
              state: 'available',
              revision: 4,
              respondedAt: '2026-10-23T12:00:00.000Z',
            },
          ],
        }),
      ),
      'POST /fixtures/{id}/availability': fail(409, 'STALE_REVISION'),
    });
    expect(await screen.findByTestId('rsvp-current')).toHaveProp('accessibilityLabel', 'Going');
    fireEvent.press(screen.getByRole('radio', { name: 'Not going' }));
    expect(await screen.findByRole('button', { name: 'Reload' })).toBeOnTheScreen();
    await openSupportDetails(screen);
    expect(await screen.findByText(/Error code: STALE_REVISION/)).toBeOnTheScreen();
    expect(app.fake.requests.find((r) => r.route === '/fixtures/{id}/availability')?.body).toEqual({
      state: 'unavailable',
      expectedRevision: 4,
    });
  });

  it('SPK-AT-013: a suspended player reads next to the answer that it does not count', async () => {
    renderFixture({
      'GET /fixtures/{id}': ok(
        fixtureDetail({
          responses: [
            {
              personId: SELF,
              state: 'available',
              revision: 1,
              respondedAt: '2026-10-23T12:00:00.000Z',
              suspended: true,
            },
          ],
        }),
      ),
    });
    expect(await screen.findByTestId('rsvp-suspended')).toHaveTextContent(
      'You are suspended and may not play this game, so your answer does not count.',
    );
  });

  it('CMP-04: an answer after kickoff is refused as "Availability closed at kickoff" with "Reload"', async () => {
    renderFixture({
      'POST /fixtures/{id}/availability': () =>
        fakeResponse(
          409,
          apiErrorBody('INVALID_TRANSITION', {
            message: 'Availability for this fixture closed at kickoff.',
            nextAction: 'reload_current_state',
            details: { code: 'AVAILABILITY_CLOSED', fixtureId: FIXTURE },
          }),
        ),
    });
    fireEvent.press(await screen.findByRole('radio', { name: 'Going' }));
    expect(await screen.findByLabelText('Availability closed at kickoff')).toBeOnTheScreen();
    expect(screen.getByText('Availability for this fixture closed at kickoff.')).toBeOnTheScreen();
    expect(screen.getByRole('button', { name: 'Reload' })).toBeOnTheScreen();
  });

  it('a viewer on no roster is not offered answers; answers recorded for a child are shown, not offered (DEC-090)', async () => {
    const app = renderFixture({
      'GET /fixtures/{id}': ok(
        fixtureDetail({
          rosterStatus: null,
          responses: [
            {
              personId: CHILD,
              state: 'available',
              revision: 2,
              respondedAt: '2026-10-23T12:00:00.000Z',
            },
          ],
        }),
      ),
      'GET /person-names': names({ [CHILD]: 'Sam' }),
    });
    expect(await screen.findByTestId('rsvp-not-on-roster')).toHaveTextContent(
      "You are not on this game's roster, so there is no answer for you to give. Tell your team manager whether your child can come.",
    );
    expect(screen.queryByRole('radio')).toBeNull();
    const answers = await screen.findByTestId('fixture-family-answers');
    expect(await within(answers).findByLabelText('Sam: Going')).toBeOnTheScreen();
    expect(
      within(answers).getByText(
        'These are the answers recorded so far. Tell your team manager whether your child can come.',
      ),
    ).toBeOnTheScreen();
    await openSupportDetails(within(answers));
    expect(within(answers).getByText('Decision: DEC-090')).toBeOnTheScreen();
    expect(app.fake.requests.filter((r) => r.method === 'POST')).toHaveLength(0);
  });

  it("CMP-04: until GET /v1/me answers, the viewer's own answer is never labelled a family member's; a failed read shows its code", async () => {
    const own = {
      personId: SELF,
      state: 'unavailable',
      revision: 4,
      respondedAt: '2026-10-23T12:00:00.000Z',
    };
    // The answer is held back until the test releases it. The gate exists before rendering, so
    // releasing it never depends on when the screen sends GET /me (deterministic, CLAUDE.md).
    let answerMe: () => void = () => undefined;
    const meReleased = new Promise<void>((resolve) => {
      answerMe = resolve;
    });
    renderFixture({
      'GET /fixtures/{id}': ok(fixtureDetail({ responses: [own] })),
      'GET /me': async () => {
        await meReleased;
        return fakeResponse(200, me());
      },
    });
    const card = await screen.findByTestId('fixture-card');
    const answers = await screen.findByTestId('fixture-family-answers');
    expect(within(answers).getByRole('progressbar')).toBeOnTheScreen();
    expect(screen.queryByLabelText(/^Family member: /)).toBeNull();

    await act(async () => answerMe());
    // Known now: the answer is the viewer's own, shown in the RSVP control, and no family list.
    await waitForAbsent(() => screen.queryByTestId('fixture-family-answers'), 'Family answers');
    expect(within(card).getByTestId('rsvp-current')).toHaveProp('accessibilityLabel', 'Not going');

    screen.unmount();
    renderFixture({
      'GET /fixtures/{id}': ok(fixtureDetail({ responses: [own] })),
      'GET /me': fail(503, 'INTEGRATION_UNAVAILABLE', 'Accounts are unavailable.'),
    });
    const failed = await screen.findByTestId('fixture-family-answers');
    await openSupportDetails(within(failed));
    expect(
      await within(failed).findByText('Error code: INTEGRATION_UNAVAILABLE'),
    ).toBeOnTheScreen();
    expect(await within(failed).findByText('Reference: corr-1')).toBeOnTheScreen();
    expect(within(failed).getByRole('button', { name: 'Try again' })).toBeOnTheScreen();
    expect(screen.queryByLabelText(/^Family member: /)).toBeNull();
  });

  it("COM-06: an open availability request the viewer has not answered is the card's required action", async () => {
    renderFixture({
      'GET /me/inbox': inboxPage([
        MOVED,
        {
          ...scheduleChange(),
          kind: 'availability_request',
          title: 'Lions: are you available?',
          subject: { type: 'fixture', id: FIXTURE },
          detailsBefore: null,
          detailsAfter: { fixtureId: FIXTURE, scheduledStart: '2026-10-25T17:00:00.000Z' },
        },
      ]),
    });
    const card = await screen.findByTestId('fixture-card');
    expect(
      await within(card).findByLabelText(
        'Action needed. Answer the availability request for this game.',
      ),
    ).toBeOnTheScreen();
  });

  it('a player who does not act as captain is not offered a dispute', async () => {
    renderFixture({
      'GET /fixtures/{id}/results': ok([result()]),
      'GET /team-entries/{id}': (req) =>
        req.params.id === HOME_ENTRY
          ? fakeResponse(200, teamWorkspace('Lions'))
          : fakeResponse(404, apiErrorBody('NOT_FOUND')),
    });
    expect(await screen.findByLabelText('Lions 2, Tigers 1. Official')).toBeOnTheScreen();
    expect(screen.queryByRole('button', { name: 'Dispute this result' })).toBeNull();
  });
});
