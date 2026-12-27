/**
 * Staff S 2a / S 3c / S 3d, the arrival desk: SPK-ENTRY-004 (one verdict per person from the
 * scan's arrival checks), SPK-ENTRY-001 / SPK-AT-015 (separate arrival, check-in and attendance
 * records for the people actually checked in), SPK-REG-011 (the parent signs on the tablet, staff
 * never sign) and §4.15 / SPK-AT-018 (offline check-ins queue on the device, show on the rail
 * badge and replay in order once the connection is back).
 */
import { apiErrorBody, type FakeRequest } from '@sportspark/api-client/testing';
import { onlineManager } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ADULT,
  CHECKIN_1,
  CHILD_1,
  CHILD_2,
  OFFERING,
  PASS,
  SESSION_1,
  SESSION_2,
  VISIT_1,
  checkin,
  oneFacilityMe,
  scanPerson,
  sessionActivity,
  syncBatch,
  visit,
} from '../../../../features/operations/testing';
import { FACILITY_A, MENU_READS, createTestApp, mePermissions } from '../../../../testing/test-app';
import { getErrorCode } from '../../../../testing/error-code';

const REFERENCE = 'spp_0123456789abcdef0123';
/**
 * 8:30 AM at the facility (Los Angeles): the children's 9:00 sessions start within the hour, so
 * the desk acts on them now (tour issue 2-4: a session later in the day is left out by default).
 */
const DESK_NOW = () => new Date('2026-10-24T15:30:00.000Z');
const POLICY_VERSION = '0192f1a0-0000-7000-8000-0000000000b9';

const waiverIssue = {
  code: 'waiver_missing',
  severity: 'blocking',
  message: '"Liability waiver" has not been accepted for this participant.',
  nextAction: 'accept_waiver',
  reference: { type: 'policy_version', id: POLICY_VERSION },
};
const notOnSite = {
  code: 'not_on_site',
  severity: 'warning',
  message: 'No facility arrival is recorded for this person.',
  nextAction: 'record_arrival',
  reference: null,
};

/** Sam (adult, no session), Alex (cleared, 9:00) and Blake (not cleared: waiver, 9:00). */
function deskScan(options: { blakeBlocked?: boolean; blocker?: object } = {}) {
  const blocked = options.blakeBlocked ?? true;
  const blocker = options.blocker ?? waiverIssue;
  return {
    pass: { id: PASS, holderKind: 'household' },
    facilityId: FACILITY_A,
    scannedAt: '2026-10-24T12:00:00.000Z',
    window: { start: '2026-10-24T07:00:00.000Z', end: '2026-10-25T07:00:00.000Z' },
    people: [
      { ...scanPerson(ADULT, 'Sam', 'adult', 'household_member'), careNotes: [] },
      {
        ...scanPerson(CHILD_1, 'Alex', 'child', 'household_member', [
          { ...sessionActivity(SESSION_1, 'Junior skills'), issues: [notOnSite] },
        ]),
        careNotes: [
          { id: '0192f1a0-0000-7000-8000-0000000000c9', kind: 'allergy', body: 'Peanuts' },
        ],
      },
      {
        ...scanPerson(CHILD_2, 'Blake', 'child', 'household_member', [
          {
            ...sessionActivity(SESSION_2, 'Mini kickers'),
            issues: blocked ? [blocker, notOnSite] : [notOnSite],
          },
        ]),
        careNotes: [],
      },
    ],
    recorded: 'nothing',
    nextAction: 'select_arriving_people_and_sessions',
  };
}

function person(id: string, givenName: string, kind: 'adult' | 'child', dateOfBirth: string) {
  return {
    status: 200,
    body: {
      id,
      kind,
      givenName,
      familyName: 'Rivera',
      dateOfBirth,
      status: 'active',
      mergedIntoPersonId: null,
      revision: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      contactPoints: [],
    },
  };
}

/** Sam may complete forms for both children. */
function authorityOf(subject: string) {
  return {
    status: 200,
    body: {
      personId: subject,
      relationships: [],
      grants: [
        {
          grantId: `${subject.slice(0, -4)}g001`,
          relationshipId: '0192f1a0-0000-7000-8000-0000000000e9',
          relationshipKind: 'guardian',
          actorPersonId: ADULT,
          actorDisplayName: 'Sam Rivera',
          subjectPersonId: subject,
          subjectDisplayName: null,
          permission: 'complete_forms',
          source: 'staff',
          effectiveFrom: '2026-01-01T00:00:00.000Z',
          effectiveTo: null,
          revokedAt: null,
          status: 'effective',
          underReview: false,
          revision: 1,
        },
      ],
      households: [{ id: '0192f1a0-0000-7000-8000-0000000000f9', name: 'Rivera', memberCount: 3 }],
      pendingInvitations: [],
      accountLinked: false,
      claims: [],
    },
  };
}

function routes(extra: Record<string, unknown> = {}) {
  return {
    'GET /me': oneFacilityMe(),
    'POST /passes/scan': { status: 200, body: deskScan() },
    'GET /sessions': { status: 200, body: { items: [], nextCursor: null } },
    'GET /people/{id}': (request: { params: Record<string, string> }) => {
      const id = request.params['id'];
      const found =
        id === ADULT
          ? person(ADULT, 'Sam', 'adult', '1990-01-01')
          : id === CHILD_1
            ? person(CHILD_1, 'Alex', 'child', '2018-03-01')
            : person(CHILD_2, 'Blake', 'child', '2021-05-01');
      return new Response(JSON.stringify(found.body), { status: 200 });
    },
    'GET /people/{id}/authority': (request: { params: Record<string, string> }) =>
      new Response(JSON.stringify(authorityOf(request.params['id'] as string).body), {
        status: 200,
      }),
    ...extra,
  } as NonNullable<Parameters<typeof createTestApp>[0]>['routes'];
}

async function scan(user: ReturnType<typeof userEvent.setup>) {
  await user.type(await screen.findByLabelText('Name, phone or pass reference'), REFERENCE);
  await user.keyboard('{Enter}');
  return screen.findByRole('region', { name: /Rivera household/ });
}

const alexCard = () => screen.getByRole('article', { name: /^Alex Rivera/ });
const blakeCard = () => screen.getByRole('article', { name: /^Blake Rivera/ });

describe('S 2a arrival desk', () => {
  beforeEach(() => window.localStorage.clear());

  it('S 2a SPK-ENTRY-004: a scan answers one verdict per person with its session, and the blocking check in desk words', async () => {
    const user = userEvent.setup();
    const app = createTestApp({ now: DESK_NOW, routes: routes() });
    render(app.at('/arrival'));
    const household = await scan(user);

    expect(within(household).getByText(/Scanned Sam's pass · 3 people/)).toBeInTheDocument();
    expect(alexCard()).toHaveAccessibleName('Alex Rivera: Cleared');
    expect(within(alexCard()).getByText('✓ Cleared')).toBeInTheDocument();
    expect(within(alexCard()).getByText('9:00 AM')).toBeInTheDocument();
    expect(blakeCard()).toHaveAccessibleName('Blake Rivera: Not cleared');
    expect(within(blakeCard()).getByText('Liability waiver not signed')).toBeInTheDocument();
    expect(
      await within(blakeCard()).findByRole('button', { name: 'Sam signs on this tablet' }),
    ).toBeInTheDocument();
    // An adult without a session is listed, never checked in.
    expect(within(household).getByText('No activity')).toBeInTheDocument();
    // The primary button names exactly who it checks in: only the cleared.
    expect(screen.getByRole('button', { name: 'Check in Alex' })).toBeEnabled();
    expect(
      screen.getByText(
        'Blake can be checked in once the waiver is signed. It refreshes by itself.',
      ),
    ).toBeInTheDocument();
    // SPK-ENTRY-003: opening the family recorded nothing.
    expect(
      app.fake.requests.filter((r) => r.method === 'POST' && r.route !== '/passes/scan'),
    ).toEqual([]);
  });

  it('SPK-IAM-001: a child without an emergency contact gets a line that says so, and is checked in all the same', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      now: DESK_NOW,
      routes: routes({
        'GET /me/permissions': mePermissions({
          actions: [...MENU_READS, 'entry.read_participant_contacts'],
        }),
        'GET /attendance/contact-flags': (request: { queryAll?: Record<string, string[]> }) =>
          new Response(
            JSON.stringify({
              items: (request.queryAll?.['personIds'] ?? []).map((personId) => ({
                personId,
                hasEmergencyContact: personId !== CHILD_1,
              })),
            }),
            { status: 200 },
          ),
      }),
    });
    render(app.at('/arrival'));
    await scan(user);
    expect(await within(alexCard()).findByText(/No emergency contact\. Ask Alex/)).toBeVisible();
    // The desk may add it on the child's record for a family without the app.
    expect(within(alexCard()).getByRole('link', { name: 'add it for them' })).toHaveAttribute(
      'href',
      expect.stringMatching(/^\/people\/[0-9a-f-]+$/),
    );
    expect(within(blakeCard()).queryByText(/No emergency contact/)).toBeNull();
    expect(alexCard()).toHaveAccessibleName('Alex Rivera: Cleared');
    expect(screen.getByRole('button', { name: 'Check in Alex' })).toBeEnabled();
  });

  it('SPK-ENTRY-001 / SPK-ENTRY-003: a league player is checked in to the game, and the games of the hour are listed with their field', async () => {
    const user = userEvent.setup();
    const GAME = '0192f1a0-0000-7000-8000-0000000000d1';
    const FIELD = '0192f1a0-0000-7000-8000-0000000000d2';
    const game = {
      activity: { type: 'event', id: GAME, offeringId: null, sessionId: null, eventId: GAME },
      title: 'Desert Foxes v Palo Verde',
      place: 'Field 2',
      scheduledStart: '2026-10-24T16:00:00.000Z',
      scheduledEnd: '2026-10-24T16:40:00.000Z',
      basis: {
        kind: 'roster_membership',
        id: '0192f1a0-0000-7000-8000-0000000000d3',
        status: 'active',
      },
      checkin: null,
      issues: [notOnSite],
    };
    const app = createTestApp({
      now: DESK_NOW,
      routes: routes({
        'POST /passes/scan': {
          status: 200,
          body: {
            ...deskScan(),
            people: [{ ...scanPerson(ADULT, 'Sam', 'adult', 'holder', [game]), careNotes: [] }],
          },
        },
        'GET /events': {
          status: 200,
          body: {
            items: [
              {
                id: GAME,
                title: game.title,
                kind: 'game',
                status: 'published',
                sourceType: 'fixture',
                facilityId: FACILITY_A,
                resourceIds: [FIELD],
                timezone: 'America/Los_Angeles',
                scheduledStart: game.scheduledStart,
                scheduledEnd: game.scheduledEnd,
              },
            ],
            nextCursor: null,
          },
        },
        'GET /resources': { status: 200, body: [{ id: FIELD, name: 'Field 2' }] },
        'GET /attendance': {
          status: 200,
          body: {
            // a coach who checked in is on neither roster: not one of the two players expected
            people: [
              { personId: CHILD_1, effectiveState: 'present' },
              { personId: FIELD, effectiveState: 'present' },
            ],
            notComing: [],
            expected: [{ personId: CHILD_1 }, { personId: ADULT }],
          },
        },
        'POST /visits': { status: 201, body: { visits: [visit(VISIT_1, ADULT)] } },
        'POST /session-checkins': {
          status: 201,
          body: checkin(CHECKIN_1, ADULT, SESSION_1, 'admitted'),
        },
        'POST /attendance-observations': { status: 201, body: {} },
      }),
    });
    render(app.at('/arrival'));
    const games = await screen.findByRole('list', { name: 'Games now and in the next hour' });
    expect(within(games).getByText('Desert Foxes v Palo Verde')).toBeInTheDocument();
    expect(await within(games).findByText('9:00 AM · Field 2')).toBeInTheDocument();
    expect(await within(games).findByText('1 of 2 here')).toBeInTheDocument();
    expect(
      within(games).getByRole('link', { name: 'Desert Foxes v Palo Verde' }).getAttribute('href'),
    ).toBe(`/arrival/attendance?type=event&eventId=${GAME}`);

    await scan(user);
    const card = screen.getByRole('article', { name: 'Sam Rivera: Cleared' });
    expect(within(card).getByText('9:00 AM · Field 2')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Check in Sam' }));
    expect(await screen.findByRole('heading', { name: 'Checked in' })).toBeInTheDocument();
    const recorded = app.fake.requests.filter((r) => r.route === '/session-checkins');
    expect(recorded.map((r) => r.body)).toEqual([
      {
        personId: ADULT,
        activity: { type: 'event', eventId: GAME },
        visitId: VISIT_1,
      },
    ]);
  });

  it('S 2a: an unknown pass says "Pass not recognised. Search by name instead." with its code', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      now: DESK_NOW,
      routes: routes({
        'POST /passes/scan': { status: 404, body: apiErrorBody('NOT_FOUND') },
      }),
    });
    render(app.at('/arrival'));
    await user.type(await screen.findByLabelText('Name, phone or pass reference'), REFERENCE);
    await user.keyboard('{Enter}');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Pass not recognised. Search by name instead.');
    expect(getErrorCode(alert, 'NOT_FOUND')).toBeInTheDocument();
    expect(alert).not.toHaveTextContent('NOT_FOUND');
  });

  it('S 2a: a name is searched (GET /people) and picking the person opens their household (POST /arrival-lookups)', async () => {
    const user = userEvent.setup();
    const { pass: _pass, ...lookup } = deskScan();
    const app = createTestApp({
      now: DESK_NOW,
      routes: routes({
        'GET /people': {
          status: 200,
          body: {
            items: [
              {
                id: ADULT,
                givenName: 'Sam',
                familyName: 'Rivera',
                kind: 'adult',
                status: 'active',
                matchedOn: 'name',
              },
            ],
            nextCursor: null,
          },
        },
        'POST /arrival-lookups': {
          status: 200,
          body: {
            ...lookup,
            holder: { kind: 'household', householdId: '0192f1a0-0000-7000-8000-0000000000f9' },
          },
        },
      }),
    });
    render(app.at('/arrival'));
    await user.type(await screen.findByLabelText('Name, phone or pass reference'), 'Rivera');
    await user.keyboard('{Enter}');
    await user.click(await screen.findByRole('button', { name: 'Open Sam Rivera' }));
    const household = await screen.findByRole('region', { name: /Rivera household/ });
    expect(within(household).getByText(/Found by name/)).toBeInTheDocument();
    const lookups = app.fake.requests.filter((r) => r.route === '/arrival-lookups');
    expect(lookups[0]?.body).toEqual({
      facilityId: FACILITY_A,
      holder: { kind: 'household', householdId: '0192f1a0-0000-7000-8000-0000000000f9' },
    });
    // The search term goes to the API only, never into a route.
    expect(app.fake.requests.find((r) => r.route === '/people')?.query['query']).toBe('Rivera');
  });

  it('SPK-IAM-001: when nobody is found, the desk adds the person with the name that was typed', async () => {
    const user = userEvent.setup();
    const nobody = { 'GET /people': { status: 200, body: { items: [], nextCursor: null } } };
    const app = createTestApp({
      now: DESK_NOW,
      routes: routes({
        ...nobody,
        'GET /me/permissions': mePermissions({
          staffRoles: ['front_desk'],
          actions: [...MENU_READS, 'identity.create_person'],
        }),
      }),
    });
    const { unmount } = render(app.at('/arrival'));
    await user.type(
      await screen.findByLabelText('Name, phone or pass reference'),
      'Dana Whitfield',
    );
    await user.keyboard('{Enter}');
    await user.click(await screen.findByRole('link', { name: 'Add a new person' }));
    expect(
      await screen.findByRole('heading', { name: 'New person or family' }),
    ).toBeInTheDocument();
    expect(screen.getByLabelText(/^First name/)).toHaveValue('Dana');
    expect(screen.getByLabelText(/^Last name/)).toHaveValue('Whitfield');
    unmount();

    // SPK-UX-005: a role that may not add people is not offered the way.
    const refused = createTestApp({
      now: DESK_NOW,
      routes: routes({
        ...nobody,
        'GET /me/permissions': mePermissions({
          staffRoles: ['front_desk'],
          actions: MENU_READS,
        }),
      }),
    });
    render(refused.at('/arrival'));
    await user.type(await screen.findByLabelText('Name, phone or pass reference'), 'Dana');
    await user.keyboard('{Enter}');
    expect(await screen.findByText(/Nobody found for “Dana”/)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Add a new person' })).toBeNull();
  });

  it('S 2a SPK-ENTRY-001 / SPK-AT-015: "Check in" records the arrival, the check-in and the attendance of the cleared only, then one big green answer', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      now: DESK_NOW,
      routes: routes({
        'POST /visits': { status: 201, body: { visits: [visit(VISIT_1, CHILD_1)] } },
        'POST /session-checkins': {
          status: 201,
          body: checkin(CHECKIN_1, CHILD_1, SESSION_1, 'admitted'),
        },
        'POST /attendance-observations': { status: 201, body: {} },
      }),
    });
    render(app.at('/arrival'));
    await scan(user);
    await user.click(screen.getByRole('button', { name: 'Check in Alex' }));

    expect(await screen.findByRole('heading', { name: 'Checked in' })).toBeInTheDocument();
    const done = screen.getByRole('region', { name: 'Checked in' });
    expect(within(done).getByRole('status')).toHaveTextContent('Checked in: Alex.');
    const visits = app.fake.requests.filter((r) => r.route === '/visits');
    expect(visits.map((r) => r.body)).toEqual([
      {
        facilityId: FACILITY_A,
        passId: PASS,
        arrivals: [{ personId: CHILD_1, visitorCategory: 'participant' }],
      },
    ]);
    const checkins = app.fake.requests.filter((r) => r.route === '/session-checkins');
    expect(checkins.map((r) => r.body)).toEqual([
      {
        personId: CHILD_1,
        activity: { type: 'session', offeringId: OFFERING, sessionId: SESSION_1 },
        visitId: VISIT_1,
      },
    ]);
    const observed = app.fake.requests.filter((r) => r.route === '/attendance-observations');
    expect(observed.map((r) => r.body)).toEqual([
      {
        personId: CHILD_1,
        activity: { type: 'session', offeringId: OFFERING, sessionId: SESSION_1 },
        observedState: 'present',
      },
    ]);
    // Separate records, separate intents (§4.9).
    const keys = [visits[0], checkins[0], observed[0]].map((r) => r?.headers['idempotency-key']);
    expect(new Set(keys).size).toBe(3);

    // A tap holds the answer; "Next family" clears the desk.
    await user.click(screen.getByRole('heading', { name: 'Checked in' }));
    await user.click(screen.getByRole('button', { name: 'Next family' }));
    expect(screen.queryByRole('heading', { name: 'Checked in' })).toBeNull();
    expect(screen.getByLabelText('Name, phone or pass reference')).toBeInTheDocument();
  });

  describe('the green answer', () => {
    afterEach(() => vi.useRealTimers());

    it('S 3d: clears itself after 3 s for the next family unless a tap holds it', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      const app = createTestApp({
        now: DESK_NOW,
        routes: routes({
          'POST /visits': { status: 201, body: { visits: [visit(VISIT_1, CHILD_1)] } },
          'POST /session-checkins': {
            status: 201,
            body: checkin(CHECKIN_1, CHILD_1, SESSION_1, 'admitted'),
          },
          'POST /attendance-observations': { status: 201, body: {} },
        }),
      });
      render(app.at('/arrival'));
      await scan(user);
      await user.click(screen.getByRole('button', { name: 'Check in Alex' }));
      expect(await screen.findByRole('heading', { name: 'Checked in' })).toBeInTheDocument();
      expect(
        screen.getByText('Ready for the next family in 3 s · tap anywhere to stay'),
      ).toBeVisible();
      act(() => vi.advanceTimersByTime(3_000));
      expect(screen.queryByRole('heading', { name: 'Checked in' })).toBeNull();
      expect(screen.queryByRole('region', { name: /Rivera household/ })).toBeNull();
    });
  });

  it('SPK-ENTRY-003 (tour issue 2-4): a session later in the day is shown as later today with AM or PM and left out of "Check in" until the desk includes it', async () => {
    const user = userEvent.setup();
    // 5:00 AM at the facility, four hours before the 9:00 sessions.
    const app = createTestApp({
      now: () => new Date('2026-10-24T12:00:00.000Z'),
      routes: routes({
        'POST /passes/scan': { status: 200, body: deskScan({ blakeBlocked: false }) },
        'GET /sessions': {
          status: 200,
          body: {
            items: [
              {
                sessionId: SESSION_1,
                offeringId: OFFERING,
                offeringName: 'Junior skills',
                sequence: 1,
                title: null,
                scheduledStart: '2026-10-24T16:00:00.000Z',
                scheduledEnd: '2026-10-24T17:00:00.000Z',
                status: 'scheduled',
                schedulingEventId: null,
                facilityId: FACILITY_A,
                timezone: 'America/Los_Angeles',
                location: { source: 'session', label: 'Court', resources: [] },
                capacity: { source: 'offering', units: [{ unit: 'seats', limit: 12 }] },
              },
            ],
            nextCursor: null,
          },
        },
      }),
    });
    render(app.at('/arrival'));
    // "Sessions now" holds nothing at 5 AM; the 9:00 class is later today, with its AM.
    expect(
      await screen.findByText('Nothing running now or starting in the next hour.'),
    ).toBeInTheDocument();
    const later = await screen.findByRole('list', { name: 'Later today' });
    expect(within(later).getByText(/9:00 AM/)).toBeInTheDocument();

    await scan(user);
    expect(alexCard()).toHaveAccessibleName('Alex Rivera: Later today');
    expect(within(alexCard()).getByText(/^9:00 AM/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Nobody to check in' })).toBeDisabled();
    await user.click(within(alexCard()).getByRole('button', { name: 'Check Alex in early' }));
    expect(alexCard()).toHaveAccessibleName('Alex Rivera: Cleared');
    // Blake's session is later too and stays out until the desk includes him as well.
    expect(within(blakeCard()).getByText('◷ Later today')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Check in Alex' })).toBeEnabled();
  });

  it('SPK-AT-015: a cleared child left out with "Not today" is not checked in', async () => {
    const user = userEvent.setup();
    const app = createTestApp({ now: DESK_NOW, routes: routes() });
    render(app.at('/arrival'));
    await scan(user);
    await user.click(screen.getByRole('button', { name: 'Not today for Alex' }));
    expect(screen.getByRole('button', { name: 'Nobody to check in' })).toBeDisabled();
    expect(alexCard()).toHaveAccessibleName('Alex Rivera: Not today');
  });

  it('S 2a §4.14: tapping the care-note pill reads the note again (an audited read)', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      now: DESK_NOW,
      routes: routes({
        'GET /people/{id}/care-notes': {
          status: 200,
          body: {
            personId: CHILD_1,
            notes: [
              {
                id: '0192f1a0-0000-7000-8000-0000000000c9',
                personId: CHILD_1,
                kind: 'allergy',
                body: 'Peanuts. Carries an adrenaline pen.',
                status: 'active',
                recordedAt: '2026-01-01T00:00:00.000Z',
                retiredAt: null,
                revision: 1,
              },
            ],
          },
        },
      }),
    });
    render(app.at('/arrival'));
    await scan(user);
    await user.click(within(alexCard()).getByRole('button', { name: '✕ Allergy: Peanuts' }));
    const note = await screen.findByRole('dialog', { name: 'Care notes for Alex Rivera' });
    expect(await within(note).findByText(/Carries an adrenaline pen/)).toBeInTheDocument();
    expect(within(note).getByText(/recorded in the audit log/)).toBeInTheDocument();
    expect(app.fake.requests.filter((r) => r.route === '/people/{id}/care-notes')).toHaveLength(1);
  });
});

describe('S 3c the tablet handed to the parent', () => {
  beforeEach(() => window.localStorage.clear());

  const policy = {
    status: 200,
    body: {
      id: POLICY_VERSION,
      kind: 'waiver',
      key: 'liability',
      version: 1,
      title: 'Liability waiver',
      content: {
        text: '1. Assumption of risk. Sport has risks.\n\n2. Medical treatment. Staff give first aid.',
        renewal: { reacceptOnNewVersion: false, renewEveryMonths: 12 },
        enforcement: 'block',
        overrideRoles: [],
      },
      effectiveFrom: '2026-01-01T00:00:00.000Z',
      effectiveTo: null,
      approvalStatus: 'approved',
      approvedAt: '2026-01-01T00:00:00.000Z',
      retiredAt: null,
      retiredReason: null,
      revision: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
  };

  it('SPK-REG-011: the parent signs full screen (staff tools hidden, keys kept from the shortcuts); staff take the tablet back and the verdict re-checks by itself', async () => {
    const user = userEvent.setup();
    let scans = 0;
    const app = createTestApp({
      now: DESK_NOW,
      routes: routes({
        'POST /passes/scan': () => {
          scans += 1;
          return new Response(JSON.stringify(deskScan({ blakeBlocked: scans === 1 })), {
            status: 200,
          });
        },
        'GET /policy-versions/{id}': policy,
        'GET /people/{id}/waivers': {
          status: 200,
          body: { personId: CHILD_1, evaluated: true, waivers: [] },
        },
        'POST /waiver-acceptances': { status: 201, body: {} },
      }),
    });
    render(app.at('/arrival'));
    await scan(user);
    await user.click(await screen.findByRole('button', { name: 'Sam signs on this tablet' }));

    const sheet = await screen.findByRole('dialog', { name: 'Liability waiver' });
    expect(sheet).toHaveAttribute('aria-modal', 'true');
    expect(within(sheet).getByText('Staff tools are hidden while you sign')).toBeInTheDocument();
    expect(
      within(sheet).getByText(/For Blake Rivera · needed before Mini kickers at 9:00/),
    ).toBeInTheDocument();
    expect(
      within(sheet).getByText('Assumption of risk · Medical treatment. Valid for 12 months.'),
    ).toBeInTheDocument();
    // Nothing is signed until the parent signs: the button says so.
    expect(within(sheet).getByRole('button', { name: 'Sign above to continue' })).toBeDisabled();
    // The accessible way to sign: type the name.
    await user.click(within(sheet).getByRole('button', { name: 'Type your name instead' }));
    await user.type(within(sheet).getByLabelText('Type your full name to sign'), 'Sam Rivera');
    await user.click(within(sheet).getByRole('button', { name: 'Sign for Blake' }));

    expect(
      await screen.findByRole('heading', { name: 'Thanks, Sam. Please hand the tablet back.' }),
    ).toBeInTheDocument();
    const accepted = app.fake.requests.filter((r) => r.route === '/waiver-acceptances');
    expect(accepted.map((r) => r.body)).toEqual([
      {
        subjectPersonId: CHILD_2,
        policyKey: 'liability',
        policyVersionId: POLICY_VERSION,
        method: 'digital',
        signedByPersonId: ADULT,
        evidence: {
          method: 'desk_tablet',
          signerPresent: true,
          signature: { kind: 'typed', name: 'Sam Rivera' },
        },
      },
    ]);
    await user.click(screen.getByRole('button', { name: 'Staff: back to the desk' }));
    // The family is opened again: Blake is cleared now and both are checked in together.
    await waitFor(() => expect(scans).toBe(2));
    expect(await screen.findByRole('button', { name: 'Check in Alex and Blake' })).toBeEnabled();
  });

  it('SPK-REG-011: an adult signs for themselves and is not called a parent', async () => {
    const user = userEvent.setup();
    const alone = {
      ...scanPerson(ADULT, 'Sam', 'adult', 'holder', [
        { ...sessionActivity(SESSION_1, 'Evening clinic'), issues: [waiverIssue] },
      ]),
      careNotes: [],
    };
    const app = createTestApp({
      now: DESK_NOW,
      routes: routes({
        'POST /passes/scan': { status: 200, body: { ...deskScan(), people: [alone] } },
        'GET /policy-versions/{id}': policy,
      }),
    });
    render(app.at('/arrival'));
    await scan(user);
    await user.click(await screen.findByRole('button', { name: 'Sam signs on this tablet' }));
    const sheet = await screen.findByRole('dialog', { name: 'Liability waiver' });
    expect(within(sheet).getByText('Sam Rivera')).toBeInTheDocument();
    expect(within(sheet).queryByText(/parent/)).toBeNull();
  });

  it('SPK-AT-013 / SPK-DISC-004: a player who may not play the game is not cleared, and nothing is offered to sign', async () => {
    const user = userEvent.setup();
    const blocker = {
      code: 'may_not_play',
      severity: 'blocking',
      message: 'This player may not play this game. The league office can tell them why.',
      nextAction: 'ask_league_office',
      reference: null,
    };
    const app = createTestApp({
      now: DESK_NOW,
      routes: routes({
        'POST /passes/scan': { status: 200, body: deskScan({ blocker }) },
      }),
    });
    render(app.at('/arrival'));
    await scan(user);
    expect(await within(blakeCard()).findByText('May not play this game')).toBeInTheDocument();
    expect(within(blakeCard()).getByText(/Not cleared/)).toBeInTheDocument();
    expect(within(blakeCard()).queryByRole('button', { name: /sign/i })).toBeNull();
  });

  it('SPK-REG-009: a required form the class asks for is named by its title and signed on the tablet as an acknowledgment', async () => {
    const user = userEvent.setup();
    const form = {
      code: 'missing_acknowledgment',
      severity: 'blocking',
      message: 'A required form has not been acknowledged for this participant.',
      nextAction: 'complete_acknowledgment',
      reference: { type: 'policy_version', id: POLICY_VERSION },
    };
    const app = createTestApp({
      now: DESK_NOW,
      routes: routes({
        'POST /passes/scan': { status: 200, body: deskScan({ blocker: form }) },
        'GET /policy-versions/{id}': {
          ...policy,
          body: {
            ...policy.body,
            kind: 'form',
            key: 'desk-form',
            content: { text: 'Sport has risks.' },
          },
        },
        'POST /acknowledgments': { status: 201, body: {} },
      }),
    });
    render(app.at('/arrival'));
    await scan(user);
    expect(await within(blakeCard()).findByText('Liability waiver not signed')).toBeInTheDocument();
    expect(
      screen.getByText('Blake can be checked in once the form is signed. It refreshes by itself.'),
    ).toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: 'Sam signs on this tablet' }));
    const sheet = await screen.findByRole('dialog', { name: 'Liability waiver' });
    await user.click(within(sheet).getByRole('button', { name: 'Type your name instead' }));
    await user.type(within(sheet).getByLabelText('Type your full name to sign'), 'Sam Rivera');
    await user.click(within(sheet).getByRole('button', { name: 'Sign for Blake' }));
    expect(
      await screen.findByRole('heading', { name: 'Thanks, Sam. Please hand the tablet back.' }),
    ).toBeInTheDocument();
    expect(
      app.fake.requests.filter((r) => r.route === '/acknowledgments').map((r) => r.body),
    ).toEqual([
      {
        subjectPersonId: CHILD_2,
        policyVersionId: POLICY_VERSION,
        signedByPersonId: ADULT,
        evidence: {
          method: 'desk_tablet',
          signerPresent: true,
          signature: { kind: 'typed', name: 'Sam Rivera' },
        },
      },
    ]);
    expect(app.fake.requests.filter((r) => r.route === '/waiver-acceptances')).toHaveLength(0);
  });

  it("SPK-REG-009 (tour issue 4-1): a form is said to be the activity's own, so it is not read as the waiver the family accepted", async () => {
    const user = userEvent.setup();
    const form = {
      code: 'missing_acknowledgment',
      severity: 'blocking',
      message:
        '"Liability waiver", a form Junior Skills requires, has not been signed for this participant.',
      nextAction: 'complete_acknowledgment',
      reference: { type: 'policy_version', id: POLICY_VERSION },
    };
    const app = createTestApp({
      now: DESK_NOW,
      routes: routes({
        'POST /passes/scan': { status: 200, body: deskScan({ blocker: form }) },
        'GET /policy-versions/{id}': {
          ...policy,
          body: { ...policy.body, kind: 'form', key: 'desk-form', content: { text: 'Risks.' } },
        },
      }),
    });
    render(app.at('/arrival'));
    await scan(user);
    expect(
      await within(blakeCard()).findByText('Liability waiver (the Junior Skills form) not signed'),
    ).toBeInTheDocument();
  });

  it('SPK-REG-011: handing back without signing returns with the verdict unchanged and records nothing', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      now: DESK_NOW,
      routes: routes({
        'GET /policy-versions/{id}': policy,
        'GET /people/{id}/waivers': {
          status: 200,
          body: { personId: CHILD_1, evaluated: true, waivers: [] },
        },
      }),
    });
    render(app.at('/arrival'));
    await scan(user);
    await user.click(await screen.findByRole('button', { name: 'Sam signs on this tablet' }));
    await user.click(await screen.findByRole('button', { name: 'Hand back without signing' }));
    expect(screen.queryByRole('dialog', { name: 'Liability waiver' })).toBeNull();
    expect(blakeCard()).toHaveAccessibleName('Blake Rivera: Not cleared');
    expect(app.fake.requests.filter((r) => r.route === '/waiver-acceptances')).toHaveLength(0);
  });
});

describe('S 3d checked in with the Wi-Fi down (§4.15, SPK-AT-018)', () => {
  beforeEach(() => window.localStorage.clear());

  it('S 3d acceptance: with the network cut two check-ins queue, show on the rail badge, and replay in order once it is back', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      now: DESK_NOW,
      routes: routes({
        'POST /passes/scan': { status: 200, body: deskScan({ blakeBlocked: false }) },
        'POST /offline-sync': (request: FakeRequest) => {
          const items = (request.body as { items: { clientObservationId: string; kind: string }[] })
            .items;
          return new Response(
            JSON.stringify(
              syncBatch(
                items.map((i) => ({
                  clientObservationId: i.clientObservationId,
                  kind: i.kind,
                  outcome: 'accepted',
                })),
              ),
            ),
            { status: 201 },
          );
        },
      }),
    });
    render(app.at('/arrival'));
    await scan(user);
    act(() => app.connectivity.set(false));

    expect(await screen.findByText(/Check-ins are saved on this tablet/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Check in Alex and Blake' }));

    // The answer says the check-ins wait on this tablet: nothing went to the API.
    expect(
      await screen.findByRole('heading', { name: 'Checked in · waiting to sync' }),
    ).toBeInTheDocument();
    expect(
      app.fake.requests.filter((r) =>
        ['/visits', '/session-checkins', '/attendance-observations', '/offline-sync'].includes(
          r.route ?? '',
        ),
      ),
    ).toEqual([]);
    // Two check-ins on the rail badge (the navigation's Arrival area) and in the list.
    expect(await screen.findByTestId('nav-count-arrival')).toHaveTextContent('2');
    expect(
      screen.getByText('Arrival and attendance: 2 waiting to sync on this device'),
    ).toBeInTheDocument();
    const list = screen.getByRole('list', {
      name: 'Check-ins waiting to sync, in the order they are sent',
    });
    expect(
      within(list)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual([
      expect.stringContaining('Alex Rivera · check-in'),
      expect.stringContaining('Blake Rivera · check-in'),
    ]);
    expect(screen.getByText('2 waiting')).toBeInTheDocument();

    // Back online: one synchronisation, the items in the order they were queued.
    act(() => app.connectivity.set(true));
    await waitFor(() =>
      expect(app.fake.requests.filter((r) => r.route === '/offline-sync')).toHaveLength(1),
    );
    const sync = app.fake.requests.find((r) => r.route === '/offline-sync');
    const body = sync?.body as {
      facilityId: string;
      snapshot: { takenAt: string };
      items: Record<string, unknown>[];
    };
    expect(body.facilityId).toBe(FACILITY_A);
    expect(body.snapshot.takenAt).toBe('2026-10-24T12:00:00.000Z');
    expect(body.items.map((i) => [i['kind'], i['personId']])).toEqual([
      ['arrival', CHILD_1],
      ['attendance', CHILD_1],
      ['arrival', CHILD_2],
      ['attendance', CHILD_2],
    ]);
    expect(body.items[1]).toEqual(
      expect.objectContaining({
        activity: { type: 'session', offeringId: OFFERING, sessionId: SESSION_1 },
        observedState: 'present',
      }),
    );
    await waitFor(() => expect(screen.queryByText(/waiting to sync on this device/)).toBeNull());
  });
});

describe('Undo of a mistaken check-in at the desk (SPK-ENTRY-001, SPK-ENTRY-005)', () => {
  beforeEach(() => window.localStorage.clear());

  const CHECKIN_2 = '0192f1a0-0000-7000-8000-0000000000e2';
  const VISIT_2 = '0192f1a0-0000-7000-8000-0000000000f2';
  const SESSION_OF: Record<string, string> = { [CHILD_1]: SESSION_1, [CHILD_2]: SESSION_2 };
  const VISIT_OF: Record<string, string> = { [CHILD_1]: VISIT_1, [CHILD_2]: VISIT_2 };
  const markOf = (personId: string) => `${personId.slice(0, -4)}a0${personId.slice(-2)}`;

  function undoRoutes(extra: Record<string, unknown> = {}) {
    return routes({
      'GET /me/permissions': mePermissions({
        staffRoles: ['front_desk'],
        actions: ['entry.check_in', 'entry.void_visit', 'entry.correct_attendance'],
      }),
      'POST /passes/scan': { status: 200, body: deskScan({ blakeBlocked: false }) },
      'POST /visits': {
        status: 201,
        body: { visits: [visit(VISIT_1, CHILD_1), visit(VISIT_2, CHILD_2)] },
      },
      'POST /session-checkins': (request: FakeRequest) => {
        const personId = (request.body as { personId: string }).personId;
        return new Response(
          JSON.stringify({
            ...checkin(
              personId === CHILD_1 ? CHECKIN_1 : CHECKIN_2,
              personId,
              SESSION_OF[personId] as string,
              'admitted',
            ),
            visitId: VISIT_OF[personId],
          }),
          { status: 201 },
        );
      },
      'POST /attendance-observations': { status: 201, body: {} },
      'GET /session-checkins/{id}': (request: { params: Record<string, string> }) =>
        new Response(
          JSON.stringify({
            ...checkin(
              request.params['id'] as string,
              request.params['id'] === CHECKIN_1 ? CHILD_1 : CHILD_2,
              SESSION_1,
              'admitted',
            ),
            revision: 3,
          }),
          { status: 200 },
        ),
      'POST /session-checkins/{id}/withdraw': { status: 200, body: {} },
      'GET /attendance': (request: FakeRequest) => {
        const personId = String(request.query['personId'] ?? '');
        return new Response(
          JSON.stringify({
            activity: {},
            people: personId
              ? [
                  {
                    personId,
                    effectiveState: 'present',
                    status: 'recorded',
                    currentObservationIds: [markOf(personId)],
                    history: [{ id: markOf(personId), personId, observedState: 'present' }],
                  },
                ]
              : [],
          }),
          { status: 200 },
        );
      },
      'POST /attendance-observations/{id}/corrections': { status: 201, body: {} },
      'GET /visits': (request: FakeRequest) => {
        const personId = String(request.query['personId']);
        return new Response(
          JSON.stringify({
            items: [{ ...visit(VISIT_OF[personId] as string, personId), revision: 2 }],
            nextCursor: null,
          }),
          { status: 200 },
        );
      },
      'POST /visits/{id}/void': { status: 200, body: {} },
      ...extra,
    });
  }
  const sent = (app: ReturnType<typeof createTestApp>, route: string) =>
    app.fake.requests.filter((r) => r.method === 'POST' && r.route === route);

  it('SPK-ENTRY-001: one of two siblings is undone from the green answer: withdrawn, marked absent and the arrival voided, with one reason; the other keeps everything', async () => {
    const user = userEvent.setup();
    const app = createTestApp({ now: DESK_NOW, routes: undoRoutes() });
    render(app.at('/arrival'));
    await scan(user);
    await user.click(screen.getByRole('button', { name: 'Check in Alex and Blake' }));
    await user.click(await screen.findByRole('button', { name: 'Undo' }));

    const dialog = await screen.findByRole('dialog', { name: 'Undo a check-in' });
    // Nobody is chosen for the desk, and a reason is always asked.
    expect(within(dialog).getByRole('button', { name: 'Undo' })).toBeDisabled();
    await user.click(within(dialog).getByRole('checkbox', { name: /Blake Rivera/ }));
    expect(within(dialog).getByRole('button', { name: 'Undo for Blake' })).toBeDisabled();
    await user.click(within(dialog).getByRole('radio', { name: 'Not here' }));
    expect(within(dialog).getByRole('checkbox', { name: /Remove the arrival too/ })).toBeChecked();
    await user.click(within(dialog).getByRole('button', { name: 'Undo for Blake' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    const reason = 'Checked in by mistake: not here';
    expect(sent(app, '/session-checkins/{id}/withdraw').map((r) => [r.params, r.body])).toEqual([
      [{ id: CHECKIN_2 }, { reason, expectedRevision: 3 }],
    ]);
    expect(
      sent(app, '/attendance-observations/{id}/corrections').map((r) => [r.params, r.body]),
    ).toEqual([[{ id: markOf(CHILD_2) }, { observedState: 'absent', reason }]]);
    expect(sent(app, '/visits/{id}/void').map((r) => [r.params, r.body])).toEqual([
      [{ id: VISIT_2 }, { reason, expectedRevision: 2 }],
    ]);
    // The answer stays, says who was undone, and only Alex can still be undone.
    expect(screen.getByText('Blake · undone')).toBeInTheDocument();
    const recent = screen.getByRole('list', { name: 'Checked in just now' });
    expect(within(recent).getByText('Undone')).toBeInTheDocument();
    expect(within(recent).getByRole('button', { name: "Undo Alex's check-in" })).toBeEnabled();
    expect(within(recent).queryByRole('button', { name: "Undo Blake's check-in" })).toBeNull();
  });

  it('SPK-ENTRY-001: undoing both from the recent list, after the family was cleared from the screen, takes back both arrivals', async () => {
    const user = userEvent.setup();
    const app = createTestApp({ now: DESK_NOW, routes: undoRoutes() });
    render(app.at('/arrival'));
    await scan(user);
    await user.click(screen.getByRole('button', { name: 'Check in Alex and Blake' }));
    await user.click(await screen.findByRole('button', { name: /Next: scan a pass/ }));
    for (const name of ['Alex', 'Blake']) {
      await user.click(screen.getByRole('button', { name: `Undo ${name}'s check-in` }));
      const dialog = await screen.findByRole('dialog', { name: `Undo ${name}'s check-in?` });
      await user.click(within(dialog).getByRole('radio', { name: 'Wrong person' }));
      await user.click(within(dialog).getByRole('button', { name: `Undo for ${name}` }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    }
    expect(sent(app, '/session-checkins/{id}/withdraw').map((r) => r.params['id'])).toEqual([
      CHECKIN_1,
      CHECKIN_2,
    ]);
    expect(sent(app, '/visits/{id}/void').map((r) => r.params['id'])).toEqual([VISIT_1, VISIT_2]);
  });

  it('SPK-UX-008: a refusal says what was taken back and what was not, and a second try goes on from there', async () => {
    const user = userEvent.setup();
    let refuse = true;
    const app = createTestApp({
      now: DESK_NOW,
      routes: undoRoutes({
        'POST /visits/{id}/void': () =>
          refuse
            ? new Response(
                JSON.stringify(
                  apiErrorBody('PERMISSION_DENIED', { message: 'Your role may not do this.' }),
                ),
                { status: 403 },
              )
            : new Response('{}', { status: 200 }),
      }),
    });
    render(app.at('/arrival'));
    await scan(user);
    await user.click(screen.getByRole('button', { name: 'Check in Alex and Blake' }));
    await user.click(await screen.findByRole('button', { name: "Undo Alex's check-in" }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('radio', { name: 'Duplicate' }));
    await user.click(within(dialog).getByRole('button', { name: 'Undo for Alex' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      /Alex: only the check-in and the attendance mark was taken back, the rest was not:/,
    );
    refuse = false;
    await user.click(within(dialog).getByRole('button', { name: 'Undo for Alex' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('SPK-ENTRY-001: an arrival another check-in still uses stays, and the desk reads why', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      now: DESK_NOW,
      routes: undoRoutes({
        'POST /visits/{id}/void': {
          status: 409,
          body: apiErrorBody('RESOURCE_CONFLICT', { details: { code: 'live_checkins' } }),
        },
      }),
    });
    render(app.at('/arrival'));
    await scan(user);
    await user.click(screen.getByRole('button', { name: 'Check in Alex and Blake' }));
    await user.click(await screen.findByRole('button', { name: "Undo Alex's check-in" }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('radio', { name: 'Wrong person' }));
    await user.click(within(dialog).getByRole('button', { name: 'Undo for Alex' }));
    expect(
      await within(dialog).findByText(
        /Alex: this check-in is undone. The arrival stays, because another check-in today still uses it/,
      ),
    ).toBeInTheDocument();
  });

  it("SPK-ENTRY-001: a family opened again offers the undo on the child's card, and a role without the correction sees none", async () => {
    const user = userEvent.setup();
    const scanned = deskScan({ blakeBlocked: false });
    const alex = scanned.people[1]!;
    const body = {
      ...scanned,
      people: [
        scanned.people[0],
        {
          ...alex,
          onSite: true,
          visitId: VISIT_1,
          activities: [
            {
              ...(alex.activities[0] as object),
              checkin: { id: CHECKIN_1, status: 'admitted', revision: 1 },
              issues: [],
            },
          ],
        },
        scanned.people[2],
      ],
    };
    const app = createTestApp({
      now: DESK_NOW,
      routes: undoRoutes({ 'POST /passes/scan': { status: 200, body } }),
    });
    const { unmount } = render(app.at('/arrival'));
    await scan(user);
    expect(alexCard()).toHaveAccessibleName('Alex Rivera: Checked in');
    await user.click(within(alexCard()).getByRole('button', { name: "Undo Alex's check-in" }));
    expect(await screen.findByRole('dialog', { name: "Undo Alex's check-in?" })).toBeVisible();
    unmount();

    const other = createTestApp({
      now: DESK_NOW,
      routes: undoRoutes({
        'POST /passes/scan': { status: 200, body },
        'GET /me/permissions': mePermissions({ actions: ['entry.check_in'] }),
      }),
    });
    render(other.at('/arrival'));
    await scan(user);
    expect(within(alexCard()).queryByRole('button', { name: /Undo/ })).toBeNull();
  });

  it('SPK-UX-008 (§4.15): after a refresh without a connection the desk says what to do, not "Loading"', async () => {
    const user = userEvent.setup();
    const before = createTestApp({ now: DESK_NOW, routes: undoRoutes() });
    const view = render(before.at('/arrival'));
    await scan(user);
    act(() => before.connectivity.set(false));
    await user.click(await screen.findByRole('button', { name: 'Check in Alex and Blake' }));
    expect(await screen.findByTestId('nav-count-arrival')).toHaveTextContent('2');
    view.unmount();

    // The page opens again from the browser's copy; nothing can be read, not even the facility.
    const after = createTestApp({ now: DESK_NOW, online: false, routes: undoRoutes() });
    render(after.at('/arrival'));
    expect(
      await screen.findByText(/This page opens again by itself when Wi-Fi is back/),
    ).toHaveTextContent('The 2 check-ins waiting on this tablet are safe and will be sent then.');
    expect(screen.queryByText(/Loading your facilities/)).toBeNull();
    act(() => {
      onlineManager.setOnline(true);
      after.connectivity.set(true);
    });
    expect(await screen.findByLabelText('Name, phone or pass reference')).toBeInTheDocument();
  });

  it('SPK-AT-018 (§4.15): offline, an undone check-in that was not sent yet leaves the queue and nothing is recorded', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      now: DESK_NOW,
      routes: undoRoutes({
        'POST /offline-sync': (request: FakeRequest) => {
          const items = (request.body as { items: { clientObservationId: string; kind: string }[] })
            .items;
          return new Response(
            JSON.stringify(
              syncBatch(
                items.map((i) => ({
                  clientObservationId: i.clientObservationId,
                  kind: i.kind,
                  outcome: 'accepted',
                })),
              ),
            ),
            { status: 201 },
          );
        },
      }),
    });
    render(app.at('/arrival'));
    await scan(user);
    act(() => app.connectivity.set(false));
    await user.click(await screen.findByRole('button', { name: 'Check in Alex and Blake' }));
    expect(await screen.findByTestId('nav-count-arrival')).toHaveTextContent('2');
    await user.click(await screen.findByRole('button', { name: "Undo Blake's check-in" }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('radio', { name: 'Not here' }));
    await user.click(within(dialog).getByRole('button', { name: 'Undo for Blake' }));
    await waitFor(() => expect(screen.getByTestId('nav-count-arrival')).toHaveTextContent('1'));
    expect(sent(app, '/session-checkins/{id}/withdraw')).toEqual([]);

    act(() => app.connectivity.set(true));
    await waitFor(() => expect(sent(app, '/offline-sync')).toHaveLength(1));
    const items = (sent(app, '/offline-sync')[0]?.body as { items: { personId: string }[] }).items;
    expect(new Set(items.map((i) => i.personId))).toEqual(new Set([CHILD_1]));
  });
});

describe('S 2a still expected: "not coming" as told to the desk (PA-19, SPK-ENTRY-009)', () => {
  beforeEach(() => window.localStorage.clear());

  const NOTE = '0192f1a0-0000-7000-8000-0000000000n1';
  const MERGED_RECORD = '0192f1a0-0000-7000-8000-0000000000d1';
  /** A session starting within the hour with Alex and Blake enrolled and nobody here yet. */
  const ALEX_AWAY = {
    personId: CHILD_1,
    givenName: 'Alex',
    familyName: 'Rivera',
    displayName: 'Alex Rivera',
    expectedAbsenceId: NOTE,
    recordedAt: '2026-10-24T12:00:00.000Z',
  };
  function expectedRoutes(
    options: {
      enabled?: boolean;
      alreadyAway?: boolean;
      blakeAbsent?: boolean;
      /** Alex was registered under a duplicate merged since; the coach recorded Alex present. */
      alexMergedAndHere?: boolean;
    } = {},
  ) {
    let away: Array<Record<string, unknown>> = options.alreadyAway ? [ALEX_AWAY] : [];
    return routes({
      'GET /me/permissions': mePermissions({
        actions: ['entry.record_expected_absence'],
        enabled: options.enabled === false ? [] : ['expected_absence'],
      }),
      'GET /sessions': {
        status: 200,
        body: {
          items: [
            {
              sessionId: SESSION_1,
              offeringId: OFFERING,
              offeringName: 'Junior skills',
              sequence: 2,
              title: null,
              // 9:00 to 10:00 AM, within the hour of the desk's clock (DESK_NOW, 8:30 AM).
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
      'GET /attendance': () =>
        new Response(
          JSON.stringify({
            activity: {
              type: 'session',
              id: SESSION_1,
              offeringId: OFFERING,
              sessionId: SESSION_1,
              eventId: null,
            },
            // The coach recorded Blake absent (tour issue 8).
            people: options.blakeAbsent
              ? [{ personId: CHILD_2, effectiveState: 'absent', history: [] }]
              : options.alexMergedAndHere
                ? [{ personId: CHILD_1, effectiveState: 'present', history: [] }]
                : [],
            notComing: away,
            expected: options.alexMergedAndHere
              ? [{ personId: CHILD_1 }, { personId: CHILD_2 }]
              : null,
          }),
          { status: 200 },
        ),
      'GET /enrollments': {
        status: 200,
        body: {
          items: [
            { participantPersonId: options.alexMergedAndHere ? MERGED_RECORD : CHILD_1 },
            { participantPersonId: CHILD_2 },
          ],
          nextCursor: null,
        },
      },
      'GET /session-bookings': { status: 200, body: [] },
      'GET /person-names': {
        status: 200,
        body: {
          items: [
            {
              personId: CHILD_1,
              canonicalPersonId: CHILD_1,
              givenName: 'Alex',
              familyName: 'Rivera',
              displayName: 'Alex Rivera',
              kind: 'child',
            },
            {
              personId: CHILD_2,
              canonicalPersonId: CHILD_2,
              givenName: 'Blake',
              familyName: 'Rivera',
              displayName: 'Blake Rivera',
              kind: 'child',
            },
          ],
        },
      },
      'POST /expected-absences': (request: FakeRequest) => {
        const body = request.body as { personId: string };
        away = [
          {
            personId: body.personId,
            givenName: 'Alex',
            familyName: 'Rivera',
            displayName: 'Alex Rivera',
            expectedAbsenceId: NOTE,
            recordedAt: '2026-10-24T12:00:00.000Z',
          },
        ];
        return new Response(
          JSON.stringify({ id: NOTE, personId: body.personId, recordedAt: away[0]!.recordedAt }),
          { status: 201 },
        );
      },
      'POST /expected-absences/{id}/withdraw': () => {
        away = [];
        return new Response(JSON.stringify({ id: NOTE, status: 'withdrawn' }), { status: 200 });
      },
    });
  }

  it('Mark not coming asks for a reason and who told the desk, the row leaves "Still expected", and it can be taken back', async () => {
    const user = userEvent.setup();
    const app = createTestApp({ now: DESK_NOW, routes: expectedRoutes() });
    render(app.at('/arrival'));
    const list = await screen.findByRole('list', { name: 'Still expected' });
    await within(list).findByText('Alex Rivera');
    expect(within(list).getByText('Blake Rivera')).toBeInTheDocument();
    await user.click(within(list).getByRole('button', { name: 'More for Alex Rivera' }));
    await user.click(screen.getByRole('button', { name: 'Mark not coming' }));
    const dialog = await screen.findByRole('dialog', { name: 'Alex Rivera is not coming' });
    expect(dialog).toHaveTextContent('it is not an attendance mark');
    const confirm = within(dialog).getByRole('button', { name: 'Mark not coming' });
    expect(confirm).toBeDisabled();
    await user.selectOptions(within(dialog).getByLabelText(/Reason/), 'illness');
    await user.click(confirm);
    await waitFor(() =>
      expect(
        app.fake.requests.find((r) => r.method === 'POST' && r.route === '/expected-absences')
          ?.body,
      ).toEqual({
        personId: CHILD_1,
        activity: { type: 'session', offeringId: OFFERING, sessionId: SESSION_1 },
        reasonCode: 'illness',
        toldBy: 'guardian',
      }),
    );
    // The row moved from "Still expected" to "Not coming"; nothing was written to attendance.
    const awayList = await screen.findByRole('list', { name: 'Not coming' });
    expect(within(awayList).getByText('Alex Rivera')).toBeInTheDocument();
    expect(within(awayList).getByText('⊘ Not coming')).toBeInTheDocument();
    await waitFor(() =>
      expect(
        within(screen.getByRole('list', { name: 'Still expected' })).queryByText('Alex Rivera'),
      ).toBeNull(),
    );
    expect(app.fake.requests.filter((r) => r.route === '/attendance-observations')).toHaveLength(0);
    // Coming after all: a withdrawal with its reason, and the row is expected again.
    await user.click(within(awayList).getByRole('button', { name: 'Coming after all' }));
    await waitFor(() =>
      expect(
        app.fake.requests.find((r) => r.route === '/expected-absences/{id}/withdraw')?.body,
      ).toEqual({ reason: 'Coming after all (desk)' }),
    );
    await waitFor(() => expect(screen.queryByRole('list', { name: 'Not coming' })).toBeNull());
    expect(
      await within(screen.getByRole('list', { name: 'Still expected' })).findByText('Alex Rivera'),
    ).toBeInTheDocument();
  });

  it('tour issue 8 (SPK-ENTRY-009): a child the coach recorded absent is not still expected, so the desk offers no "Not coming" for them', async () => {
    const app = createTestApp({ now: DESK_NOW, routes: expectedRoutes({ blakeAbsent: true }) });
    render(app.at('/arrival'));
    const list = await screen.findByRole('list', { name: 'Still expected' });
    expect(await within(list).findByText('Alex Rivera')).toBeInTheDocument();
    expect(within(list).queryByText('Blake Rivera')).toBeNull();
    expect(screen.queryByRole('button', { name: 'More for Blake Rivera' })).toBeNull();
  });

  it('SPK-IAM-007: a child registered under a duplicate merged since is counted once and is not still expected once here', async () => {
    const app = createTestApp({
      now: DESK_NOW,
      routes: expectedRoutes({ alexMergedAndHere: true }),
    });
    render(app.at('/arrival'));
    const list = await screen.findByRole('list', { name: 'Still expected' });
    expect(await within(list).findByText('Blake Rivera')).toBeInTheDocument();
    expect(within(list).getAllByRole('listitem')).toHaveLength(1);
    expect((await screen.findAllByText('present of expected'))[0]!.parentElement).toHaveTextContent(
      '1/2 present of expected',
    );
  });

  it('with the switch off "Mark not coming" is not offered', async () => {
    const user = userEvent.setup();
    const app = createTestApp({ now: DESK_NOW, routes: expectedRoutes({ enabled: false }) });
    render(app.at('/arrival'));
    const list = await screen.findByRole('list', { name: 'Still expected' });
    await within(list).findByText('Alex Rivera');
    await user.click(within(list).getByRole('button', { name: 'More for Alex Rivera' }));
    // The menu is open, and offers what the desk can do.
    expect(screen.getByRole('button', { name: 'More for Alex Rivera' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    expect(screen.queryByRole('button', { name: /Mark not coming/ })).toBeNull();
    expect(app.fake.requests.filter((r) => r.route === '/expected-absences')).toHaveLength(0);
  });

  it('with the switch turned off after a note exists, "Coming after all" still takes it back (a correction is never gated)', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      now: DESK_NOW,
      routes: expectedRoutes({ enabled: false, alreadyAway: true }),
    });
    render(app.at('/arrival'));
    const awayList = await screen.findByRole('list', { name: 'Not coming' });
    await user.click(within(awayList).getByRole('button', { name: 'Coming after all' }));
    await waitFor(() =>
      expect(
        app.fake.requests.find((r) => r.route === '/expected-absences/{id}/withdraw')?.body,
      ).toEqual({ reason: 'Coming after all (desk)' }),
    );
    await waitFor(() => expect(screen.queryByRole('list', { name: 'Not coming' })).toBeNull());
  });
});
