/**
 * SCR-S-01 Today, redesign handoff S 1a / S 3a / S 3b (SPK-UX-006, SPK-READY-001, SPK-STAFF-003,
 * SPK-UX-008, SPK-UX-009): KPI tiles with their second line, the next-hour strip built from the
 * per-check reads, the field board, "Needs action" resolved in place (Assign optimistic with Undo
 * and revert, Ask, Snooze rules, Acknowledge with the expected revision), the session drawer and
 * the weather cancellation with its 2-minute undo window.
 */
import { apiErrorBody, fakeResponse } from '@sportspark/api-client/testing';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { draft, resource } from '../../../features/schedule-facilities/test-fixtures';
import { askedFor } from '../../../testing/asked';
import {
  FACILITY_A,
  FACILITY_B,
  TEST_NOW,
  TODAY_READS,
  createTestApp,
  facilityDirectoryOf,
  mePermissions,
  staffMe,
  todayFeed,
} from '../../../testing/test-app';
import { flush, pendingBatches, resetPendingCancellations } from '../pending-cancellations';
import { EXCEPTION_ID, exceptionItem, operationalException, scheduledEvent } from './fixtures';

const FIXTURE = '0192f1a0-0000-7000-8000-0000000000f1';
const GAME = '0192f1a0-0000-7000-8000-0000000000b1';
const PARTY = '0192f1a0-0000-7000-8000-0000000000b2';
const DECLINED = '0192f1a0-0000-7000-8000-0000000000d1';
const PATEL = '0192f1a0-0000-7000-8000-0000000000d2';
const NGUYEN = '0192f1a0-0000-7000-8000-0000000000d3';
const OSEI = '0192f1a0-0000-7000-8000-0000000000d4';
const OFFER = '0192f1a0-0000-7000-8000-0000000000d5';
const UNCOVERED = '0192f1a0-0000-7000-8000-0000000000e2';

/** TEST_NOW is 12:00 UTC (5:00 AM in Los Angeles); the facility day starts at local midnight. */
function feed(items: unknown[] = [], visible = true) {
  const f = todayFeed(items, [FACILITY_A]);
  f.body.facilities = [
    {
      facilityId: FACILITY_A,
      name: 'North Complex',
      timezone: 'America/Los_Angeles',
      localDate: '2026-10-24',
      window: { start: '2026-10-24T07:00:00.000Z', end: '2026-10-25T07:00:00.000Z' },
      activities: { total: 2, published: 2, canceled: 0, visible },
    },
  ];
  return f;
}

function game(sport: string | null = null) {
  return {
    ...scheduledEvent(GAME, '2026-10-24T12:15:00.000Z', '2026-10-24T13:15:00.000Z'),
    title: 'Desert Foxes vs Lions',
    format: 'U9',
    sport,
    sourceType: 'fixture',
    sourceId: FIXTURE,
    resourceIds: ['res-2'],
  };
}

function party() {
  return {
    ...scheduledEvent(PARTY, '2026-10-24T12:45:00.000Z', '2026-10-24T14:45:00.000Z'),
    kind: 'party',
    title: "Sofia's 9th birthday",
    resourceIds: ['res-3'],
  };
}

const RESOURCE = (id: string, name: string, kind: string, restrictions: unknown[] = []) => ({
  resourceId: id,
  name,
  kind,
  parentResourceId: null,
  inventoryStatus: restrictions.length > 0 ? 'restricted' : 'active',
  conflictUnitIds: [],
  status: restrictions.length > 0 ? 'restricted' : 'in_service',
  restrictions,
});

const OPERATING_STATUS = {
  status: 200,
  body: {
    facilityId: FACILITY_A,
    at: TEST_NOW.toISOString(),
    resources: [
      RESOURCE('res-1', 'Field 1', 'pitch'),
      RESOURCE('res-2', 'Field 2', 'pitch'),
      RESOURCE('res-3', 'Party A', 'room'),
      RESOURCE('res-4', 'Field 4', 'pitch', [
        {
          restrictionId: 'x-1',
          kind: 'closed',
          reason: 'irrigation repair',
          interval: { start: '2026-10-24T08:00:00.000Z', end: '2026-10-24T20:00:00.000Z' },
          taskId: null,
          resourceId: 'res-4',
          affectedConflictUnitIds: [],
        },
      ]),
    ],
  },
};

const READINESS = {
  status: 200,
  body: {
    fixtureId: FIXTURE,
    fixtureStatus: 'scheduled',
    status: 'blocked',
    evaluatedAt: TEST_NOW.toISOString(),
    scheduledStart: '2026-10-24T12:15:00.000Z',
    checks: [
      { name: 'field', status: 'ready', issueCount: 0 },
      { name: 'workforce.required_officials', status: 'blocked', issueCount: 1 },
      { name: 'rosters', status: 'ready', issueCount: 0 },
      { name: 'forms', status: 'ready', issueCount: 0 },
    ],
    issues: [],
    sides: [
      {
        teamEntryId: 'e1',
        teamName: 'Desert Foxes',
        entryStatus: 'approved',
        rosterSize: 12,
        eligiblePlayers: 12,
        unknownPlayers: 0,
        minimumPlayers: 7,
      },
      {
        teamEntryId: 'e2',
        teamName: 'Lions',
        entryStatus: 'approved',
        rosterSize: 11,
        eligiblePlayers: 11,
        unknownPlayers: 0,
        minimumPlayers: 7,
      },
    ],
  },
};

const DETAIL = (eventId: string) => ({
  status: 200,
  body: {
    event: eventId === GAME ? game() : party(),
    teams: [],
    staff: { identified: true, assignments: [] },
    committedPeople: [],
    attendees: { total: 23, byVia: { commitment: 0, enrollment: 0, booking: 0, roster: 23 } },
    fixtureId: eventId === GAME ? FIXTURE : null,
    messageAudience: { teamEntryIds: [], subjectPersonIds: [] },
  },
});

function uncoveredItem() {
  return {
    ...exceptionItem({
      id: `exception:${UNCOVERED}`,
      group: 'staffing',
      category: 'workforce.uncovered_assignment',
      title: 'Uncovered referee (slot 1) for Desert Foxes vs Lions',
      severity: 'high',
      affected: { type: 'fixture', id: FIXTURE },
      ownerQueue: 'league_manager',
      overdue: false,
      ageMinutes: 2,
      nextActions: [],
      details: {
        exceptionId: UNCOVERED,
        role: 'referee',
        slot: 1,
        cause: 'declined',
        startsAt: '2026-10-24T12:15:00.000Z',
        assignmentId: DECLINED,
        revision: 1,
      },
    }),
  };
}

const CANDIDATE = (personId: string, displayName: string, available: boolean) => ({
  personId,
  displayName,
  eligible: true,
  grade: null,
  safeguarding: null,
  reasons: [
    available
      ? {
          code: 'declared_available',
          severity: 'positive',
          message: 'Available',
          sourceType: null,
          sourceIds: [],
        }
      : {
          code: 'availability_not_declared',
          severity: 'info',
          message: 'Not declared',
          sourceType: null,
          sourceIds: [],
        },
    {
      code: 'no_conflicts',
      severity: 'positive',
      message: 'No clash',
      sourceType: null,
      sourceIds: [],
    },
  ],
});

function assignment(
  id: string,
  personId: string,
  status: string,
  extra: Record<string, unknown> = {},
) {
  return {
    id,
    facilityId: FACILITY_A,
    personId,
    kind: 'official',
    targetType: 'fixture',
    targetId: FIXTURE,
    offeringId: null,
    schedulingEventId: GAME,
    targetTitle: 'Desert Foxes vs Lions',
    role: 'referee',
    slot: 1,
    engagement: 'regular',
    status,
    scheduledStart: '2026-10-24T12:15:00.000Z',
    scheduledEnd: '2026-10-24T13:15:00.000Z',
    turnaroundMinutes: 0,
    committedUntil: '2026-10-24T13:15:00.000Z',
    replacesAssignmentId: null,
    offeredAt: null,
    respondedAt: null,
    acceptedAt: null,
    declinedAt: null,
    declineReason: null,
    withdrawnAt: null,
    withdrawnReason: null,
    completedAt: null,
    access: 'full',
    revision: 2,
    createdAt: TEST_NOW.toISOString(),
    updatedAt: TEST_NOW.toISOString(),
    availableActions: [],
    ...extra,
  };
}

function routes(extra: Record<string, unknown> = {}) {
  return {
    'GET /me': staffMe([FACILITY_A]),
    'GET /facilities': facilityDirectoryOf([FACILITY_A]),
    'GET /today': feed([uncoveredItem(), exceptionItem()]),
    'GET /events': { status: 200, body: { items: [game(), party()], nextCursor: null } },
    'GET /facilities/{id}/operating-status': OPERATING_STATUS,
    'GET /sessions': { status: 200, body: { items: [], nextCursor: null } },
    'GET /fixtures/{id}/readiness': READINESS,
    'GET /events/{id}/detail': (req: { params: { id: string } }) =>
      fakeResponse(200, DETAIL(req.params.id).body),
    'GET /assignments/{id}/replacements': {
      status: 200,
      body: {
        assignmentId: DECLINED,
        targetType: 'fixture',
        targetId: FIXTURE,
        role: 'referee',
        slot: 1,
        scheduledStart: '2026-10-24T12:15:00.000Z',
        scheduledEnd: '2026-10-24T13:15:00.000Z',
        requiredQualifications: [],
        evaluatedAt: TEST_NOW.toISOString(),
        candidates: [CANDIDATE(NGUYEN, 'Taylor Nguyen', true), CANDIDATE(OSEI, 'Kofi Osei', false)],
      },
    },
    'GET /assignments': {
      status: 200,
      body: {
        items: [
          assignment(DECLINED, PATEL, 'declined', { declinedAt: '2026-10-24T11:58:00.000Z' }),
        ],
        nextCursor: null,
      },
    },
    'GET /people/{id}': {
      status: 200,
      body: { id: PATEL, givenName: 'Riya', familyName: 'Patel', kind: 'adult' },
    },
    'GET /facilities/{id}/occupancy': {
      status: 200,
      body: {
        facilityId: FACILITY_A,
        window: { start: '2026-10-24T07:00:00.000Z', end: '2026-10-25T07:00:00.000Z' },
        evaluatedAt: TEST_NOW.toISOString(),
        arrivals: { people: 142, visits: 90 },
        departures: { people: 0, visits: 0 },
        recordedOnSite: 142,
        openFromEarlierDays: 0,
        occupancy: {
          status: 'unverified',
          verifiedOccupancy: null,
          reconciledAt: null,
          statement: '',
        },
        lastSnapshot: null,
      },
    },
    'GET /reports/expected-arrivals': {
      status: 200,
      body: {
        values: [
          {
            metric: 'MET-004',
            label: 'Expected arrivals',
            value: 310,
            unit: 'count',
            currency: null,
            dimensions: {},
            unavailableReason: null,
          },
        ],
        rows: [],
        columns: [],
      },
    },
    'GET /exceptions': { status: 200, body: { items: [], nextCursor: null } },
    ...extra,
  };
}

afterEach(() => resetPendingCancellations());

async function needsAction() {
  return within(await screen.findByRole('list', { name: 'Needs action' }));
}

describe('S 1a Today: KPI tiles, strip and field board', () => {
  it('SPK-UX-006: KPI tiles carry the "is that bad?" line', async () => {
    render(createTestApp({ routes: routes() as never }).at('/today'));
    const kpis = within(await screen.findByRole('group', { name: 'Today at a glance' }));
    expect(await kpis.findByText('142')).toBeInTheDocument();
    expect(kpis.getByText('of 310 expected today')).toBeInTheDocument();
    expect(await kpis.findByText(/of 4 · 1 closed/)).toBeInTheDocument();
    expect(kpis.getByText(/blocks a 5:15 AM start/)).toBeInTheDocument();
  });

  it('SPK-UX-010: an issue open for days says days, not thousands of minutes', async () => {
    render(
      createTestApp({
        routes: routes({ 'GET /today': feed([exceptionItem({ ageMinutes: 12_974 })]) }) as never,
      }).at('/today'),
    );
    const kpis = await screen.findByRole('group', { name: 'Today at a glance' });
    await waitFor(() => expect(kpis).toHaveTextContent('Oldest open 9 d'));
    expect(screen.getByRole('list', { name: 'Needs action' })).toHaveTextContent('open 9 d');
  });

  it('tour issue 15 (§4.10, SPK-REPORT-004): a role without the financial reports (the front desk) never asks for sales, and has no tile for them', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /me/permissions': mePermissions({
          staffRoles: ['front_desk'],
          actions: [
            ...TODAY_READS,
            'facilities.view_maintenance',
            'reporting.view_operations_reports',
          ],
        }),
        'GET /reports/sales-by-product-line': {
          status: 403,
          body: apiErrorBody('ACCESS_DENIED'),
        },
      }) as never,
    });
    render(app.at('/today'));
    const kpis = within(await screen.findByRole('group', { name: 'Today at a glance' }));
    expect(await kpis.findByText('142')).toBeInTheDocument();
    expect(await kpis.findByText(/of 4 · 1 closed/)).toBeInTheDocument();
    expect(kpis.queryByText('Taken today')).toBeNull();
    expect(kpis.queryByText('Not available to you')).toBeNull();
    for (const report of ['/reports/sales-by-product-line', '/reports/payment-reconciliation']) {
      expect(
        app.fake.requests.some((r) => r.route === report),
        report,
      ).toBe(false);
    }
  });

  it('SPK-UX-006 / §4.10: a figure the service could not read says so, and only a refusal says "Not available to you"', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /facilities/{id}/occupancy': { status: 500, body: apiErrorBody('INTERNAL_ERROR') },
        // the figure an organization-wide role reads for its money (SPK-PAY-012)
        'GET /reports/payment-reconciliation': {
          status: 403,
          body: apiErrorBody('ACCESS_DENIED'),
        },
      }) as never,
    });
    render(app.at('/today'));
    const kpis = within(await screen.findByRole('group', { name: 'Today at a glance' }));
    expect(
      await kpis.findByText('Not updated: the service did not answer', {}, { timeout: 15_000 }),
    ).toBeInTheDocument();
    expect(await kpis.findAllByText('Not available to you')).toHaveLength(1);
  }, 20_000);

  it('SPK-UX-005: finance finds its issues and the sales on Today, and nothing it may not read is asked for', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /me/permissions': mePermissions({
          staffRoles: ['finance_operator'],
          actions: [
            'support.read_today',
            'scheduling.read_schedule',
            'reporting.view_financial_reports',
          ],
        }),
        'GET /reports/payment-reconciliation': {
          status: 200,
          body: { rows: [], columns: [], values: [] },
        },
      }) as never,
    });
    render(app.at('/today'));
    const kpis = within(await screen.findByRole('group', { name: 'Today at a glance' }));
    expect(await kpis.findByText('Taken today')).toBeInTheDocument();
    expect(kpis.getByText('Open issues')).toBeInTheDocument();
    expect(await screen.findByRole('list', { name: 'Needs action' })).toBeInTheDocument();
    await waitFor(() => expect(kpis.queryByText('Checked in')).toBeNull());
    expect(kpis.queryByText('Spaces in use')).toBeNull();
    expect(await kpis.findByText('$0')).toBeInTheDocument();
    expect(screen.queryByText(/could not be loaded/i)).toBeNull();
    expect(kpis.queryByText('Not available to you')).toBeNull();
    expect(screen.queryByRole('link', { name: 'Open arrival desk' })).toBeNull();
    const asked = new Set(askedFor(app.fake));
    for (const route of [
      '/facilities/{id}/occupancy',
      '/facilities/{id}/operating-status',
      '/reports/expected-arrivals',
      '/field-preparations',
      '/events/{id}/detail',
    ]) {
      expect(asked.has(route), route).toBe(false);
    }
  });

  it('SPK-PAY-011, SPK-PAY-012: Taken today is the money received, a fee paid at the desk too, with what was taken back beside it', async () => {
    const value = (amount: number, dimensions: Record<string, string>) => ({
      metric: 'MET-050',
      value: amount,
      currency: 'USD',
      dimensions,
    });
    const app = createTestApp({
      routes: routes({
        'GET /facilities': facilityDirectoryOf(),
        'GET /me/permissions': mePermissions({ actions: ['reporting.view_financial_reports'] }),
        'GET /reports/payment-reconciliation': {
          status: 200,
          body: {
            rows: [],
            columns: [],
            values: [
              value(305_000, { series: 'receipts' }),
              value(4_550, { series: 'pos_drawer' }),
              value(60_000, { series: 'desk_taken_back', kind: 'returned_check' }),
              value(99_900, { series: 'sales' }),
            ],
          },
        },
      }) as never,
    });
    render(app.at('/today'));
    const kpis = within(await screen.findByRole('group', { name: 'Today at a glance' }));
    expect(await kpis.findByText('$3,095.50')).toBeInTheDocument();
    // The report is for the whole organization: with two facilities the tile says so (§4.3).
    expect(
      await kpis.findByText('all facilities · payments $3,050 · register $45.50 · taken back $600'),
    ).toBeInTheDocument();
    const asked = app.fake.requests.find((r) => r.route === '/reports/payment-reconciliation');
    expect(asked?.query).toEqual({
      periodStart: '2026-10-24T07:00:00.000Z',
      periodEnd: '2026-10-25T07:00:00.000Z',
    });
  });

  it('SPK-PAY-001: somebody who sees one facility only reads its sales, as Sold today, with POS, online and the fees staff charged apart', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /me/permissions': mePermissions({
          actions: [{ id: 'reporting.view_financial_reports', facilityIds: [FACILITY_A] }],
        }),
        'GET /reports/sales-by-product-line': {
          status: 200,
          body: {
            rows: [
              { source: 'point_of_sale', salesMinor: 4_550, currency: 'USD' },
              { source: 'registration', salesMinor: 12_000, currency: 'USD' },
              { source: 'charge', productLine: 'team_fee', salesMinor: 60_000, currency: 'USD' },
            ],
            columns: [],
            values: [],
          },
        },
      }) as never,
    });
    render(app.at('/today'));
    const kpis = within(await screen.findByRole('group', { name: 'Today at a glance' }));
    expect(await kpis.findByText('$765.50')).toBeInTheDocument();
    expect(kpis.getByText('POS $45.50 · online $120 · fees charged $600')).toBeInTheDocument();
  });

  it('SPK-READY-001: every start in the next hour shows its checks; a failed check marks the card and opens its fix', async () => {
    render(createTestApp({ routes: routes() as never }).at('/today'));
    const strip = within(await screen.findByRole('list', { name: 'Starts in the next hour' }));
    const card = strip.getByTestId(`start-${GAME}`);
    expect(await within(card).findByText(/No referee/)).toBeInTheDocument();
    expect(within(card).getByText(/Rosters 12 \/ 11/)).toBeInTheDocument();
    expect(within(card).getByText(/Field ready/)).toBeInTheDocument();
    expect(card).toHaveAttribute('data-blocked', 'true');
    // ✓ checks are text; the failed one is a button.
    expect(within(card).getByRole('button', { name: 'No referee: fix' })).toBeInTheDocument();
    expect(within(card).queryByRole('button', { name: /Field ready/ })).toBeNull();
    expect(screen.getByText(/2 starts · 1 ready/)).toBeInTheDocument();
  });

  it('migration 0304: basketball league play keeps its own kind colour on the strip', async () => {
    render(
      createTestApp({
        routes: routes({
          'GET /events': { status: 200, body: { items: [game('basketball')], nextCursor: null } },
        }) as never,
      }).at('/today'),
    );
    const card = await screen.findByTestId(`start-${GAME}`);
    expect(card.querySelector('.start-kind')).toHaveAttribute('data-kind', 'basketball');
  });

  it('the field board writes each status out: restricted with its reason, the slot needing a person', async () => {
    render(createTestApp({ routes: routes() as never }).at('/today'));
    const board = within(await screen.findByRole('list', { name: 'Field board' }));
    expect(await board.findByText(/Closed: irrigation repair/)).toBeInTheDocument();
    expect(within(board.getByTestId('board-res-4')).getByText('Restricted')).toBeInTheDocument();
    expect(within(board.getByTestId('board-res-2')).getByText('Ref needed')).toBeInTheDocument();
    expect(
      within(board.getByTestId('board-res-2')).getByText(/Free until 5:15/),
    ).toBeInTheDocument();
  });

  it('§4.10: a facility schedule the viewer may not read is said, without asking for it', async () => {
    const app = createTestApp({ routes: routes({ 'GET /today': feed([], false) }) as never });
    render(app.at('/today'));
    expect(
      await screen.findByText(/schedule of this facility is not available to you/),
    ).toBeInTheDocument();
    expect(app.fake.requests.some((r) => r.route === '/events')).toBe(false);
  });

  it('shows a failed Today read with its code and a retry', async () => {
    render(
      createTestApp({
        routes: routes({
          'GET /today': () => fakeResponse(503, apiErrorBody('SERVICE_UNAVAILABLE')),
        }) as never,
      }).at('/today'),
    );
    expect((await screen.findAllByText(/SERVICE_UNAVAILABLE/)).length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('SPK-UX-008 / §5.8: the Live badge and the age of the page say that the figures are not current while the last reads fail, for screen readers too, and Live again after', async () => {
    const user = userEvent.setup();
    let away = false;
    let now = TEST_NOW;
    const app = createTestApp({
      now: () => now,
      routes: routes({
        'GET /today': () =>
          away
            ? fakeResponse(503, apiErrorBody('SERVICE_UNAVAILABLE'))
            : fakeResponse(200, feed().body),
      }) as never,
    });
    render(app.at('/today'));
    const badge = await screen.findByTestId('live-indicator');
    const announced = within(badge).getByRole('status');
    await waitFor(() => expect(screen.getByTestId('last-updated')).toHaveTextContent('Evaluated'));
    expect(screen.getByTestId('last-updated')).toHaveTextContent('Evaluated just now');
    expect(badge).toHaveTextContent('Live · 5:00 AM');
    expect(announced).toBeEmptyDOMElement();

    away = true;
    now = new Date(TEST_NOW.getTime() + 30_000);
    await act(() => app.queryClient.refetchQueries({ queryKey: ['api', '/today'] }));
    await waitFor(() => expect(badge).toHaveTextContent('Not current since 5:00 AM'));
    expect(badge).not.toHaveTextContent('Live');
    expect(announced).toHaveTextContent('Not current since 5:00 AM');
    expect(screen.getByTestId('last-updated')).toHaveTextContent(
      'Not current. Evaluated less than a minute ago',
    );

    away = false;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(badge).toHaveTextContent('Live · '));
    expect(announced).toBeEmptyDOMElement();
    expect(screen.getByTestId('last-updated')).toHaveTextContent('Evaluated just now');
  });

  it('SPK-UX-008 / §5.8: a field board that cannot be read does not call itself Live', async () => {
    let away = false;
    const app = createTestApp({
      routes: routes({
        'GET /facilities/{id}/operating-status': () =>
          away
            ? fakeResponse(503, apiErrorBody('SERVICE_UNAVAILABLE'))
            : fakeResponse(200, OPERATING_STATUS.body),
      }) as never,
    });
    render(app.at('/today'));
    const board = await screen.findByRole('region', { name: 'Field board' });
    expect(within(board).getByText('Live')).toBeInTheDocument();
    away = true;
    await act(() =>
      app.queryClient.refetchQueries({ queryKey: ['api', '/facilities/{id}/operating-status'] }),
    );
    expect(await within(board).findByText(/could not be loaded/)).toBeInTheDocument();
    expect(within(board).queryByText('Live')).not.toBeInTheDocument();
  });

  it('SPK-UX-008: a refusal is an answer: the badge stays Live when something is not for this person', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /today': { status: 403, body: apiErrorBody('ACCESS_DENIED') },
      }) as never,
    });
    render(app.at('/today'));
    await screen.findByTestId('state-unavailable');
    expect(screen.getByTestId('live-indicator')).toHaveTextContent('Live · ');
  });
});

describe('S 1a Needs action, resolved in place', () => {
  it('SPK-STAFF-003: a missing referee of a game on another day names the game and its day', async () => {
    const item = uncoveredItem();
    const later = {
      ...item,
      details: {
        ...item.details,
        targetTitle: 'Desert Foxes vs Lions',
        startsAt: '2026-10-31T12:15:00.000Z',
      },
    };
    render(
      createTestApp({
        routes: routes({
          'GET /today': feed([later]),
          'GET /events': { status: 200, body: { items: [], nextCursor: null } },
        }) as never,
      }).at('/today'),
    );
    const list = await needsAction();
    expect(await list.findByText('No referee for Desert Foxes vs Lions')).toBeInTheDocument();
    expect(list.getByText('Before Sat, Oct 31, 5:15 AM')).toBeInTheDocument();
  });

  it('SPK-STAFF-003: a missing referee shows who declined and the ranked candidates', async () => {
    render(createTestApp({ routes: routes() as never }).at('/today'));
    const list = await needsAction();
    expect(await list.findByText('No referee for Desert Foxes vs Lions')).toBeInTheDocument();
    expect(await list.findByText(/R\. Patel declined at 4:58 AM/)).toBeInTheDocument();
    expect(list.getByText('Blocks start')).toBeInTheDocument();
    expect(await list.findByRole('button', { name: 'Assign Taylor Nguyen' })).toBeInTheDocument();
    expect(list.getByRole('button', { name: 'Ask Kofi Osei' })).toBeInTheDocument();
    // Ordered by start: the blocking referee issue comes before the money issue.
    const titles = list
      .getAllByText(/No referee for|Payment outcome unknown/)
      .map((n) => n.textContent);
    expect(titles[0]).toMatch(/No referee/);
  });

  it('SPK-UX-005, SPK-READY-002: a role that may not read bookings is not sent to one, and its payment is unknown, never "no checks needed"', async () => {
    const rental = {
      ...party(),
      sourceType: 'enrollment.booking',
      sourceId: '0192f1a0-0000-7000-8000-0000000000b9',
    };
    const app = createTestApp({
      routes: routes({
        'GET /events': { status: 200, body: { items: [rental], nextCursor: null } },
        'GET /me/permissions': mePermissions({
          staffRoles: ['facilities_operator'],
          actions: [
            ...TODAY_READS,
            'support.read_today',
            'scheduling.read_schedule',
            'facilities.view_maintenance',
          ],
        }),
      }) as never,
    });
    render(app.at('/today'));
    const checks = within(
      await screen.findByRole('list', { name: "Checks for Sofia's 9th birthday" }),
    );
    expect(await checks.findByText('Payment unknown')).toBeInTheDocument();
    expect(checks.queryByText('No checks needed')).toBeNull();
    const asked = askedFor(app.fake);
    expect(asked).not.toContain('/bookings/{id}');
    expect(asked).not.toContain('/bookings/{id}/roster');
  });

  it('SPK-UX-005, SPK-READY-002: a role that may not read attendance is not sent to it, and the waivers are unknown', async () => {
    const OFFERING = '0192f1a0-0000-7000-8000-0000000000c1';
    const clinic = {
      ...scheduledEvent(PARTY, '2026-10-24T12:45:00.000Z', '2026-10-24T13:45:00.000Z'),
      kind: 'session',
      title: 'Goalkeeper clinic',
      sourceType: 'offering',
      sourceId: OFFERING,
      resourceIds: ['res-3'],
    };
    const app = createTestApp({
      routes: routes({
        'GET /events': { status: 200, body: { items: [clinic], nextCursor: null } },
        'GET /sessions': {
          status: 200,
          body: {
            items: [
              {
                sessionId: '0192f1a0-0000-7000-8000-0000000000c2',
                schedulingEventId: PARTY,
                offeringId: OFFERING,
                capacity: { units: [] },
              },
            ],
            nextCursor: null,
          },
        },
        'GET /offerings/{id}/required-waivers': {
          status: 200,
          body: { offeringId: OFFERING, waivers: [{ policyKey: 'liability' }] },
        },
        'GET /me/permissions': mePermissions({
          staffRoles: ['facilities_operator'],
          actions: [
            ...TODAY_READS,
            'support.read_today',
            'scheduling.read_schedule',
            'facilities.view_maintenance',
          ],
        }),
      }) as never,
    });
    render(app.at('/today'));
    const checks = within(
      await screen.findByRole('list', { name: 'Checks for Goalkeeper clinic' }),
    );
    expect(await checks.findByText('Waivers unknown')).toBeInTheDocument();
    expect(askedFor(app.fake)).not.toContain('/attendance');
  });

  it('SPK-UX-005: support sees that a referee is missing, without candidates it may not ask', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /me/permissions': mePermissions({
          staffRoles: ['support_operator'],
          actions: [
            ...TODAY_READS,
            'support.read_today',
            'scheduling.read_schedule',
            'facilities.view_maintenance',
            'workforce.view_assignments',
          ],
        }),
      }) as never,
    });
    render(app.at('/today'));
    const list = await needsAction();
    expect(await list.findByText('No referee for Desert Foxes vs Lions')).toBeInTheDocument();
    await waitFor(() => expect(list.queryByRole('button', { name: /^(Assign|Ask)/ })).toBeNull());
    expect(list.queryByText(/could not be loaded/)).toBeNull();
    const asked = askedFor(app.fake);
    expect(asked).not.toContain('/assignments/{id}/replacements');
    expect(asked).not.toContain('/assignment-requirements/{id}/candidates');
  });

  it('Assign is optimistic: ✓ at once, the offer is sent, the issue leaves after 2 s and Undo withdraws it', async () => {
    const user = userEvent.setup();
    let release: () => void = () => undefined;
    const app = createTestApp({
      routes: routes({
        'POST /assignments': () =>
          new Promise((resolve) => {
            release = () =>
              resolve(
                fakeResponse(201, {
                  assignment: assignment(OFFER, NGUYEN, 'offered'),
                  operationId: null,
                  uncovered: null,
                }),
              );
          }),
        'POST /assignments/{id}/withdraw': {
          status: 200,
          body: {
            assignment: assignment(OFFER, NGUYEN, 'withdrawn'),
            operationId: null,
            uncovered: null,
          },
        },
      }) as never,
    });
    render(app.at('/today'));
    const list = await needsAction();
    await user.click(await list.findByRole('button', { name: 'Assign Taylor Nguyen' }));
    // Optimistic: the row says Assigned before the API answered.
    expect(list.getByText('Assigned')).toBeInTheDocument();
    const sent = app.fake.requests.find((r) => r.route === '/assignments' && r.method === 'POST');
    expect(sent?.body).toMatchObject({
      personId: NGUYEN,
      kind: 'official',
      role: 'referee',
      targetType: 'fixture',
      targetId: FIXTURE,
      offer: true,
    });
    expect(sent?.headers['idempotency-key']).toBeTruthy();
    act(() => release());
    const toast = await screen.findByTestId('toast');
    expect(toast).toHaveTextContent('Assigned T. Nguyen to Desert Foxes vs Lions');
    await waitFor(
      () => expect(screen.queryByText('No referee for Desert Foxes vs Lions')).toBeNull(),
      {
        timeout: 3000,
      },
    );
    await user.click(within(toast).getByRole('button', { name: 'Undo' }));
    await waitFor(() =>
      expect(app.fake.requests.some((r) => r.route === '/assignments/{id}/withdraw')).toBe(true),
    );
    const withdraw = app.fake.requests.find((r) => r.route === '/assignments/{id}/withdraw');
    expect(withdraw?.params.id).toBe(OFFER);
    expect(withdraw?.body).toMatchObject({ expectedRevision: 2 });
    expect(await screen.findByText('No referee for Desert Foxes vs Lions')).toBeInTheDocument();
  });

  it('a refused Assign reverts the row and says what did not save, with Try again', async () => {
    const user = userEvent.setup();
    render(
      createTestApp({
        routes: routes({
          'POST /assignments': () =>
            fakeResponse(
              409,
              apiErrorBody('ASSIGNMENT_CONFLICT', {
                message: 'T. Nguyen is refereeing on Field 1 at 5:15.',
              }),
            ),
        }) as never,
      }).at('/today'),
    );
    const list = await needsAction();
    await user.click(await list.findByRole('button', { name: 'Assign Taylor Nguyen' }));
    const toast = await screen.findByRole('alert');
    expect(toast).toHaveTextContent(
      /T\. Nguyen was not assigned: T\. Nguyen is refereeing on Field 1 at 5:15\. \(ASSIGNMENT_CONFLICT\)/,
    );
    expect(within(toast).getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    expect(await list.findByRole('button', { name: 'Assign Taylor Nguyen' })).toBeInTheDocument();
  });

  it('Ask sends the offer and keeps the row as "Asked"', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'POST /assignments': {
          status: 201,
          body: {
            assignment: assignment(OFFER, OSEI, 'offered'),
            operationId: null,
            uncovered: null,
          },
        },
      }) as never,
    });
    render(app.at('/today'));
    const list = await needsAction();
    await user.click(await list.findByRole('button', { name: 'Ask Kofi Osei' }));
    expect(await list.findByText(/Asked/)).toBeInTheDocument();
    expect(
      app.fake.requests.find((r) => r.route === '/assignments' && r.method === 'POST')?.body,
    ).toMatchObject({
      personId: OSEI,
      offer: true,
    });
    expect(screen.getByText('No referee for Desert Foxes vs Lions')).toBeInTheDocument();
  });

  it('SPK-STAFF-003 (walkthrough issue 6): after Ask, the re-read finds the asked person no longer eligible and the card still shows them "Asked", never "No qualified, free person found"', async () => {
    const user = userEvent.setup();
    let asked = false;
    const app = createTestApp({
      routes: routes({
        'POST /assignments': () => {
          asked = true;
          return fakeResponse(201, {
            assignment: assignment(OFFER, OSEI, 'offered', {
              offeredAt: '2026-10-24T12:00:00.000Z',
            }),
            operationId: null,
            uncovered: null,
          });
        },
        // The API: an offered person is "already offered for this slot" (blocking); Taylor
        // Nguyen has since been booked elsewhere, so nobody is eligible.
        'GET /assignments/{id}/replacements': () =>
          fakeResponse(200, {
            assignmentId: DECLINED,
            targetType: 'fixture',
            targetId: FIXTURE,
            role: 'referee',
            slot: 1,
            scheduledStart: '2026-10-24T12:15:00.000Z',
            scheduledEnd: '2026-10-24T13:15:00.000Z',
            requiredQualifications: [],
            evaluatedAt: TEST_NOW.toISOString(),
            candidates: asked
              ? [
                  { ...CANDIDATE(NGUYEN, 'Taylor Nguyen', true), eligible: false },
                  { ...CANDIDATE(OSEI, 'Kofi Osei', false), eligible: false },
                ]
              : [CANDIDATE(NGUYEN, 'Taylor Nguyen', true), CANDIDATE(OSEI, 'Kofi Osei', false)],
          }),
        'GET /assignments': () =>
          fakeResponse(200, {
            items: [
              assignment(DECLINED, PATEL, 'declined', { declinedAt: '2026-10-24T11:58:00.000Z' }),
              ...(asked
                ? [assignment(OFFER, OSEI, 'offered', { offeredAt: '2026-10-24T12:00:00.000Z' })]
                : []),
            ],
            nextCursor: null,
          }),
      }) as never,
    });
    render(app.at('/today'));
    const list = await needsAction();
    await user.click(await list.findByRole('button', { name: 'Ask Kofi Osei' }));
    await waitFor(() =>
      expect(
        app.fake.requests.filter((r) => r.route === '/assignments/{id}/replacements').length,
      ).toBeGreaterThan(1),
    );
    expect(await list.findByText(/Asked/)).toBeInTheDocument();
    expect(list.queryByText(/No qualified, free person found/)).toBeNull();
  });

  it('SPK-UX-006 (walkthrough issue 6): an organization-wide exception resolved today counts in "resolved today", one of another facility does not', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /exceptions': (request: { query: Record<string, string> }) =>
          fakeResponse(200, {
            items:
              request.query['status'] === 'resolved'
                ? [
                    operationalException({
                      status: 'resolved',
                      facilityId: null,
                      openedAt: '2026-10-24T11:40:00.000Z',
                      resolvedAt: '2026-10-24T11:50:00.000Z',
                    }),
                    operationalException({
                      id: '0192f1a0-0000-7000-8000-0000000000e2',
                      status: 'resolved',
                      facilityId: FACILITY_B,
                      resolvedAt: '2026-10-24T11:55:00.000Z',
                    }),
                  ]
                : [],
            nextCursor: null,
          }),
      }) as never,
    });
    render(app.at('/today'));
    const card = await screen.findByRole('region', { name: 'Resolved today' });
    expect(card).toHaveTextContent('1 resolved today');
    expect(card).toHaveTextContent('Median time to act: 10 min');
    // Not narrowed by facility: the organization-wide exception has none.
    const reads = app.fake.requests.filter((r) => r.route === '/exceptions');
    expect(reads.length).toBeGreaterThan(0);
    for (const read of reads) expect(read.query['facilityId']).toBeUndefined();
  });

  it('INTERACTIONS 1a row 6: an offer unanswered for 15 minutes moves the issue to the top, in red', async () => {
    render(
      createTestApp({
        routes: routes({
          'GET /today': feed([exceptionItem({ severity: 'critical' }), uncoveredItem()]),
          'GET /assignments': {
            status: 200,
            body: {
              items: [
                assignment(OFFER, OSEI, 'offered', { offeredAt: '2026-10-24T11:40:00.000Z' }),
              ],
              nextCursor: null,
            },
          },
        }) as never,
      }).at('/today'),
    );
    const list = await needsAction();
    expect(await list.findByText('No answer')).toBeInTheDocument();
    const cards = list.getAllByRole('listitem').filter((li) => li.classList.contains('issue-card'));
    expect(cards[0]).toHaveTextContent('No referee for Desert Foxes vs Lions');
    expect(cards[0]).toHaveAttribute('data-edge', 'danger');
  });

  it('INTERACTIONS 1a row 7: a blocking issue cannot be snoozed in the last 15 minutes; another hides for 30 minutes with Undo', async () => {
    const user = userEvent.setup();
    const app = createTestApp({ routes: routes() as never });
    render(app.at('/today'));
    const list = await needsAction();
    const referee = await list.findByTestId(`issue-exception:${UNCOVERED}`);
    expect(within(referee).getByText(/can't be snoozed/)).toBeInTheDocument();
    const money = list.getByTestId(`issue-exception:${EXCEPTION_ID}`);
    await user.click(within(money).getByRole('button', { name: 'Snooze 30 min' }));
    expect(screen.queryByText('Payment outcome unknown for checkout')).toBeNull();
    expect(app.services.preferences?.get('sportspark.today.snoozed')).toContain(
      `exception:${EXCEPTION_ID}`,
    );
    await user.click(
      within(await screen.findByTestId('toast')).getByRole('button', { name: 'Undo' }),
    );
    expect(await screen.findByText('Payment outcome unknown for checkout')).toBeInTheDocument();
  });

  it('§4.9: Acknowledge is offered where the API lists it, with the expected revision and a key', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'POST /exceptions/{id}/acknowledge': { status: 200, body: {} },
      }) as never,
    });
    render(app.at('/today'));
    await user.click(
      await screen.findByRole('button', {
        name: 'Acknowledge: Payment outcome unknown for checkout',
      }),
    );
    await waitFor(() =>
      expect(app.fake.requests.some((r) => r.route === '/exceptions/{id}/acknowledge')).toBe(true),
    );
    const sent = app.fake.requests.find((r) => r.route === '/exceptions/{id}/acknowledge');
    expect(sent?.params.id).toBe(EXCEPTION_ID);
    expect(sent?.body).toEqual({ expectedRevision: 4 });
    expect(sent?.headers['idempotency-key']).toBeTruthy();
  });

  it('§4.10: names the sources not included in words, by facility', async () => {
    const f = feed([]);
    f.body.sources = [
      {
        source: 'facilities.restrictions',
        facilityId: FACILITY_A,
        status: 'not_permitted',
        count: 0,
        truncated: false,
        omitted: null,
      },
    ] as never;
    render(createTestApp({ routes: routes({ 'GET /today': f }) as never }).at('/today'));
    expect(
      await screen.findByText(
        /Not included: field and equipment restrictions \(North Complex: not available to you\)/,
      ),
    ).toBeInTheDocument();
    expect(screen.getByText(/Nothing needs action right now/)).toBeInTheDocument();
  });

  it('SPK-COMP-004: who does not decide about teams is not told of them; who does is told when they cannot be read', async () => {
    const withStatus = (status: 'not_permitted' | 'unavailable') => {
      const f = feed([]);
      f.body.sources = [
        {
          source: 'competition.team_applications',
          facilityId: null,
          status,
          count: 0,
          truncated: false,
          omitted: null,
        },
      ] as never;
      return createTestApp({ routes: routes({ 'GET /today': f }) as never }).at('/today');
    };
    const desk = render(withStatus('not_permitted'));
    expect(await screen.findByText(/Nothing needs action right now/)).toBeInTheDocument();
    expect(screen.queryByText(/Not included/)).not.toBeInTheDocument();
    desk.unmount();
    render(withStatus('unavailable'));
    expect(
      await screen.findByText(
        'Not included: teams that applied (all facilities: unavailable right now).',
      ),
    ).toBeInTheDocument();
  });

  it('S 1d: on a phone two issues show first, then the KPI tiles and the field board; "Show all" lists the rest', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(max-width: 600px)',
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }));
    try {
      const third = exceptionItem({
        id: 'exception:0192f1a0-0000-7000-8000-0000000000c9',
        title: 'Second payment outcome unknown',
      });
      render(
        createTestApp({
          routes: routes({
            'GET /today': feed([uncoveredItem(), exceptionItem(), third]),
          }) as never,
        }).at('/today'),
      );
      const list = await needsAction();
      await list.findByText('No referee for Desert Foxes vs Lions');
      const issues = () => screen.getByRole('list', { name: 'Needs action' }).children;
      expect(issues()).toHaveLength(2);
      const more = screen.getByRole('button', { name: 'Show all 3' });
      // The tiles and the board follow the two issues on the page.
      const kpis = screen.getByRole('group', { name: 'Today at a glance' });
      expect(more.compareDocumentPosition(kpis) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      fireEvent.click(more);
      expect(issues()).toHaveLength(3);
      expect(screen.getByRole('button', { name: 'Show fewer' })).toBeInTheDocument();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('every control is labelled (SPK-UX-009)', async () => {
    render(createTestApp({ routes: routes() as never }).at('/today'));
    await screen.findByRole('button', { name: 'Assign Taylor Nguyen' });
    for (const button of screen.getAllByRole('button')) {
      expect(button).toHaveAccessibleName();
    }
  });
});

describe('S 3a session drawer and S 3b weather cancellation', () => {
  async function openDrawer(user: ReturnType<typeof userEvent.setup>) {
    const card = await screen.findByTestId(`start-${GAME}`);
    const opener = within(card).getAllByRole('button', { name: 'Desert Foxes vs Lions' })[0]!;
    await user.click(opener);
    return { opener, drawer: await screen.findByRole('dialog', { name: 'Desert Foxes vs Lions' }) };
  }

  it('a next-hour card opens the drawer: checks, the fix inline; Escape closes and focus returns', async () => {
    const user = userEvent.setup();
    render(createTestApp({ routes: routes() as never }).at('/today'));
    const { opener, drawer } = await openDrawer(user);
    expect(within(drawer).getByText('Starts in 15 min')).toBeInTheDocument();
    expect(
      await within(drawer).findByText(/No referee assigned\. Best matches:/),
    ).toBeInTheDocument();
    expect(within(drawer).getByRole('link', { name: 'Open check-in' })).toHaveAttribute(
      'href',
      `/arrival?type=event&eventId=${GAME}`,
    );
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Desert Foxes vs Lions' })).toBeNull();
    await waitFor(() => expect(opener).toHaveFocus());
  });

  it('S 3b offers outdoor games ticked and indoor ones unticked; Undo within 2 minutes sends nothing', async () => {
    const user = userEvent.setup();
    const app = createTestApp({ routes: routes() as never });
    render(app.at('/today'));
    const { drawer } = await openDrawer(user);
    await user.click(within(drawer).getByRole('button', { name: 'Cancel game' }));
    const dialog = await screen.findByRole('dialog', { name: 'Cancel games' });
    expect(within(dialog).getByRole('checkbox', { name: /Desert Foxes v Lions/ })).toBeChecked();
    expect(
      within(dialog).getByRole('checkbox', { name: /Sofia's 9th birthday.*indoor/ }),
    ).not.toBeChecked();
    expect(
      within(dialog).getByText(
        /Lightning in the area\. No make-up date yet\. You don't need to come\./,
      ),
    ).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Cancel 1 game and notify' }));
    const toast = await screen.findByTestId('toast');
    expect(toast).toHaveTextContent('1 game canceled');
    expect(within(toast).getByRole('button', { name: /Undo \(2:00\)/ })).toBeInTheDocument();
    expect(pendingBatches()).toHaveLength(1);
    await user.click(within(toast).getByRole('button', { name: /Undo/ }));
    expect(pendingBatches()).toHaveLength(0);
    expect(app.fake.requests.some((r) => r.method === 'PATCH')).toBe(false);
  });

  it('SPK-AT-009 (S 3b): with a class session chosen, the dialog says what its families read: the short reason, not the line (§4.14)', async () => {
    const user = userEvent.setup();
    const practice = {
      ...scheduledEvent(PARTY, '2026-10-24T12:45:00.000Z', '2026-10-24T13:45:00.000Z'),
      kind: 'session',
      title: 'U10 Skills',
      sourceType: 'offering',
      sourceId: FIXTURE,
      resourceIds: ['res-1'],
    };
    const app = createTestApp({
      routes: routes({
        'GET /events': () => fakeResponse(200, { items: [game(), practice], nextCursor: null }),
      }) as never,
    });
    render(app.at('/today'));
    const { drawer } = await openDrawer(user);
    await user.click(within(drawer).getByRole('button', { name: 'Cancel game' }));
    const dialog = await screen.findByRole('dialog', { name: 'Cancel games' });
    const note = /Families in class sessions read only “Bad weather\.”, not your line/;
    const session = within(dialog).getByRole('checkbox', { name: /U10 Skills/ });
    expect(session).toBeChecked();
    expect(within(dialog).getByText(note)).toBeInTheDocument();
    await user.click(within(dialog).getByRole('radio', { name: 'Other' }));
    expect(
      within(dialog).getByText(/Families in class sessions are told only that it is canceled/),
    ).toBeInTheDocument();
    await user.click(within(dialog).getByRole('radio', { name: 'Lightning' }));
    await user.click(session);
    expect(within(dialog).queryByText(note)).toBeNull();
  });

  it('SPK-AT-009 / §4.14 (S 3b): a class session is cancelled with the short reason its families read, beside the staff line', async () => {
    const user = userEvent.setup();
    const practice = {
      ...scheduledEvent(PARTY, '2026-10-24T12:45:00.000Z', '2026-10-24T13:45:00.000Z'),
      kind: 'session',
      title: 'U10 Skills',
      sourceType: 'offering',
      sourceId: FIXTURE,
      resourceIds: ['res-1'],
    };
    const app = createTestApp({
      routes: routes({
        'GET /events': () => fakeResponse(200, { items: [game(), practice], nextCursor: null }),
        'GET /sessions': {
          status: 200,
          body: {
            items: [
              {
                sessionId: PARTY,
                schedulingEventId: PARTY,
                offeringId: FIXTURE,
                capacity: { units: [] },
              },
            ],
            nextCursor: null,
          },
        },
        'POST /sessions/{id}/cancel': { status: 200, body: { id: PARTY, status: 'canceled' } },
      }) as never,
    });
    render(app.at('/today'));
    const { drawer } = await openDrawer(user);
    await user.click(within(drawer).getByRole('button', { name: 'Cancel game' }));
    const dialog = await screen.findByRole('dialog', { name: 'Cancel games' });
    await user.click(within(dialog).getByRole('radio', { name: 'Field closed' }));
    await user.type(within(dialog).getByRole('textbox'), 'Pump broke.');
    await user.click(within(dialog).getByRole('button', { name: /^Cancel .*and notify$/ }));
    await act(() => flush(pendingBatches()[0]!.id));
    const cancel = app.fake.requests.find((r) => r.route === '/sessions/{id}/cancel');
    expect(cancel?.body).toEqual({
      reason: 'The field is closed. No make-up date yet. Pump broke.',
      familyReason: 'field_closed',
    });
  });

  it('S 3b: when the window closes, a game is cancelled through competition with its revision and the reason', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'GET /fixtures/{id}': { status: 200, body: { id: FIXTURE, revision: 7, notes: null } },
        'PATCH /fixtures/{id}': {
          status: 200,
          body: { fixture: { id: FIXTURE }, operationId: 'op', operationStatus: 'succeeded' },
        },
      }) as never,
    });
    render(app.at('/today'));
    const { drawer } = await openDrawer(user);
    await user.click(within(drawer).getByRole('button', { name: 'Cancel game' }));
    const dialog = await screen.findByRole('dialog', { name: 'Cancel games' });
    await user.type(within(dialog).getByRole('textbox'), 'Fields reopen at 1 PM.');
    await user.click(within(dialog).getByRole('button', { name: 'Cancel 1 game and notify' }));
    const batch = pendingBatches()[0]!;
    await act(() => flush(batch.id));
    const patch = app.fake.requests.find(
      (r) => r.method === 'PATCH' && r.route === '/fixtures/{id}',
    );
    expect(patch?.params.id).toBe(FIXTURE);
    expect(patch?.body).toEqual({
      action: 'cancel',
      expectedRevision: 7,
      reason: 'Lightning in the area. No make-up date yet. Fields reopen at 1 PM.',
    });
    expect(
      await screen.findByText(/1 game canceled\. Families are being told\./),
    ).toBeInTheDocument();
  });

  it('SPK-STAFF-003 (S 3b): once a game is canceled for weather, no replacement candidates are asked for it', async () => {
    const user = userEvent.setup();
    let canceled = false;
    const app = createTestApp({
      routes: routes({
        'GET /events': () =>
          fakeResponse(200, {
            items: [canceled ? { ...game(), status: 'canceled' } : game(), party()],
            nextCursor: null,
          }),
        'GET /fixtures/{id}': { status: 200, body: { id: FIXTURE, revision: 7, notes: null } },
        'PATCH /fixtures/{id}': () => {
          canceled = true;
          return fakeResponse(200, {
            fixture: { id: FIXTURE },
            operationId: 'op',
            operationStatus: 'succeeded',
          });
        },
      }) as never,
    });
    render(app.at('/today'));
    // Before the cancellation the uncovered referee card asks for its replacements.
    await waitFor(() =>
      expect(app.fake.requests.some((r) => r.route === '/assignments/{id}/replacements')).toBe(
        true,
      ),
    );
    const { drawer } = await openDrawer(user);
    await user.click(within(drawer).getByRole('button', { name: 'Cancel game' }));
    const dialog = await screen.findByRole('dialog', { name: 'Cancel games' });
    await user.click(within(dialog).getByRole('button', { name: 'Cancel 1 game and notify' }));
    const batch = pendingBatches()[0]!;
    const sent = app.fake.requests.length;
    await act(() => flush(batch.id));
    // The re-read finds the game canceled while the uncovered item is still in the feed.
    await waitFor(() =>
      expect(
        app.fake.requests.slice(sent).some((r) => r.method === 'GET' && r.route === '/events'),
      ).toBe(true),
    );
    const list = await needsAction();
    await waitFor(() => expect(list.queryByText(/No referee for Desert Foxes/)).toBeNull());
    const after = app.fake.requests.slice(sent);
    expect(after.some((r) => r.route === '/assignments/{id}/replacements')).toBe(false);
    expect(after.some((r) => r.route === '/assignment-requirements/{id}/candidates')).toBe(false);
  });

  it('the Today permissions call is the shell one: Today makes no extra permissions read', async () => {
    const app = createTestApp({
      routes: { ...routes(), 'GET /me/permissions': mePermissions() } as never,
    });
    render(app.at('/today'));
    await screen.findByRole('list', { name: 'Needs action' });
    expect(app.fake.requests.filter((r) => r.route === '/me/permissions')).toHaveLength(1);
  });
});

describe('Phase 8: the field crew’s preparation drives the Field check and a red issue', () => {
  const preparations = (items: string[], status = 'in_progress') => ({
    status: 200,
    body: {
      facilityId: FACILITY_A,
      date: '2026-10-24',
      timezone: 'America/Los_Angeles',
      checklist: ['lines', 'goals_anchored', 'nets', 'corner_flags'],
      items: [
        {
          id: 'fp-2',
          facilityId: FACILITY_A,
          resourceId: 'res-2',
          date: '2026-10-24',
          checkedItems: items,
          status,
          readyAt: null,
          readyBy: null,
          updatedBy: { kind: 'staff', accountId: null, personId: null, actorLabel: 'Crew' },
          revision: 2,
          updatedAt: TEST_NOW.toISOString(),
        },
      ],
    },
  });

  it('SPK-READY-001: a pitch not ready 15 minutes before its first use is a red Needs action issue and a failed Field check', async () => {
    const app = createTestApp({
      routes: routes({ 'GET /field-preparations': preparations(['lines', 'nets']) }) as never,
    });
    render(app.at('/today'));
    const issue = await screen.findByTestId(/^issue-field-not-ready:res-2:/);
    expect(
      within(issue).getByText('Field 2 not ready for Desert Foxes vs Lions'),
    ).toBeInTheDocument();
    expect(within(issue).getByText(/2 of 4 checks done/)).toBeInTheDocument();
    expect(within(issue).getByRole('link', { name: 'Open fields' })).toHaveAttribute(
      'href',
      '/workspace/fields',
    );
    const strip = within(await screen.findByRole('list', { name: 'Starts in the next hour' }));
    expect(await strip.findByText(/Field not ready/)).toBeInTheDocument();
  });

  it('SPK-READY-001: once the crew marks it ready, the issue is gone', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /field-preparations': preparations(
          ['lines', 'goals_anchored', 'nets', 'corner_flags'],
          'ready',
        ),
      }) as never,
    });
    render(app.at('/today'));
    await screen.findByRole('list', { name: 'Needs action' });
    expect(screen.queryByTestId(/^issue-field-not-ready/)).not.toBeInTheDocument();
  });
});

/**
 * jsdom lays nothing out: each board line is given a box (rows 40 px apart, 1500 px wide from
 * x = 0). The board's axis for these events runs 5 AM to 8 PM local (12:00 to 03:00 UTC, 15 hours),
 * so an hour is 100 px.
 */
describe('INTERACTIONS 1a row 4: dragging a booking on the field board (S 3e rules)', () => {
  const LINE = { width: 1500, height: 40 };
  const AXIS_START = Date.parse('2026-10-24T12:00:00.000Z');
  let restore: (() => void) | null = null;
  beforeEach(() => {
    const original = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function (this: Element) {
      if (this.classList.contains('board-line')) {
        const top = [...document.querySelectorAll('.board-line')].indexOf(this) * LINE.height;
        return {
          x: 0,
          y: top,
          left: 0,
          top,
          width: LINE.width,
          height: LINE.height,
          right: LINE.width,
          bottom: top + LINE.height,
          toJSON: () => ({}),
        } as DOMRect;
      }
      return original.call(this);
    };
    restore = () => {
      Element.prototype.getBoundingClientRect = original;
    };
  });
  afterEach(() => {
    restore?.();
    restore = null;
  });

  /** x of an instant on every board line. */
  const xAt = (iso: string) => ((Date.parse(iso) - AXIS_START) / 3_600_000) * 100;
  const yOf = (resourceId: string) =>
    [...document.querySelectorAll('.board-line')].indexOf(
      screen.getByTestId(`board-line-${resourceId}`),
    ) *
      LINE.height +
    20;
  const pointer = (type: string, p: { x: number; y: number }) => {
    const e = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: p.x, clientY: p.y });
    Object.defineProperty(e, 'pointerId', { value: 1 });
    return e;
  };
  const press = (block: HTMLElement, from: { x: number; y: number }) => {
    fireEvent.pointerDown(block, {
      pointerId: 1,
      button: 0,
      pointerType: 'mouse',
      clientX: from.x,
      clientY: from.y,
    });
    act(() => {
      window.dispatchEvent(pointer('pointermove', { x: from.x + 10, y: from.y }));
    });
  };
  const moveTo = (to: { x: number; y: number }) =>
    act(() => {
      window.dispatchEvent(pointer('pointermove', to));
    });
  const drop = (to: { x: number; y: number }) =>
    act(() => {
      window.dispatchEvent(pointer('pointerup', to));
    });

  const MOVE_DRAFT = draft({ id: 'd-move', name: 'Move: Desert Foxes vs Lions', revision: 1 });
  /** What the board and the strip read, as every scheduling role holds it. */
  const BOARD_READS = [
    'scheduling.read_schedule',
    'scheduling.read_event_detail',
    'facilities.view_maintenance',
  ];
  const moveRoutes = (extra: Record<string, unknown> = {}) =>
    routes({
      // A scheduler who publishes: the two actions a move needs (`useMoveAbility`).
      'GET /me/permissions': mePermissions({
        actions: [...BOARD_READS, 'scheduling.manage_drafts', 'scheduling.publish_schedule'].map(
          (id) => ({ id, facilityIds: [FACILITY_A] }),
        ),
      }),
      'GET /resources': {
        status: 200,
        body: [
          resource({ id: 'res-1', name: 'Field 1' }),
          resource({ id: 'res-2', name: 'Field 2' }),
          resource({ id: 'res-3', name: 'Party A', kind: 'room' }),
          resource({ id: 'res-4', name: 'Field 4' }),
        ],
      },
      'GET /closures': { status: 200, body: [] },
      'GET /slot-holds': { status: 200, body: { items: [] } },
      'POST /schedule-drafts': { status: 201, body: MOVE_DRAFT },
      'POST /schedule-drafts/{id}/validate': {
        status: 200,
        body: {
          ...MOVE_DRAFT,
          status: 'validated',
          revision: 2,
          validationResults: { ok: true, validatedAt: TEST_NOW.toISOString(), issues: [] },
        },
      },
      'POST /schedule-drafts/{id}/publish': { status: 200, body: { id: 'pub-1' } },
      'POST /schedule-drafts/{id}/discard': {
        status: 200,
        body: { ...MOVE_DRAFT, status: 'discarded', revision: 3 },
      },
      ...extra,
    });
  const gameBlock = async () => {
    const block = await screen.findByTestId(`board-block-${GAME}`);
    await waitFor(() => expect(block).toHaveAttribute('data-draggable', 'true'));
    return block;
  };

  it('SPK-SCHED-005: a drop on a free hour of another field writes and validates a one-change draft, marks the old place and waits for Notify', async () => {
    const user = userEvent.setup();
    const app = createTestApp({ routes: moveRoutes() as never });
    render(app.at('/today'));
    const block = await gameBlock();
    // Grabbed at 5:30 on Field 2, dropped on Field 1 an hour later: 6:15 to 7:15.
    const from = { x: xAt('2026-10-24T12:30:00.000Z'), y: yOf('res-2') };
    const to = { x: xAt('2026-10-24T13:30:00.000Z'), y: yOf('res-1') };
    press(block, from);
    moveTo(to);
    const target = screen.getByTestId('board-res-1');
    expect(
      within(target).getByText(/✓ Free · drop Desert Foxes vs Lions here at 6:15 AM/),
    ).toBeInTheDocument();
    expect(target).toHaveAttribute('data-drop-row', 'true');
    expect(screen.getByTestId('board-line-res-2').querySelector('[data-was]')).not.toBeNull();
    drop(to);
    await waitFor(() =>
      expect(app.fake.requests.some((r) => r.route === '/schedule-drafts/{id}/validate')).toBe(
        true,
      ),
    );
    const created = app.fake.requests.find(
      (r) => r.method === 'POST' && r.route === '/schedule-drafts',
    );
    expect(created?.body).toMatchObject({
      facilityId: FACILITY_A,
      name: 'Move: Desert Foxes vs Lions',
      changes: [
        {
          kind: 'move',
          targetEventId: GAME,
          proposed: {
            scheduledStart: '2026-10-24T13:15:00.000Z',
            scheduledEnd: '2026-10-24T14:15:00.000Z',
          },
          resourceIds: ['res-1'],
        },
      ],
    });
    expect(created?.headers['idempotency-key']).toBeTruthy();
    // Nobody is told yet: the old place stays marked, the new row says so, the toast offers Notify.
    const toast = await screen.findByTestId('toast');
    expect(toast).toHaveTextContent('Not told yet');
    expect(
      within(screen.getByTestId('board-res-1')).getByText(
        /Desert Foxes vs Lions → 6:15 AM · not told yet/,
      ),
    ).toBeInTheDocument();
    expect(screen.getByTestId('board-line-res-2').querySelector('[data-was]')).not.toBeNull();
    expect(app.fake.requests.some((r) => r.route === '/schedule-drafts/{id}/publish')).toBe(false);
    await user.click(await within(toast).findByRole('button', { name: 'Notify 23 people' }));
    await waitFor(() =>
      expect(
        app.fake.requests.find((r) => r.route === '/schedule-drafts/{id}/publish')?.params,
      ).toEqual({ id: 'd-move' }),
    );
    expect(await screen.findByText('Moved. 23 people were told.')).toBeInTheDocument();
  });

  it('Undo discards the draft: nothing is published', async () => {
    const user = userEvent.setup();
    const app = createTestApp({ routes: moveRoutes() as never });
    render(app.at('/today'));
    const block = await gameBlock();
    const from = { x: xAt('2026-10-24T12:30:00.000Z'), y: yOf('res-2') };
    const to = { x: xAt('2026-10-24T15:30:00.000Z'), y: yOf('res-2') };
    press(block, from);
    moveTo(to);
    drop(to);
    const toast = await screen.findByTestId('toast');
    await user.click(await within(toast).findByRole('button', { name: 'Undo' }));
    await waitFor(() =>
      expect(app.fake.requests.some((r) => r.route === '/schedule-drafts/{id}/discard')).toBe(true),
    );
    expect(app.fake.requests.some((r) => r.route === '/schedule-drafts/{id}/publish')).toBe(false);
  });

  it('over a clash the row names what it hits, and the drop snaps back without asking the API', async () => {
    const app = createTestApp({ routes: moveRoutes() as never });
    render(app.at('/today'));
    const block = await gameBlock();
    // Onto the party room while the party is on (5:45 to 7:45).
    const from = { x: xAt('2026-10-24T12:30:00.000Z'), y: yOf('res-2') };
    const to = { x: xAt('2026-10-24T13:30:00.000Z'), y: yOf('res-3') };
    press(block, from);
    moveTo(to);
    const row = screen.getByTestId('board-res-3');
    expect(row).toHaveAttribute('data-clash-row', 'true');
    expect(within(row).getByText(/✕ Clashes with Sofia's 9th birthday/)).toBeInTheDocument();
    drop(to);
    expect(
      (await screen.findAllByText(/Not moved: it clashes with Sofia's 9th birthday/)).length,
    ).toBeGreaterThan(0);
    expect(app.fake.requests.some((r) => r.route === '/schedule-drafts')).toBe(false);
    expect(screen.getByTestId('board-line-res-2').querySelector('[data-was]')).toBeNull();
  });

  it('a slot hold on the space is a clash too (SPK-SCHED-011, PA-18)', async () => {
    const app = createTestApp({
      routes: moveRoutes({
        'GET /slot-holds': {
          status: 200,
          body: {
            items: [
              {
                id: 'hold-1',
                facilityId: FACILITY_A,
                resourceId: 'res-1',
                start: '2026-10-24T13:00:00.000Z',
                end: '2026-10-24T15:00:00.000Z',
                purpose: 'Chen party',
                heldByPersonId: 'p-1',
                mine: false,
                placedAt: TEST_NOW.toISOString(),
                expiresAt: '2026-10-24T12:15:00.000Z',
                status: 'active',
                endedAt: null,
                extensions: 0,
                extensionsLeft: 1,
                revision: 1,
              },
            ],
          },
        },
      }) as never,
    });
    render(app.at('/today'));
    const block = await gameBlock();
    await waitFor(() =>
      expect(app.fake.requests.some((r) => r.route === '/slot-holds')).toBe(true),
    );
    const from = { x: xAt('2026-10-24T12:30:00.000Z'), y: yOf('res-2') };
    const to = { x: xAt('2026-10-24T13:30:00.000Z'), y: yOf('res-1') };
    press(block, from);
    moveTo(to);
    expect(
      await within(screen.getByTestId('board-res-1')).findByText(
        /✕ Clashes with the hold for Chen party/,
      ),
    ).toBeInTheDocument();
    drop(to);
  });

  it('a viewer who does not publish the schedule cannot drag, and the schedule records are not read', async () => {
    const app = createTestApp({
      routes: moveRoutes({
        'GET /me/permissions': mePermissions({
          actions: BOARD_READS.map((id) => ({ id, facilityIds: [FACILITY_A] })),
        }),
      }) as never,
    });
    render(app.at('/today'));
    const block = await screen.findByTestId(`board-block-${GAME}`);
    expect(block).not.toHaveAttribute('data-draggable');
    press(block, { x: xAt('2026-10-24T12:30:00.000Z'), y: yOf('res-2') });
    drop({ x: xAt('2026-10-24T15:30:00.000Z'), y: yOf('res-2') });
    expect(app.fake.requests.some((r) => r.route === '/resources')).toBe(false);
    expect(app.fake.requests.some((r) => r.route === '/schedule-drafts')).toBe(false);
  });

  it("SPK-UX-009: the keyboard path is the session drawer's Move form, the schedule's own", async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: moveRoutes({
        'POST /events/{id}/move': { status: 200, body: { ...game(), revision: 2 } },
      }) as never,
    });
    render(app.at('/today'));
    const card = await screen.findByTestId(`start-${GAME}`);
    await user.click(within(card).getAllByRole('button', { name: 'Desert Foxes vs Lions' })[0]!);
    const drawer = await screen.findByRole('dialog', { name: 'Desert Foxes vs Lions' });
    const moveButton = within(drawer).getByRole('button', { name: 'Move' });
    expect(moveButton).toHaveAttribute('aria-expanded', 'false');
    await user.click(moveButton);
    const form = within(drawer).getByRole('form', { name: 'Move this event' });
    await user.click(within(form).getByRole('button', { name: 'Move and publish' }));
    await waitFor(() =>
      expect(
        app.fake.requests.find((r) => r.method === 'POST' && r.route === '/events/{id}/move')?.body,
      ).toMatchObject({
        scheduledStart: '2026-10-24T12:15:00.000Z',
        scheduledEnd: '2026-10-24T13:15:00.000Z',
        expectedRevision: 1,
      }),
    );
  });
});
