/**
 * SCR-S-29 Session attendance and corrections: SPK-ENTRY-005 (corrections are new observations
 * with actor, time and a required reason), SPK-ENTRY-008 (counts are not verified occupancy),
 * conflicts kept for review, protected NOT_FOUND shown as not available, §4.15 offline queueing.
 */
import {
  apiErrorBody,
  fakeResponse,
  type FakeHandler,
  type FakeRequest,
} from '@sportspark/api-client/testing';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  OFFLINE_QUEUE_STORAGE_KEY,
  type OfflineQueueState,
} from '../../../features/operations/offline/queue';
import {
  ADULT,
  CHILD_1,
  CHILD_2,
  OFFERING,
  SESSION_1,
  actor,
  nameEntry,
  oneFacilityMe,
  personNames,
  syncBatch,
} from '../../../features/operations/testing';
import { FACILITY_A, TEST_NOW, createTestApp, mePermissions } from '../../../testing/test-app';

const OBS_1 = '0192f1a0-0000-7000-8000-0000000000a1';
const OBS_2 = '0192f1a0-0000-7000-8000-0000000000a2';
const SESSION_URL = `/arrival/attendance?type=session&offeringId=${OFFERING}&sessionId=${SESSION_1}`;

function observation(
  id: string,
  personId: string,
  state: string,
  extra: Record<string, unknown> = {},
) {
  return {
    id,
    facilityId: FACILITY_A,
    personId,
    activity: {
      type: 'session',
      id: SESSION_1,
      offeringId: OFFERING,
      sessionId: SESSION_1,
      eventId: null,
    },
    observedState: state,
    observedAt: '2026-10-24T11:00:00.000Z',
    receivedAt: '2026-10-24T11:00:00.000Z',
    source: 'online',
    deviceId: null,
    clientObservationId: null,
    syncBatchId: null,
    snapshotReference: null,
    snapshotTakenAt: null,
    flags: [],
    correctsObservationId: null,
    correctionReason: null,
    recordedBy: actor(),
    correctedByObservationId: null,
    ...extra,
  };
}

function attendance(people: unknown[]) {
  return {
    status: 200,
    body: {
      activity: {
        type: 'session',
        id: SESSION_1,
        offeringId: OFFERING,
        sessionId: SESSION_1,
        eventId: null,
      },
      people,
    },
  };
}

const ALEX_PRESENT = {
  personId: CHILD_1,
  // ENT-01: the attendance read names its people.
  givenName: 'Alex',
  familyName: 'Rivera',
  displayName: 'Alex Rivera',
  effectiveState: 'present',
  status: 'recorded',
  currentObservationIds: [OBS_1],
  history: [observation(OBS_1, CHILD_1, 'present')],
};

function routes(extra: Record<string, FakeHandler> = {}): Record<string, FakeHandler> {
  return {
    'GET /me': oneFacilityMe(),
    // The desk holds the whole-session lists the panel falls back to when the attendance read
    // does not name who is expected (tour issue 3-2).
    'GET /me/permissions': mePermissions({
      staffRoles: ['front_desk'],
      actions: ['enrollment.read_enrollment', 'enrollment.read_capacity'],
    }),
    'GET /attendance': attendance([ALEX_PRESENT]),
    'GET /enrollments': {
      status: 200,
      body: { items: [{ participantPersonId: CHILD_1 }], nextCursor: null },
    },
    'GET /session-bookings': { status: 200, body: [{ participantPersonId: CHILD_2 }] },
    'GET /offerings/{id}/sessions': {
      status: 200,
      body: [
        {
          id: SESSION_1,
          offeringId: OFFERING,
          title: 'Junior skills',
          scheduledStart: '2026-10-24T16:00:00.000Z',
          scheduledEnd: '2026-10-24T17:00:00.000Z',
        },
      ],
    },
    // Blake is expected (a session booking) without an attendance record: named by the names read.
    'GET /person-names': personNames([nameEntry(CHILD_2, 'Blake', 'Rivera')]),
    'GET /sessions': { status: 200, body: { items: [], nextCursor: null } },
    ...extra,
  };
}

describe('SCR-S-29 SessionAttendanceScreen', () => {
  beforeEach(() => window.localStorage.clear());

  it('lists expected participants with their state and records a first observation', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'POST /attendance-observations': {
          status: 201,
          body: {
            observation: observation(OBS_2, CHILD_2, 'present'),
            duplicate: false,
            conflict: null,
          },
        },
      }),
    });
    render(app.at(SESSION_URL));
    const list = await screen.findByRole('list', { name: 'Participants' });
    const alex = await within(list).findByRole('listitem', { name: 'Alex Rivera' });
    expect(within(alex).getByRole('button', { name: 'Present: Alex Rivera' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    const blake = await within(list).findByRole('listitem', { name: 'Blake Rivera' });
    expect(within(blake).getByText('Not recorded')).toBeInTheDocument();
    expect(screen.getByTestId('attendance-counts')).toHaveTextContent(
      'Present 1, late 0, left early 0, absent 0, not recorded 1. Observed attendance, not verified occupancy.',
    );
    expect(screen.getByRole('heading', { name: 'Attendance: Junior skills' })).toBeInTheDocument();

    await user.click(within(blake).getByRole('button', { name: 'Present: Blake Rivera' }));
    await waitFor(() =>
      expect(app.fake.requests.some((r) => r.route === '/attendance-observations')).toBe(true),
    );
    const post = app.fake.requests.find((r) => r.route === '/attendance-observations');
    expect(post?.body).toEqual({
      personId: CHILD_2,
      activity: { type: 'session', offeringId: OFFERING, sessionId: SESSION_1 },
      observedState: 'present',
    });
    expect(post?.headers['idempotency-key']).toBeTruthy();
    // The list refreshes rather than overwriting (concurrent observations stay visible).
    await waitFor(() =>
      expect(app.fake.requests.filter((r) => r.route === '/attendance')).toHaveLength(2),
    );
  });

  it('SPK-ENTRY-005: a change of state is a correction with a required reason, never an overwrite', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'POST /attendance-observations/{id}/corrections': {
          status: 201,
          body: {
            observation: observation(OBS_2, CHILD_1, 'absent', { correctsObservationId: OBS_1 }),
            duplicate: false,
            conflict: null,
          },
        },
      }),
    });
    render(app.at(SESSION_URL));
    const alex = await screen.findByRole('listitem', { name: 'Alex Rivera' });
    await user.click(within(alex).getByRole('button', { name: 'Absent: Alex Rivera' }));
    const form = await screen.findByRole('form', { name: 'Correct attendance for Alex Rivera' });
    expect(within(form).getByRole('radio', { name: 'Absent' })).toBeChecked();
    await user.click(within(form).getByRole('button', { name: 'Save correction' }));
    expect(within(form).getByText('A reason is required for a correction.')).toBeInTheDocument();
    expect(app.fake.requests.some((r) => r.route?.includes('corrections'))).toBe(false);

    await user.type(within(form).getByLabelText('Reason for the correction'), 'Marked by mistake');
    await user.click(within(form).getByRole('button', { name: 'Save correction' }));
    await waitFor(() =>
      expect(
        app.fake.requests.some((r) => r.route === '/attendance-observations/{id}/corrections'),
      ).toBe(true),
    );
    const correction = app.fake.requests.find(
      (r) => r.route === '/attendance-observations/{id}/corrections',
    );
    expect(correction?.params).toEqual({ id: OBS_1 });
    expect(correction?.body).toEqual({ observedState: 'absent', reason: 'Marked by mistake' });
    // No plain observation was written over the original.
    expect(app.fake.requests.some((r) => r.route === '/attendance-observations')).toBe(false);
  });

  it('SPK-IAM-001: a child without an emergency contact says so on the list, and "Call family" reads the numbers only when it is opened', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'GET /me/permissions': mePermissions({
          staffRoles: ['front_desk'],
          actions: [
            'enrollment.read_enrollment',
            'enrollment.read_capacity',
            'entry.read_participant_contacts',
          ],
        }),
        'GET /attendance/contact-flags': {
          status: 200,
          body: {
            items: [
              { personId: CHILD_1, hasEmergencyContact: true },
              { personId: CHILD_2, hasEmergencyContact: false },
            ],
          },
        },
        'GET /attendance/contacts': {
          status: 200,
          body: {
            personId: CHILD_2,
            guardians: [
              {
                personId: '0192f1a0-0000-7000-8000-0000000000d1',
                displayName: 'Sam Rivera',
                phone: '+15550100001',
                mayCollect: true,
                isGuardian: true,
              },
              {
                personId: '0192f1a0-0000-7000-8000-0000000000d2',
                displayName: 'Omar Example',
                phone: null,
                mayCollect: true,
                isGuardian: false,
              },
            ],
            emergencyContacts: [],
          },
        },
      }),
    });
    render(app.at(SESSION_URL));
    const blake = await screen.findByRole('listitem', { name: 'Blake Rivera' });
    expect(await within(blake).findByText('No emergency contact')).toBeInTheDocument();
    const alex = screen.getByRole('listitem', { name: 'Alex Rivera' });
    expect(within(alex).queryByText('No emergency contact')).toBeNull();
    // §4.14: the audited read waits until somebody needs the numbers.
    expect(app.fake.requests.some((r) => r.route === '/attendance/contacts')).toBe(false);
    await user.click(within(blake).getByRole('button', { name: 'Call family: Blake Rivera' }));
    expect(await within(blake).findByRole('link', { name: /Call Sam/ })).toHaveAttribute(
      'href',
      'tel:+15550100001',
    );
    // SPK-ENTRY-004: another adult the family named is not called the child's parent.
    const people = within(blake)
      .getAllByRole('listitem')
      .map((li) => li.textContent);
    expect(people[0]).toMatch(/Sam Rivera.*Parent or guardian/);
    expect(people[1]).toMatch(/Omar Example.*Named by the family, not a parent/);
    // DEC-075: while staff do not check who collects a child, nothing speaks of collecting.
    expect(within(blake).queryByText(/collect/)).toBeNull();
    expect(app.fake.requests.find((r) => r.route === '/attendance/contacts')?.query).toMatchObject({
      personId: CHILD_2,
    });
  });

  it('SPK-ENTRY-004, SPK-DISC-005: a child with an allergy says so on the attendance list; the note is read only when it is opened', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'GET /me/permissions': mePermissions({
          staffRoles: ['program_manager'],
          actions: [
            'enrollment.read_enrollment',
            'enrollment.read_capacity',
            'identity.read_care_notes',
          ],
        }),
        'GET /attendance/care-flags': {
          status: 200,
          body: { items: [{ personId: CHILD_2, kinds: ['allergy'], missingForms: [] }] },
        },
        'GET /attendance/care-notes': {
          status: 200,
          body: {
            personId: CHILD_2,
            notes: [
              { id: OBS_1, kind: 'allergy', body: 'Peanuts · severe', flagAtCheckIn: true },
              {
                id: OBS_2,
                kind: 'care_instruction',
                body: 'EpiPen in the bag',
                flagAtCheckIn: true,
              },
            ],
            readAt: '2026-10-23T12:00:00.000Z',
          },
        },
      }),
    });
    render(app.at(SESSION_URL));
    const blake = await screen.findByRole('listitem', { name: 'Blake Rivera' });
    expect(await within(blake).findByText('Allergy')).toBeInTheDocument();
    const alex = screen.getByRole('listitem', { name: 'Alex Rivera' });
    expect(within(alex).queryByText('Allergy')).toBeNull();
    // §4.14: the audited read waits until somebody opens the note.
    expect(app.fake.requests.some((r) => r.route === '/attendance/care-notes')).toBe(false);
    await user.click(within(blake).getByRole('button', { name: 'Care notes: Blake Rivera' }));
    expect(await within(blake).findByText('Peanuts · severe')).toBeInTheDocument();
    expect(within(blake).getByText('EpiPen in the bag')).toBeInTheDocument();
  });

  it('SPK-ENTRY-004, SPK-UX-008: when nobody can tell who has a care note, the list says so instead of showing no allergy', async () => {
    const user = userEvent.setup();
    let failing = true;
    const app = createTestApp({
      routes: routes({
        'GET /me/permissions': mePermissions({
          staffRoles: ['program_manager'],
          actions: [
            'enrollment.read_enrollment',
            'enrollment.read_capacity',
            'identity.read_care_notes',
          ],
        }),
        'GET /attendance/care-flags': () =>
          failing
            ? fakeResponse(500, apiErrorBody('INTERNAL_ERROR'))
            : fakeResponse(200, {
                items: [{ personId: CHILD_2, kinds: ['allergy'], missingForms: [] }],
              }),
      }),
    });
    render(app.at(SESSION_URL));
    expect(await screen.findByText('Care notes could not be read.')).toBeInTheDocument();
    failing = false;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    const blake = await screen.findByRole('listitem', { name: 'Blake Rivera' });
    expect(await within(blake).findByText('Allergy')).toBeInTheDocument();
    expect(screen.queryByText('Care notes could not be read.')).toBeNull();
  });

  it('SPK-ENTRY-001 / SPK-DISC-004: a league game lists the players of both teams, whose form is missing and who may not play, without a reason', async () => {
    const GAME = '019f5a10-0000-7000-8000-0000000000e1';
    const expected = (personId: string, given: string, player: Record<string, unknown>) => ({
      personId,
      givenName: given,
      familyName: 'Example',
      displayName: `${given} Example`,
      via: 'roster',
      enrollmentId: null,
      addons: [],
      player: { jerseyNumber: null, formsMissing: false, mayPlay: true, ...player },
    });
    const app = createTestApp({
      routes: routes({
        'GET /events/{id}': {
          status: 200,
          body: {
            id: GAME,
            title: 'Desert Foxes v Palo Verde',
            facilityId: FACILITY_A,
            timezone: 'America/Los_Angeles',
            scheduledStart: '2026-10-25T02:00:00.000Z',
            scheduledEnd: '2026-10-25T02:40:00.000Z',
          },
        },
        'GET /attendance': {
          status: 200,
          body: {
            activity: {
              type: 'event',
              id: GAME,
              offeringId: null,
              sessionId: null,
              eventId: GAME,
            },
            people: [],
            notComing: [],
            expected: [
              expected(ADULT, 'Avery', { teamName: 'Palo Verde', mayPlay: false }),
              expected(CHILD_1, 'Zoe', { teamName: 'Desert Foxes', jerseyNumber: 7 }),
              expected(CHILD_2, 'Blake', { teamName: 'Desert Foxes', formsMissing: true }),
            ],
          },
        },
      }),
    });
    render(app.at(`/arrival/attendance?type=event&eventId=${GAME}`));
    const list = await screen.findByRole('list', { name: 'Participants' });
    const rows = within(list).getAllByRole('listitem');
    expect(rows.map((r) => r.getAttribute('aria-label'))).toEqual([
      'Blake Example',
      'Zoe Example',
      'Avery Example',
    ]);
    expect(within(rows[0]!).getByText('Form missing')).toBeInTheDocument();
    expect(within(rows[1]!).getByText('Desert Foxes · No. 7')).toBeInTheDocument();
    expect(within(rows[1]!).queryByText(/Form missing|May not play/)).toBeNull();
    expect(within(rows[2]!).getByText('May not play')).toBeInTheDocument();
    expect(app.fake.requests.some((r) => r.route === '/enrollments')).toBe(false);
  });

  it('shows conflicting observations for review and offers to correct each one', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /attendance': attendance([
          {
            personId: CHILD_1,
            givenName: 'Alex',
            familyName: 'Rivera',
            displayName: 'Alex Rivera',
            effectiveState: null,
            status: 'conflict',
            currentObservationIds: [OBS_1, OBS_2],
            history: [
              observation(OBS_1, CHILD_1, 'present', { recordedBy: actor('Coach Kim') }),
              observation(OBS_2, CHILD_1, 'absent', {
                source: 'offline_sync',
                flags: ['conflict'],
              }),
            ],
          },
        ]),
      }),
    });
    render(app.at(SESSION_URL));
    const alex = await screen.findByRole('listitem', { name: 'Alex Rivera' });
    expect(within(alex).getByText('Conflicting observations: kept for review')).toBeInTheDocument();
    expect(
      within(alex).getByRole('button', { name: 'Correct the present observation of Alex Rivera' }),
    ).toBeInTheDocument();
    expect(
      within(alex).getByRole('button', { name: 'Correct the absent observation of Alex Rivera' }),
    ).toBeInTheDocument();
    expect(within(alex).getByText(/synchronised from an offline device/)).toBeInTheDocument();
  });

  it('shows a protected activity (NOT_FOUND) as not available', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /attendance': {
          status: 404,
          body: apiErrorBody('NOT_FOUND', { nextAction: 'verify_reference' }),
        },
      }),
    });
    render(app.at(SESSION_URL));
    expect(await screen.findByTestId('state-unavailable')).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Participants' })).toBeNull();
  });

  it('§4.15: queues a first observation offline against the cached roster; corrections need a connection', async () => {
    const user = userEvent.setup();
    const app = createTestApp({ routes: routes() });
    render(app.at(SESSION_URL));
    const blake = await screen.findByRole('listitem', { name: 'Blake Rivera' });
    const alex = screen.getByRole('listitem', { name: 'Alex Rivera' });
    act(() => app.connectivity.set(false));
    expect(within(alex).getByRole('button', { name: 'Absent: Alex Rivera' })).toBeDisabled();
    expect(within(alex).getByText('Corrections need a connection.')).toBeInTheDocument();
    await user.click(within(blake).getByRole('button', { name: 'Late: Blake Rivera' }));
    expect(
      await within(blake).findByText('Queued on this device: Late (not yet recorded)'),
    ).toBeInTheDocument();
    expect(app.fake.requests.some((r) => r.route === '/attendance-observations')).toBe(false);
    expect(screen.getAllByText('Showing information from just now.').length).toBeGreaterThan(0);
  });

  it('§4.15: the roster snapshot of a queued observation is dated by the service’s clock (Date header), not a device clock that runs ahead', async () => {
    const user = userEvent.setup();
    // The device clock reads 12:00; the service answered at 11:53 (the device runs 7 minutes fast).
    const app = createTestApp({
      routes: routes({
        'GET /attendance': () =>
          fakeResponse(200, attendance([ALEX_PRESENT]).body, {
            Date: 'Sat, 24 Oct 2026 11:53:00 GMT',
          }),
      }),
    });
    render(app.at(SESSION_URL));
    const blake = await screen.findByRole('listitem', { name: 'Blake Rivera' });
    act(() => app.connectivity.set(false));
    await user.click(within(blake).getByRole('button', { name: 'Late: Blake Rivera' }));
    await within(blake).findByText('Queued on this device: Late (not yet recorded)');
    const stored = JSON.parse(
      window.localStorage.getItem(OFFLINE_QUEUE_STORAGE_KEY) ?? '{}',
    ) as OfflineQueueState;
    expect(stored.pending[0]?.snapshot.takenAt).toBe('2026-10-24T11:53:00.000Z');
    // The observation is on the same clock: the device's 12:00 is the service's 11:53.
    expect(stored.pending[0]?.item.observedAt).toBe('2026-10-24T11:53:00.000Z');
  });

  /**
   * The API's own clock checks of a batch (apps/api entry offline-sync.service, tolerance 5
   * minutes): a snapshot after its receipt is refused; an item after its receipt or before the
   * snapshot is rejected.
   */
  function clockCheckingSync(serviceNow: () => Date, outcomes: string[]) {
    const tolerance = 5 * 60_000;
    return (request: FakeRequest) => {
      const body = request.body as {
        snapshot: { takenAt: string };
        items: { clientObservationId: string; kind: string; observedAt: string }[];
      };
      const received = serviceNow().getTime();
      const snapshotAt = Date.parse(body.snapshot.takenAt);
      if (snapshotAt > received + tolerance) {
        outcomes.push('refused: snapshot_in_future');
        return fakeResponse(
          400,
          apiErrorBody('VALIDATION_FAILED', { details: { code: 'snapshot_in_future' } }),
        );
      }
      const items = body.items.map((i) => {
        const at = Date.parse(i.observedAt);
        const reason =
          at > received + tolerance
            ? 'observed_in_future'
            : at < snapshotAt - tolerance
              ? 'observed_before_snapshot'
              : null;
        outcomes.push(reason ?? 'accepted');
        return {
          clientObservationId: i.clientObservationId,
          kind: i.kind,
          outcome: reason ? 'rejected' : 'accepted',
          reason,
        };
      });
      return fakeResponse(201, syncBatch(items));
    };
  }

  it.each([
    ['10 minutes slow', 10],
    ['10 minutes fast', -10],
  ])(
    '§4.15 / SPK-AT-018: with a device clock %s, an observation queued offline is accepted by the service’s clock checks',
    async (_label, serviceAheadMinutes) => {
      const user = userEvent.setup();
      let device = TEST_NOW;
      const serviceNow = () => new Date(device.getTime() + serviceAheadMinutes * 60_000);
      const outcomes: string[] = [];
      const app = createTestApp({
        now: () => device,
        routes: routes({
          'GET /attendance': () =>
            fakeResponse(200, attendance([ALEX_PRESENT]).body, {
              Date: serviceNow().toUTCString(),
            }),
          'POST /offline-sync': clockCheckingSync(serviceNow, outcomes),
        }),
      });
      render(app.at(SESSION_URL));
      const blake = await screen.findByRole('listitem', { name: 'Blake Rivera' });
      act(() => app.connectivity.set(false));
      device = new Date(TEST_NOW.getTime() + 2 * 60_000);
      await user.click(within(blake).getByRole('button', { name: 'Late: Blake Rivera' }));
      await within(blake).findByText('Queued on this device: Late (not yet recorded)');
      device = new Date(TEST_NOW.getTime() + 5 * 60_000);
      act(() => app.connectivity.set(true));
      await waitFor(() => expect(outcomes).toHaveLength(1));
      expect(outcomes).toEqual(['accepted']);
      const sent = app.fake.requests.find((r) => r.route === '/offline-sync')?.body as {
        snapshot: { takenAt: string };
        items: { observedAt: string }[];
      };
      // Both times are the service's: the roster read and the tap two minutes later.
      const serviceAtLoad = TEST_NOW.getTime() + serviceAheadMinutes * 60_000;
      expect(sent.snapshot.takenAt).toBe(new Date(serviceAtLoad).toISOString());
      expect(sent.items[0]?.observedAt).toBe(new Date(serviceAtLoad + 2 * 60_000).toISOString());
    },
  );

  it('lists today’s events to choose from when no activity is given', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /events': {
          status: 200,
          body: {
            items: [
              {
                id: '0192f1a0-0000-7000-8000-0000000000ee',
                facilityId: FACILITY_A,
                kind: 'game',
                title: 'U12 Red v Blue',
                scheduledStart: '2026-10-24T18:00:00.000Z',
                scheduledEnd: '2026-10-24T19:00:00.000Z',
                timezone: 'America/Los_Angeles',
                status: 'published',
              },
            ],
            nextCursor: null,
          },
        },
      }),
    });
    render(app.at('/arrival/attendance'));
    const link = await screen.findByRole('link', { name: 'U12 Red v Blue' });
    expect(link).toHaveAttribute(
      'href',
      '/arrival/attendance?type=event&eventId=0192f1a0-0000-7000-8000-0000000000ee',
    );
    const events = app.fake.requests.find((r) => r.route === '/events');
    expect(events?.query.facilityId).toBe(FACILITY_A);
    // SPK-SCHED-008: the facility-local day in the directory's zone (Los Angeles, PDT), local
    // midnight to local midnight, derived on the client; the Today feed is never read for it.
    expect(events?.query.start).toBe('2026-10-24T07:00:00.000Z');
    expect(events?.query.end).toBe('2026-10-25T07:00:00.000Z');
    expect(app.fake.requests.some((r) => r.route === '/today')).toBe(false);
  });

  it('CAT-01 / SPK-SCHED-008: lists today’s program sessions in the facility time zone to open', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /events': { status: 200, body: { items: [], nextCursor: null } },
        'GET /sessions': {
          status: 200,
          body: {
            items: [
              {
                sessionId: SESSION_1,
                offeringId: OFFERING,
                offeringName: 'Junior skills',
                sequence: 3,
                title: null,
                scheduledStart: '2026-10-24T16:00:00.000Z',
                scheduledEnd: '2026-10-24T17:00:00.000Z',
                status: 'scheduled',
                facilityId: FACILITY_A,
                timezone: 'America/Los_Angeles',
              },
            ],
            nextCursor: null,
          },
        },
      }),
    });
    render(app.at('/arrival/attendance'));
    const sessions = await screen.findByRole('list', { name: 'Sessions today' });
    const link = within(sessions).getByRole('link', { name: 'Junior skills, session 3' });
    expect(link).toHaveAttribute(
      'href',
      `/arrival/attendance?type=session&offeringId=${OFFERING}&sessionId=${SESSION_1}`,
    );
    // Shown in the facility zone (PDT), not the device zone.
    expect(within(sessions).getByText(/9:00 AM (GMT-7|PDT)/)).toBeInTheDocument();
    const read = app.fake.requests.find((r) => r.route === '/sessions');
    expect(read?.query).toMatchObject({ facilityId: FACILITY_A, status: 'scheduled' });
  });

  it('shows today’s sessions as not available when the session list is refused', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /events': { status: 200, body: { items: [], nextCursor: null } },
        'GET /sessions': () => fakeResponse(403, apiErrorBody('ACCESS_DENIED')),
      }),
    });
    render(app.at('/arrival/attendance'));
    expect(await screen.findByTestId('state-unavailable')).toBeInTheDocument();
    expect(await screen.findByText('No activity in progress')).toBeInTheDocument();
  });
});
