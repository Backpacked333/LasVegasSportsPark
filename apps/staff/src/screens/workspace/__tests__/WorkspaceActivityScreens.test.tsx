/**
 * SCR-W-04 Session attendance (coach), SCR-W-05 Match report (cards from the match sheet,
 * CMP-06), SCR-W-06 Permitted communication, SCR-W-08 Hours and fee records, SCR-W-09 Supervised
 * release (coach; collector check first, ENT-02) (SPK-UX-007, SPK-ENTRY-001, SPK-ENTRY-005,
 * SPK-ENTRY-007, SPK-STAFF-005, SPK-STAFF-006, SPK-RESULT-001, SPK-DISC-001, §1.7, DEC-012,
 * DEC-065). SCR-W-07 is tested in assessments/__tests__.
 */
import { apiErrorBody, fakeResponse, type FakeHandler } from '@sportspark/api-client/testing';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  ASSIGNMENT_1,
  CHILD_1,
  FIXTURE_1,
  OFFERING,
  SESSION_1,
  assignmentRecord,
  feeSubmission,
  myAssignments,
  nameEntry,
  oneFacilityMe,
  personNames,
  workspaceItem,
} from '../../../features/operations/testing';
import { TEST_NOW, createTestApp, mePermissions } from '../../../testing/test-app';
import { formatHistoryStart, workspaceHistoryFrom } from '../MyAssignment';
import { expectNothingUndecided } from '../../../testing/decisions';
import { getErrorCode } from '../../../testing/error-code';

const BASE = `/workspace/assignments/${ASSIGNMENT_1}`;
const SESSION_ASSIGNMENT = assignmentRecord({
  kind: 'coach',
  targetType: 'session',
  targetId: SESSION_1,
  offeringId: OFFERING,
  schedulingEventId: null,
  targetTitle: 'Junior skills',
  role: 'head_coach',
  status: 'accepted',
});
const FIXTURE_ASSIGNMENT = assignmentRecord({ status: 'accepted' });

function routes(
  items: unknown[],
  extra: Record<string, FakeHandler> = {},
): Record<string, FakeHandler> {
  return {
    'GET /me': oneFacilityMe(),
    // The organization's staff check who collects a child (`supervised_pickup`, DEC-075).
    'GET /me/permissions': mePermissions({ enabled: ['supervised_pickup'] }),
    'GET /me/assignments': myAssignments(items),
    'GET /person-names': personNames([nameEntry(CHILD_1, 'Alex', 'Rivera')]),
    ...extra,
  };
}

describe('SCR-W-04 WorkspaceAttendanceScreen', () => {
  beforeEach(() => window.localStorage.clear());

  it('records attendance for the coach’s assigned session', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes([workspaceItem(SESSION_ASSIGNMENT, [])], {
        'GET /attendance': {
          status: 200,
          body: {
            activity: {
              type: 'session',
              id: SESSION_1,
              offeringId: OFFERING,
              sessionId: SESSION_1,
              eventId: null,
            },
            people: [
              {
                personId: CHILD_1,
                effectiveState: null,
                status: 'recorded',
                currentObservationIds: [],
                history: [],
              },
            ],
          },
        },
        'GET /enrollments': {
          status: 403,
          body: { code: 'ACCESS_DENIED', message: 'x', nextAction: 'contact_support' },
        },
        'GET /session-bookings': {
          status: 403,
          body: { code: 'ACCESS_DENIED', message: 'x', nextAction: 'contact_support' },
        },
        'POST /attendance-observations': {
          status: 201,
          body: { observation: {}, duplicate: false, conflict: null },
        },
      }),
    });
    render(app.at(`${BASE}/attendance`));
    const alex = await screen.findByRole('listitem', { name: 'Alex Rivera' });
    expect(
      screen.getByText(/expected participant list is not available to you/),
    ).toBeInTheDocument();
    await user.click(within(alex).getByRole('button', { name: 'Present: Alex Rivera' }));
    await waitFor(() =>
      expect(app.fake.requests.find((r) => r.route === '/attendance-observations')?.body).toEqual({
        personId: CHILD_1,
        activity: { type: 'session', offeringId: OFFERING, sessionId: SESSION_1 },
        observedState: 'present',
      }),
    );
    expect(app.fake.requests.find((r) => r.route === '/attendance')?.query).toEqual({
      activityType: 'session',
      activityId: SESSION_1,
      offeringId: OFFERING,
    });
  });
});

describe('SCR-W-04 the coach records attendance from the attendance read (tour issue 3-2)', () => {
  beforeEach(() => window.localStorage.clear());

  const KIDS = [
    ['0192f1a0-0000-7000-8000-00000000c101', 'Ava', 'Chen'],
    ['0192f1a0-0000-7000-8000-00000000c102', 'Ben', 'Diaz'],
    ['0192f1a0-0000-7000-8000-00000000c103', 'Cleo', 'Ford'],
    ['0192f1a0-0000-7000-8000-00000000c104', 'Dev', 'Gupta'],
    ['0192f1a0-0000-7000-8000-00000000c105', 'Eli', 'Hart'],
  ] as const;

  it('SPK-ENTRY-001, SPK-UX-007: the five children the session expects are listed from GET /v1/attendance and recorded, with no enrollments or bookings read', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes([workspaceItem(SESSION_ASSIGNMENT, [])], {
        'GET /me/permissions': mePermissions({ staffRoles: ['coach'] }),
        'GET /attendance': {
          status: 200,
          body: {
            activity: {
              type: 'session',
              id: SESSION_1,
              offeringId: OFFERING,
              sessionId: SESSION_1,
              eventId: null,
            },
            people: [],
            notComing: [],
            // The assigned coach's read names who the session expects, as the tiles on Now use it.
            expected: KIDS.map(([personId, givenName, familyName]) => ({
              personId,
              givenName,
              familyName,
              displayName: `${givenName} ${familyName}`,
              enrollmentId: personId,
              addons: [],
            })),
          },
        },
        // As the API answers a coach: the whole-offering list needs a participant, the session's
        // bookings a desk role.
        'GET /enrollments': {
          status: 400,
          body: apiErrorBody('VALIDATION_FAILED', { message: 'participantPersonId is required.' }),
        },
        'GET /session-bookings': { status: 403, body: apiErrorBody('ACCESS_DENIED') },
        'POST /attendance-observations': {
          status: 201,
          body: { observation: {}, duplicate: false, conflict: null },
        },
      }),
    });
    render(app.at(`${BASE}/attendance`));
    const ben = await screen.findByRole('listitem', { name: 'Ben Diaz' });
    const list = screen.getByRole('list', { name: 'Participants' });
    expect(
      within(list)
        .getAllByRole('listitem')
        .map((li) => li.getAttribute('aria-label')),
    ).toEqual(KIDS.map(([, g, f]) => `${g} ${f}`));
    expect(screen.queryByText('No participants to record')).not.toBeInTheDocument();
    expect(
      screen.queryByText(/expected participant list is not available/),
    ).not.toBeInTheDocument();
    await user.click(within(ben).getByRole('button', { name: 'Present: Ben Diaz' }));
    await waitFor(() =>
      expect(app.fake.requests.find((r) => r.route === '/attendance-observations')?.body).toEqual({
        personId: KIDS[1][0],
        activity: { type: 'session', offeringId: OFFERING, sessionId: SESSION_1 },
        observedState: 'present',
      }),
    );
    expect(app.fake.requests.some((r) => r.route === '/enrollments')).toBe(false);
    expect(app.fake.requests.some((r) => r.route === '/session-bookings')).toBe(false);
  });
});

describe('SCR-W-04 a fast second tap (SPK-ENTRY-005)', () => {
  beforeEach(() => window.localStorage.clear());

  it('corrects the observation just recorded instead of sending a second first observation', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes([workspaceItem(SESSION_ASSIGNMENT, [])], {
        // The refetch has not caught up: the person still shows no current observation.
        'GET /attendance': {
          status: 200,
          body: {
            activity: {
              type: 'session',
              id: SESSION_1,
              offeringId: OFFERING,
              sessionId: SESSION_1,
              eventId: null,
            },
            people: [
              {
                personId: CHILD_1,
                effectiveState: null,
                status: 'recorded',
                currentObservationIds: [],
                history: [],
              },
            ],
          },
        },
        'POST /attendance-observations': {
          status: 201,
          body: {
            observation: { id: '0192f1a0-0000-7000-8000-0000000006b1', observedState: 'present' },
            duplicate: false,
            conflict: null,
          },
        },
      }),
    });
    render(app.at(`${BASE}/attendance`));
    const alex = await screen.findByRole('listitem', { name: 'Alex Rivera' });
    await user.click(within(alex).getByRole('button', { name: 'Present: Alex Rivera' }));
    await waitFor(() =>
      expect(app.fake.requests.filter((r) => r.route === '/attendance-observations')).toHaveLength(
        1,
      ),
    );
    await user.click(within(alex).getByRole('button', { name: 'Late: Alex Rivera' }));
    expect(
      await screen.findByRole('form', { name: 'Correct attendance for Alex Rivera' }),
    ).toBeInTheDocument();
    expect(app.fake.requests.filter((r) => r.route === '/attendance-observations')).toHaveLength(1);
  });
});

describe('SCR-W-05 MatchReportScreen', () => {
  beforeEach(() => window.localStorage.clear());

  it('SPK-UX-008: a report being written is still there after the official looked at another page, and is gone once submitted', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes([workspaceItem(FIXTURE_ASSIGNMENT, [])], {
        'GET /fixtures/{id}/results': { status: 200, body: [] },
        'POST /fixtures/{id}/results': {
          status: 201,
          body: {
            id: '0192f1a0-0000-7000-8000-0000000005a1',
            fixtureId: FIXTURE_1,
            revisionNo: 1,
            status: 'submitted',
            classification: 'completed',
            homeScore: 2,
            awayScore: 1,
            submittedBy: { kind: 'staff', accountId: null, personId: null, actorLabel: 'Referee' },
            submittedAt: '2026-10-24T12:00:00.000Z',
          },
        },
      }),
    });
    render(app.at(`${BASE}/report`));
    const report = () => screen.findByRole('form', { name: 'Match report' });
    const leaveAndReturn = async () => {
      await user.click(screen.getByRole('link', { name: 'Back to the assignment' }));
      await user.click(await screen.findByRole('link', { name: 'Match report' }));
      return report();
    };
    let form = await report();
    await user.click(within(form).getByRole('radio', { name: 'Completed' }));
    await user.type(within(form).getByLabelText('Red score'), '2');
    await user.type(within(form).getByLabelText('Blue score'), '1');
    await user.click(within(form).getByRole('button', { name: 'Add an incident' }));
    await user.type(within(form).getByLabelText('Incident 1 summary'), 'Dissent at half time');
    form = await leaveAndReturn();
    expect(within(form).getByRole('radio', { name: 'Completed' })).toBeChecked();
    expect(within(form).getByLabelText('Red score')).toHaveValue('2');
    expect(within(form).getByLabelText('Incident 1 summary')).toHaveValue('Dissent at half time');
    // Nothing of it is stored on the device (§4.15).
    expect(JSON.stringify(Object.values(window.localStorage))).not.toContain('Dissent');
    await user.selectOptions(within(form).getByLabelText('Incident 1 kind'), 'misconduct');
    await user.selectOptions(within(form).getByLabelText('Incident 1 severity'), 'low');
    await user.click(within(form).getByRole('button', { name: 'Submit report' }));
    await within(form).findByTestId('command-success');
    form = await leaveAndReturn();
    expect(within(form).getByRole('radio', { name: 'Completed' })).not.toBeChecked();
  });

  it('SPK-UX-008, §4.15: a report being written is forgotten when the official signs out', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes([workspaceItem(FIXTURE_ASSIGNMENT, [])], {
        'GET /fixtures/{id}/results': { status: 200, body: [] },
      }),
    });
    render(app.at(`${BASE}/report`));
    const form = await screen.findByRole('form', { name: 'Match report' });
    await user.click(within(form).getByRole('radio', { name: 'Completed' }));
    await user.click(within(form).getByRole('button', { name: 'Add an incident' }));
    await user.type(within(form).getByLabelText('Incident 1 summary'), 'Dissent at half time');
    const held = () =>
      JSON.stringify(
        app.queryClient
          .getQueryCache()
          .getAll()
          .map((query) => query.state.data),
      );
    expect(held()).toContain('Dissent');
    await user.click(screen.getByRole('button', { name: 'Sign out' }));
    await waitFor(() =>
      expect(screen.queryByRole('form', { name: 'Match report' })).not.toBeInTheDocument(),
    );
    expect(held()).not.toContain('Dissent');
  });

  it('SPK-STAFF-005: submits scores and an incident as a provisional result revision', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes([workspaceItem(FIXTURE_ASSIGNMENT, [])], {
        'GET /fixtures/{id}/results': { status: 200, body: [] },
        'POST /fixtures/{id}/results': {
          status: 201,
          body: {
            id: '0192f1a0-0000-7000-8000-0000000005a1',
            fixtureId: FIXTURE_1,
            revisionNo: 1,
            status: 'submitted',
            classification: 'completed',
            homeScore: 2,
            awayScore: 1,
            submittedBy: { kind: 'staff', accountId: null, personId: null, actorLabel: 'Referee' },
            submittedAt: '2026-10-24T12:00:00.000Z',
          },
        },
      }),
    });
    render(app.at(`${BASE}/report`));
    const form = await screen.findByRole('form', { name: 'Match report' });
    await user.click(within(form).getByRole('button', { name: 'Submit report' }));
    expect(within(form).getByText('Choose how the match ended.')).toBeInTheDocument();
    await user.click(within(form).getByRole('radio', { name: 'Completed' }));
    await user.type(within(form).getByLabelText('Red score'), '2');
    await user.type(within(form).getByLabelText('Blue score'), '1');
    await user.click(within(form).getByRole('button', { name: 'Add an incident' }));
    await user.selectOptions(within(form).getByLabelText('Incident 1 kind'), 'misconduct');
    await user.selectOptions(within(form).getByLabelText('Incident 1 severity'), 'medium');
    await user.type(within(form).getByLabelText('Incident 1 summary'), 'Dissent at half time');
    await user.type(
      within(form).getByLabelText('Incident 1 narrative (restricted)'),
      'Captain argued with the assistant.',
    );
    // No match sheet for this viewer: cards are not offered.
    expect(within(form).getByText('Cards are not available')).toBeInTheDocument();
    expectNothingUndecided(form);
    await user.click(within(form).getByRole('button', { name: 'Submit report' }));
    expect(await within(form).findByTestId('command-success')).toHaveTextContent(
      'Submitted (provisional)',
    );
    const post = app.fake.requests.find(
      (r) => r.route === '/fixtures/{id}/results' && r.method === 'POST',
    );
    expect(post?.params).toEqual({ id: FIXTURE_1 });
    expect(post?.body).toEqual({
      classification: 'completed',
      homeScore: 2,
      awayScore: 1,
      cards: [],
      incidents: [
        {
          kind: 'misconduct',
          severity: 'medium',
          summary: 'Dissent at half time',
          narrative: 'Captain argued with the assistant.',
        },
      ],
    });
  });

  it('R4-LIFECYCLES-REVISIONS-02 / SPK-RESULT-004: once the result is official, no new report is offered; a change is a correction on Results review', async () => {
    const app = createTestApp({
      routes: routes([workspaceItem(FIXTURE_ASSIGNMENT, [])], {
        'GET /fixtures/{id}/results': {
          status: 200,
          body: [
            {
              id: '0192f1a0-0000-7000-8000-0000000005a2',
              fixtureId: FIXTURE_1,
              revisionNo: 1,
              status: 'official',
              classification: 'completed',
              homeScore: 2,
              awayScore: 1,
              submittedBy: {
                kind: 'staff',
                accountId: null,
                personId: null,
                actorLabel: 'Referee',
              },
              submittedAt: '2026-10-24T12:00:00.000Z',
            },
          ],
        },
      }),
    });
    render(app.at(`${BASE}/report`));
    const note = await screen.findByTestId('report-official');
    expect(note).toHaveTextContent(/result of this match is official/);
    expect(within(note).getByRole('link', { name: 'Results review' })).toHaveAttribute(
      'href',
      `/leagues/fixtures/${FIXTURE_1}/results`,
    );
    expect(screen.queryByRole('form', { name: 'Match report' })).not.toBeInTheDocument();
  });

  it('keeps the report offline and disables submitting', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes([workspaceItem(FIXTURE_ASSIGNMENT, [])], {
        'GET /fixtures/{id}/results': { status: 200, body: [] },
      }),
    });
    render(app.at(`${BASE}/report`));
    const form = await screen.findByRole('form', { name: 'Match report' });
    await user.click(within(form).getByRole('radio', { name: 'Forfeit' }));
    act(() => app.connectivity.set(false));
    expect(within(form).getByRole('button', { name: 'Submit report' })).toBeDisabled();
    expect(within(form).getByRole('radio', { name: 'Forfeit' })).toBeChecked();
    expect(within(form).getByText(/Submitting needs a connection\./)).toBeInTheDocument();
  });
});

describe('SCR-W-05 MatchReportScreen (SubmitResultBody rules)', () => {
  beforeEach(() => window.localStorage.clear());

  it('SPK-UX-007 / SPK-RESULT-002: the scoreboard "+" and "−" set the typed score field, never below zero, and a yellow card can be started in one tap', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes([workspaceItem(FIXTURE_ASSIGNMENT, [])], {
        'GET /fixtures/{id}/results': { status: 200, body: [] },
      }),
    });
    render(app.at(`${BASE}/report`));
    const form = await screen.findByRole('form', { name: 'Match report' });
    await user.click(within(form).getByRole('radio', { name: 'Completed' }));
    const lower = within(form).getByRole('button', { name: 'Lower Red score' });
    expect(lower).toBeDisabled();
    await user.click(within(form).getByRole('button', { name: 'Raise Red score' }));
    await user.click(within(form).getByRole('button', { name: 'Raise Red score' }));
    await user.click(within(form).getByRole('button', { name: 'Raise Blue score' }));
    expect(within(form).getByLabelText('Red score')).toHaveValue('2');
    expect(within(form).getByLabelText('Blue score')).toHaveValue('1');
    await user.click(lower);
    expect(within(form).getByLabelText('Red score')).toHaveValue('1');
    expect(app.fake.requests.some((r) => r.method === 'POST')).toBe(false);
  });

  it('SPK-RESULT-002: a forfeit report asks who forfeited, says the score the rule set records and sends no score', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes([workspaceItem(FIXTURE_ASSIGNMENT, [])], {
        'GET /fixtures/{id}/results': { status: 200, body: [] },
        'GET /fixtures/{id}': {
          status: 200,
          body: { id: FIXTURE_1, forfeitScore: { scoreFor: 3, scoreAgainst: 0 } },
        },
        'POST /fixtures/{id}/results': {
          status: 201,
          body: {
            id: '0192f1a0-0000-7000-8000-0000000005a2',
            fixtureId: FIXTURE_1,
            revisionNo: 1,
            status: 'submitted',
            classification: 'forfeit',
            homeScore: 3,
            awayScore: 0,
            submittedBy: { kind: 'staff', accountId: null, personId: null, actorLabel: 'Referee' },
            submittedAt: '2026-10-24T12:00:00.000Z',
          },
        },
      }),
    });
    render(app.at(`${BASE}/report`));
    const form = await screen.findByRole('form', { name: 'Match report' });
    await user.click(within(form).getByRole('radio', { name: 'Forfeit' }));
    await user.click(within(form).getByRole('button', { name: 'Submit report' }));
    expect(within(form).getByText('Choose the team that forfeited.')).toBeInTheDocument();
    expect(within(form).queryByLabelText('Red score')).toBeNull();
    const team = within(form).getByLabelText('Team that forfeited');
    await user.selectOptions(team, within(team).getAllByRole('option')[2] as HTMLOptionElement);
    expect(await within(form).findByText('Recorded as 3–0 to Red.')).toBeInTheDocument();
    await user.click(within(form).getByRole('button', { name: 'Submit report' }));
    await within(form).findByTestId('command-success');
    const post = app.fake.requests.find(
      (r) => r.route === '/fixtures/{id}/results' && r.method === 'POST',
    );
    expect(post?.body).toMatchObject({ classification: 'forfeit' });
    expect(post?.body).not.toHaveProperty('homeScore');
    expect((post?.body as { forfeitingEntryId?: string }).forfeitingEntryId).toBeTruthy();
  });

  it('refuses an abandonment minute over 200 with an announced message', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes([workspaceItem(FIXTURE_ASSIGNMENT, [])], {
        'GET /fixtures/{id}/results': { status: 200, body: [] },
      }),
    });
    render(app.at(`${BASE}/report`));
    const form = await screen.findByRole('form', { name: 'Match report' });
    await user.click(within(form).getByRole('radio', { name: 'Abandoned' }));
    await user.type(within(form).getByLabelText('Minute the match stopped'), '250');
    await user.type(within(form).getByLabelText('Reason for abandonment'), 'Lightning');
    await user.click(within(form).getByRole('button', { name: 'Submit report' }));
    expect(within(form).getByRole('alert')).toHaveTextContent('(0 to 200)');
    expect(app.fake.requests.some((r) => r.method === 'POST')).toBe(false);
  });
});

describe('SCR-W-04 / SCR-W-09 for a coach who may not read child records', () => {
  beforeEach(() => window.localStorage.clear());

  const coachMe = () => {
    const me = oneFacilityMe();
    me.body.principal.staffRoles = ['coach'];
    return me;
  };
  const presentAttendance = {
    status: 200,
    body: {
      activity: {
        type: 'session',
        id: SESSION_1,
        offeringId: OFFERING,
        sessionId: SESSION_1,
        eventId: null,
      },
      people: [
        {
          personId: CHILD_1,
          effectiveState: 'present',
          status: 'recorded',
          currentObservationIds: [],
          history: [],
        },
      ],
    },
  };

  it('SCR-W-09: a present child stays offered for release with a reference when the name is not readable', async () => {
    const app = createTestApp({
      routes: routes([workspaceItem(SESSION_ASSIGNMENT, [])], {
        'GET /me': coachMe(),
        // The names read leaves out a child the coach may not view.
        'GET /person-names': personNames([]),
        'GET /attendance': presentAttendance,
      }),
    });
    render(app.at(`${BASE}/release`));
    expect(
      await screen.findByRole('radio', {
        name: `Participant, name not available (ref ${CHILD_1.slice(0, 8)})`,
      }),
    ).toBeInTheDocument();
    expect(screen.queryByText(/No child is recorded present or late/)).toBeNull();
  });
});

describe('SCR-W-06 not offered by the API', () => {
  beforeEach(() => window.localStorage.clear());

  it('SCR-W-06: messaging from the workspace says who writes to participants instead', async () => {
    const app = createTestApp({ routes: routes([workspaceItem(FIXTURE_ASSIGNMENT, [])]) });
    render(app.at(`${BASE}/message`));
    expect(
      await screen.findByText(/Ask the league or program manager to write to them/),
    ).toBeInTheDocument();
    expectNothingUndecided();
  });
});

describe('SCR-W-08 MyFeesScreen', () => {
  beforeEach(() => window.localStorage.clear());

  it('SPK-STAFF-006: submits an hourly fee for a completed assignment and never says "Paid"', async () => {
    const user = userEvent.setup();
    const completed = assignmentRecord({ status: 'completed' });
    const other = assignmentRecord({
      id: '0192f1a0-0000-7000-8000-0000000005b9',
      status: 'completed',
      targetTitle: 'U10 Gold v Green',
    });
    const app = createTestApp({
      routes: routes(
        [
          workspaceItem(completed, ['submit_fee']),
          workspaceItem(
            other,
            [],
            feeSubmission({
              status: 'exported',
              approvedAmountMinor: 3000,
              exportBatchId: '0192f1a0-0000-7000-8000-0000000005c1',
              exportedAt: '2026-10-24T08:00:00.000Z',
            }),
          ),
        ],
        { 'POST /fee-submissions': { status: 201, body: feeSubmission() } },
      ),
    });
    render(app.at('/workspace/fees'));
    const exported = await screen.findByRole('listitem', { name: 'U10 Gold v Green' });
    expect(within(exported).getByText('Exported')).toBeInTheDocument();
    expect(screen.queryByText(/\bPaid\b/)).toBeNull();
    const form = screen.getByRole('form', { name: 'Submit hours or a fee for U12 Red v Blue' });
    await user.click(within(form).getByRole('button', { name: 'Submit' }));
    expect(
      within(form).getByText('Enter the three-letter currency code, for example USD.'),
    ).toBeInTheDocument();
    await user.type(within(form).getByLabelText('Currency'), 'usd');
    await user.selectOptions(within(form).getByLabelText('Rate basis'), 'hourly');
    await user.type(within(form).getByLabelText('Rate per hour'), '20.00');
    await user.type(within(form).getByLabelText('Minutes worked'), '90');
    await user.type(within(form).getByLabelText('Amount submitted'), '30.00');
    await user.click(within(form).getByRole('button', { name: 'Submit' }));
    expect(await screen.findByTestId('command-success')).toHaveTextContent('Submitted');
    expect(
      app.fake.requests.find((r) => r.method === 'POST' && r.route === '/fee-submissions')?.body,
    ).toEqual({
      assignmentId: ASSIGNMENT_1,
      rateBasis: { kind: 'hourly', rateMinor: 2000, minutes: 90 },
      submittedAmountMinor: 3000,
      currency: 'USD',
    });
  });
});

describe('SCR-W-08 periods: no fee record drops off after the API default lookback', () => {
  beforeEach(() => window.localStorage.clear());

  const OLD_ASSIGNMENT = '0192f1a0-0000-7000-8000-0000000005d1';
  const ME_PERSON_ID = '0192f1a0-0000-7000-8000-0000000000dd';
  const FROM = workspaceHistoryFrom(TEST_NOW);

  it('SCR-W-08 empty (no completed assignments): reads an explicit period and names it', async () => {
    const app = createTestApp({
      routes: routes([], {
        'GET /fee-submissions': { status: 200, body: { items: [], nextCursor: null } },
      }),
    });
    render(app.at('/workspace/fees'));
    const since = formatHistoryStart(FROM);
    expect(
      await screen.findByRole('heading', { name: `No completed assignments since ${since}` }),
    ).toBeInTheDocument();
    // 180 days before 24 Oct 2026, at UTC midnight: never the API's 30-day default.
    expect(FROM).toBe('2026-04-27T00:00:00.000Z');
    expect(app.fake.requests.find((r) => r.route === '/me/assignments')?.query).toEqual({
      status: 'completed',
      from: FROM,
    });
    expect(
      await screen.findByRole('heading', { name: `No fee records before ${since}` }),
    ).toBeInTheDocument();
    expect(app.fake.requests.find((r) => r.route === '/fee-submissions')?.query).toMatchObject({
      personId: ME_PERSON_ID,
      order: 'desc',
    });
  });

  it('SPK-STAFF-006: an exported fee of an assignment that ended before the period is still listed with its status', async () => {
    const app = createTestApp({
      routes: routes([], {
        'GET /fee-submissions': {
          status: 200,
          body: {
            items: [
              feeSubmission({
                id: '0192f1a0-0000-7000-8000-0000000005d2',
                assignmentId: OLD_ASSIGNMENT,
                status: 'exported',
                approvedAmountMinor: 2500,
                exportBatchId: '0192f1a0-0000-7000-8000-0000000005d3',
                exportedAt: '2026-04-03T08:00:00.000Z',
              }),
            ],
            nextCursor: null,
          },
        },
        'GET /assignments': {
          status: 200,
          body: {
            items: [
              {
                ...assignmentRecord({
                  id: OLD_ASSIGNMENT,
                  status: 'completed',
                  targetTitle: 'U14 Spring final',
                  scheduledStart: '2026-03-01T18:00:00.000Z',
                  scheduledEnd: '2026-03-01T19:30:00.000Z',
                }),
                availableActions: [],
              },
            ],
            nextCursor: null,
          },
        },
      }),
    });
    render(app.at('/workspace/fees'));
    const record = await screen.findByRole('listitem', { name: 'U14 Spring final' });
    expect(within(record).getByText('Exported')).toBeInTheDocument();
    expect(within(record).getByText(/approved \$25\.00/)).toBeInTheDocument();
    expect(screen.queryByText(/\bPaid\b/)).toBeNull();
    // One bulk read of the viewer's own completed assignments before the period, never one per fee.
    expect(app.fake.requests.find((r) => r.route === '/assignments')?.query).toEqual({
      personId: ME_PERSON_ID,
      status: 'completed',
      to: FROM,
      limit: '200',
      order: 'desc',
    });
    expect(app.fake.requests.some((r) => r.route === '/assignments/{id}')).toBe(false);
  });

  it('R3-SCREEN-STATES-03 SCR-W-08: earlier fees are read newest first, the one nearest the period on top, older ones with "Load more", said on screen, each with its assignment from bulk reads', async () => {
    const user = userEvent.setup();
    const OLDEST = '0192f1a0-0000-7000-8000-0000000005e1';
    const NEAREST = '0192f1a0-0000-7000-8000-0000000005e2';
    const staffItem = (id: string, title: string, start: string) => ({
      ...assignmentRecord({
        id,
        status: 'completed',
        targetTitle: title,
        scheduledStart: start,
        scheduledEnd: start.replace('T18', 'T19'),
      }),
      availableActions: [],
    });
    const app = createTestApp({
      routes: routes([], {
        // Read with order=desc: the fee nearest the period first, the oldest on the second page.
        'GET /fee-submissions': (request) =>
          request.query.cursor === 'fees-2'
            ? fakeResponse(200, {
                items: [
                  feeSubmission({
                    id: '0192f1a0-0000-7000-8000-0000000005e3',
                    assignmentId: OLDEST,
                    status: 'exported',
                    approvedAmountMinor: 2500,
                    exportBatchId: '0192f1a0-0000-7000-8000-0000000005d3',
                    exportedAt: '2026-02-03T08:00:00.000Z',
                    submittedAt: '2026-02-01T20:00:00.000Z',
                  }),
                ],
                nextCursor: null,
              })
            : fakeResponse(200, {
                items: [
                  feeSubmission({
                    id: '0192f1a0-0000-7000-8000-0000000005e4',
                    assignmentId: NEAREST,
                    status: 'approved',
                    approvedAmountMinor: 2500,
                    submittedAt: '2026-04-25T20:00:00.000Z',
                  }),
                ],
                nextCursor: 'fees-2',
              }),
        // The assignments, also newest first and paged.
        'GET /assignments': (request) =>
          request.query.cursor === 'assignments-2'
            ? fakeResponse(200, {
                items: [staffItem(OLDEST, 'U14 Winter cup', '2026-01-31T18:00:00.000Z')],
                nextCursor: null,
              })
            : fakeResponse(200, {
                items: [staffItem(NEAREST, 'U14 Spring semi-final', '2026-04-24T18:00:00.000Z')],
                nextCursor: 'assignments-2',
              }),
      }),
    });
    render(app.at('/workspace/fees'));
    const list = await screen.findByRole('list', { name: 'Earlier fee records' });
    const nearest = await within(list).findByRole('listitem', { name: 'U14 Spring semi-final' });
    expect(within(nearest).getByText('Approved')).toBeInTheDocument();
    expect(screen.getByTestId('earlier-fees-order')).toHaveTextContent(
      `Newest first: the records nearest ${formatHistoryStart(FROM)} come first, older ones follow with “Load more”.`,
    );
    for (const route of ['/fee-submissions', '/assignments']) {
      expect(app.fake.requests.find((r) => r.route === route)?.query.order).toBe('desc');
    }
    // The first page's fee has its assignment: the next page of assignments is not read yet.
    expect(app.fake.requests.filter((r) => r.route === '/assignments')).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: 'Load more fee records' }));
    expect(
      await within(list).findByRole('listitem', { name: 'U14 Winter cup' }),
    ).toBeInTheDocument();
    // Listed newest first, as the screen says: the record nearest the period stays on top.
    expect(Array.from(list.children).map((li) => li.getAttribute('aria-label'))).toEqual([
      'U14 Spring semi-final',
      'U14 Winter cup',
    ]);
    expect(screen.getByTestId('earlier-fees-order')).not.toHaveTextContent('Load more');
    // Its assignment came from the next page of the bulk read, never from one read per fee.
    const reads = app.fake.requests.filter((r) => r.route === '/assignments');
    expect(reads.map((r) => r.query.cursor)).toEqual([undefined, 'assignments-2']);
    expect(app.fake.requests.some((r) => r.route === '/assignments/{id}')).toBe(false);
  });

  it('SCR-W-08: when the assignments of earlier fees cannot be read, the fee records stay listed and the failure is shown with its code', async () => {
    const app = createTestApp({
      routes: routes([], {
        'GET /fee-submissions': {
          status: 200,
          body: {
            items: [
              feeSubmission({
                id: '0192f1a0-0000-7000-8000-0000000005d2',
                assignmentId: OLD_ASSIGNMENT,
                status: 'exported',
                approvedAmountMinor: 2500,
                exportBatchId: '0192f1a0-0000-7000-8000-0000000005d3',
                exportedAt: '2026-04-03T08:00:00.000Z',
              }),
            ],
            nextCursor: null,
          },
        },
        'GET /assignments': () => fakeResponse(503, apiErrorBody('INTERNAL_ERROR')),
      }),
    });
    render(app.at('/workspace/fees'));
    const record = await screen.findByRole('listitem', {
      name: `Assignment ${OLD_ASSIGNMENT.slice(0, 8)}`,
    });
    expect(within(record).getByText('Exported')).toBeInTheDocument();
    const alert = await screen.findByText(/The assignments of these fee records could not be read/);
    expect(alert.closest('[role="alert"]')).toHaveTextContent('INTERNAL_ERROR');
  });

  it('opens an assignment older than the default lookback from the workspace history', async () => {
    const older = workspaceItem(
      assignmentRecord({ status: 'completed', targetTitle: 'U14 Spring final' }),
      [],
    );
    const app = createTestApp({
      routes: {
        ...routes([]),
        'GET /me/assignments': (request) =>
          fakeResponse(200, {
            evaluatedAt: TEST_NOW.toISOString(),
            items: request.query.from === FROM ? [older] : [],
          }),
      },
    });
    render(app.at(BASE));
    expect(
      await screen.findByRole('heading', { name: 'U14 Spring final', level: 2 }),
    ).toBeInTheDocument();
  });
});

describe('SCR-W-09 WorkspaceReleaseScreen', () => {
  beforeEach(() => window.localStorage.clear());

  it('lists the children present in the coach’s session for release', async () => {
    const app = createTestApp({
      routes: routes([workspaceItem(SESSION_ASSIGNMENT, [])], {
        'GET /attendance': {
          status: 200,
          body: {
            activity: {
              type: 'session',
              id: SESSION_1,
              offeringId: OFFERING,
              sessionId: SESSION_1,
              eventId: null,
            },
            people: [
              {
                personId: CHILD_1,
                effectiveState: 'present',
                status: 'recorded',
                currentObservationIds: [],
                history: [],
              },
            ],
          },
        },
      }),
    });
    render(app.at(`${BASE}/release`));
    expect(await screen.findByRole('radio', { name: 'Alex Rivera' })).toBeInTheDocument();
    expect(app.fake.requests.some((r) => r.route === '/visits')).toBe(false);
  });

  it('DEC-075: with the pickup check off the page is not there and the assignment does not offer it', async () => {
    const off = () =>
      createTestApp({
        routes: routes([workspaceItem(SESSION_ASSIGNMENT, [])], {
          'GET /me/permissions': mePermissions(),
        }),
      });
    const page = render(off().at(`${BASE}/release`));
    expect(await screen.findByText('Not available')).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(/pick ?up|supervised release/i);
    page.unmount();
    render(off().at(BASE));
    expect(await screen.findByRole('link', { name: 'Record attendance' })).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(/pick ?up|supervised release/i);
  });
});

describe('SCR-W-05 cards from the match sheet (CMP-06)', () => {
  beforeEach(() => window.localStorage.clear());

  const PLAYER = '0192f1a0-0000-7000-8000-0000000007a1';
  const sheet = {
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
            personId: PLAYER,
            displayName: 'Jo Park',
            jerseyNumber: 7,
            playingStatus: 'active',
            roles: ['captain'],
          },
        ],
      },
      { entryId: '0192f1a0-0000-7000-8000-0000000004a2', teamName: 'Blue', players: [] },
    ],
  };

  it('SPK-DISC-001: records a card against a player of the match sheet', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes([workspaceItem(FIXTURE_ASSIGNMENT, [])], {
        'GET /fixtures/{id}/results': { status: 200, body: [] },
        'GET /fixtures/{id}/match-sheet': { status: 200, body: sheet },
        'POST /fixtures/{id}/results': {
          status: 201,
          body: {
            id: '0192f1a0-0000-7000-8000-0000000005a3',
            fixtureId: FIXTURE_1,
            revisionNo: 1,
            status: 'submitted',
            classification: 'completed',
            homeScore: 1,
            awayScore: 0,
            submittedBy: { kind: 'staff', accountId: null, personId: null, actorLabel: 'Referee' },
            submittedAt: '2026-10-24T12:00:00.000Z',
          },
        },
      }),
    });
    render(app.at(`${BASE}/report`));
    const form = await screen.findByRole('form', { name: 'Match report' });
    await user.click(await within(form).findByRole('button', { name: 'Add a card' }));
    await user.click(within(form).getByRole('radio', { name: 'Completed' }));
    await user.type(within(form).getByLabelText('Red score'), '1');
    await user.type(within(form).getByLabelText('Blue score'), '0');
    await user.click(within(form).getByRole('button', { name: 'Submit report' }));
    expect(
      within(form).getByText('Each card needs a team, a player and a kind.'),
    ).toBeInTheDocument();
    expect(app.fake.requests.some((r) => r.method === 'POST')).toBe(false);
    await user.selectOptions(within(form).getByLabelText('Card 1 team'), sheet.sides[0]!.entryId);
    await user.selectOptions(within(form).getByLabelText('Card 1 player'), PLAYER);
    await user.selectOptions(within(form).getByLabelText('Card 1 kind'), 'yellow');
    await user.type(within(form).getByLabelText('Card 1 minute (optional)'), '34');
    await user.click(within(form).getByRole('button', { name: 'Submit report' }));
    await within(form).findByTestId('command-success');
    const post = app.fake.requests.find(
      (r) => r.route === '/fixtures/{id}/results' && r.method === 'POST',
    );
    expect((post?.body as { cards: unknown[] }).cards).toEqual([
      {
        teamEntryId: sheet.sides[0]!.entryId,
        personId: PLAYER,
        kind: 'yellow',
        minute: 34,
      },
    ]);
  });

  it('offers no card on a captain’s view without person ids', async () => {
    const app = createTestApp({
      routes: routes([workspaceItem(FIXTURE_ASSIGNMENT, [])], {
        'GET /fixtures/{id}/results': { status: 200, body: [] },
        'GET /fixtures/{id}/match-sheet': {
          status: 200,
          body: {
            ...sheet,
            view: 'captain',
            sides: sheet.sides.map((side) => ({
              ...side,
              players: side.players.map((p) => ({
                ...p,
                personId: null,
                playingStatus: null,
                roles: [],
              })),
            })),
          },
        },
      }),
    });
    render(app.at(`${BASE}/report`));
    const form = await screen.findByRole('form', { name: 'Match report' });
    expect(await within(form).findByText('Cards are not available')).toBeInTheDocument();
    expect(within(form).queryByRole('button', { name: 'Add a card' })).toBeNull();
  });

  it('SPK-UX-008: a failed player-list read is an error with its code and Try again, not a restriction', async () => {
    const user = userEvent.setup();
    let failing = true;
    const app = createTestApp({
      routes: routes([workspaceItem(FIXTURE_ASSIGNMENT, [])], {
        'GET /fixtures/{id}/results': { status: 200, body: [] },
        'GET /fixtures/{id}/match-sheet': () =>
          failing
            ? fakeResponse(
                503,
                apiErrorBody('INTEGRATION_UNAVAILABLE', { nextAction: 'retry_later' }),
              )
            : fakeResponse(200, sheet),
      }),
    });
    render(app.at(`${BASE}/report`));
    const form = await screen.findByRole('form', { name: 'Match report' });
    const cards = await within(form).findByRole('group', { name: 'Cards' });
    expect(within(cards).getByTestId('state-error')).toHaveTextContent('INTEGRATION_UNAVAILABLE');
    expect(within(form).queryByText('Cards are not available')).toBeNull();
    failing = false;
    await user.click(within(cards).getByRole('button', { name: 'Try again' }));
    expect(await within(form).findByRole('button', { name: 'Add a card' })).toBeInTheDocument();
  });

  it('shows the player list loading, not "not available", while it is read', async () => {
    const app = createTestApp({
      routes: routes([workspaceItem(FIXTURE_ASSIGNMENT, [])], {
        'GET /fixtures/{id}/results': { status: 200, body: [] },
        // Never answers within the test: the read stays in flight.
        'GET /fixtures/{id}/match-sheet': () => new Promise<Response>(() => undefined),
      }),
    });
    render(app.at(`${BASE}/report`));
    const form = await screen.findByRole('form', { name: 'Match report' });
    expect(
      await within(form).findByRole('progressbar', { name: 'Loading the player list' }),
    ).toBeInTheDocument();
    expect(within(form).queryByText('Cards are not available')).toBeNull();
  });
});

describe('SCR-W-09 collector check (ENT-02)', () => {
  beforeEach(() => window.localStorage.clear());

  it('SPK-AT-016: the coach checks the collector by pass before recording; a pass without authority names nobody', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes([workspaceItem(SESSION_ASSIGNMENT, [])], {
        'GET /attendance': {
          status: 200,
          body: {
            activity: {
              type: 'session',
              id: SESSION_1,
              offeringId: OFFERING,
              sessionId: SESSION_1,
              eventId: null,
            },
            people: [
              {
                personId: CHILD_1,
                givenName: 'Alex',
                familyName: 'Rivera',
                displayName: 'Alex Rivera',
                effectiveState: 'present',
                status: 'recorded',
                currentObservationIds: [],
                history: [],
              },
            ],
          },
        },
        'POST /releases/collector-checks': {
          status: 200,
          body: {
            mayCollect: false,
            collector: null,
            checkedAt: '2026-10-24T12:00:00.000Z',
            restrictions: [],
          },
        },
      }),
    });
    render(app.at(`${BASE}/release`));
    await user.click(await screen.findByRole('radio', { name: 'Alex Rivera' }));
    await user.type(
      screen.getByLabelText("Collecting person's pass reference"),
      'spp_0123456789abcdef',
    );
    await user.click(screen.getByRole('button', { name: 'Check the collector' }));
    expect(await screen.findByText('Not confirmed to collect Alex Rivera')).toBeInTheDocument();
    const check = app.fake.requests.find((r) => r.route === '/releases/collector-checks');
    expect(check?.body).toMatchObject({
      activity: { type: 'session', offeringId: OFFERING, sessionId: SESSION_1 },
      participantPersonId: CHILD_1,
    });
    // The desk-only pass scan is never used from the workspace.
    expect(app.fake.requests.some((r) => r.route === '/passes/scan')).toBe(false);
  });

  it('shows a refused check (not the assigned coach) as not available', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes([workspaceItem(SESSION_ASSIGNMENT, [])], {
        'GET /attendance': {
          status: 200,
          body: {
            activity: {
              type: 'session',
              id: SESSION_1,
              offeringId: OFFERING,
              sessionId: SESSION_1,
              eventId: null,
            },
            people: [
              {
                personId: CHILD_1,
                givenName: 'Alex',
                familyName: 'Rivera',
                displayName: 'Alex Rivera',
                effectiveState: 'late',
                status: 'recorded',
                currentObservationIds: [],
                history: [],
              },
            ],
          },
        },
        'POST /releases/collector-checks': () =>
          fakeResponse(404, apiErrorBody('NOT_FOUND', { nextAction: 'verify_reference' })),
      }),
    });
    render(app.at(`${BASE}/release`));
    await user.click(await screen.findByRole('radio', { name: 'Alex Rivera' }));
    await user.type(
      screen.getByLabelText("Collecting person's pass reference"),
      'spp_0123456789abcdef',
    );
    await user.click(screen.getByRole('button', { name: 'Check the collector' }));
    const unavailable = await screen.findByTestId('command-unavailable');
    expect(unavailable).toHaveTextContent('This check is not available');
    expect(getErrorCode(unavailable, 'NOT_FOUND')).toBeInTheDocument();
  });
});
