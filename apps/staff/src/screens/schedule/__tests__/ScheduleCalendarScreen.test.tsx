/**
 * SCR-S-03 Schedule calendar and resource view: SPK-SCHED-001/002 (whole pitch and subdivision
 * relationships, shared space), SPK-SCHED-003 (occupied interval with buffers), SPK-SCHED-008
 * (facility-local day window and times from the facility directory), SPK-FAC-003 (restrictions
 * shown), program sessions by facility (CAT-01 `GET /v1/sessions`), cursor pages ("Load more
 * events"), SPK-UX-008 states.
 */
import { apiErrorBody, fakeResponse, type FakeHandler } from '@sportspark/api-client/testing';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import {
  HALF_A,
  HALF_B,
  INVENTORY,
  PITCH,
  ROOM,
  closure,
  event,
  facilityDirectory,
  facilitySummary,
  oneFacilityRoutes,
  page,
} from '../../../features/schedule-facilities/test-fixtures';
import { askedFor } from '../../../testing/asked';
import {
  FACILITY_A,
  FACILITY_B,
  createTestApp,
  mePermissions,
  staffMe,
} from '../../../testing/test-app';
import { findErrorCode } from '../../../testing/error-code';

const GAME = event({
  id: 'e-game',
  title: 'U12 Red v Blue',
  resourceIds: [PITCH],
  setupMinutes: 15,
  cleanupMinutes: 10,
});
const SMALL = event({
  id: 'e-small',
  title: '7v7 adult league',
  resourceIds: [HALF_B],
  scheduledStart: '2026-10-24T17:00:00.000Z',
  scheduledEnd: '2026-10-24T18:00:00.000Z',
});
const SESSION_ID = '0192f1a0-0000-7000-8000-0000000005e1';
const OFFERING_ID = '0192f1a0-0000-7000-8000-0000000000f1';
/** A program session at facility A, 16:00 to 17:00 in Los Angeles (FacilitySession, CAT-01). */
const SESSION = {
  sessionId: SESSION_ID,
  offeringId: OFFERING_ID,
  offeringName: 'U8 Saturday skills',
  sequence: 3,
  title: null,
  scheduledStart: '2026-10-24T23:00:00.000Z',
  scheduledEnd: '2026-10-25T00:00:00.000Z',
  status: 'scheduled' as const,
  schedulingEventId: null as string | null,
  facilityId: FACILITY_A,
  timezone: 'America/Los_Angeles',
};

/** The per-space text list (the timeline above repeats titles in its blocks). */
const bySpace = () => within(screen.getByTestId('bookings-by-space'));
const bySpaceAsync = async () => within(await screen.findByTestId('bookings-by-space'));

function routes(overrides: Record<string, FakeHandler> = {}): Record<string, FakeHandler> {
  return {
    ...oneFacilityRoutes(),
    'GET /resources': { status: 200, body: INVENTORY },
    'GET /events': page([GAME, SMALL]),
    'GET /sessions': page([SESSION]),
    'GET /closures': {
      status: 200,
      body: [
        closure({
          id: 'c-1',
          resourceId: HALF_A,
          source: 'maintenance',
          status: 'active',
          reason: 'Goal mouth repair',
          interval: { start: '2026-10-24T15:00:00.000Z', end: '2026-10-24T23:00:00.000Z' },
        }),
      ],
    },
    ...overrides,
  };
}

describe('SCR-S-03 ScheduleCalendarScreen', () => {
  it('SPK-SCHED-008: asks the API for the facility-local day and shows facility-local times', async () => {
    const app = createTestApp({ routes: routes() });
    render(app.at('/schedule/calendar'));
    expect(await screen.findByTestId('calendar-event-e-game')).toHaveTextContent(
      '6:00 PM to 7:30 PM PDT',
    );
    const request = app.fake.requests.find((r) => r.route === '/events');
    expect(request?.query).toMatchObject({
      facilityId: FACILITY_A,
      start: '2026-10-24T07:00:00.000Z',
      end: '2026-10-25T07:00:00.000Z',
    });
    expect(
      screen.getByText(/Times are facility local time \(America\/Los_Angeles/),
    ).toBeInTheDocument();
  });

  it('SPK-SCHED-002/003: a whole-pitch booking blocks both halves, with its occupied interval including buffers', async () => {
    const app = createTestApp({ routes: routes() });
    render(app.at('/schedule/calendar'));
    const pitch = await screen.findByTestId(`calendar-resource-${PITCH}`);
    expect(within(pitch).getByText('U12 Red v Blue')).toBeInTheDocument();
    expect(
      within(pitch).getByText(
        /Space occupied .*5:45 PM to 7:40 PM PDT \(setup 15 min, cleanup 10 min\)/,
      ),
    ).toBeInTheDocument();
    // The pitch is blocked by the south half's own booking too.
    expect(
      within(pitch).getByText('Blocked by shared space: 7v7 adult league'),
    ).toBeInTheDocument();
    const north = screen.getByTestId(`calendar-resource-${HALF_A}`);
    expect(within(north).getByText('Blocked by shared space: U12 Red v Blue')).toBeInTheDocument();
    expect(
      within(north).getByRole('heading', { name: /Pitch 1 North Subdivision, part of Pitch 1/ }),
    ).toBeInTheDocument();
    // The halves do not block each other.
    expect(within(north).queryByText(/7v7 adult league/)).toBeNull();
  });

  it('SPK-FAC-003: shows a maintenance restriction on the subdivision and on the whole pitch, as text', async () => {
    const app = createTestApp({ routes: routes() });
    render(app.at('/schedule/calendar'));
    const north = await screen.findByTestId(`calendar-resource-${HALF_A}`);
    expect(
      within(north).getByText('Maintenance restriction: Goal mouth repair'),
    ).toBeInTheDocument();
    expect(within(north).getByText('active: space closed')).toBeInTheDocument();
    const pitch = screen.getByTestId(`calendar-resource-${PITCH}`);
    expect(within(pitch).getByText(/on Pitch 1 North/)).toBeInTheDocument();
    expect(within(north).getByRole('link', { name: 'Closure impact' })).toHaveAttribute(
      'href',
      '/schedule/closures/c-1',
    );
  });

  it('moves by facility-local days with keyboard-operable controls', async () => {
    const user = userEvent.setup();
    const app = createTestApp({ routes: routes() });
    render(app.at('/schedule/calendar'));
    await screen.findByTestId('calendar-event-e-game');
    await user.click(screen.getByRole('button', { name: 'Next day' }));
    await waitFor(() =>
      expect(app.fake.requests.filter((r) => r.route === '/events').at(-1)?.query.start).toBe(
        '2026-10-25T07:00:00.000Z',
      ),
    );
    // Week (S 2b) keeps the date: the Monday-to-Sunday week holding Sunday 2026-10-25.
    await user.click(screen.getByRole('radio', { name: 'Week' }));
    await waitFor(() =>
      expect(app.fake.requests.filter((r) => r.route === '/events').at(-1)?.query).toMatchObject({
        start: '2026-10-19T07:00:00.000Z',
        end: '2026-10-26T07:00:00.000Z',
      }),
    );
    await user.click(screen.getByRole('button', { name: 'Next week' }));
    await waitFor(() =>
      expect(app.fake.requests.filter((r) => r.route === '/events').at(-1)?.query).toMatchObject({
        start: '2026-10-26T07:00:00.000Z',
        // The week holds the 25-hour day of 2026-11-01 and ends at midnight PST.
        end: '2026-11-02T08:00:00.000Z',
      }),
    );
  });

  it('stale version: a refresh that brings a changed published revision shows a banner, not a silent swap', async () => {
    const user = userEvent.setup();
    const app = createTestApp({ routes: routes() });
    render(app.at('/schedule/calendar'));
    await screen.findByTestId('calendar-event-e-game');
    app.fake.set(
      'GET /events',
      page([
        { ...GAME, revision: 2, publishedRevision: 2, title: 'U12 Red v Blue (moved)' },
        SMALL,
      ]),
    );
    await app.queryClient.invalidateQueries({ queryKey: ['api', '/events'] });
    expect(await screen.findByTestId('schedule-changed')).toHaveTextContent('Schedule changed');
    expect(bySpace().getByText('U12 Red v Blue')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Show the latest' }));
    expect(await (await bySpaceAsync()).findByText('U12 Red v Blue (moved)')).toBeInTheDocument();
    expect(screen.queryByTestId('schedule-changed')).toBeNull();
  });

  it('an explicit Refresh shows the latest schedule straight away, without the banner', async () => {
    const user = userEvent.setup();
    const app = createTestApp({ routes: routes() });
    render(app.at('/schedule/calendar'));
    await screen.findByTestId('calendar-event-e-game');
    app.fake.set(
      'GET /events',
      page([
        { ...GAME, revision: 2, publishedRevision: 2, title: 'U12 Red v Blue (moved)' },
        SMALL,
      ]),
    );
    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await (await bySpaceAsync()).findByText('U12 Red v Blue (moved)')).toBeInTheDocument();
    expect(screen.queryByTestId('schedule-changed')).toBeNull();
    expect(bySpace().queryByText('U12 Red v Blue')).toBeNull();
  });

  it('empty: says nothing is booked and still shows the spaces', async () => {
    const app = createTestApp({
      routes: routes({ 'GET /events': page([]), 'GET /closures': { status: 200, body: [] } }),
    });
    render(app.at('/schedule/calendar'));
    expect(await screen.findByText(/Nothing is booked on this day yet/)).toBeInTheDocument();
    expect(screen.getByTestId(`calendar-resource-${PITCH}`)).toHaveTextContent(
      'Free for the whole range.',
    );
  });

  it('truncated range: more events than loaded never reads as free, and the notice does not suggest choosing a space', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /events': page([], 'next-page'),
        'GET /closures': { status: 200, body: [] },
      }),
    });
    render(app.at('/schedule/calendar'));
    expect(await screen.findByTestId('events-truncated')).toHaveTextContent(
      'Showing the 0 events loaded so far; more exist in this range and are not shown yet, so a space may look free when it is not.',
    );
    expect(screen.queryByRole('heading', { name: 'No events in this range' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Load more events' })).toBeInTheDocument();
    expect(screen.queryByText(/Choose one space/)).toBeNull();
    expect(screen.getByTestId(`calendar-resource-${PITCH}`)).not.toHaveTextContent(
      'Free for the whole range.',
    );
    expect(screen.getByTestId(`calendar-resource-${PITCH}`)).toHaveTextContent(
      'more events exist in this range than were loaded',
    );
  });

  it('a pending closure is drawn apart from an applied one and named in the timeline key', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /events': page([]),
        'GET /closures': {
          status: 200,
          body: [
            closure({
              id: 'c-pending',
              resourceId: PITCH,
              status: 'pending',
              interval: { start: '2026-10-24T15:00:00.000Z', end: '2026-10-24T17:00:00.000Z' },
            }),
          ],
        },
      }),
    });
    render(app.at('/schedule/calendar'));
    const row = await screen.findByTestId(`calendar-resource-${PITCH}`);
    // The timeline draws it outlined, never hatched like an applied closure.
    const track = screen.getByTestId(`timeline-row-${PITCH}`);
    expect(track.querySelector('.track-closure-pending')).not.toBeNull();
    expect(track.querySelector('.track-closure')).toBeNull();
    expect(row).toHaveTextContent(
      'Free for the whole range (a planned closure is not applied yet).',
    );
    const key = screen.getByRole('list', { name: 'Timeline key' });
    expect(within(key).getByText('Closure pending (not applied; still bookable)')).toBeVisible();
    expect(within(key).getByText('Closed')).toBeVisible();
  });

  it('first setup: no resources offers the resource inventory', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'GET /resources': { status: 200, body: [] },
        'GET /resource-configurations': { status: 200, body: [] },
      }),
    });
    render(app.at('/schedule/calendar'));
    await user.click(await screen.findByRole('button', { name: 'Set up resources' }));
    expect(await screen.findByRole('heading', { name: 'Resource inventory' })).toBeInTheDocument();
  });

  it('permission restriction (facility scope): ACCESS_DENIED is shown as not available', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /events': () =>
          fakeResponse(
            403,
            apiErrorBody('ACCESS_DENIED', { nextAction: 'contact_support_or_request_access' }),
          ),
      }),
    });
    render(app.at('/schedule/calendar'));
    expect(await screen.findByTestId('state-unavailable')).toHaveTextContent('Not available');
    expect(screen.queryByText('U12 Red v Blue')).toBeNull();
  });

  it('error: shows the code and reference with a retry', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({ 'GET /resources': () => fakeResponse(500, apiErrorBody('INTERNAL_ERROR')) }),
    });
    render(app.at('/schedule/calendar'));
    expect(await findErrorCode(document.body, 'INTERNAL_ERROR')).toBeInTheDocument();
    app.fake.set('GET /resources', { status: 200, body: INVENTORY });
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByTestId('calendar-event-e-game')).toBeInTheDocument();
  });

  it('asks which facility when the viewer works in more than one, with each time zone from the facility directory', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...routes(),
        'GET /me': staffMe([FACILITY_A, FACILITY_B]),
        'GET /facilities': facilityDirectory([
          facilitySummary({ id: FACILITY_A }),
          facilitySummary({
            id: FACILITY_B,
            name: 'Desert Dome',
            timezone: 'America/Phoenix',
            status: 'closed',
          }),
        ]),
      },
    });
    render(app.at('/schedule/calendar'));
    const choices = await screen.findByRole('list', { name: 'Facilities' });
    expect(within(choices).getByText('Time zone America/Phoenix')).toBeInTheDocument();
    expect(within(choices).getByText('Facility status: closed')).toBeInTheDocument();
    await user.click(within(choices).getByRole('button', { name: 'Use North Park 1' }));
    expect(await screen.findByTestId('calendar-event-e-game')).toBeInTheDocument();
  });

  it('SPK-SCHED-008: the facility zone comes from GET /v1/facilities, not the Today feed', async () => {
    // The Today feed (oneFacilityRoutes) still says Los Angeles; the directory says New York.
    const app = createTestApp({
      routes: routes({
        'GET /facilities': facilityDirectory([
          facilitySummary({ id: FACILITY_A, timezone: 'America/New_York' }),
        ]),
      }),
    });
    render(app.at('/schedule/calendar'));
    // 18:00 to 19:30 in Los Angeles is 21:00 to 22:30 in New York.
    expect(await screen.findByTestId('calendar-event-e-game')).toHaveTextContent(
      '9:00 PM to 10:30 PM EDT',
    );
    expect(app.fake.requests.find((r) => r.route === '/events')?.query).toMatchObject({
      start: '2026-10-24T04:00:00.000Z',
      end: '2026-10-25T04:00:00.000Z',
    });
  });

  it('facility directory error: the facility in scope is still offered, in UTC, with the code and a retry', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'GET /facilities': () => fakeResponse(503, apiErrorBody('SERVICE_UNAVAILABLE')),
      }),
    });
    render(app.at('/schedule/calendar'));
    const notice = await screen.findByTestId('zone-unknown');
    expect(notice).toHaveTextContent(
      'the facility directory could not be read: SERVICE_UNAVAILABLE',
    );
    expect(notice).toHaveTextContent('so times are shown in UTC');
    expect(await screen.findByTestId('calendar-event-e-game')).toHaveTextContent(
      '1:00 AM to 2:30 AM UTC',
    );
    app.fake.set('GET /facilities', facilityDirectory());
    await user.click(within(notice).getByRole('button', { name: 'Load facilities again' }));
    await waitFor(() => expect(screen.queryByTestId('zone-unknown')).toBeNull());
    expect(await screen.findByTestId('calendar-event-e-game')).toHaveTextContent(
      '6:00 PM to 7:30 PM PDT',
    );
  });

  it('a closed facility is marked by its directory status, in text', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /facilities': facilityDirectory([
          facilitySummary({ id: FACILITY_A, status: 'closed' }),
        ]),
      }),
    });
    render(app.at('/schedule/calendar'));
    expect(await screen.findByTestId('facility-status')).toHaveTextContent(
      'Facility status: closed',
    );
  });

  it('§4.5: "Load more events" asks for the next page with the API cursor and shows it without a change banner', async () => {
    const user = userEvent.setup();
    const LATE = event({
      id: 'e-late',
      title: 'Late futsal',
      resourceIds: [HALF_A],
      scheduledStart: '2026-10-25T04:00:00.000Z',
      scheduledEnd: '2026-10-25T05:00:00.000Z',
    });
    const app = createTestApp({
      routes: routes({
        'GET /events': (request) =>
          request.query.cursor === 'page-2'
            ? fakeResponse(200, { items: [LATE], nextCursor: null })
            : fakeResponse(200, { items: [GAME, SMALL], nextCursor: 'page-2' }),
      }),
    });
    render(app.at('/schedule/calendar'));
    expect(await screen.findByTestId('events-truncated')).toHaveTextContent(
      'Showing the 2 events loaded so far',
    );
    await user.click(screen.getByRole('button', { name: 'Load more events' }));
    expect(await screen.findByTestId('calendar-event-e-late')).toHaveTextContent('Late futsal');
    const reads = app.fake.requests.filter((r) => r.route === '/events');
    expect(reads.at(-1)?.query).toMatchObject({ cursor: 'page-2', limit: '200' });
    expect(screen.queryByTestId('events-truncated')).toBeNull();
    expect(screen.queryByTestId('schedule-changed')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Load more events' })).toBeNull();
  });

  it('a held-back change keeps "more exist" with the events shown: no space reads as free until the latest is shown', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'GET /events': page([GAME], 'page-2'),
        'GET /closures': { status: 200, body: [] },
      }),
    });
    render(app.at('/schedule/calendar'));
    expect(await screen.findByTestId('events-truncated')).toBeInTheDocument();
    // A refresh in the background changes page 1, and the range now fits on one page.
    app.fake.set(
      'GET /events',
      page([{ ...GAME, revision: 2, publishedRevision: 2, title: 'U12 Red v Blue (moved)' }]),
    );
    await app.queryClient.invalidateQueries({ queryKey: ['api', '/events'] });
    expect(await screen.findByTestId('schedule-changed')).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Load more events' })).toBeNull(),
    );
    expect(bySpace().getByText('U12 Red v Blue')).toBeInTheDocument();
    expect(screen.getByTestId('events-truncated')).toHaveTextContent(
      'Show the latest schedule above to see them.',
    );
    expect(screen.getByTestId(`calendar-resource-${ROOM}`)).not.toHaveTextContent(
      'Free for the whole range.',
    );
    await user.click(screen.getByRole('button', { name: 'Show the latest' }));
    expect(await (await bySpaceAsync()).findByText('U12 Red v Blue (moved)')).toBeInTheDocument();
    expect(screen.queryByTestId('events-truncated')).toBeNull();
    expect(screen.getByTestId(`calendar-resource-${ROOM}`)).toHaveTextContent(
      'Free for the whole range.',
    );
  });

  it('"Load more events" while a change is held back shows the latest, then its next page: a space booked only on that page never reads as free', async () => {
    const user = userEvent.setup();
    const PARTY = event({
      id: 'e-party',
      title: 'Birthday party',
      resourceIds: [ROOM],
      scheduledStart: '2026-10-24T20:00:00.000Z',
      scheduledEnd: '2026-10-24T22:00:00.000Z',
    });
    let moved = false;
    const app = createTestApp({
      routes: routes({
        'GET /events': (request) =>
          request.query.cursor === 'page-2'
            ? fakeResponse(200, { items: [PARTY], nextCursor: null })
            : fakeResponse(200, {
                items: [
                  moved
                    ? {
                        ...GAME,
                        revision: 2,
                        publishedRevision: 2,
                        title: 'U12 Red v Blue (moved)',
                      }
                    : GAME,
                ],
                nextCursor: 'page-2',
              }),
        'GET /closures': { status: 200, body: [] },
      }),
    });
    render(app.at('/schedule/calendar'));
    expect(await screen.findByTestId('events-truncated')).toBeInTheDocument();
    moved = true;
    await app.queryClient.invalidateQueries({ queryKey: ['api', '/events'] });
    expect(await screen.findByTestId('schedule-changed')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Load more events' }));
    expect(await screen.findByTestId('calendar-event-e-party')).toHaveTextContent('Birthday party');
    expect(screen.getByTestId(`calendar-resource-${ROOM}`)).not.toHaveTextContent(
      'Free for the whole range.',
    );
    expect(bySpace().getByText('U12 Red v Blue (moved)')).toBeInTheDocument();
    expect(screen.queryByTestId('schedule-changed')).toBeNull();
    expect(screen.queryByTestId('events-truncated')).toBeNull();
  });

  it('SPK-SCHED-005 (tour issue 2-9): drafts are read only with the drafts permission, so the front desk schedule makes no refused read', async () => {
    const desk = createTestApp({
      routes: routes({
        'GET /me/permissions': mePermissions({
          staffRoles: ['front_desk'],
          actions: ['scheduling.read_schedule', 'scheduling.read_inventory'],
        }),
      }),
    });
    render(desk.at('/schedule/calendar'));
    expect(await screen.findByTestId('calendar-event-e-game')).toBeInTheDocument();
    expect(askedFor(desk.fake)).not.toContain('/schedule-drafts');
  });

  it('SPK-SCHED-005: a role with drafts reads the facility drafts for the grid', async () => {
    const scheduler = createTestApp({
      routes: routes({
        'GET /me/permissions': mePermissions({
          staffRoles: ['scheduler'],
          actions: ['scheduling.manage_drafts'],
        }),
        'GET /schedule-drafts': { status: 200, body: [] },
      }),
    });
    render(scheduler.at('/schedule/calendar'));
    await waitFor(() =>
      expect(scheduler.fake.requests.find((r) => r.route === '/schedule-drafts')?.query).toEqual({
        facilityId: FACILITY_A,
      }),
    );
  });

  it('CAT-01: lists the program sessions at the facility in the same window, in the facility zone', async () => {
    const app = createTestApp({ routes: routes() });
    render(app.at('/schedule/calendar'));
    const row = await screen.findByTestId(`facility-session-${SESSION_ID}`);
    expect(row).toHaveTextContent('U8 Saturday skills: session 3');
    expect(row).toHaveTextContent('4:00 PM to 5:00 PM PDT');
    expect(within(row).getByText('scheduled')).toBeInTheDocument();
    expect(
      // it holds no space yet, so the link says what to do there
      within(row).getByRole('link', { name: 'Book the space for U8 Saturday skills' }),
    ).toHaveAttribute('href', `/programs/offerings/${OFFERING_ID}`);
    expect(app.fake.requests.find((r) => r.route === '/sessions')?.query).toMatchObject({
      facilityId: FACILITY_A,
      from: '2026-10-24T07:00:00.000Z',
      to: '2026-10-25T07:00:00.000Z',
    });
  });

  it('CAT-05: says whether each session holds space through a scheduling event', async () => {
    const BOOKED = '0192f1a0-0000-7000-8000-0000000005e2';
    const app = createTestApp({
      routes: routes({
        'GET /sessions': page([
          SESSION,
          {
            ...SESSION,
            sessionId: BOOKED,
            sequence: 4,
            schedulingEventId: '0192f1a0-0000-7000-8000-0000000005e3',
          },
        ]),
      }),
    });
    render(app.at('/schedule/calendar'));
    const unbooked = await screen.findByTestId(`facility-session-${SESSION_ID}`);
    expect(within(unbooked).getByText('No space booked')).toBeInTheDocument();
    const booked = screen.getByTestId(`facility-session-${BOOKED}`);
    expect(booked).toHaveTextContent('space booked through its scheduling event');
    expect(within(booked).queryByText('No space booked')).toBeNull();
    expect(
      within(booked).getByRole('link', { name: 'Offering setup for U8 Saturday skills' }),
    ).toHaveAttribute('href', `/programs/offerings/${OFFERING_ID}`);
    expect(app.fake.requests.filter((r) => r.route === '/sessions')).toHaveLength(1);
  });

  it('sessions not available to the viewer (ACCESS_DENIED) leave the rest of the calendar in place', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /sessions': () =>
          fakeResponse(
            403,
            apiErrorBody('ACCESS_DENIED', { details: { action: 'catalog.read_catalog' } }),
          ),
      }),
    });
    render(app.at('/schedule/calendar'));
    const sessions = await screen.findByTestId('facility-sessions');
    expect(
      await within(sessions).findByText(
        /Program sessions at this facility are not available to you/,
      ),
    ).toBeInTheDocument();
    expect(screen.getByTestId('calendar-event-e-game')).toBeInTheDocument();
  });

  it('SPK-UX-005: an official, who reads the schedule and not the programs, has no sessions section and none is asked for', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /me/permissions': mePermissions({
          staffRoles: ['official'],
          actions: ['scheduling.read_schedule'],
        }),
      }),
    });
    render(app.at('/schedule/calendar'));
    await screen.findByTestId('calendar-event-e-game');
    expect(screen.queryByTestId('facility-sessions')).toBeNull();
    expect(askedFor(app.fake)).not.toContain('/sessions');
  });

  it('sessions error: the code with a retry; an empty window says so', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({ 'GET /sessions': () => fakeResponse(500, apiErrorBody('INTERNAL_ERROR')) }),
    });
    render(app.at('/schedule/calendar'));
    const sessions = await screen.findByTestId('facility-sessions');
    expect(await findErrorCode(sessions, 'INTERNAL_ERROR')).toBeInTheDocument();
    app.fake.set('GET /sessions', page([]));
    await user.click(within(sessions).getByRole('button', { name: 'Try again' }));
    expect(
      await within(sessions).findByRole('heading', { name: 'No program sessions in this range' }),
    ).toBeInTheDocument();
  });

  it('offline: keeps the cached schedule with its age and disables refresh', async () => {
    const app = createTestApp({ routes: routes() });
    render(app.at('/schedule/calendar'));
    await screen.findByTestId('calendar-event-e-game');
    act(() => app.connectivity.set(false));
    expect((await screen.findAllByText('You are offline')).length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeDisabled();
    expect(bySpace().getByText('U12 Red v Blue')).toBeInTheDocument();
  });
  it('SPK-SCHED-001/SPK-UX-009: the resource timeline names each block in full, dashes drafts and opens details on selection', async () => {
    const user = userEvent.setup();
    const DRAFT = event({
      id: 'e-draft',
      title: 'U9 practice (planned)',
      kind: 'practice',
      status: 'draft',
      publishedRevision: null,
      resourceIds: [HALF_B],
      scheduledStart: '2026-10-24T19:00:00.000Z',
      scheduledEnd: '2026-10-24T20:00:00.000Z',
    });
    const app = createTestApp({ routes: routes({ 'GET /events': page([GAME, SMALL, DRAFT]) }) });
    render(app.at('/schedule/calendar'));
    const pitchRow = await screen.findByRole('group', { name: 'Timeline, Pitch 1' });
    const block = within(pitchRow).getByRole('button', {
      name: /^U12 Red v Blue, Game, .*6:00 PM to 7:30 PM PDT, Published/,
    });
    const south = screen.getByTestId(`timeline-row-${HALF_B}`);
    expect(
      within(south).getByRole('button', {
        name: /U9 practice \(planned\), Practice, .*Not published/,
      }),
    ).toHaveAttribute('data-status', 'draft');
    // The rail summarizes the day until a block is chosen.
    const rail = screen.getByRole('complementary', { name: 'Selected on the timeline' });
    expect(within(rail).getByRole('heading', { name: 'At a glance' })).toBeInTheDocument();
    await user.click(block);
    expect(block).toHaveAttribute('aria-pressed', 'true');
    expect(within(rail).getByRole('heading', { name: 'U12 Red v Blue' })).toBeInTheDocument();
    expect(
      within(rail).getByText(/5:45 PM to 7:40 PM PDT \(setup 15 min, cleanup 10 min\)/),
    ).toBeVisible();
    // The rail's actions: the fix of a failed check (or check-in), Move, Message.
    expect(within(rail).getByRole('button', { name: 'Move' })).toBeInTheDocument();
    // The maintenance restriction on the north half is a block too, leading to its impact.
    const north = await screen.findByTestId(`timeline-row-${HALF_A}`);
    await user.click(
      within(north).getByRole('button', { name: /^Maintenance restriction: Goal mouth repair/ }),
    );
    expect(within(rail).getByRole('link', { name: 'Review closure impact' })).toHaveAttribute(
      'href',
      '/schedule/closures/c-1',
    );
    await user.click(within(rail).getByRole('button', { name: 'Clear selection' }));
    expect(within(rail).getByRole('heading', { name: 'At a glance' })).toBeInTheDocument();
  });

  it('S 1b: kind chips count and filter the grid to that kind, without hiding any text', async () => {
    const user = userEvent.setup();
    const RENTAL = event({
      id: 'e-rental',
      title: 'Ortiz rental',
      kind: 'rental',
      resourceIds: [ROOM],
      scheduledStart: '2026-10-24T20:00:00.000Z',
      scheduledEnd: '2026-10-24T21:00:00.000Z',
    });
    const app = createTestApp({ routes: routes({ 'GET /events': page([GAME, SMALL, RENTAL]) }) });
    render(app.at('/schedule/calendar'));
    const all = await screen.findByRole('button', { name: 'All 3' });
    expect(all).toHaveAttribute('aria-pressed', 'true');
    const rental = screen.getByRole('button', { name: 'Rental 1' });
    await user.click(rental);
    expect(rental).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: /^U12 Red v Blue, Game/ })).toHaveAttribute(
      'data-dim',
      'true',
    );
    expect(screen.getByRole('button', { name: /^Ortiz rental, Rental/ })).not.toHaveAttribute(
      'data-dim',
    );
    expect(bySpace().getByText('U12 Red v Blue')).toBeInTheDocument();
    await user.click(rental);
    expect(all).toHaveAttribute('aria-pressed', 'true');
  });
});
