/**
 * SCR-W-02 Assignment offer and response, SCR-W-03 Activity detail, SCR-W-10 connectivity state
 * (SPK-UX-007, SPK-STAFF-002, SPK-STAFF-003, SPK-AT-012, SPK-READY-001, SPK-COMMS-005, §4.15):
 * only the viewer's assignments; actions only where the API lists them, with the expected
 * revision; an overlap refusal with its code; readiness counts without player details; the
 * field-limited match sheet for an accepted official (CMP-06); times in the facility zone (WRK-01).
 */
import { apiErrorBody, fakeResponse, type FakeHandler } from '@sportspark/api-client/testing';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { OFFLINE_QUEUE_STORAGE_KEY } from '../../../features/operations/offline/queue';
import {
  ASSIGNMENT_1,
  FIXTURE_1,
  OFFERING,
  SESSION_1,
  assignmentRecord,
  myAssignments,
  oneFacilityMe,
  workspaceItem,
} from '../../../features/operations/testing';
import { FACILITY_A, TEST_NOW, TEST_SESSION, createTestApp } from '../../../testing/test-app';
import { workspaceHistoryFrom } from '../MyAssignment';
import { getErrorCode } from '../../../testing/error-code';

const OFFERED = workspaceItem(assignmentRecord({ status: 'offered', revision: 5 }), [
  'accept',
  'decline',
]);
const PATH = `/workspace/assignments/${ASSIGNMENT_1}`;

const READINESS = {
  status: 200,
  body: {
    fixtureId: FIXTURE_1,
    fixtureStatus: 'scheduled',
    status: 'warning',
    evaluatedAt: '2026-10-24T11:55:00.000Z',
    scheduledStart: '2026-10-24T18:00:00.000Z',
    checks: [
      { name: 'officials', status: 'warning', issueCount: 1 },
      { name: 'rosters', status: 'ready', issueCount: 0 },
    ],
    issues: [
      {
        code: 'official_not_accepted',
        severity: 'warning',
        message: 'The referee has not accepted yet.',
        source: { type: 'assignment', id: ASSIGNMENT_1 },
        responsibleRole: 'league_manager',
        requiredAction: 'confirm_official',
        lastEvaluatedAt: '2026-10-24T11:55:00.000Z',
        deadline: null,
      },
    ],
    sides: [
      {
        teamEntryId: '0192f1a0-0000-7000-8000-0000000004a1',
        teamName: 'Red',
        entryStatus: 'approved',
        rosterSize: 12,
        eligiblePlayers: 11,
        unknownPlayers: 1,
        minimumPlayers: 7,
      },
    ],
  },
};

function routes(extra: Record<string, FakeHandler> = {}): Record<string, FakeHandler> {
  return {
    'GET /me': oneFacilityMe(),
    'GET /me/assignments': myAssignments([OFFERED]),
    'GET /fixtures/{id}/readiness': READINESS,
    'GET /me/inbox': {
      status: 200,
      body: {
        items: [
          {
            attemptId: '0192f1a0-0000-7000-8000-0000000004b1',
            notificationId: '0192f1a0-0000-7000-8000-0000000004b2',
            kind: 'schedule_changed',
            category: 'operational',
            title: 'Kickoff moved',
            body: 'New time.',
            facilityId: FACILITY_A,
            subject: { type: 'fixture', id: FIXTURE_1 },
            detailsBefore: { summary: '17:00 on pitch 2' },
            detailsAfter: { summary: '18:00 on pitch 1' },
            status: 'delivered',
            deliveredAt: null,
            readAt: null,
            acknowledgedAt: null,
            supersededByNotificationId: null,
            createdAt: '2026-10-24T09:00:00.000Z',
          },
        ],
        nextCursor: null,
      },
    },
    ...extra,
  };
}

describe('SCR-W-02 / SCR-W-03 AssignmentWorkspaceScreen', () => {
  beforeEach(() => window.localStorage.clear());

  it('opens from My assignments and shows readiness and changes without player details', async () => {
    const user = userEvent.setup();
    const app = createTestApp({ routes: routes() });
    render(app.at('/workspace'));
    await user.click(await screen.findByRole('link', { name: 'U12 Red v Blue' }));
    expect(
      await screen.findByRole('heading', { name: 'U12 Red v Blue', level: 2 }),
    ).toBeInTheDocument();
    expect(await screen.findByText('Readiness: Warning')).toBeInTheDocument();
    expect(screen.getByText(/The referee has not accepted yet/)).toBeInTheDocument();
    expect(
      screen.getByText(/Red: 11 eligible of 12 on the roster, 1 not yet known/),
    ).toBeInTheDocument();
    expect(
      await screen.findByText(/Kickoff moved: was 17:00 on pitch 2, now 18:00 on pitch 1/),
    ).toBeInTheDocument();
    expect(screen.getByText('Red (home) v Blue (away)')).toBeInTheDocument();
  });

  it('accepts only where the API lists it, with the expected revision; an overlap is refused with its code', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'POST /assignments/{id}/accept': {
          status: 409,
          body: apiErrorBody('RESOURCE_CONFLICT', {
            message: 'You already accepted an assignment that overlaps this one.',
            nextAction: 'resolve_conflict',
          }),
        },
      }),
    });
    render(app.at(PATH));
    expect(await screen.findByText('Offered: response needed')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Withdraw' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Accept' }));
    expect(
      await screen.findByText('You already accepted an assignment that overlaps this one.'),
    ).toBeInTheDocument();
    expect(getErrorCode(document.body, 'RESOURCE_CONFLICT')).toBeInTheDocument();
    const accept = app.fake.requests.find((r) => r.route === '/assignments/{id}/accept');
    expect(accept?.body).toEqual({ expectedRevision: 5 });
  });

  it('SPK-AT-012: declines with an optional reason and shows "Declined"', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'POST /assignments/{id}/decline': {
          status: 200,
          body: {
            assignment: assignmentRecord({ status: 'declined' }),
            operationId: null,
            uncovered: null,
          },
        },
      }),
    });
    render(app.at(PATH));
    await user.click(await screen.findByRole('button', { name: 'Decline' }));
    await user.type(screen.getByLabelText('Reason (optional)'), 'Unwell');
    await user.click(screen.getByRole('button', { name: 'Confirm decline' }));
    expect(await screen.findByTestId('command-success')).toHaveTextContent('Declined');
    expect(app.fake.requests.find((r) => r.route === '/assignments/{id}/decline')?.body).toEqual({
      expectedRevision: 5,
      reason: 'Unwell',
    });
  });

  it('requires a reason to withdraw after accepting', async () => {
    const user = userEvent.setup();
    const accepted = workspaceItem(assignmentRecord({ status: 'accepted', revision: 6 }), [
      'withdraw',
    ]);
    const app = createTestApp({
      routes: routes({
        'GET /me/assignments': myAssignments([accepted]),
        'POST /assignments/{id}/withdraw': {
          status: 200,
          body: {
            assignment: assignmentRecord({ status: 'withdrawn' }),
            operationId: null,
            uncovered: null,
          },
        },
      }),
    });
    render(app.at(PATH));
    await user.click(await screen.findByRole('button', { name: 'Withdraw' }));
    await user.click(screen.getByRole('button', { name: 'Confirm withdrawal' }));
    expect(screen.getByText('A reason is required.')).toBeInTheDocument();
    await user.type(screen.getByLabelText('Reason for withdrawing'), 'Family emergency');
    await user.click(screen.getByRole('button', { name: 'Confirm withdrawal' }));
    await waitFor(() =>
      expect(app.fake.requests.find((r) => r.route === '/assignments/{id}/withdraw')?.body).toEqual(
        {
          expectedRevision: 6,
          reason: 'Family emergency',
        },
      ),
    );
    // Accepted work links to attendance and the match report.
    expect(screen.getByRole('link', { name: 'Match report' })).toHaveAttribute(
      'href',
      `${PATH}/report`,
    );
  });

  it('keeps the offer visible offline and disables responding', async () => {
    const app = createTestApp({ routes: routes() });
    render(app.at(PATH));
    await screen.findByText('Offered: response needed');
    act(() => app.connectivity.set(false));
    expect(screen.queryByRole('button', { name: 'Accept' })).toBeNull();
    expect(
      screen.getByText('Responding needs a connection. The offer stays here.'),
    ).toBeInTheDocument();
  });

  it('shows an assignment that is not the viewer’s as not available', async () => {
    const app = createTestApp({ routes: routes({ 'GET /me/assignments': myAssignments([]) }) });
    render(app.at(PATH));
    expect(await screen.findByText(/This assignment is not available/)).toBeInTheDocument();
    // Looked up over the workspace history too, and the text names the period it searched.
    expect(screen.getByText(/not among your assignments since/)).toBeInTheDocument();
    expect(
      app.fake.requests.filter((r) => r.route === '/me/assignments').map((r) => r.query.from),
    ).toContain(workspaceHistoryFrom(TEST_NOW));
  });

  it('SCR-W-10: shows queued observations on the workspace and links to their review', async () => {
    const session = assignmentRecord({
      kind: 'coach',
      targetType: 'session',
      targetId: SESSION_1,
      offeringId: OFFERING,
      status: 'accepted',
    });
    window.localStorage.setItem(
      OFFLINE_QUEUE_STORAGE_KEY,
      JSON.stringify({
        deviceId: 'staff-web-device-1',
        pending: [
          {
            item: {
              kind: 'attendance',
              clientObservationId: '0192f1a0-0000-7000-8000-0000000004c1',
              observedAt: '2026-10-24T11:45:00.000Z',
              personId: '0192f1a0-0000-7000-8000-0000000004c2',
              activity: { type: 'session', offeringId: OFFERING, sessionId: SESSION_1 },
              observedState: 'present',
            },
            facilityId: FACILITY_A,
            snapshot: { reference: 'roster-1', takenAt: '2026-10-24T11:30:00.000Z' },
            queuedBy: TEST_SESSION.accountId,
            queuedAt: '2026-10-24T11:45:00.000Z',
            context: 'Record attendance',
            batchId: null,
          },
        ],
        review: [],
        lastSync: null,
      }),
    );
    const app = createTestApp({
      routes: routes({
        'GET /me/assignments': myAssignments([workspaceItem(session, [])]),
        // The synchronisation on opening gets no answer: the item stays queued (same batch).
        'POST /offline-sync': () => Promise.reject(new TypeError('Failed to fetch')),
      }),
    });
    render(app.at('/workspace'));
    const status = await screen.findByTestId('offline-queue-status');
    expect(
      within(status).getByText('1 observation queued on this device (not yet recorded)'),
    ).toBeInTheDocument();
    expect(within(status).getByRole('button', { name: 'Synchronise now' })).toBeInTheDocument();
  });

  it('CMP-06 / SPK-UX-007: an accepted official sees the field-limited player list', async () => {
    const accepted = workspaceItem(assignmentRecord({ status: 'accepted', revision: 6 }), [
      'withdraw',
    ]);
    const app = createTestApp({
      routes: routes({
        'GET /me/assignments': myAssignments([accepted]),
        'GET /fixtures/{id}/match-sheet': {
          status: 200,
          body: {
            fixtureId: FIXTURE_1,
            scheduledStart: '2026-10-24T18:00:00.000Z',
            status: 'scheduled',
            venue: null,
            view: 'full',
            sides: [
              {
                entryId: '0192f1a0-0000-7000-8000-0000000004a1',
                teamName: 'Red',
                players: [
                  {
                    personId: '0192f1a0-0000-7000-8000-0000000007a1',
                    displayName: 'Jo Park',
                    jerseyNumber: 7,
                    playingStatus: 'guest',
                    roles: ['captain', 'member'],
                    attendance: null,
                    mayPlay: true,
                  },
                ],
                presentCount: 0,
              },
              {
                entryId: '0192f1a0-0000-7000-8000-0000000004a2',
                teamName: 'Blue',
                players: [],
                presentCount: 0,
              },
            ],
            canRecordAttendance: false,
          },
        },
      }),
    });
    render(app.at(PATH));
    const players = await screen.findByRole('list', { name: 'Players: Red' });
    // The roster row is named by the whole phrase (number, name, roles and status).
    expect(
      within(players).getByRole('listitem', { name: '#7 Jo Park (Captain, Guest)' }),
    ).toBeInTheDocument();
    expect(screen.getByText('No player listed.')).toBeInTheDocument();
    expect(app.fake.requests.find((r) => r.route === '/fixtures/{id}/match-sheet')?.params).toEqual(
      { id: FIXTURE_1 },
    );
    // WRK-01 / SPK-SCHED-008: the activity's time in its facility's zone.
    expect(screen.getByText(/11:00 AM (GMT-7|PDT)/)).toBeInTheDocument();
  });

  it('§4.15 / SPK-UX-007: the match sheet prints with a line to sign for each team, and on paper only', async () => {
    const user = userEvent.setup();
    const print = vi.fn();
    vi.stubGlobal('print', print);
    const accepted = workspaceItem(assignmentRecord({ status: 'accepted', revision: 6 }), [
      'withdraw',
    ]);
    const player = (personId: string, displayName: string, jerseyNumber: number, extra = {}) => ({
      personId,
      displayName,
      jerseyNumber,
      playingStatus: 'member',
      roles: ['member'],
      attendance: null,
      mayPlay: true,
      ...extra,
    });
    const app = createTestApp({
      routes: routes({
        'GET /me/assignments': myAssignments([accepted]),
        'GET /fixtures/{id}/match-sheet': {
          status: 200,
          body: {
            fixtureId: FIXTURE_1,
            scheduledStart: '2026-10-24T18:00:00.000Z',
            status: 'scheduled',
            venue: null,
            view: 'full',
            sides: [
              {
                entryId: '0192f1a0-0000-7000-8000-0000000004a1',
                teamName: 'Red',
                players: [
                  player('0192f1a0-0000-7000-8000-0000000007a1', 'Jo Park', 7, {
                    roles: ['captain', 'member'],
                    attendance: 'present',
                  }),
                ],
                presentCount: 1,
              },
              {
                entryId: '0192f1a0-0000-7000-8000-0000000004a2',
                teamName: 'Blue',
                players: [
                  player('0192f1a0-0000-7000-8000-0000000007a2', 'Lee Moss', 9, {
                    mayPlay: false,
                  }),
                ],
                presentCount: 0,
              },
            ],
            canRecordAttendance: false,
          },
        },
      }),
    });
    render(app.at(PATH));
    await user.click(await screen.findByRole('button', { name: 'Print the match sheet' }));
    expect(print).toHaveBeenCalledTimes(1);
    // While it prints, the page leaves everything but the sheet out.
    expect(document.documentElement.dataset['print']).toBe('paper');
    const paper = document.querySelector('.paper-only section');
    expect(paper).toHaveAccessibleName('Match sheet for paper: Red v Blue');
    expect(paper).toHaveTextContent('Jo Park (captain)');
    expect(paper).toHaveTextContent('Signed for Red:');
    expect(paper).toHaveTextContent('Signed for Blue:');
    expect(paper).toHaveTextContent('Referee:');
    // SPK-AT-013: the sheet says who may not play, never why.
    expect(paper).toHaveTextContent('Lee Moss (may not play today)');
    expect(paper).toHaveTextContent(/Oct 24.*11:00 AM/);
    // Afterwards nothing of it is left on the screen.
    act(() => void window.dispatchEvent(new Event('afterprint')));
    expect(document.documentElement.dataset['print']).toBeUndefined();
    expect(document.querySelector('.paper-only')).toBeNull();
    vi.unstubAllGlobals();
  });

  it('SPK-AT-013: the referee sees who may not play today, and is told where to ask why', async () => {
    const accepted = workspaceItem(assignmentRecord({ status: 'accepted', revision: 6 }), [
      'withdraw',
    ]);
    const player = (jerseyNumber: number, displayName: string, mayPlay: boolean) => ({
      personId: `0192f1a0-0000-7000-8000-0000000007b${jerseyNumber}`,
      displayName,
      jerseyNumber,
      playingStatus: 'active',
      roles: [],
      attendance: null,
      mayPlay,
    });
    const app = createTestApp({
      routes: routes({
        'GET /me/assignments': myAssignments([accepted]),
        'GET /fixtures/{id}/match-sheet': {
          status: 200,
          body: {
            fixtureId: FIXTURE_1,
            scheduledStart: '2026-10-24T18:00:00.000Z',
            status: 'scheduled',
            venue: null,
            view: 'full',
            sides: [
              {
                entryId: '0192f1a0-0000-7000-8000-0000000004a1',
                teamName: 'Red',
                players: [player(7, 'Jo Park', false), player(8, 'Sam Diaz', true)],
                presentCount: 0,
              },
            ],
            canRecordAttendance: false,
          },
        },
      }),
    });
    render(app.at(PATH));
    const players = await screen.findByRole('list', { name: 'Players: Red' });
    const barred = within(players).getByRole('listitem', {
      name: '#7 Jo Park (May not play today)',
    });
    expect(barred).toHaveTextContent('May not play today');
    expect(within(players).getByRole('listitem', { name: '#8 Sam Diaz' })).toBeInTheDocument();
    expect(
      screen.getByText(/The league office can tell you why a player may not play today/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/suspen/i)).toBeNull();
  });

  it('SPK-UX-007: the accepted official checks players in on the match sheet; pressing again clears', async () => {
    const user = userEvent.setup();
    const accepted = workspaceItem(assignmentRecord({ status: 'accepted', revision: 6 }), [
      'withdraw',
    ]);
    const sheet = (attendance: 'present' | null) => ({
      fixtureId: FIXTURE_1,
      scheduledStart: '2026-10-24T18:00:00.000Z',
      status: 'scheduled',
      venue: null,
      view: 'full',
      sides: [
        {
          entryId: '0192f1a0-0000-7000-8000-0000000004a1',
          teamName: 'Red',
          players: [
            {
              personId: '0192f1a0-0000-7000-8000-0000000007a1',
              displayName: 'Jo Park',
              jerseyNumber: 7,
              playingStatus: 'active',
              roles: [],
              attendance,
              mayPlay: true,
            },
          ],
          presentCount: attendance ? 1 : 0,
        },
      ],
      canRecordAttendance: true,
    });
    let marked: 'present' | null = null;
    const app = createTestApp({
      routes: routes({
        'GET /me/assignments': myAssignments([accepted]),
        'GET /fixtures/{id}/match-sheet': () => fakeResponse(200, sheet(marked)),
        'POST /fixtures/{id}/attendance': (req: { body: unknown }) => {
          const state = (req.body as { state: string }).state;
          marked = state === 'present' ? 'present' : null;
          return fakeResponse(201, {
            id: '0192f1a0-0000-7000-8000-0000000009a1',
            fixtureId: FIXTURE_1,
            teamEntryId: '0192f1a0-0000-7000-8000-0000000004a1',
            personId: '0192f1a0-0000-7000-8000-0000000007a1',
            state,
            recordedBy: { kind: 'staff', accountId: null, personId: null, actorLabel: 'Ref' },
            recordedAt: '2026-10-24T17:50:00.000Z',
          });
        },
      }),
    });
    render(app.at(PATH));
    const group = await screen.findByRole('group', { name: 'Check-in: #7 Jo Park' });
    expect(screen.getByText(/0 of 1 checked in/)).toBeInTheDocument();
    const here = within(group).getByRole('button', { name: 'Here' });
    expect(here).toHaveAttribute('aria-pressed', 'false');
    await user.click(here);
    await waitFor(() => expect(here).toHaveAttribute('aria-pressed', 'true'));
    expect(screen.getByText(/1 of 1 checked in/)).toBeInTheDocument();
    await user.click(here);
    await waitFor(() => expect(here).toHaveAttribute('aria-pressed', 'false'));
    const posts = app.fake.requests.filter((r) => r.route === '/fixtures/{id}/attendance');
    expect(posts.map((r) => (r.body as { state: string }).state)).toEqual(['present', 'cleared']);
    expect(posts[0]?.body).toEqual({
      teamEntryId: '0192f1a0-0000-7000-8000-0000000004a1',
      personId: '0192f1a0-0000-7000-8000-0000000007a1',
      state: 'present',
    });
  });

  it('SPK-UX-008: without a connection no player can be marked, and the list says so', async () => {
    const accepted = workspaceItem(assignmentRecord({ status: 'accepted' }), []);
    const app = createTestApp({
      routes: routes({
        'GET /me/assignments': myAssignments([accepted]),
        'GET /fixtures/{id}/match-sheet': {
          status: 200,
          body: {
            fixtureId: FIXTURE_1,
            title: 'Red v Blue',
            scheduledStart: '2026-10-24T18:00:00.000Z',
            status: 'scheduled',
            venue: null,
            view: 'full',
            sides: [
              {
                entryId: '0192f1a0-0000-7000-8000-0000000004a1',
                teamName: 'Red',
                players: [
                  {
                    personId: '0192f1a0-0000-7000-8000-0000000007a1',
                    displayName: 'Jo Park',
                    jerseyNumber: 7,
                    playingStatus: 'active',
                    roles: [],
                    attendance: null,
                    mayPlay: true,
                  },
                ],
                presentCount: 0,
              },
            ],
            canRecordAttendance: true,
          },
        },
      }),
    });
    render(app.at(PATH));
    const group = await screen.findByRole('group', { name: 'Check-in: #7 Jo Park' });
    expect(within(group).getByRole('button', { name: 'Here' })).toBeEnabled();
    act(() => app.connectivity.set(false));
    expect(within(group).getByRole('button', { name: 'Here' })).toBeDisabled();
    expect(screen.getByText(/Marking players needs a connection/)).toBeInTheDocument();
    act(() => app.connectivity.set(true));
    expect(within(group).getByRole('button', { name: 'Here' })).toBeEnabled();
  });

  it('reads no player list before the official has accepted, and shows a refused one as not available', async () => {
    const { unmount } = render(createTestApp({ routes: routes() }).at(PATH));
    expect(await screen.findByText('Readiness: Warning')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Players' })).toBeNull();
    unmount();
    const accepted = workspaceItem(assignmentRecord({ status: 'accepted' }), []);
    const app = createTestApp({
      routes: routes({
        'GET /me/assignments': myAssignments([accepted]),
        'GET /fixtures/{id}/match-sheet': {
          status: 403,
          body: apiErrorBody('ACCESS_DENIED', { nextAction: 'contact_support_or_request_access' }),
        },
      }),
    });
    render(app.at(PATH));
    const heading = await screen.findByRole('heading', { name: 'Players' });
    expect(
      await within(heading.parentElement as HTMLElement).findByTestId('state-unavailable'),
    ).toBeInTheDocument();
  });
});

describe('SCR-W-03 readiness: unknown or stale evidence is never shown as ready (SPK-READY-002)', () => {
  beforeEach(() => window.localStorage.clear());

  const READY = {
    status: 200,
    body: {
      ...READINESS.body,
      status: 'ready',
      checks: [
        { name: 'officials', status: 'ready', issueCount: 0 },
        { name: 'rosters', status: 'ready', issueCount: 0 },
      ],
      issues: [],
    },
  };

  const overall = () => screen.findByTestId('readiness-overall');

  it('online and fresh, a ready evaluation reads Ready', async () => {
    render(createTestApp({ routes: routes({ 'GET /fixtures/{id}/readiness': READY }) }).at(PATH));
    expect(await overall()).toHaveTextContent('Readiness: Ready');
    expect(screen.getByRole('button', { name: 'Re-evaluate' })).toBeEnabled();
  });

  it('offline, the cached ready evaluation reads as unknown and Re-evaluate is disabled', async () => {
    const app = createTestApp({ routes: routes({ 'GET /fixtures/{id}/readiness': READY }) });
    render(app.at(PATH));
    expect(await overall()).toHaveTextContent('Readiness: Ready');
    act(() => app.connectivity.set(false));
    await waitFor(async () =>
      expect(await overall()).toHaveTextContent('Readiness: Unknown or stale evidence'),
    );
    expect(screen.getByRole('note')).toHaveTextContent(/offline .* readiness cannot be confirmed/);
    expect(screen.getByRole('button', { name: 'Re-evaluate' })).toBeDisabled();
  });

  it('after a failed refresh, the earlier ready evaluation reads as unknown', async () => {
    const user = userEvent.setup();
    let calls = 0;
    const app = createTestApp({
      routes: routes({
        'GET /fixtures/{id}/readiness': () => {
          calls += 1;
          return calls === 1
            ? fakeResponse(200, READY.body)
            : fakeResponse(503, apiErrorBody('INTERNAL_ERROR'));
        },
      }),
    });
    render(app.at(PATH));
    expect(await overall()).toHaveTextContent('Readiness: Ready');
    await user.click(screen.getByRole('button', { name: 'Re-evaluate' }));
    await waitFor(() => expect(calls).toBe(2));
    await waitFor(async () =>
      expect(await overall()).toHaveTextContent('Readiness: Unknown or stale evidence'),
    );
    expect(screen.getByRole('note')).toHaveTextContent(/could not be fetched/);
  });

  it('past the configured stale threshold, a ready evaluation reads as unknown; Re-evaluate asks again', async () => {
    const user = userEvent.setup();
    let calls = 0;
    const app = createTestApp({
      // evaluatedAt is 11:55, the clock reads 12:00: older than a 2-minute threshold.
      config: { staleDataThresholdMs: 2 * 60_000 },
      routes: routes({
        'GET /fixtures/{id}/readiness': () => {
          calls += 1;
          return fakeResponse(200, READY.body);
        },
      }),
    });
    render(app.at(PATH));
    expect(await overall()).toHaveTextContent('Readiness: Unknown or stale evidence');
    expect(screen.getByRole('note')).toHaveTextContent(/older than the stale threshold/);
    await user.click(screen.getByRole('button', { name: 'Re-evaluate' }));
    await waitFor(() => expect(calls).toBe(2));
  });
});

describe('SCR-W-03 activity detail in words (tour issues 3-1, 3-4)', () => {
  beforeEach(() => window.localStorage.clear());

  const SNAPSHOT = {
    title: 'U12 Red v Blue',
    kind: 'fixture',
    timezone: 'America/Los_Angeles',
    facilityId: FACILITY_A,
    status: 'scheduled',
  };

  it('SPK-COMMS-005, SPK-UX-010: a schedule change reads old and new times and places, never raw fields, ids or UTC; a readiness check is named in words', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /fixtures/{id}/readiness': {
          ...READINESS,
          body: {
            ...READINESS.body,
            checks: [{ name: 'workforce.required_officials', status: 'warning', issueCount: 1 }],
          },
        },
        'GET /me/inbox': {
          status: 200,
          body: {
            items: [
              {
                attemptId: '0192f1a0-0000-7000-8000-0000000004c1',
                notificationId: '0192f1a0-0000-7000-8000-0000000004c2',
                kind: 'schedule_changed',
                category: 'operational',
                title: 'Kickoff moved',
                body: 'New time.',
                facilityId: FACILITY_A,
                subject: { type: 'fixture', id: FIXTURE_1 },
                detailsBefore: {
                  ...SNAPSHOT,
                  scheduledStart: '2026-10-25T00:00:00.000Z',
                  scheduledEnd: '2026-10-25T01:30:00.000Z',
                  resources: [{ id: '0192f1a0-0000-7000-8000-0000000007a1', name: 'Field 2' }],
                },
                detailsAfter: {
                  ...SNAPSHOT,
                  scheduledStart: '2026-10-25T01:00:00.000Z',
                  scheduledEnd: '2026-10-25T02:30:00.000Z',
                  resources: [{ id: '0192f1a0-0000-7000-8000-0000000007a2', name: 'Field 1' }],
                },
                status: 'delivered',
                deliveredAt: null,
                readAt: null,
                acknowledgedAt: null,
                supersededByNotificationId: null,
                createdAt: '2026-10-24T09:00:00.000Z',
              },
            ],
            nextCursor: null,
          },
        },
      }),
    });
    render(app.at(`/workspace/assignments/${OFFERED.assignment.id}`));
    const changes = await screen.findByRole('list', { name: 'Changes to this activity' });
    expect(changes).toHaveTextContent(
      'Kickoff moved: was Sat, Oct 24, 5:00 PM PDT to 6:30 PM at Field 2, now Sat, Oct 24, 6:00 PM PDT to 7:30 PM at Field 1',
    );
    expect(changes).not.toHaveTextContent(/0192f1a0|T00:00|Scheduled start|\{/);
    const checks = await screen.findByRole('list', { name: 'Readiness checks' });
    expect(checks).toHaveTextContent('Required officials: Warning');
    expect(checks).not.toHaveTextContent(/workforce/i);
  });
});
