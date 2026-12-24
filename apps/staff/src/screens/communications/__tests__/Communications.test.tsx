/**
 * SCR-S-39 Message composer and audience preview, SCR-S-40 Delivery status: SPK-COMMS-006
 * (compose against an audience, preview names and a count with no contact details, confirm the
 * send), SPK-COMMS-007 (essential versus promotional chosen explicitly), SPK-COMMS-003 / SPK-AT-017
 * (recipients excluded at the recheck reported by count), SPK-COMMS-004 (exact delivery states),
 * STALE_REVISION re-preview, ACCESS_DENIED as not available, offline draft kept; recipients named
 * by the API (SPK-UX-006), one failed delivery retried with a reason (COM-02), people added to an
 * audience by the staff person search (ID-02).
 */
import type { Schema } from '@sportspark/api-client';
import { apiErrorBody, fakeResponse, type FakeHandler } from '@sportspark/api-client/testing';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  ADULT,
  CHILD_1,
  CHILD_2,
  nameEntry,
  oneFacilityMe,
  personNames,
} from '../../../features/operations/testing';
import { FACILITY_A, createTestApp, mePermissions } from '../../../testing/test-app';
import { expectNothingUndecided } from '../../../testing/decisions';
import { getErrorCode } from '../../../testing/error-code';

const NOTICE = '0192f1a0-0000-7000-8000-0000000003a1';
const RECIPIENT_A = '0192f1a0-0000-7000-8000-0000000003b1';
const RECIPIENT_B = '0192f1a0-0000-7000-8000-0000000003b2';

function notification(status = 'composed', revision = 1) {
  return {
    id: NOTICE,
    kind: 'staff_broadcast',
    category: 'operational',
    status,
    suppressionReason: null,
    facilityId: FACILITY_A,
    subject: null,
    audience: {
      subjectPersonIds: [],
      staffRoles: ['front_desk'],
      facilityId: FACILITY_A,
      teamEntryIds: [],
      personIds: [],
    },
    title: 'Car park closed',
    body: 'Use the north entrance today.',
    detailsBefore: null,
    detailsAfter: null,
    protected: false,
    scheduledFor: null,
    supersedesNotificationId: null,
    supersededByNotificationId: null,
    createdByPersonId: null,
    sourceEventId: null,
    operationId: null,
    queuedAt: status === 'composed' ? null : '2026-10-24T12:00:00.000Z',
    dispatchedAt: null,
    suppressedAt: null,
    correlationId: null,
    revision,
    createdAt: '2026-10-24T12:00:00.000Z',
    updatedAt: '2026-10-24T12:00:00.000Z',
  };
}

const PREVIEW = {
  status: 200,
  body: {
    notificationId: NOTICE,
    resolvedAt: '2026-10-24T12:00:00.000Z',
    count: 2,
    recipients: [
      {
        personId: ADULT,
        displayName: 'Sam Rivera',
        basis: 'staff_role',
        basisDetail: 'front_desk',
        subjectPersonIds: [],
      },
      {
        personId: CHILD_1,
        displayName: 'Robin Park',
        basis: 'staff_role',
        basisDetail: 'front_desk',
        subjectPersonIds: [],
      },
    ],
  },
};

function attempt(
  id: string,
  recipientId: string,
  channel: string,
  status: string,
  extra: Record<string, unknown> = {},
) {
  return {
    id,
    notificationId: NOTICE,
    recipientId,
    channel,
    provider: 'fake',
    providerMessageId: null,
    status,
    queuedAt: '2026-10-24T12:00:00.000Z',
    attemptedAt: null,
    acceptedAt: null,
    deliveredAt: status === 'delivered' ? '2026-10-24T12:01:00.000Z' : null,
    failedAt: status === 'failed' ? '2026-10-24T12:01:00.000Z' : null,
    readAt: null,
    acknowledgedAt: null,
    failureCode: status === 'failed' ? 'PROVIDER_REJECTED' : null,
    error: null,
    revision: 1,
    ...extra,
  };
}

function recipient(id: string, personId: string, status: string) {
  return {
    id,
    notificationId: NOTICE,
    personId,
    basis: 'staff_role',
    basisDetail: 'front_desk',
    subjectPersonIds: [],
    displayName: personId === ADULT ? 'Sam Rivera' : 'Robin Park',
    status,
    resolvedAt: '2026-10-24T12:00:00.000Z',
    authorizedAt: status === 'authorized' ? '2026-10-24T12:00:00.000Z' : null,
    revokedAt: status === 'revoked' ? '2026-10-24T12:00:00.000Z' : null,
    revocationReason: status === 'revoked' ? 'No longer holds the role at this facility' : null,
    revision: 1,
  };
}

const DELIVERIES = {
  status: 200,
  body: {
    notification: notification('dispatched'),
    recipients: [
      recipient(RECIPIENT_A, ADULT, 'authorized'),
      recipient(RECIPIENT_B, CHILD_1, 'revoked'),
    ],
    attempts: [
      attempt('0192f1a0-0000-7000-8000-0000000003c1', RECIPIENT_A, 'in_app', 'delivered'),
      attempt('0192f1a0-0000-7000-8000-0000000003c2', RECIPIENT_A, 'push', 'unknown'),
      attempt('0192f1a0-0000-7000-8000-0000000003c3', RECIPIENT_A, 'email', 'failed'),
    ],
  },
};

type ChannelCount = Schema<'AudienceCount'>['channels'][number];

function channelCount(
  channel: ChannelCount['channel'],
  over: Partial<ChannelCount> = {},
): ChannelCount {
  return {
    channel,
    available: true,
    reachable: 0,
    optedOut: 0,
    offByDefault: 0,
    noProvider: 0,
    noAddress: 0,
    ...over,
  };
}

function notSeen(
  recipientId: string,
  personId: string,
  displayName: string,
  reason: Schema<'NotSeenPerson'>['reason'],
  phones: string[] | null,
): Schema<'NotSeenPerson'> {
  return { recipientId, personId, displayName, reason, phones };
}

function routes(extra: Record<string, FakeHandler> = {}): Record<string, FakeHandler> {
  return {
    'GET /me': oneFacilityMe(),
    'GET /person-names': personNames([
      nameEntry(ADULT, 'Sam', 'Rivera', 'adult'),
      nameEntry(CHILD_1, 'Robin', 'Park', 'adult'),
      nameEntry(CHILD_2, 'Alex', 'Rivera'),
    ]),
    ...extra,
  };
}

describe('SCR-S-39 MessageComposerScreen', () => {
  beforeEach(() => window.localStorage.clear());

  it('SPK-COMMS-001 (walkthrough issue 14): a division is added to the audience by name, as its approved teams, never by typing record ids', async () => {
    const user = userEvent.setup();
    const SEASON = '0192f1a0-0000-7000-8000-0000000005e1';
    const REC = '0192f1a0-0000-7000-8000-0000000005d2';
    const PREM = '0192f1a0-0000-7000-8000-0000000005d1';
    const entry = (id: string, teamName: string, divisionId: string, status = 'approved') => ({
      id,
      seasonId: SEASON,
      divisionId,
      teamId: id,
      teamName,
      status,
    });
    const app = createTestApp({
      routes: routes({
        'GET /seasons': {
          status: 200,
          body: [{ id: SEASON, name: 'Winter season', status: 'active' }],
        },
        'GET /divisions': {
          status: 200,
          body: [
            { id: PREM, name: 'Premier' },
            { id: REC, name: 'Recreational' },
          ],
        },
        'GET /team-entries': {
          status: 200,
          body: [
            entry('0192f1a0-0000-7000-8000-0000000005a1', 'Cactus Kickers', REC),
            entry('0192f1a0-0000-7000-8000-0000000005a2', 'Sandstorm SC', REC),
            entry('0192f1a0-0000-7000-8000-0000000005a3', 'Desert Foxes', PREM),
            entry('0192f1a0-0000-7000-8000-0000000005a4', 'Waiting FC', REC, 'waiting'),
          ],
        },
      }),
    });
    render(app.at('/communications/compose'));
    const teams = await screen.findByRole('group', { name: 'Add teams to the audience' });
    // The choices arrive with the reads; choose once they are there.
    await within(teams).findByRole('option', { name: 'Winter season' });
    await user.selectOptions(within(teams).getByLabelText('Season'), SEASON);
    await within(teams).findByRole('option', { name: 'Recreational' });
    await user.selectOptions(within(teams).getByLabelText('Division'), REC);
    await user.click(
      await within(teams).findByRole('button', { name: 'Add every team of Recreational (2)' }),
    );
    const chosen = screen.getByRole('list', { name: 'Teams chosen' });
    expect(within(chosen).getByText('Cactus Kickers')).toBeInTheDocument();
    expect(within(chosen).getByText('Sandstorm SC')).toBeInTheDocument();
    expect(
      within(chosen)
        .getAllByRole('listitem')
        .map((li) => li.getAttribute('data-team-entry-id')),
    ).toEqual(['0192f1a0-0000-7000-8000-0000000005a1', '0192f1a0-0000-7000-8000-0000000005a2']);
    expect(screen.queryByText(/0192f1a0-0000-7000-8000-0000000005a1/)).toBeNull();
    expect(screen.queryByLabelText(/record ids/)).toBeNull();
    expect(within(teams).getAllByText('In the audience')).toHaveLength(2);
    expect(within(teams).queryByText('Waiting FC')).toBeNull();
  });

  it('SPK-COMMS-006: composes against an audience, previews names and a count without contact details, and confirms the send', async () => {
    const user = userEvent.setup();
    let sent = false;
    const app = createTestApp({
      routes: routes({
        'POST /notifications': { status: 201, body: notification() },
        'GET /notifications/{id}': () =>
          fakeResponse(200, notification(sent ? 'queued' : 'composed', sent ? 2 : 1)),
        'GET /notifications/{id}/recipients': PREVIEW,
        'POST /notifications/{id}/send': () => {
          sent = true;
          return fakeResponse(200, notification('queued', 2));
        },
        'GET /notifications/{id}/deliveries': {
          status: 200,
          body: {
            notification: notification('queued', 2),
            recipients: [
              recipient(RECIPIENT_A, ADULT, 'authorized'),
              recipient(RECIPIENT_B, CHILD_1, 'authorized'),
            ],
            attempts: [
              attempt('0192f1a0-0000-7000-8000-0000000003c1', RECIPIENT_A, 'in_app', 'queued'),
              attempt('0192f1a0-0000-7000-8000-0000000003c4', RECIPIENT_B, 'in_app', 'queued'),
            ],
          },
        },
      }),
    });
    render(app.at('/communications/compose'));
    const form = await screen.findByRole('form', { name: 'Compose a message' });
    expectNothingUndecided(form);

    await user.click(within(form).getByRole('button', { name: 'Preview recipients' }));
    expect(within(form).getByText('Choose essential or promotional.')).toBeInTheDocument();
    expect(
      within(form).getByText('Choose at least one staff role, team entry or person.'),
    ).toBeInTheDocument();
    expect(app.fake.requests.some((r) => r.route === '/notifications' && r.method === 'POST')).toBe(
      false,
    );

    await user.click(within(form).getByRole('radio', { name: 'Essential operational notice' }));
    await user.click(within(form).getByRole('checkbox', { name: 'Front desk' }));
    await user.type(within(form).getByLabelText('Title'), 'Car park closed');
    await user.type(within(form).getByLabelText('Message'), 'Use the north entrance today.');
    await user.click(within(form).getByRole('button', { name: 'Preview recipients' }));

    expect(await screen.findByTestId('recipient-count')).toHaveTextContent(
      '2 recipients, resolved from current permissions',
    );
    const recipients = screen.getByRole('list', { name: 'Recipients' });
    expect(within(recipients).getByText('Sam Rivera')).toBeInTheDocument();
    expect(within(recipients).queryByText(/@/)).toBeNull();
    const compose = app.fake.requests.find(
      (r) => r.route === '/notifications' && r.method === 'POST',
    );
    expect(compose?.body).toEqual({
      kind: 'staff_broadcast',
      category: 'operational',
      facilityId: FACILITY_A,
      audience: {
        staffRoles: ['front_desk'],
        teamEntryIds: [],
        subjectPersonIds: [],
        personIds: [],
        facilityId: FACILITY_A,
      },
      title: 'Car park closed',
      body: 'Use the north entrance today.',
      protected: false,
    });

    await user.click(screen.getByRole('button', { name: 'Confirm and send to 2' }));
    expect(await screen.findByTestId('command-success')).toHaveTextContent('Queued');
    const send = app.fake.requests.find((r) => r.route === '/notifications/{id}/send');
    expect(send?.body).toEqual({ expectedRevision: 1 });
    expect(send?.headers['idempotency-key']).toBeTruthy();
    expect(await screen.findByRole('list', { name: 'Deliveries by state' })).toHaveTextContent(
      'Queued: 2',
    );
  });

  it('SPK-COMMS-003: the live rail summarises the audience definition and shows the message as written, without resolving recipients', async () => {
    const user = userEvent.setup();
    const app = createTestApp({ routes: routes() });
    render(app.at('/communications/compose'));
    const form = await screen.findByRole('form', { name: 'Compose a message' });
    const rail = screen.getByRole('complementary', { name: 'Live preview' });
    expect(within(rail).getByTestId('audience-summary')).toHaveTextContent('Nobody yet');
    await user.click(within(form).getByRole('checkbox', { name: 'Front desk' }));
    await user.click(within(form).getByRole('checkbox', { name: 'Coach' }));
    expect(within(rail).getByTestId('audience-summary')).toHaveTextContent('2 staff roles');
    await user.type(within(form).getByLabelText('Title'), 'Car park closed');
    expect(rail).toHaveTextContent('Car park closed');
    // Recipients are resolved only by the preview step (step 2), never while composing.
    expect(app.fake.requests.some((r) => r.route === '/notifications/{id}/recipients')).toBe(false);
  });

  it('SPK-COMMS-006: while composing, the rail counts the audience by channel with opt-outs, never naming anyone', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'POST /notification-audience-counts': {
          status: 200,
          body: {
            resolvedAt: '2026-10-24T12:00:00.000Z',
            category: 'promotional',
            count: 12,
            unreachable: 1,
            noAccount: 2,
            channels: [
              channelCount('in_app', { reachable: 10, noAddress: 2 }),
              channelCount('push', { offByDefault: 12 }),
              channelCount('email', { reachable: 8, optedOut: 3, noAddress: 1 }),
              channelCount('sms', { available: false, noProvider: 12 }),
            ],
            pendingDecisions: ['DEC-012', 'DEC-062'],
          },
        },
      }),
    });
    render(app.at('/communications/compose'));
    const form = await screen.findByRole('form', { name: 'Compose a message' });
    const rail = screen.getByRole('complementary', { name: 'Live preview' });
    await user.click(within(form).getByRole('checkbox', { name: 'Front desk' }));
    // Nothing is counted until the category is chosen.
    expect(app.fake.requests.some((r) => r.route === '/notification-audience-counts')).toBe(false);
    await user.click(within(form).getByRole('radio', { name: /Promotional/ }));
    const count = await within(rail).findByTestId('audience-count');
    expect(count).toHaveTextContent('12 recipients now');
    const channels = within(count).getByRole('list', { name: 'Recipients by channel' });
    // SPK-COMMS-004: nobody counts as reached who has no way to receive it.
    expect(channels).toHaveTextContent('In the app 10 · 2 without an account');
    expect(channels).toHaveTextContent('Email 8 · 3 opted out · 1 without a confirmed address');
    expect(channels).toHaveTextContent('Push 0 · 12 off by default');
    expect(channels).toHaveTextContent('SMS Not in use');
    expect(within(count).getByTestId('audience-unreachable')).toHaveTextContent(
      '1 person cannot be reached (2 without an account). Call them.',
    );
    // Email is in use here, so nothing claims the app is the only way out.
    expect(within(count).queryByTestId('only-in-app')).toBeNull();
    expect(count.querySelector('[data-decisions]')).toHaveAttribute(
      'data-decisions',
      'DEC-012 DEC-062',
    );
    expect(count).not.toHaveTextContent(/DEC-/);
    const call = app.fake.requests.find((r) => r.route === '/notification-audience-counts');
    expect(call?.body).toMatchObject({
      kind: 'staff_broadcast',
      category: 'promotional',
      audience: { staffRoles: ['front_desk'] },
    });
    // The preview step (names) has not run.
    expect(app.fake.requests.some((r) => r.route === '/notifications/{id}/recipients')).toBe(false);
  });

  it('SPK-COMMS-004: while messages go out only in the app, the composer says to call about anything urgent', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'POST /notification-audience-counts': {
          status: 200,
          body: {
            resolvedAt: '2026-10-24T12:00:00.000Z',
            category: 'operational',
            count: 3,
            unreachable: 2,
            noAccount: 2,
            channels: [
              channelCount('in_app', { reachable: 1, noAddress: 2 }),
              ...(['push', 'email', 'sms'] as const).map((channel) =>
                channelCount(channel, { available: false, noProvider: 3 }),
              ),
            ],
            pendingDecisions: [],
          },
        },
      }),
    });
    render(app.at('/communications/compose'));
    const form = await screen.findByRole('form', { name: 'Compose a message' });
    await user.click(within(form).getByRole('checkbox', { name: 'Front desk' }));
    await user.click(within(form).getByRole('radio', { name: /Essential/ }));
    const count = await screen.findByTestId('audience-count');
    expect(within(count).getByTestId('only-in-app')).toHaveTextContent(
      'Messages are only shown in the app: no email, text or push goes out. Call people about anything urgent.',
    );
    expect(within(count).getByTestId('audience-unreachable')).toHaveTextContent(
      '2 people cannot be reached (2 without an account). Call them.',
    );
  });

  it('SPK-COMMS-005, SPK-SCHED-008: a notice shows its old and new details in words, never raw fields', async () => {
    const at = (start: string, end: string) => ({
      kind: 'practice',
      status: 'published',
      title: 'U10 practice',
      scheduledStart: start,
      scheduledEnd: end,
      timezone: 'America/Los_Angeles',
      facilityId: FACILITY_A,
      resources: [{ id: RECIPIENT_A, name: 'Field 2' }],
    });
    const show = (details: Record<string, unknown>) => {
      const app = createTestApp({
        routes: {
          'GET /notifications/{id}': {
            status: 200,
            body: { ...notification('dispatched', 3), ...details },
          },
        },
      });
      return render(app.at(`/communications/notifications/${NOTICE}`));
    };
    const moved = show({
      detailsBefore: at('2026-11-21T18:00:00.000Z', '2026-11-21T19:00:00.000Z'),
      detailsAfter: at('2026-11-21T20:00:00.000Z', '2026-11-21T21:00:00.000Z'),
    });
    expect(await screen.findByText(/10:00.*at Field 2/)).toBeInTheDocument();
    expect(screen.getByText(/12:00.*at Field 2/)).toBeInTheDocument();
    expect(moved.container.textContent).not.toMatch(/2026-11-21T|0192f1a0|resources|\{/i);
    moved.unmount();

    // Details that only say what the notice opens hold nothing to read.
    const offer = show({ detailsAfter: { waitlistEntryId: RECIPIENT_B } });
    await screen.findByText('Use the north entrance today.');
    expect(screen.queryByText('Before')).toBeNull();
    expect(offer.container.textContent).not.toMatch(/0192f1a0|entry id/i);
  });

  it('explains an audience that resolves to nobody', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /notifications/{id}': { status: 200, body: notification() },
        'GET /notifications/{id}/recipients': {
          status: 200,
          body: {
            notificationId: NOTICE,
            resolvedAt: '2026-10-24T12:00:00.000Z',
            count: 0,
            recipients: [],
          },
        },
      }),
    });
    render(app.at(`/communications/notifications/${NOTICE}`));
    expect(await screen.findByText('This audience resolves to nobody')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Confirm and send/ })).toBeNull();
  });

  it('re-previews when the audience changed since the preview (STALE_REVISION)', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'GET /notifications/{id}': { status: 200, body: notification() },
        'GET /notifications/{id}/recipients': PREVIEW,
        'POST /notifications/{id}/send': {
          status: 409,
          body: apiErrorBody('STALE_REVISION', { nextAction: 'reload_and_retry' }),
        },
      }),
    });
    render(app.at(`/communications/notifications/${NOTICE}`));
    await user.click(await screen.findByRole('button', { name: 'Confirm and send to 2' }));
    await user.click(await screen.findByRole('button', { name: 'Reload' }));
    await waitFor(() =>
      expect(
        app.fake.requests.filter((r) => r.route === '/notifications/{id}/recipients'),
      ).toHaveLength(2),
    );
  });

  it('shows an audience outside the composer’s authority as not available', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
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
        'POST /notifications': {
          status: 403,
          body: apiErrorBody('ACCESS_DENIED', {
            message: 'You may not address staff outside your facility.',
            nextAction: 'contact_support_or_request_access',
          }),
        },
      }),
    });
    render(app.at('/communications/compose'));
    const form = await screen.findByRole('form', { name: 'Compose a message' });
    await user.click(within(form).getByRole('radio', { name: 'Promotional message' }));
    await user.click(within(form).getByRole('radio', { name: 'A named recipient' }));
    const search = within(form).getByRole('search', { name: 'Find a person to add' });
    await user.type(within(search).getByLabelText('Find a person to add'), 'Sam');
    await user.click(within(search).getByRole('button', { name: 'Search' }));
    await user.click(await within(form).findByRole('button', { name: 'Add Sam Rivera' }));
    expect(
      await within(within(form).getByRole('list', { name: 'Named people chosen' })).findByText(
        'Sam Rivera',
      ),
    ).toBeInTheDocument();
    await user.type(within(form).getByLabelText('Title'), 'Autumn camp');
    await user.type(within(form).getByLabelText('Message'), 'Places are open.');
    await user.click(within(form).getByRole('button', { name: 'Preview recipients' }));
    expect(await screen.findByTestId('command-unavailable')).toHaveTextContent(
      'outside your facility',
    );
  });

  it('keeps the draft offline and disables composing', async () => {
    const user = userEvent.setup();
    const app = createTestApp({ routes: routes() });
    render(app.at('/communications/compose'));
    const form = await screen.findByRole('form', { name: 'Compose a message' });
    await user.type(within(form).getByLabelText('Title'), 'Draft title');
    act(() => app.connectivity.set(false));
    expect(within(form).getByRole('button', { name: 'Preview recipients' })).toBeDisabled();
    expect(
      within(form).getByText('Needs a connection. Your draft is kept on this screen.'),
    ).toBeInTheDocument();
    expect(within(form).getByLabelText('Title')).toHaveValue('Draft title');
  });

  it('SPK-SCHED-008: refuses a "deliver no earlier than" time that happens twice at the facility, instead of guessing one', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({ 'POST /notifications': { status: 201, body: notification() } }),
    });
    render(app.at('/communications/compose'));
    const form = await screen.findByRole('form', { name: 'Compose a message' });
    const when = within(form).getByLabelText('Deliver no earlier than (optional)');
    await waitFor(() =>
      expect(when).toHaveAccessibleDescription(
        'Facility time (America/Los_Angeles). A reminder that becomes obsolete before it is sent is suppressed.',
      ),
    );
    await user.click(within(form).getByRole('radio', { name: 'Essential operational notice' }));
    await user.click(within(form).getByRole('checkbox', { name: 'Front desk' }));
    await user.type(within(form).getByLabelText('Title'), 'Car park closed');
    await user.type(within(form).getByLabelText('Message'), 'Use the north entrance today.');
    // 01:30 on 1 November 2026 happens twice in Los Angeles (PDT, then PST).
    await user.type(when, '2026-11-01T01:30');
    await user.click(within(form).getByRole('button', { name: 'Preview recipients' }));
    expect(
      within(form).getByText(
        '01:30 happens twice on this date in America/Los_Angeles (clocks go back). Choose a time outside the repeated hour.',
      ),
    ).toBeInTheDocument();
    expect(app.fake.requests.some((r) => r.route === '/notifications' && r.method === 'POST')).toBe(
      false,
    );
    await user.clear(when);
    await user.type(when, '2026-11-01T02:00');
    await user.click(within(form).getByRole('button', { name: 'Preview recipients' }));
    await waitFor(() =>
      expect(
        app.fake.requests.find((r) => r.route === '/notifications' && r.method === 'POST')?.body,
      ).toMatchObject({ scheduledFor: '2026-11-01T10:00:00.000Z' }),
    );
  });
});

describe('SCR-S-40 Delivery status', () => {
  beforeEach(() => window.localStorage.clear());

  it('SPK-COMMS-004: shows exact states per recipient and channel, counts, and recheck exclusions by count', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /notifications/{id}': { status: 200, body: notification('dispatched') },
        'GET /notifications/{id}/deliveries': DELIVERIES,
      }),
    });
    render(app.at(`/communications/notifications/${NOTICE}`));
    const counts = await screen.findByRole('list', { name: 'Deliveries by state' });
    expect(within(counts).getByText('Delivered (confirmed): 1')).toBeInTheDocument();
    expect(within(counts).getByText('Unknown: 1')).toBeInTheDocument();
    expect(within(counts).getByText('Failed: 1')).toBeInTheDocument();
    expect(screen.getByTestId('recheck-excluded')).toHaveTextContent(
      '1 recipient was excluded at the recheck',
    );
    // R4-COMMS-AUTOMATION-07: an unknown outcome is explained; without the reconcile action it is
    // not offered for recording.
    expect(screen.getByTestId('unknown-deliveries')).toHaveTextContent(
      /1 delivery has an unknown outcome.*Recording it is not available to you/,
    );
    expect(screen.queryByRole('button', { name: /Record the outcome/ })).toBeNull();
    // Without the retry action the failed delivery is not offered for retry.
    expect(
      screen.getByText('Retrying a failed delivery is not available to you'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Retry the failed delivery/ })).toBeNull();
    // SPK-UX-006: recipients by the name the API gives, never a contact detail.
    const first = 'Sam Rivera (staff role: Front desk)';
    const sam = await screen.findByRole('listitem', { name: first });
    const deliveries = within(sam).getByRole('list', { name: `Deliveries to ${first}` });
    // SPK-COMMS-006: recipients are not read one by one (the person read carries contacts).
    expect(app.fake.requests.some((r) => r.route === '/people/{id}')).toBe(false);
    expect(
      screen.getByRole('listitem', { name: 'Robin Park (staff role: Front desk)' }),
    ).toBeInTheDocument();
    expect(within(deliveries).getByText(/Push/)).toBeInTheDocument();
    expect(within(deliveries).getByText(/Provider rejected/)).toBeInTheDocument();
    expect(
      screen.getByText(
        'A push notification is not proof of delivery: only confirmed deliveries say so.',
      ),
    ).toBeInTheDocument();
  });

  it('SPK-UX-006: names the people who have not seen the notice, why, and the number to call where the reader may see it', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /notifications/{id}': { status: 200, body: notification('dispatched') },
        'GET /notifications/{id}/deliveries': {
          status: 200,
          body: {
            ...DELIVERIES.body,
            attempts: [
              attempt('0192f1a0-0000-7000-8000-0000000003c1', RECIPIENT_A, 'in_app', 'queued'),
            ],
          },
        },
        'GET /notifications/{id}/not-seen': {
          status: 200,
          body: {
            notificationId: NOTICE,
            worthACall: true,
            total: 3,
            people: [
              notSeen(RECIPIENT_A, ADULT, 'Sam Rivera', 'no_account', ['+17025550103']),
              notSeen(RECIPIENT_B, CHILD_1, 'Robin Park', 'not_opened', []),
              notSeen(NOTICE, CHILD_2, 'Alex Rivera', 'on_its_way', null),
            ],
          },
        },
      }),
    });
    render(app.at(`/communications/notifications/${NOTICE}`));
    const section = await screen.findByTestId('not-seen');
    expect(
      within(section).getByRole('heading', { name: 'Not seen yet: call these people (3)' }),
    ).toBeInTheDocument();
    const [sam, robin, alex] = within(section).getAllByRole('listitem');
    expect(sam).toHaveTextContent('No account, so they cannot see it');
    expect(within(sam!).getByRole('link', { name: '+17025550103' })).toHaveAttribute(
      'href',
      'tel:+17025550103',
    );
    expect(within(sam!).getByRole('link', { name: 'Sam Rivera' })).toHaveAttribute(
      'href',
      `/people/${ADULT}`,
    );
    expect(robin).toHaveTextContent('Has not opened it');
    expect(robin).toHaveTextContent('No phone number on record');
    expect(alex).toHaveTextContent('Ask the front desk for their phone number');
    // SPK-COMMS-004: the copy of somebody who cannot sign in is waiting, not delivered.
    const deliveries = await screen.findByRole('list', { name: 'Recipients and deliveries' });
    expect(within(deliveries).getByText('Waiting: no account yet')).toBeInTheDocument();
  });

  it('SPK-UX-006: a notice that can wait has no list of people to call', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /notifications/{id}': { status: 200, body: notification('dispatched') },
        'GET /notifications/{id}/deliveries': DELIVERIES,
        'GET /notifications/{id}/not-seen': {
          status: 200,
          body: { notificationId: NOTICE, worthACall: false, total: 0, people: [] },
        },
      }),
    });
    render(app.at(`/communications/notifications/${NOTICE}`));
    await screen.findByRole('list', { name: 'Deliveries by state' });
    await waitFor(() =>
      expect(app.fake.requests.some((x) => x.route === '/notifications/{id}/not-seen')).toBe(true),
    );
    expect(screen.queryByTestId('not-seen')).toBeNull();
    expect(screen.queryByTestId('not-seen-unavailable')).toBeNull();
  });

  it('lists messages for the selected facility with their status', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /notifications': {
          status: 200,
          body: {
            items: [
              notification('queued'),
              {
                ...notification('suppressed'),
                id: '0192f1a0-0000-7000-8000-0000000003a2',
                title: 'Old reminder',
                suppressionReason: 'obsolete',
              },
            ],
            nextCursor: null,
          },
        },
      }),
    });
    render(app.at('/communications'));
    const list = await screen.findByRole('list', { name: 'Messages' });
    expect(within(list).getByRole('link', { name: 'Car park closed' })).toHaveAttribute(
      'href',
      `/communications/notifications/${NOTICE}`,
    );
    expect(within(list).getByText('Suppressed')).toBeInTheDocument();
    expect(app.fake.requests.find((r) => r.route === '/notifications')?.query.facilityId).toBe(
      FACILITY_A,
    );
  });

  it('SPK-SCHED-008: shows "delivered no earlier than" in the notice’s facility zone it was entered in', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /notifications/{id}': {
          status: 200,
          body: { ...notification(), scheduledFor: '2026-10-25T16:30:00.000Z' },
        },
      }),
    });
    render(app.at(`/communications/notifications/${NOTICE}`));
    // FACILITY_A is America/Los_Angeles in the Today feed: 16:30Z is 09:30 PDT on any device.
    expect(
      await screen.findByText(/Delivered no earlier than .*9:30 AM (PDT|GMT-7)/),
    ).toBeInTheDocument();
  });

  it('shows a notice the viewer may not read as not available', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /notifications/{id}': { status: 404, body: apiErrorBody('NOT_FOUND') },
      }),
    });
    render(app.at(`/communications/notifications/${NOTICE}`));
    expect(await screen.findByTestId('state-unavailable')).toBeInTheDocument();
  });

  describe('COM-02 retrying one failed delivery', () => {
    const FAILED = '0192f1a0-0000-7000-8000-0000000003c3';
    const retryRoutes = (extra: Record<string, FakeHandler> = {}) =>
      routes({
        'GET /me/permissions': mePermissions({
          actions: [{ id: 'communications.retry_delivery', facilityIds: [FACILITY_A] }],
        }),
        'GET /notifications/{id}': { status: 200, body: notification('dispatched') },
        'GET /notifications/{id}/deliveries': DELIVERIES,
        ...extra,
      });

    it('SPK-COMMS-004: retries a failed email with a reason, the expected revision and one key', async () => {
      const user = userEvent.setup();
      const app = createTestApp({
        routes: retryRoutes({
          'POST /delivery-attempts/{id}/retry': {
            status: 201,
            body: attempt('0192f1a0-0000-7000-8000-0000000003c9', RECIPIENT_A, 'email', 'queued', {
              retryOfAttemptId: FAILED,
            }),
          },
        }),
      });
      render(app.at(`/communications/notifications/${NOTICE}`));
      const label = 'Email to Sam Rivera (staff role: Front desk)';
      await user.click(
        await screen.findByRole('button', { name: `Retry the failed delivery: ${label}` }),
      );
      // Unknown and in-app outcomes are never offered for retry.
      expect(screen.queryByRole('button', { name: /Retry the failed delivery: Push/ })).toBeNull();
      expect(
        screen.queryByRole('button', { name: /Retry the failed delivery: In-app/ }),
      ).toBeNull();
      const form = screen.getByRole('form', { name: `Retry the failed delivery: ${label}` });
      await user.click(within(form).getByRole('button', { name: 'Confirm retry' }));
      expect(within(form).getByText('A reason is required.')).toBeInTheDocument();
      expect(app.fake.requests.some((r) => r.route === '/delivery-attempts/{id}/retry')).toBe(
        false,
      );
      await user.type(within(form).getByLabelText('Reason for retrying'), 'Address corrected');
      await user.click(within(form).getByRole('button', { name: 'Confirm retry' }));
      expect(await screen.findByText('Retry queued')).toBeInTheDocument();
      const retry = app.fake.requests.find((r) => r.route === '/delivery-attempts/{id}/retry');
      expect(retry?.params.id).toBe(FAILED);
      expect(retry?.body).toEqual({ reason: 'Address corrected', expectedRevision: 1 });
      expect(retry?.headers['idempotency-key']).toBeTruthy();
      await waitFor(() =>
        expect(
          app.fake.requests.filter((r) => r.route === '/notifications/{id}/deliveries'),
        ).toHaveLength(2),
      );
    });

    it('shows the API’s refusal of a superseded notice with its code', async () => {
      const user = userEvent.setup();
      const app = createTestApp({
        routes: retryRoutes({
          'POST /delivery-attempts/{id}/retry': {
            status: 409,
            body: apiErrorBody('RESOURCE_CONFLICT', {
              message: 'A newer notice replaced this one; it is not resent.',
              details: { code: 'NOTICE_SUPERSEDED' },
              nextAction: 'reload_and_retry',
            }),
          },
        }),
      });
      render(app.at(`/communications/notifications/${NOTICE}`));
      await user.click(
        await screen.findByRole('button', { name: /Retry the failed delivery: Email/ }),
      );
      await user.type(screen.getByLabelText('Reason for retrying'), 'Address corrected');
      await user.click(screen.getByRole('button', { name: 'Confirm retry' }));
      expect(await screen.findByText(/A newer notice replaced this one/)).toBeInTheDocument();
      expect(
        getErrorCode(screen.getByTestId('state-error'), 'RESOURCE_CONFLICT'),
      ).toBeInTheDocument();
      expect(screen.queryByText('Retry queued')).toBeNull();
    });

    it('does not offer a retry of an attempt already retried', async () => {
      const app = createTestApp({
        routes: retryRoutes({
          'GET /notifications/{id}/deliveries': {
            status: 200,
            body: {
              ...DELIVERIES.body,
              attempts: [
                ...DELIVERIES.body.attempts,
                attempt('0192f1a0-0000-7000-8000-0000000003c9', RECIPIENT_A, 'email', 'queued', {
                  retryOfAttemptId: FAILED,
                }),
              ],
            },
          },
        }),
      });
      render(app.at(`/communications/notifications/${NOTICE}`));
      expect(await screen.findByText(/Retry, Email/)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Retry the failed delivery/ })).toBeNull();
    });
  });
});

describe('R4-COMMS-AUTOMATION-07 / §4.11 recording an unknown delivery outcome', () => {
  beforeEach(() => window.localStorage.clear());
  const UNKNOWN = '0192f1a0-0000-7000-8000-0000000003c2';

  it('records what the provider or family confirmed with evidence and the expected revision; only on an unknown external attempt', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'GET /me/permissions': mePermissions({
          actions: [{ id: 'communications.reconcile_delivery', facilityIds: [FACILITY_A] }],
        }),
        'GET /notifications/{id}': { status: 200, body: notification('dispatched') },
        'GET /notifications/{id}/deliveries': {
          status: 200,
          body: {
            ...DELIVERIES.body,
            recipients: [
              {
                ...recipient(RECIPIENT_A, ADULT, 'authorized'),
                supersededByNotificationId: '0192f1a0-0000-7000-8000-0000000004d1',
              },
              recipient(RECIPIENT_B, CHILD_1, 'revoked'),
            ],
          },
        },
        'POST /delivery-attempts/{id}/reconcile': {
          status: 200,
          body: attempt(UNKNOWN, RECIPIENT_A, 'push', 'failed', {
            failureCode: 'PROVIDER_ERROR',
            revision: 2,
          }),
        },
      }),
    });
    render(app.at(`/communications/notifications/${NOTICE}`));
    const label = 'Push to Sam Rivera (staff role: Front desk)';
    await user.click(await screen.findByRole('button', { name: `Record the outcome: ${label}` }));
    // Only the unknown push is offered: not the failed email nor the in-app copy.
    expect(screen.getAllByRole('button', { name: /^Record the outcome:/ })).toHaveLength(1);
    expect(screen.getByTestId('recipient-superseded')).toHaveTextContent(
      'Replaced for this person by a newer notice',
    );
    const form = screen.getByRole('form', { name: `Record the outcome: ${label}` });
    await user.click(within(form).getByRole('button', { name: 'Record the outcome' }));
    expect(within(form).getByText('Choose what was confirmed.')).toBeInTheDocument();
    expect(within(form).getByText('Say what was checked.')).toBeInTheDocument();
    expect(app.fake.requests.some((r) => r.route === '/delivery-attempts/{id}/reconcile')).toBe(
      false,
    );
    await user.selectOptions(within(form).getByLabelText(/What was confirmed/), 'failed');
    await user.type(within(form).getByLabelText(/^Evidence/), 'Parent says it never arrived');
    await user.click(within(form).getByRole('button', { name: 'Record the outcome' }));
    expect(await screen.findByText(/Recorded: /)).toBeInTheDocument();
    const sent = app.fake.requests.find((r) => r.route === '/delivery-attempts/{id}/reconcile');
    expect(sent?.params.id).toBe(UNKNOWN);
    expect(sent?.body).toEqual({
      outcome: 'failed',
      evidence: 'Parent says it never arrived',
      expectedRevision: 1,
    });
    expect(sent?.headers['idempotency-key']).toBeTruthy();
  });
});

describe('SCR-S-39 audience by name (ID-02)', () => {
  beforeEach(() => window.localStorage.clear());

  it('adds a participant found by name to the audience and shows the name, never a contact', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'GET /people': {
          status: 200,
          body: {
            items: [
              {
                id: CHILD_2,
                givenName: 'Alex',
                familyName: 'Rivera',
                kind: 'child',
                status: 'active',
                matchedOn: 'name',
              },
            ],
            nextCursor: null,
          },
        },
      }),
    });
    render(app.at('/communications/compose'));
    const form = await screen.findByRole('form', { name: 'Compose a message' });
    const search = within(form).getByRole('search', { name: 'Find a person to add' });
    await user.type(within(search).getByLabelText('Find a person to add'), 'Alex');
    await user.click(within(search).getByRole('button', { name: 'Search' }));
    await user.click(await within(form).findByRole('button', { name: 'Add Alex Rivera' }));
    const participants = within(form).getByRole('list', { name: 'Participants chosen' });
    expect(await within(participants).findByText('Alex Rivera')).toBeInTheDocument();
    expect(within(participants).getByRole('listitem')).toHaveAttribute('data-person-id', CHILD_2);
    // The search did not submit the composer.
    expect(app.fake.requests.some((r) => r.method === 'POST' && r.route === '/notifications')).toBe(
      false,
    );
  });
});
