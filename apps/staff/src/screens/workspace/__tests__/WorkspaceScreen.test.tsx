/**
 * SCR-W-01/SCR-W-02 coach and referee workspace (SPK-UX-007): only the viewer's assignments, offers
 * first; "Accept" only where the API allows it; the command carries an idempotency key per intent
 * and the expected revision (§4.9); a stale revision is reported with "Reload"; offline the list is
 * read-only and nothing is queued (§4.15).
 */
import { apiErrorBody, fakeResponse } from '@sportspark/api-client/testing';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { act } from 'react';
import { describe, expect, it } from 'vitest';
import { FACILITY_A, createTestApp } from '../../../testing/test-app';
import { findErrorCode } from '../../../testing/error-code';

function assignment(
  id: string,
  status: string,
  start: string,
  availableActions: string[],
  revision = 1,
) {
  return {
    assignment: {
      id,
      facilityId: FACILITY_A,
      personId: 'p-1',
      kind: 'official',
      targetType: 'fixture',
      targetId: `t-${id}`,
      offeringId: null,
      schedulingEventId: null,
      targetTitle: `Fixture ${id}`,
      role: 'referee',
      slot: 1,
      engagement: 'paid',
      status,
      scheduledStart: start,
      scheduledEnd: start.replace('T10', 'T11'),
      turnaroundMinutes: 15,
      committedUntil: start,
      replacesAssignmentId: null,
      offeredAt: null,
      respondedAt: null,
      acceptedAt: null,
      declinedAt: null,
      declineReason: null,
      withdrawnAt: null,
      withdrawnReason: null,
      completedAt: null,
      access: 'active',
      revision,
      createdAt: start,
      updatedAt: start,
    },
    activity: {
      targetType: 'fixture',
      targetId: `t-${id}`,
      title: `U12 match ${id}`,
      facilityId: FACILITY_A,
      scheduledStart: start,
      scheduledEnd: start.replace('T10', 'T11'),
      participants: [
        { side: 'home', teamEntryId: null, name: 'Red' },
        { side: 'away', teamEntryId: null, name: 'Blue' },
      ],
    },
    fee: null,
    availableActions,
  };
}

const LIST = {
  status: 200,
  body: {
    evaluatedAt: '2026-10-24T12:00:00.000Z',
    items: [
      assignment('a1', 'accepted', '2026-10-25T10:00:00.000Z', ['withdraw']),
      assignment('a2', 'offered', '2026-10-26T10:00:00.000Z', ['accept', 'decline'], 3),
    ],
  },
};

describe('SCR-W-01 WorkspaceScreen', () => {
  it('lists the viewer’s assignments with offers awaiting a response first', async () => {
    const app = createTestApp({ routes: { 'GET /me/assignments': LIST } });
    render(app.at('/workspace'));
    const list = await screen.findByRole('list', { name: 'Assignments' });
    const items = within(list).getAllByRole('listitem');
    expect(within(items[0] as HTMLElement).getByText('U12 match a2')).toBeInTheDocument();
    expect(
      within(items[0] as HTMLElement).getByText('Offered: response needed'),
    ).toBeInTheDocument();
    expect(within(items[1] as HTMLElement).getByText('Accepted')).toBeInTheDocument();
    expect(within(items[0] as HTMLElement).getByText('Red v Blue')).toBeInTheDocument();
  });

  it('offers Accept only where the API lists it, and sends the expected revision with a key', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        'GET /me/assignments': LIST,
        'POST /assignments/{id}/accept': { status: 200, body: { ok: true } },
      },
    });
    render(app.at('/workspace'));
    await screen.findByRole('list', { name: 'Assignments' });
    expect(screen.queryByRole('button', { name: 'Accept assignment: U12 match a1' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Accept assignment: U12 match a2' }));
    await waitFor(() =>
      expect(app.fake.requests.some((r) => r.route === '/assignments/{id}/accept')).toBe(true),
    );
    const accept = app.fake.requests.find((r) => r.route === '/assignments/{id}/accept');
    expect(accept?.params).toEqual({ id: 'a2' });
    expect(accept?.body).toEqual({ expectedRevision: 3 });
    expect(accept?.headers['idempotency-key']).toMatch(/^key-\d{8}$/);
    // The list is reloaded after success.
    await waitFor(() =>
      expect(app.fake.requests.filter((r) => r.route === '/me/assignments')).toHaveLength(2),
    );
  });

  it('reports a stale revision with "Reload" and reloads the assignment', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        'GET /me/assignments': LIST,
        'POST /assignments/{id}/accept': () =>
          fakeResponse(
            409,
            apiErrorBody('STALE_REVISION', {
              nextAction: 'reload_and_retry',
              message: 'The record changed since it was loaded.',
            }),
          ),
      },
    });
    render(app.at('/workspace'));
    await user.click(
      await screen.findByRole('button', { name: 'Accept assignment: U12 match a2' }),
    );
    expect(await findErrorCode(document.body, 'STALE_REVISION')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Reload' }));
    await waitFor(() =>
      expect(app.fake.requests.filter((r) => r.route === '/me/assignments')).toHaveLength(2),
    );
  });

  it('SCR-W-01 offline (cached list with age): Accept is disabled, nothing is queued or sent after reconnecting (§4.15)', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        'GET /me/assignments': LIST,
        'POST /assignments/{id}/accept': { status: 200, body: { ok: true } },
      },
    });
    render(app.at('/workspace'));
    await screen.findByRole('list', { name: 'Assignments' });
    act(() => app.connectivity.set(false));
    const accept = screen.getByRole('button', { name: 'Accept assignment: U12 match a2' });
    await waitFor(() => expect(accept).toBeDisabled());
    expect(accept).toHaveAccessibleDescription('Needs a connection.');
    await user.click(accept);
    expect(accept).not.toHaveAttribute('aria-busy');
    act(() => app.connectivity.set(true));
    await waitFor(() => expect(accept).toBeEnabled());
    // Nothing was paused for later: reconnecting sends nothing the user did not ask for again.
    expect(app.fake.requests.some((r) => r.route === '/assignments/{id}/accept')).toBe(false);
    expect(app.queryClient.getMutationCache().getAll()).toHaveLength(0);
  });

  it('§4.9: an accept whose answer was lost reads as an unknown outcome; Try again resends the request that was sent, with the same key, after the re-read shows it accepted', async () => {
    const user = userEvent.setup();
    let calls = 0;
    // The accept committed (revision 3 to 4), but its answer was lost: the list read again after
    // the unknown outcome already shows the assignment accepted, with the next revision.
    const ACCEPTED = {
      status: 200,
      body: {
        ...LIST.body,
        items: [
          LIST.body.items[0],
          assignment('a2', 'accepted', '2026-10-26T10:00:00.000Z', ['withdraw'], 4),
        ],
      },
    };
    const app = createTestApp({
      routes: {
        'GET /me/assignments': () =>
          calls === 0 ? fakeResponse(200, LIST.body) : fakeResponse(200, ACCEPTED.body),
        'POST /assignments/{id}/accept': () => {
          calls += 1;
          // The second attempt carries the first one's key: the API answers the stored outcome.
          return calls === 1
            ? fakeResponse(503, apiErrorBody('INTERNAL_ERROR'))
            : fakeResponse(200, { ok: true });
        },
      },
    });
    render(app.at('/workspace'));
    await user.click(
      await screen.findByRole('button', { name: 'Accept assignment: U12 match a2' }),
    );
    const unknown = await screen.findByTestId('state-outcome-unknown');
    expect(unknown).toHaveTextContent('Outcome not known yet');
    expect(unknown).toHaveTextContent('this may already have taken effect');
    expect(screen.queryByText('Something went wrong')).toBeNull();
    // The re-read shows it accepted: "Accept" is gone, the outcome view stays until it is known.
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Accept assignment: U12 match a2' })).toBeNull(),
    );
    await user.click(within(unknown).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(calls).toBe(2));
    const sent = app.fake.requests.filter((r) => r.route === '/assignments/{id}/accept');
    // Exactly the request that was sent, never one rebuilt from the re-read (revision 4).
    expect(sent.map((r) => r.body)).toEqual([{ expectedRevision: 3 }, { expectedRevision: 3 }]);
    expect(new Set(sent.map((r) => r.headers['idempotency-key'])).size).toBe(1);
    await waitFor(() => expect(screen.queryByTestId('state-outcome-unknown')).toBeNull());
  });

  it('SCR-W-01 offline after an unknown outcome: "Try again" is disabled with "Needs a connection" and nothing is sent (§4.15)', async () => {
    const user = userEvent.setup();
    let calls = 0;
    const app = createTestApp({
      routes: {
        'GET /me/assignments': LIST,
        'POST /assignments/{id}/accept': () => {
          calls += 1;
          return fakeResponse(503, apiErrorBody('INTERNAL_ERROR'));
        },
      },
    });
    render(app.at('/workspace'));
    await user.click(
      await screen.findByRole('button', { name: 'Accept assignment: U12 match a2' }),
    );
    const unknown = await screen.findByTestId('state-outcome-unknown');
    act(() => app.connectivity.set(false));
    const retry = within(unknown).getByRole('button', { name: 'Try again' });
    await waitFor(() => expect(retry).toBeDisabled());
    expect(retry).toHaveAccessibleDescription('Needs a connection.');
    await user.click(retry);
    act(() => app.connectivity.set(true));
    await waitFor(() => expect(retry).toBeEnabled());
    // Nothing was sent offline, and nothing was held to be sent on reconnecting.
    expect(calls).toBe(1);
    expect(
      app.queryClient
        .getMutationCache()
        .getAll()
        .some((m) => m.state.isPaused),
    ).toBe(false);
  });

  it('says so when there are no assignments, without showing other activities', async () => {
    const app = createTestApp({
      routes: {
        'GET /me/assignments': {
          status: 200,
          body: { evaluatedAt: '2026-10-24T12:00:00.000Z', items: [] },
        },
      },
    });
    render(app.at('/workspace'));
    expect(await screen.findByRole('heading', { name: 'No assignments' })).toBeInTheDocument();
  });

  it('WRK-01 / SPK-SCHED-008: shows each activity in its facility’s zone with the facility name', async () => {
    const item = assignment('a3', 'accepted', '2026-10-25T10:00:00.000Z', []);
    const withFacility = {
      ...item,
      activity: {
        ...item.activity,
        facility: { id: FACILITY_A, name: 'North Park 1', timezone: 'America/New_York' },
      },
    };
    const app = createTestApp({
      routes: {
        'GET /me/assignments': {
          status: 200,
          body: { evaluatedAt: '2026-10-24T12:00:00.000Z', items: [withFacility] },
        },
      },
    });
    render(app.at('/workspace'));
    const list = await screen.findByRole('list', { name: 'Assignments' });
    // 10:00 UTC is 6:00 AM in New York (EDT), never "06:00" (tour issue 3-5).
    expect(within(list).getByText(/6:00 AM EDT to 7:00 AM.*North Park 1/)).toBeInTheDocument();
  });

  it('SPK-UX-007 (tour issue 3-3): "Next up" shows when the next assignment starts, not the time now', async () => {
    // The clock is 8:00 AM in New York (12:00 UTC); the accepted assignment starts tomorrow at 6:00 AM.
    const item = assignment('a4', 'accepted', '2026-10-25T10:00:00.000Z', []);
    const withFacility = {
      ...item,
      activity: {
        ...item.activity,
        facility: { id: FACILITY_A, name: 'North Park 1', timezone: 'America/New_York' },
      },
    };
    const app = createTestApp({
      routes: {
        'GET /me/assignments': {
          status: 200,
          body: { evaluatedAt: '2026-10-24T12:00:00.000Z', items: [withFacility] },
        },
      },
    });
    render(app.at('/workspace'));
    expect(await screen.findByRole('heading', { name: 'Next up' })).toBeInTheDocument();
    expect(screen.getByTestId('ws-now-clock')).toHaveTextContent('6:00 AM EDT');
    expect(screen.getByTestId('ws-now-clock')).not.toHaveTextContent('8:00');
    expect(screen.getByText(/Starts in 22 h/)).toBeInTheDocument();
  });

  it('SPK-UX-007: with nothing accepted ahead the board says "Now" over the time now', async () => {
    const app = createTestApp({
      routes: {
        'GET /me/assignments': {
          status: 200,
          body: {
            evaluatedAt: '2026-10-24T12:00:00.000Z',
            items: [assignment('a5', 'offered', '2026-10-25T10:00:00.000Z', ['accept'])],
          },
        },
      },
    });
    render(app.at('/workspace'));
    expect(await screen.findByRole('heading', { name: 'Now' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Next up' })).not.toBeInTheDocument();
  });
});
