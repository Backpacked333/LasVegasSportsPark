/**
 * SCR-S-14 the sessions of an offering (SPK-CAT-002, SPK-SCHED-001, SPK-SCHED-008, SPK-AT-009,
 * SPK-UX-008): a weekly run in one command with its space, dates left out, what holds a taken
 * space by name, changes with the expected revision, and booking the space of sessions without one.
 */
import type { Schema } from '@sportspark/api-client';
import type { FakeHandler } from '@sportspark/api-client/testing';
import { fakeResponse } from '@sportspark/api-client/testing';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import {
  NOW,
  OFFERING_ID,
  apiError,
  enrollment,
  entitlement,
  offering,
  ok,
} from '../../../features/registration-finance/__tests__/fixtures';
import { HALF_A, INVENTORY, PITCH } from '../../../features/schedule-facilities/test-fixtures';
import { createTestApp, mePermissions } from '../../../testing/test-app';

const id = (n: number) => `0192f1a0-0000-7000-8000-00000000300${n}`;
const EVENT_ID = '0192f1a0-0000-7000-8000-000000004001';

function session(over: Partial<Schema<'OfferingSession'>> = {}): Schema<'OfferingSession'> {
  return {
    id: id(1),
    offeringId: OFFERING_ID,
    sequence: 1,
    title: 'Week 1',
    scheduledStart: '2026-11-03T01:00:00.000Z',
    scheduledEnd: '2026-11-03T02:30:00.000Z',
    schedulingEventId: EVENT_ID,
    capacityOverride: null,
    status: 'scheduled',
    canceledAt: null,
    cancelReason: null,
    location: null,
    revision: 2,
    createdAt: NOW,
    ...over,
  };
}

const taken = apiError(409, 'RESOURCE_CONFLICT', {
  message: 'One or more occurrences of the series conflict.',
  details: {
    conflicts: [
      {
        occurrenceIndex: 1,
        occurrenceStart: '2026-11-10T01:00:00.000Z',
        conflictingEventIds: [EVENT_ID],
        details: [{ code: 'space_taken', message: 'The space is reserved.' }],
      },
    ],
    conflictingEvents: [
      {
        eventId: EVENT_ID,
        title: 'League game',
        scheduledStart: '2026-11-10T01:30:00.000Z',
        scheduledEnd: '2026-11-10T03:00:00.000Z',
      },
    ],
  },
});

function open(extra: Record<string, FakeHandler> = {}, list = [session()]) {
  const app = createTestApp({
    routes: {
      'GET /offerings/{id}': ok(offering()),
      'GET /offerings/{id}/sessions': ok(list),
      'GET /offerings/{id}/price-rules': ok([]),
      'GET /policy-versions': () => fakeResponse(200, { items: [], nextCursor: null }),
      'GET /entitlement-definitions': ok([entitlement()]),
      'GET /resources': ok(INVENTORY),
      'GET /me/permissions': mePermissions({ actions: ['catalog.manage_sessions'] }),
      ...extra,
    },
  });
  render(app.at(`/programs/offerings/${OFFERING_ID}`));
  const sent = (method: string, route: string) =>
    app.fake.requests.filter((r) => r.method === method && r.route === route);
  return { app, user: userEvent.setup(), sent };
}

async function weeklyPlan(user: ReturnType<typeof userEvent.setup>) {
  const form = within(await screen.findByRole('form', { name: 'Add sessions' }));
  await user.type(form.getByLabelText(/^Date/), '2026-11-02');
  await user.type(form.getByLabelText(/^Starts/), '17:00');
  await user.type(form.getByLabelText(/^Ends/), '18:30');
  await waitFor(() => expect(form.getByRole('option', { name: 'Pitch 1' })).toBeInTheDocument());
  await user.selectOptions(form.getByLabelText(/^Space/), PITCH);
  await user.selectOptions(form.getByLabelText('Repeats'), 'weekly');
  await user.type(form.getByLabelText(/^Last date/), '2026-11-16');
  return form;
}

describe('SCR-S-14 OfferingSessions', () => {
  it('SPK-CAT-002 / SPK-SCHED-001 / SPK-SCHED-008: a weekly run is shown before it is sent, a holiday is left out, and one command books the space for the rest', async () => {
    const { user, sent } = open({
      'POST /offerings/{id}/sessions/batch': ok(
        [session({ id: id(2) }), session({ id: id(3) })],
        201,
      ),
    });
    const form = await weeklyPlan(user);
    // the weekday of the first date (a Monday) is chosen until staff choose others
    expect(form.getByRole('checkbox', { name: 'Monday' })).toBeChecked();
    expect(form.getByRole('group', { name: '3 sessions to add' })).toBeInTheDocument();
    await user.click(form.getByRole('checkbox', { name: /Nov 9/ }));
    await user.click(form.getByRole('button', { name: 'Add 2 sessions' }));
    expect(await form.findByText('2 sessions added.')).toBeInTheDocument();
    expect(sent('POST', '/offerings/{id}/sessions/batch').map((r) => r.body)).toEqual([
      {
        sessions: [
          { scheduledStart: '2026-11-03T01:00:00.000Z', scheduledEnd: '2026-11-03T02:30:00.000Z' },
          { scheduledStart: '2026-11-17T01:00:00.000Z', scheduledEnd: '2026-11-17T02:30:00.000Z' },
        ],
        resourceIds: [PITCH],
      },
    ]);
  });

  it('SPK-SCHED-001 / SPK-UX-008: a taken date is named with what holds the space, and can be left out', async () => {
    const { user, sent } = open({ 'POST /offerings/{id}/sessions/batch': taken });
    const form = await weeklyPlan(user);
    await user.click(form.getByRole('button', { name: 'Add 3 sessions' }));
    const list = await form.findByRole('list', { name: 'Times that are taken' });
    expect(within(list).getByText(/Nov 9, 2026.*League game/)).toBeInTheDocument();
    expect(form.getByText('The space is taken.')).toBeInTheDocument();
    await user.click(form.getByRole('button', { name: 'Leave these dates out' }));
    expect(form.queryByRole('list', { name: 'Times that are taken' })).toBeNull();
    expect(form.getByRole('checkbox', { name: /Nov 9/ })).not.toBeChecked();
    expect(form.getByRole('button', { name: 'Add 2 sessions' })).toBeEnabled();
    expect(sent('POST', '/offerings/{id}/sessions/batch')).toHaveLength(1);
  });

  it('SPK-CAT-002: nothing is sent without a date, a time and an answer about the space', async () => {
    const { user, sent } = open({ 'POST /offerings/{id}/sessions/batch': ok([session()], 201) });
    const form = within(await screen.findByRole('form', { name: 'Add sessions' }));
    await user.click(form.getByRole('button', { name: 'Add session' }));
    expect(form.getByText('Enter the date of the first session.')).toBeInTheDocument();
    expect(form.getByText('Choose a space, or say that it needs none.')).toBeInTheDocument();
    expect(sent('POST', '/offerings/{id}/sessions/batch')).toEqual([]);
    await user.type(form.getByLabelText(/^Date/), '2026-11-04');
    await user.type(form.getByLabelText(/^Starts/), '17:00');
    await user.type(form.getByLabelText(/^Ends/), '18:00');
    await user.selectOptions(form.getByLabelText(/^Space/), 'none');
    await user.type(form.getByLabelText(/^Session name/), 'Beach day');
    await user.click(form.getByRole('button', { name: 'Add session' }));
    await waitFor(() =>
      expect(sent('POST', '/offerings/{id}/sessions/batch').map((r) => r.body)).toEqual([
        {
          sessions: [
            {
              title: 'Beach day',
              scheduledStart: '2026-11-05T01:00:00.000Z',
              scheduledEnd: '2026-11-05T02:00:00.000Z',
            },
          ],
        },
      ]),
    );
  });

  it('SPK-AT-009 / §4.9: a session is moved with its space at the expected revision; a taken time and an older page say so and keep what was typed', async () => {
    let answers = 0;
    const { user, sent } = open({
      'PATCH /sessions/{id}': () => {
        answers += 1;
        if (answers === 1) return taken();
        if (answers === 2) return apiError(409, 'STALE_REVISION')();
        return fakeResponse(200, session({ revision: 3 }));
      },
    });
    await user.click(await screen.findByRole('button', { name: 'Change Week 1' }));
    const form = within(screen.getByRole('form', { name: 'Change Week 1' }));
    // the current facility times are what is edited
    expect(form.getByLabelText(/^Date/)).toHaveValue('2026-11-02');
    expect(form.getByLabelText(/^Starts/)).toHaveValue('17:00');
    await user.click(form.getByRole('button', { name: 'Save the change' }));
    expect(form.getByText('Nothing has changed yet.')).toBeInTheDocument();
    expect(sent('PATCH', '/sessions/{id}')).toEqual([]);

    await user.clear(form.getByLabelText(/^Starts/));
    await user.type(form.getByLabelText(/^Starts/), '19:00');
    await user.clear(form.getByLabelText(/^Ends/));
    await user.type(form.getByLabelText(/^Ends/), '20:00');
    await user.selectOptions(form.getByLabelText('Space'), HALF_A);
    await user.click(form.getByRole('button', { name: 'Save the change' }));
    expect(await form.findByText(/League game/)).toBeInTheDocument();
    await user.click(form.getByRole('button', { name: 'Save the change' }));
    await user.click(await form.findByRole('button', { name: /Reload/ }));
    expect(form.getByLabelText(/^Starts/)).toHaveValue('19:00');
    await user.click(form.getByRole('button', { name: 'Save the change' }));
    await waitFor(() => expect(screen.queryByRole('form', { name: 'Change Week 1' })).toBeNull());
    expect(sent('PATCH', '/sessions/{id}').at(-1)?.body).toEqual({
      expectedRevision: 2,
      scheduledStart: '2026-11-03T03:00:00.000Z',
      scheduledEnd: '2026-11-03T04:00:00.000Z',
      resourceIds: [HALF_A],
    });
  });

  it('SPK-AT-009: a session is canceled with a reason that families are not shown', async () => {
    const { user, sent } = open({
      'POST /sessions/{id}/cancel': ok(
        session({ status: 'canceled', cancelReason: 'Field closed' }),
      ),
      'GET /offerings/{id}/sessions/{sessionId}/cancel-preview': ok({
        participants: 9,
        people: 12,
        withoutAccount: 2,
      }),
    });
    await user.click(await screen.findByRole('button', { name: 'Cancel Week 1' }));
    const form = within(screen.getByRole('form', { name: 'Cancel Week 1' }));
    expect(form.getByRole('button', { name: 'Cancel the session' })).toBeDisabled();
    // SPK-COMMS-004: who hears about it, before the button is pressed.
    expect(
      await form.findByText(
        /12 people will be told in the app that it is canceled\. 2 of them have no account yet, so call them as well/,
      ),
    ).toHaveTextContent('Your reason stays with staff.');
    // §4.14: what families read is a choice of its own.
    const choice = form.getByLabelText(/^What families read about why/);
    expect(choice).toHaveValue('');
    expect(choice).toHaveAccessibleDescription(
      'Families read this choice, never the reason you write below.',
    );
    await user.selectOptions(choice, 'Too few players');
    await user.type(form.getByLabelText(/^Reason for canceling Week 1/), 'Field closed');
    await user.click(form.getByRole('button', { name: 'Cancel the session' }));
    await waitFor(() =>
      expect(sent('POST', '/sessions/{id}/cancel').map((r) => r.body)).toEqual([
        { reason: 'Field closed', expectedRevision: 2, familyReason: 'too_few_players' },
      ]),
    );
  });

  it('SPK-COMMS-004: when who is told cannot be counted, the cancel form says so and to call people', async () => {
    const { user } = open({
      'GET /offerings/{id}/sessions/{sessionId}/cancel-preview': apiError(500, 'INTERNAL_ERROR'),
    });
    await user.click(await screen.findByRole('button', { name: 'Cancel Week 1' }));
    const form = within(screen.getByRole('form', { name: 'Cancel Week 1' }));
    expect(
      await form.findByText(
        /We could not count who will be told\. .* call the others\./,
        undefined,
        {
          timeout: 5_000,
        },
      ),
    ).toBeInTheDocument();
  });

  it('SPK-SCHED-001: sessions without a space are marked and booked together; the one that is refused is named', async () => {
    const { user, sent } = open(
      {
        'PATCH /sessions/{id}': (request) =>
          request.path.includes(id(3)) ? taken() : fakeResponse(200, session({ revision: 3 })),
      },
      [
        session(),
        session({ id: id(2), sequence: 2, title: null, schedulingEventId: null }),
        session({
          id: id(3),
          sequence: 3,
          title: 'Finals',
          schedulingEventId: null,
          scheduledStart: '2026-11-10T01:00:00.000Z',
          scheduledEnd: '2026-11-10T02:00:00.000Z',
        }),
        session({ id: id(4), sequence: 4, schedulingEventId: null, status: 'canceled' }),
      ],
    );
    const list = within(await screen.findByRole('list', { name: 'Sessions' }));
    expect(list.getAllByText('Space booked')).toHaveLength(1);
    expect(list.getAllByText('No space booked')).toHaveLength(2);
    const region = within(screen.getByRole('region', { name: 'Sessions without a space' }));
    await waitFor(() =>
      expect(region.getByRole('option', { name: 'Pitch 1' })).toBeInTheDocument(),
    );
    await user.selectOptions(region.getByLabelText('Space for these sessions'), PITCH);
    await user.click(region.getByRole('button', { name: 'Book the space for all 2' }));
    expect(await region.findByText('The space is booked for 1 session.')).toBeInTheDocument();
    expect(region.getByText(/Not booked: Finals/)).toBeInTheDocument();
    expect(region.getByText(/League game/)).toBeInTheDocument();
    expect(sent('PATCH', '/sessions/{id}').map((r) => r.body)).toEqual([
      { expectedRevision: 2, resourceIds: [PITCH] },
      { expectedRevision: 2, resourceIds: [PITCH] },
    ]);
  });

  it('SPK-YOUTH-004: a canceled session gives everyone who would have come a makeup, one key each, and says who already had one', async () => {
    const child = (n: number) => `0192f1a0-0000-7000-8000-00000000500${n}`;
    const enrolled = (n: number, selectedSessionIds: string[] | null = null) => ({
      ...enrollment({
        id: `0192f1a0-0000-7000-8000-00000000600${n}`,
        participantPersonId: child(n),
      }),
      selectedSessionIds,
    });
    const { user, sent } = open(
      {
        'GET /me/permissions': mePermissions({
          actions: ['catalog.manage_sessions', 'enrollment.issue_makeup'],
        }),
        'GET /enrollments': (request) =>
          request.query['cursor']
            ? fakeResponse(200, { items: [enrolled(3)], nextCursor: null })
            : fakeResponse(200, {
                // the second child chose another day only, so this one was never theirs
                items: [enrolled(1), enrolled(2, [id(1)])],
                nextCursor: 'next',
              }),
        'POST /makeup-entitlements': (request) =>
          (request.body as { participantPersonId: string }).participantPersonId === child(3)
            ? apiError(409, 'DUPLICATE_ENTITLEMENT', {
                message: 'A makeup was already given for this session.',
              })()
            : fakeResponse(201, { id: id(9) }),
      },
      [session(), session({ id: id(2), sequence: 2, title: 'Week 2', status: 'canceled' })],
    );
    const list = within(await screen.findByRole('list', { name: 'Sessions' }));
    expect(list.getAllByRole('button', { name: 'Give everyone a makeup' })).toHaveLength(1);
    await user.click(list.getByRole('button', { name: 'Give everyone a makeup' }));
    const form = within(
      list.getByRole('form', { name: 'A makeup for everyone registered for Week 2' }),
    );
    await user.click(form.getByRole('button', { name: 'Give the makeups' }));
    expect(form.getByText('Say why. Families do not see this.')).toBeInTheDocument();
    expect(sent('POST', '/makeup-entitlements')).toHaveLength(0);
    await user.type(form.getByLabelText(/^Reason/), 'Lightning');
    await user.click(form.getByRole('button', { name: 'Give the makeups' }));
    expect(
      await form.findByText(/^1 makeup given\. 1 child already had one\.$/),
    ).toBeInTheDocument();
    const posts = sent('POST', '/makeup-entitlements');
    expect(posts.map((r) => r.body)).toEqual(
      [1, 3].map((n) => ({
        eligibleOfferingIds: [OFFERING_ID],
        eligibleProgramIds: [offering().programId],
        // the end of the last day at the facility, sixty days after the missed session (Nov 2),
        // which was canceled ahead of its date
        expiresAt: '2027-01-02T08:00:00.000Z',
        redemptionLimit: 1,
        reason: 'Lightning',
        participantPersonId: child(n),
        originKind: 'session_canceled',
        originatingEnrollmentId: `0192f1a0-0000-7000-8000-00000000600${n}`,
        originatingSessionId: id(2),
      })),
    );
    expect(new Set(posts.map((r) => r.headers['idempotency-key'])).size).toBe(2);
  });

  it('SPK-YOUTH-004: the makeup starts from the reason the session was canceled for', async () => {
    const { user } = open(
      {
        'GET /me/permissions': mePermissions({
          actions: ['catalog.manage_sessions', 'enrollment.issue_makeup'],
        }),
        'GET /enrollments': ok({ items: [], nextCursor: null }),
      },
      [session({ status: 'canceled', cancelReason: 'Field closed' })],
    );
    const list = within(await screen.findByRole('list', { name: 'Sessions' }));
    await user.click(list.getByRole('button', { name: 'Give everyone a makeup' }));
    expect(list.getByLabelText(/^Reason/)).toHaveValue('Field closed');
  });

  it('§4.14 / SPK-UX-008: staff who may not manage sessions read them and are offered nothing that would be refused', async () => {
    open({ 'GET /me/permissions': mePermissions() });
    const list = within(await screen.findByRole('list', { name: 'Sessions' }));
    expect(list.getByText('Week 1')).toBeInTheDocument();
    expect(list.queryByRole('button', { name: /^(Change|Cancel)/ })).toBeNull();
    expect(screen.queryByRole('form', { name: 'Add sessions' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Sessions without a space' })).toBeNull();
  });

  it('SPK-CAT-002: a closed offering says that it takes no more sessions; its own can still be canceled', async () => {
    open({ 'GET /offerings/{id}': ok(offering({ publicationState: 'closed' })) });
    expect(await screen.findByText(/so it takes no more sessions/)).toBeInTheDocument();
    expect(screen.queryByRole('form', { name: 'Add sessions' })).toBeNull();
    expect(await screen.findByRole('button', { name: 'Cancel Week 1' })).toBeInTheDocument();
  });

  it('SPK-SCHED-008: without the facility’s time zone no session can be added or changed at a wrong hour', async () => {
    open({
      'GET /offerings/{id}': ok(offering({ facility: null as never })),
      'GET /facilities': apiError(503, 'DEPENDENCY_UNAVAILABLE'),
    });
    expect(
      await screen.findByText(/time zone of the facility could not be read/),
    ).toBeInTheDocument();
    expect(screen.queryByRole('form', { name: 'Add sessions' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Change Week 1' })).toBeNull();
  });
});
