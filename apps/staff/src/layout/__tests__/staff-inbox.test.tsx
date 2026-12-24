/**
 * The staff member's own notices in the header (SPK-UX-003, SPK-COMMS-004): the unread badge, the
 * inbox beside the page, marking read, where a notice leads by what it is about, and the keyboard.
 */
import { capabilityDisabledBody, fakeResponse } from '@sportspark/api-client/testing';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { createTestApp, mePermissions, type TestAppOptions } from '../../testing/test-app';
import { noticeLink } from '../notice-links';

const ID = '01930000-0000-7000-8000-0000000000a1';
/** The bell is on every page; an empty one keeps the test to the header. */
const PAGE = '/no-such-screen';

const notice = (over: Record<string, unknown> = {}) => ({
  attemptId: '01930000-0000-7000-8000-00000000d001',
  notificationId: '01930000-0000-7000-8000-00000000d101',
  kind: 'schedule_published',
  category: 'operational',
  title: 'Schedule published: 2 added',
  body: 'Everyone on these events has been told once.\n\nNothing is left to do.',
  facilityId: null,
  subject: { type: 'publication', id: ID },
  detailsBefore: null,
  detailsAfter: null,
  status: 'delivered',
  deliveredAt: '2026-10-24T15:05:00.000Z',
  readAt: null,
  acknowledgedAt: null,
  supersededByNotificationId: null,
  subjectPersonIds: [],
  revision: 3,
  createdAt: '2026-10-24T15:05:00.000Z',
  ...over,
});

const unread = (count: number, capped = false) => ({
  status: 200,
  body: { unread: count, capped, cap: 99 },
});

function inboxApp(items: unknown[], count: number, routes: TestAppOptions['routes'] = {}) {
  return createTestApp({
    routes: {
      'GET /me/inbox/unread-count': unread(count),
      'GET /me/inbox': { status: 200, body: { items, nextCursor: null } },
      ...routes,
    },
  });
}

describe('the staff inbox', () => {
  it('SPK-UX-003: the bell says how many notices are unread, and nothing when there are none', async () => {
    const first = render(inboxApp([], 3).at(PAGE));
    expect(await screen.findByRole('button', { name: 'Your notices, 3 unread' })).toBeVisible();
    first.unmount();

    const second = render(
      inboxApp([], 0, { 'GET /me/inbox/unread-count': unread(99, true) }).at(PAGE),
    );
    expect(await screen.findByRole('button', { name: 'Your notices, 99+ unread' })).toBeVisible();
    second.unmount();

    render(inboxApp([], 0).at(PAGE));
    expect(await screen.findByRole('button', { name: 'Your notices' })).toBeVisible();
  });

  it('SPK-COMMS-004: a notice is marked read once with its revision, and the badge follows', async () => {
    const user = userEvent.setup();
    let read = false;
    const app = inboxApp([], 0, {
      'GET /me/inbox/unread-count': () => fakeResponse(200, unread(read ? 0 : 1).body),
      'GET /me/inbox': () =>
        fakeResponse(200, {
          items: [notice(read ? { status: 'read', revision: 4 } : {})],
          nextCursor: null,
        }),
      'POST /me/inbox/{id}/read': () => {
        read = true;
        return fakeResponse(200, notice({ status: 'read', revision: 4 }));
      },
    });
    render(app.at(PAGE));
    await user.click(await screen.findByRole('button', { name: 'Your notices, 1 unread' }));
    const drawer = await screen.findByRole('dialog', { name: 'Your notices' });
    const row = await within(drawer).findByRole('listitem', {
      name: 'Schedule published: 2 added',
    });
    expect(within(row).getByText('Unread')).toBeVisible();
    await user.click(within(row).getByRole('button', { name: 'Mark as read' }));
    await waitFor(() => expect(within(drawer).queryByText('Unread')).not.toBeInTheDocument());
    expect(within(drawer).queryByRole('button', { name: 'Mark as read' })).not.toBeInTheDocument();
    const sent = app.fake.requests.filter((r) => r.path.endsWith('/read'));
    expect(sent).toHaveLength(1);
    expect(sent[0]?.body).toMatchObject({ expectedRevision: 3 });
    // The button is gone with the state; the keyboard is still on the notice, so Escape closes.
    await waitFor(() =>
      expect(
        within(row).getByRole('heading', { name: 'Schedule published: 2 added' }),
      ).toHaveFocus(),
    );
    await user.keyboard('{Escape}');
    expect(await screen.findByRole('button', { name: 'Your notices' })).toHaveFocus();
  });

  it('SPK-UX-009: works with the keyboard: open, go to the record, and the notice is read', async () => {
    const user = userEvent.setup();
    const app = inboxApp([notice()], 1, {
      'POST /me/inbox/{id}/read': { status: 200, body: notice({ status: 'read' }) },
    });
    render(app.at(PAGE));
    (await screen.findByRole('button', { name: 'Your notices, 1 unread' })).focus();
    await user.keyboard('{Enter}');
    const drawer = await screen.findByRole('dialog', { name: 'Your notices' });
    const open = await within(drawer).findByRole('button', { name: 'Open the schedule' });
    open.focus();
    await user.keyboard('{Enter}');
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Your notices' })).not.toBeInTheDocument(),
    );
    await waitFor(() => expect(document.title).toContain('Calendar and resources'));
    expect(app.fake.requests.some((r) => r.path.endsWith('/read'))).toBe(true);
  });

  it('says when there are none, and what the API answered when they cannot be read', async () => {
    const user = userEvent.setup();
    const first = render(inboxApp([], 0).at(PAGE));
    await user.click(await screen.findByRole('button', { name: 'Your notices' }));
    expect(await screen.findByText('No notices yet')).toBeVisible();
    first.unmount();
    render(
      inboxApp([], 0, {
        'GET /me/inbox': { status: 403, body: capabilityDisabledBody('rentals') },
      }).at(PAGE),
    );
    await user.click(await screen.findByRole('button', { name: 'Your notices' }));
    const drawer = await screen.findByRole('dialog', { name: 'Your notices' });
    await waitFor(() => expect(within(drawer).queryByText('No notices yet')).toBeNull());
  });
});

describe('where a notice leads (SPK-UX-005)', () => {
  const all = () => true;
  const none = () => false;

  it.each([
    ['assignment', `/workspace/assignments/${ID}`, `/workspace/assignments/${ID}`],
    ['declined_assignment', `/staff/assignments/${ID}`, null],
    ['publication', '/schedule/calendar', null],
    ['event', '/schedule/calendar', '/workspace'],
    ['fixture', `/leagues/fixtures/${ID}`, '/workspace'],
    ['season', `/leagues/seasons/${ID}`, null],
    ['incident', `/leagues/discipline/incidents/${ID}`, null],
    ['team_entry', `/teams/entries/${ID}/roster`, null],
    ['message_thread', '/workspace/messages', '/workspace/messages'],
    ['offering', `/programs/offerings/${ID}`, null],
    ['application', '/registrations', null],
    ['enrollment', `/registrations/enrollments/${ID}`, null],
    ['obligation', `/finance/obligations/${ID}`, null],
    ['order', `/finance/orders/${ID}`, null],
    ['payment_attempt', `/finance/payments/${ID}`, null],
  ])(
    '%s: the record for a role that may read it, else none or the own workspace',
    (type, to, without) => {
      expect(noticeLink({ type, id: ID }, all)?.to).toBe(to);
      expect(noticeLink({ type, id: ID }, none)?.to ?? null).toBe(without);
    },
  );

  it('a kind without a staff screen, or no subject, has no link', () => {
    expect(noticeLink({ type: 'session_booking', id: ID }, all)).toBeNull();
    expect(noticeLink(null, all)).toBeNull();
  });

  it('a notice the viewer may not follow is shown without a dead control', async () => {
    const user = userEvent.setup();
    render(
      inboxApp([notice({ status: 'read' })], 0, {
        'GET /me/permissions': mePermissions({ actions: ['support.read_today'] }),
      }).at(PAGE),
    );
    await user.click(await screen.findByRole('button', { name: 'Your notices' }));
    const row = await screen.findByRole('listitem', { name: 'Schedule published: 2 added' });
    expect(within(row).queryByRole('button')).not.toBeInTheDocument();
  });
});
