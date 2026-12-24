/**
 * Staff S 2d "Coach workspace · take attendance by tapping" (INTERACTIONS 2d rows 1 to 5;
 * SPK-ENTRY-005, SPK-ENTRY-004, §4.7 invariant 9, §4.15, SPK-UX-007): the tiles cycle, a long press
 * marks absent, marks wait for their Undo then are sent (a correction once recorded), they queue
 * offline, a failure reverts, flags open their detail (care notes read on tap), and the counts
 * follow.
 */
import { apiErrorBody, fakeResponse } from '@sportspark/api-client/testing';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OFFLINE_QUEUE_STORAGE_KEY } from '../../../../features/operations/offline/queue';
import { createTestApp, mePermissions } from '../../../../testing/test-app';
import { HOLD_MS } from '../CoachNow';
import { CORRECTION_REASON } from '../useTileAttendance';
import {
  AVA,
  BEN,
  DEFAULT_PEOPLE,
  LEO,
  NOAH,
  SESSION,
  attendance,
  coachRoutes,
  contacts,
} from './coach-fixtures';

const tile = (name: RegExp) => screen.findByRole('button', { name });
const counts = () => screen.getByRole('list', { name: 'Attendance so far' });
const dismissToast = async () => {
  const toast = await screen.findByTestId('toast');
  fireEvent.click(within(toast).getByRole('button', { name: 'Dismiss message' }));
};

afterEach(() => {
  vi.useRealTimers();
});

describe('S 2d coach attendance tiles', () => {
  it("SPK-UX-007: the workspace opens the coach's session now as tiles with the header counts", async () => {
    const app = createTestApp({ routes: coachRoutes() });
    render(app.at('/workspace'));
    expect(await screen.findByRole('heading', { name: 'Little Kickers' })).toBeInTheDocument();
    expect(screen.getByText('Now · 12 min in')).toBeInTheDocument();
    expect(await screen.findByText(/Court 1 · 4 registered/)).toBeInTheDocument();
    const c = counts();
    expect(within(c).getByText('Here').previousSibling).toHaveTextContent('1');
    expect(within(c).getByText('Late').previousSibling).toHaveTextContent('1');
    expect(within(c).getByText('Unmarked').previousSibling).toHaveTextContent('2');
    // State written on the tile, a late arrival with its time (facility zone).
    expect(await tile(/^Ava Kim, Here/)).toHaveTextContent('✓ Here');
    expect(await tile(/^Noah Brooks, Late 4:53/)).toHaveTextContent('◷ Late 4:53');
    expect(screen.getByRole('link', { name: /Pickup at 5:33/ })).toHaveAttribute(
      'href',
      expect.stringContaining('/pickup'),
    );
  });

  it('SPK-ENTRY-001: every child the session expects has a tile before anyone is recorded, a makeup booking included', async () => {
    const read = attendance([]);
    const app = createTestApp({
      routes: coachRoutes({
        'GET /attendance': {
          status: 200,
          body: {
            ...read.body,
            expected: [
              {
                personId: BEN,
                givenName: 'Ben',
                familyName: 'Tran',
                displayName: 'Ben Tran',
                via: 'enrollment',
                enrollmentId: 'enr-1',
                addons: [],
              },
              {
                personId: LEO,
                givenName: 'Leo',
                familyName: 'Park',
                displayName: 'Leo Park',
                via: 'booking',
                enrollmentId: null,
                addons: [],
              },
            ],
          },
        },
      }),
    });
    render(app.at('/workspace'));
    expect(await tile(/^Ben Tran, Unmarked/)).toBeInTheDocument();
    expect(await tile(/^Leo Park, Unmarked/)).toBeInTheDocument();
    expect(screen.getByText(/2 registered/)).toBeInTheDocument();
  });

  it('SPK-UX-007: when nobody can say who is registered, the coach reads that the list is not available, not "No children yet"', async () => {
    const read = attendance([]);
    const app = createTestApp({
      routes: coachRoutes({
        'GET /attendance': { status: 200, body: { ...read.body, expected: null } },
        'GET /me/permissions': mePermissions(),
        'GET /enrollments': { status: 403, body: {} },
        'GET /session-bookings': { status: 403, body: {} },
      }),
    });
    render(app.at('/workspace'));
    expect(await screen.findByText('The list is not available')).toBeInTheDocument();
    expect(screen.queryByText('No children yet')).toBeNull();
    expect(screen.queryByText(/0 registered/)).toBeNull();
  });

  it("SPK-ENTRY-004: the handset on a child's tile opens the family's numbers, read on the tap, one child at a time", async () => {
    const user = userEvent.setup();
    const app = createTestApp({ routes: coachRoutes() });
    render(app.at('/workspace'));
    const call = await screen.findByRole('button', { name: "Call Ava Kim's family" });
    const reads = () => app.fake.requests.filter((r) => r.route === '/attendance/contacts');
    expect(reads()).toHaveLength(0);
    await user.click(call);
    const list = await screen.findByRole('list', { name: 'People to call for Ava Kim' });
    expect(within(list).getByRole('link', { name: /Call Dana/ })).toHaveAttribute(
      'href',
      'tel:+15550100',
    );
    expect(list).toHaveTextContent('Dana Kim');
    expect(list).toHaveTextContent('may collect');
    expect(list).toHaveTextContent('Uncle, emergency contact');
    expect(screen.getByText(/This view is recorded in the audit log/)).toBeInTheDocument();
    expect(reads().map((r) => r.query)).toEqual([
      expect.objectContaining({ activityId: SESSION, personId: AVA }),
    ]);
    // The tap on the handset is not a tap on the tile: nothing was marked.
    expect(await tile(/^Ava Kim, Here/)).toBeInTheDocument();
  });

  it('DEC-075, SPK-ENTRY-004: with the pickup check off the numbers say nothing about collecting', async () => {
    const user = userEvent.setup();
    const app = createTestApp({ routes: coachRoutes({ 'GET /me/permissions': mePermissions() }) });
    render(app.at('/workspace'));
    await user.click(await screen.findByRole('button', { name: "Call Ava Kim's family" }));
    await screen.findByRole('list', { name: 'People to call for Ava Kim' });
    expect(document.body).not.toHaveTextContent(/collect|pick ?up/i);
  });

  it('SPK-ENTRY-004: no one on file, and a day without the read, both send the coach to the desk', async () => {
    const user = userEvent.setup();
    let missing = false;
    const app = createTestApp({
      routes: coachRoutes({
        'GET /attendance/contacts': () =>
          missing
            ? fakeResponse(404, apiErrorBody('NOT_FOUND', { message: 'Not found.' }))
            : fakeResponse(200, contacts({ guardians: [], emergencyContacts: [] }).body),
      }),
    });
    render(app.at('/workspace'));
    await user.click(await screen.findByRole('button', { name: "Call Ava Kim's family" }));
    expect(
      await screen.findByText(
        /No parent or emergency contact is on file for Ava Kim. Call the desk/,
      ),
    ).toBeInTheDocument();
    await user.keyboard('{Escape}');
    missing = true;
    await user.click(await screen.findByRole('button', { name: "Call Noah Brooks's family" }));
    expect(
      await screen.findByText(/shown on the day of the activity.*Call the desk/),
    ).toBeVisible();
  });

  it('SPK-ENTRY-009 (PA-19): a child the desk was told is not coming reads "Not coming", never "Absent"; a tap still marks them here', async () => {
    const user = userEvent.setup();
    const read = attendance(DEFAULT_PEOPLE());
    const app = createTestApp({
      routes: coachRoutes({
        'GET /attendance': {
          status: 200,
          body: {
            ...read.body,
            notComing: [
              {
                personId: BEN,
                givenName: 'Ben',
                familyName: 'Tran',
                displayName: 'Ben Tran',
                expectedAbsenceId: 'note-1',
                recordedAt: '2026-10-24T11:40:00.000Z',
              },
            ],
          },
        },
      }),
    });
    render(app.at('/workspace'));
    const ben = await tile(/^Ben Tran, not coming, as told to the front desk/);
    expect(ben).toHaveAttribute('data-away', 'true');
    expect(ben).toHaveAttribute('data-state', 'unmarked');
    expect(ben).toHaveTextContent('⊘ Not coming');
    const c = counts();
    expect(within(c).getByText('Not coming').previousSibling).toHaveTextContent('1');
    expect(within(c).getByText('Absent').previousSibling).toHaveTextContent('0');
    expect(within(c).getByText('Unmarked').previousSibling).toHaveTextContent('1');
    // Ben turns up after all: the coach marks him here as any other child.
    await user.click(ben);
    expect(await tile(/^Ben Tran, Here/)).not.toHaveAttribute('data-away');
    expect(within(counts()).queryByText('Not coming')).toBeNull();
  });

  it('SPK-ENTRY-005: a tap cycles Unmarked → Here → Late → Unmarked on the device, and Undo sends nothing', async () => {
    const user = userEvent.setup();
    const app = createTestApp({ routes: coachRoutes() });
    render(app.at('/workspace'));
    await user.click(await tile(/^Ben Tran, Unmarked/));
    expect(await tile(/^Ben Tran, Here/)).toBeInTheDocument();
    expect(within(counts()).getByText('Here').previousSibling).toHaveTextContent('2');
    await user.click(await tile(/^Ben Tran, Here/));
    expect(await tile(/^Ben Tran, Late/)).toBeInTheDocument();
    await user.click(await tile(/^Ben Tran, Late/));
    expect(await tile(/^Ben Tran, Unmarked/)).toBeInTheDocument();
    await user.click(await tile(/^Ben Tran, Unmarked/));
    const toast = await screen.findByTestId('toast');
    expect(toast).toHaveTextContent('Ben T. · ✓ Here');
    await user.click(within(toast).getByRole('button', { name: 'Undo' }));
    expect(await tile(/^Ben Tran, Unmarked/)).toBeInTheDocument();
    expect(app.fake.requests.some((r) => r.route === '/attendance-observations')).toBe(false);
  });

  it('SPK-ENTRY-005: the mark is sent when its Undo window closes, one observation with an idempotency key', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: coachRoutes({
        'POST /attendance-observations': {
          status: 201,
          body: {
            observation: { id: 'obs-new', observedState: 'present' },
            duplicate: false,
            conflict: null,
          },
        },
      }),
    });
    render(app.at('/workspace'));
    await user.click(await tile(/^Ben Tran, Unmarked/));
    await dismissToast();
    await waitFor(() =>
      expect(app.fake.requests.some((r) => r.route === '/attendance-observations')).toBe(true),
    );
    const sent = app.fake.requests.filter((r) => r.route === '/attendance-observations');
    expect(sent).toHaveLength(1);
    expect(sent[0]?.body).toEqual({
      personId: BEN,
      activity: { type: 'session', offeringId: expect.any(String), sessionId: expect.any(String) },
      observedState: 'present',
    });
    expect(sent[0]?.headers['idempotency-key']).toMatch(/^key-/);
  });

  it.each([
    ['the phone is locked or another app opened', 'visibilitychange'],
    ['the tab is closed', 'pagehide'],
  ])(
    'SPK-ENTRY-005: when %s, a waiting mark is sent at once, once, and its Undo ends',
    async (_case, event) => {
      const user = userEvent.setup();
      const app = createTestApp({
        routes: coachRoutes({
          'POST /attendance-observations': {
            status: 201,
            body: { observation: { id: 'obs-new' }, duplicate: false, conflict: null },
          },
        }),
      });
      const fetched = vi.spyOn(app.services, 'fetch');
      render(app.at('/workspace'));
      await user.click(await tile(/^Ben Tran, Unmarked/));
      expect(screen.getByRole('button', { name: 'Undo' })).toBeInTheDocument();
      const sent = () => app.fake.requests.filter((r) => r.route === '/attendance-observations');
      expect(sent()).toHaveLength(0);
      const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
      act(() => {
        if (event === 'pagehide') window.dispatchEvent(new Event('pagehide'));
        else document.dispatchEvent(new Event('visibilitychange'));
        // A closing tab fires both.
        window.dispatchEvent(new Event('pagehide'));
      });
      await waitFor(() => expect(sent()).toHaveLength(1));
      expect(sent()[0]?.body).toMatchObject({ personId: BEN, observedState: 'present' });
      // The request goes on without the page.
      const init = fetched.mock.calls.find(([url]) =>
        url.endsWith('/attendance-observations'),
      )?.[1];
      expect(init?.keepalive).toBe(true);
      visibility.mockRestore();
      expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
      expect(await tile(/^Ben Tran, Here/)).toBeInTheDocument();
    },
  );

  it('a new toast for another child sends the first mark at once (one toast at a time)', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: coachRoutes({
        'POST /attendance-observations': {
          status: 201,
          body: { observation: { id: 'x' }, duplicate: false, conflict: null },
        },
      }),
    });
    render(app.at('/workspace'));
    await user.click(await tile(/^Ben Tran, Unmarked/));
    await user.click(await tile(/^Leo Ortiz, Unmarked/));
    await waitFor(() =>
      expect(app.fake.requests.filter((r) => r.route === '/attendance-observations')).toHaveLength(
        1,
      ),
    );
    expect(
      (
        app.fake.requests.find((r) => r.route === '/attendance-observations')?.body as {
          personId: string;
        }
      ).personId,
    ).toBe(BEN);
  });

  it('§4.7 invariant 9: changing a recorded mark is a correction with a reason, never a second first mark', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: coachRoutes({
        'POST /attendance-observations/{id}/corrections': {
          status: 201,
          body: { observation: { id: 'obs-corr' } },
        },
      }),
    });
    render(app.at('/workspace'));
    // Ava is recorded here; a tap marks her late, a second tap back to here (never Unmarked).
    await user.click(await tile(/^Ava Kim, Here/));
    await user.click(await tile(/^Ava Kim, Late/));
    expect(await tile(/^Ava Kim, Here/)).toBeInTheDocument();
    await user.click(await tile(/^Ava Kim, Here/));
    await dismissToast();
    await waitFor(() =>
      expect(
        app.fake.requests.some((r) => r.route === '/attendance-observations/{id}/corrections'),
      ).toBe(true),
    );
    const correction = app.fake.requests.find(
      (r) => r.route === '/attendance-observations/{id}/corrections',
    );
    expect(correction?.body).toEqual({ observedState: 'late', reason: CORRECTION_REASON });
    expect(app.fake.requests.some((r) => r.route === '/attendance-observations')).toBe(false);
  });

  it('INTERACTIONS 2d row 2: a 0.5 s press marks absent with a light vibration (A on the keyboard too)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const vibrate = vi.fn();
    Object.defineProperty(window.navigator, 'vibrate', { value: vibrate, configurable: true });
    const app = createTestApp({ routes: coachRoutes() });
    render(app.at('/workspace'));
    const leo = await tile(/^Leo Ortiz, Unmarked/);
    fireEvent.pointerDown(leo, { button: 0 });
    act(() => vi.advanceTimersByTime(HOLD_MS + 10));
    fireEvent.pointerUp(leo);
    fireEvent.click(leo);
    expect(await tile(/^Leo Ortiz, Absent/)).toBeInTheDocument();
    expect(vibrate).toHaveBeenCalledWith(15);
    expect(within(counts()).getByText('Absent').previousSibling).toHaveTextContent('1');
    // The click that ends the press does not also cycle the tile.
    expect(screen.queryByRole('button', { name: /^Leo Ortiz, Here/ })).toBeNull();
    const ben = await tile(/^Ben Tran, Unmarked/);
    fireEvent.keyDown(ben, { key: 'a' });
    expect(await tile(/^Ben Tran, Absent/)).toBeInTheDocument();
  });

  it('§4.15: offline, a first mark is queued on the device against the roster, nothing is sent', async () => {
    const user = userEvent.setup();
    const app = createTestApp({ routes: coachRoutes() });
    render(app.at('/workspace'));
    await tile(/^Ben Tran, Unmarked/);
    act(() => app.connectivity.set(false));
    await user.click(await tile(/^Ben Tran, Unmarked/));
    await dismissToast();
    expect(await tile(/^Ben Tran, Here, queued on this device/)).toBeInTheDocument();
    const stored = JSON.parse(window.localStorage.getItem(OFFLINE_QUEUE_STORAGE_KEY) ?? '{}') as {
      pending?: Array<{ item: { personId: string; observedState: string; kind: string } }>;
    };
    expect(stored.pending?.[0]?.item).toMatchObject({
      kind: 'attendance',
      personId: BEN,
      observedState: 'present',
    });
    expect(app.fake.requests.some((r) => r.route === '/attendance-observations')).toBe(false);
    // A recorded mark cannot change offline (corrections need a connection).
    await user.click(await tile(/^Ava Kim, Here/));
    await dismissToast();
    expect(
      await screen.findByText(/changing a recorded mark needs a connection/),
    ).toBeInTheDocument();
  });

  it("a failed save reverts the tile and says what didn't save, with Try again", async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: coachRoutes({
        'POST /attendance-observations': () =>
          fakeResponse(409, {
            code: 'INVALID_TRANSITION',
            message: 'No',
            correlationId: 'c',
            nextAction: 'reload',
          }),
      }),
    });
    render(app.at('/workspace'));
    await user.click(await tile(/^Ben Tran, Unmarked/));
    await dismissToast();
    expect(await screen.findByText(/Ben T\.: Here didn't save/)).toBeInTheDocument();
    expect(await tile(/^Ben Tran, Unmarked/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('SPK-ENTRY-004, SPK-UX-008: when the care flags cannot be read the coach is told, not shown children without an allergy', async () => {
    const app = createTestApp({
      routes: coachRoutes({
        'GET /attendance/care-flags': { status: 500, body: apiErrorBody('INTERNAL_ERROR') },
      }),
    });
    render(app.at('/workspace'));
    expect(await tile(/^Ava Kim, Here/)).toBeInTheDocument();
    expect(await screen.findByText('Care notes could not be read.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('INTERACTIONS 2d row 3: flags show on the tile; the allergy sheet reads the note on tap (audited by the API)', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: coachRoutes({
        'GET /attendance/care-notes': {
          status: 200,
          body: {
            personId: NOAH,
            notes: [{ id: 'n1', kind: 'allergy', body: 'Tree nuts. Pen in the blue bag.' }],
            readAt: '2026-10-24T12:00:00.000Z',
          },
        },
      }),
    });
    render(app.at('/workspace'));
    const form = await screen.findByRole('button', { name: 'Form missing for Leo Ortiz: details' });
    // No care-note text is read until the flag is tapped.
    expect(app.fake.requests.some((r) => r.route === '/attendance/care-notes')).toBe(false);
    // SPK-UX-007: the missing form comes with the session's flags, never from a person's waivers.
    expect(app.fake.requests.some((r) => r.route === '/people/{id}/waivers')).toBe(false);
    await user.click(screen.getByRole('button', { name: 'Allergy for Noah Brooks: details' }));
    const sheet = await screen.findByTestId('coach-flag-sheet');
    expect(await within(sheet).findByText('Tree nuts. Pen in the blue bag.')).toBeInTheDocument();
    expect(within(sheet).getByText(/recorded in the audit log/)).toBeInTheDocument();
    expect(
      app.fake.requests.find((r) => r.route === '/attendance/care-notes')?.query,
    ).toMatchObject({
      personId: NOAH,
    });
    await user.click(within(sheet).getByRole('button', { name: /close/i }));
    await user.click(form);
    expect(await screen.findByText(/Liability waiver/)).toBeInTheDocument();
  });

  it('SPK-UX-008, §4.15: without a connection the allergy sheet says so, it never loads without an end', async () => {
    const user = userEvent.setup();
    const app = createTestApp({ routes: coachRoutes() });
    render(app.at('/workspace'));
    const flag = await screen.findByRole('button', { name: 'Allergy for Noah Brooks: details' });
    act(() => app.connectivity.set(false));
    await user.click(flag);
    const sheet = await screen.findByTestId('coach-flag-sheet');
    expect(
      await within(sheet).findByText(
        'The care note needs a connection. Ask the front desk what it says.',
      ),
    ).toBeInTheDocument();
  });

  it('"Show all" expands the grid past the first six children', async () => {
    const user = userEvent.setup();
    const many = Array.from({ length: 8 }, (_, i) => ({
      personId: `0192f1a0-0000-7000-8000-0000000d00${10 + i}`,
      givenName: `Kid${i}`,
      familyName: 'Test',
      displayName: `Kid${i} Test`,
      effectiveState: null,
      status: 'recorded',
      currentObservationIds: [],
      history: [],
    }));
    const app = createTestApp({
      routes: coachRoutes({
        'GET /attendance': {
          status: 200,
          body: { activity: {}, people: many, expected: null },
        },
      }),
    });
    render(app.at('/workspace'));
    const grid = await screen.findByRole('list', { name: 'Children' });
    expect(within(grid).getAllByRole('listitem')).toHaveLength(6);
    await user.click(screen.getByRole('button', { name: 'Show all 8' }));
    expect(within(grid).getAllByRole('listitem')).toHaveLength(8);
    void AVA;
    void LEO;
  });

  it('with no session on now, the workspace shows the assignment list', async () => {
    const app = createTestApp({
      routes: coachRoutes({
        'GET /me/assignments': {
          status: 200,
          body: { evaluatedAt: '2026-10-24T12:00:00.000Z', items: [] },
        },
      }),
    });
    render(app.at('/workspace'));
    expect(await screen.findByRole('heading', { name: 'My assignments' })).toBeInTheDocument();
  });
});
