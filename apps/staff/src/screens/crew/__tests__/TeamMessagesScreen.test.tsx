/**
 * Coach · Messages (staff redesign Phase 8 item 4; SPK-COMMS-010 **Proposed**, PA-12): the coach's
 * end of the family conversations and of the team's thread, with the organization's
 * `coach_messaging` switch on. Off is covered in CrewScreens.test.tsx.
 */
import { fakeResponse, type FakeHandler, type FakeRequest } from '@sportspark/api-client/testing';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { FACILITY_A, createTestApp, mePermissions, staffMe } from '../../../testing/test-app';
import { expectDecisions } from '../../../testing/decisions';
import { findErrorCode } from '../../../testing/error-code';

const ME = '0192f1a0-0000-7000-8000-0000000000dd';
const PARENT = '0192f1a0-0000-7000-8000-0000000000e1';
const CHILD = '0192f1a0-0000-7000-8000-0000000000e2';
const TEAM = '0192f1a0-0000-7000-8000-0000000000f1';
const TEAM_THREAD = '0192f1a0-0000-7000-8000-0000000000a1';
const DIRECT = '0192f1a0-0000-7000-8000-0000000000a2';
const POST = '0192f1a0-0000-7000-8000-0000000000b1';
const GAME = '0192f1a0-0000-7000-8000-0000000000c1';
const T = '2026-10-24T11:00:00.000Z';

function thread(over: Record<string, unknown> = {}) {
  return {
    id: DIRECT,
    kind: 'direct',
    contextType: 'team_entry',
    contextId: TEAM,
    contextName: 'Hawks U10',
    viewerSide: 'coach',
    family: { personId: PARENT, displayName: 'Dana Sample' },
    subject: { personId: CHILD, displayName: 'Maya Sample' },
    coaches: [{ personId: ME, displayName: 'Coach Sample' }],
    messageCount: 1,
    lastMessageAt: T,
    lastMessagePreview: 'Is practice still on?',
    lastMessageSide: 'family',
    unreadCount: 1,
    canPost: true,
    maxBodyLength: 1000,
    revision: 1,
    createdAt: T,
    ...over,
  };
}

function message(over: Record<string, unknown> = {}) {
  return {
    id: '0192f1a0-0000-7000-8000-0000000000b2',
    threadId: DIRECT,
    seq: 1,
    authorSide: 'family',
    author: { personId: PARENT, displayName: 'Dana Sample' },
    mine: false,
    body: 'Is practice still on?',
    withdrawn: false,
    withdrawnAt: null,
    about: null,
    replyTo: null,
    readByOtherSide: null,
    readCount: null,
    audienceCount: null,
    replies: [],
    createdAt: T,
    ...over,
  };
}

const TEAM_POST = message({
  id: POST,
  threadId: TEAM_THREAD,
  authorSide: 'coach',
  author: { personId: ME, displayName: 'Coach Sample' },
  mine: true,
  body: 'Extra practice on Sunday.',
  readCount: 7,
  audienceCount: 9,
  replies: [
    {
      id: '0192f1a0-0000-7000-8000-0000000000b3',
      threadId: DIRECT,
      author: { personId: PARENT, displayName: 'Dana Sample' },
      subject: { personId: CHILD, displayName: 'Maya Sample' },
      authorSide: 'family',
      mine: false,
      body: 'Maya will be late.',
      withdrawn: false,
      createdAt: T,
    },
  ],
});

function game() {
  const zero = { available: 0, unavailable: 0, tentative: 0, noResponse: 0 };
  return {
    id: GAME,
    seasonId: 's-1',
    divisionId: null,
    round: 1,
    homeEntryId: TEAM,
    awayEntryId: 'te-devils',
    schedulingEventId: null,
    scheduledStart: '2026-10-25T17:00:00.000Z',
    scheduledEnd: '2026-10-25T17:50:00.000Z',
    status: 'scheduled',
    notes: null,
    revision: 1,
    createdAt: T,
    updatedAt: T,
    home: { entryId: TEAM, teamId: 't-1', teamName: 'Hawks U10', availability: zero },
    away: { entryId: 'te-devils', teamId: 't-2', teamName: 'Sun Devils U10', availability: zero },
    myResponse: null,
    venue: {
      facilityId: FACILITY_A,
      facilityName: 'North Park 1',
      timezone: 'America/Los_Angeles',
      resources: [],
    },
    rosterStatus: null,
    responses: [],
  };
}

function routes(
  options: { threads?: Record<string, unknown>[]; over?: Record<string, FakeHandler> } = {},
): Record<string, FakeHandler> {
  const me = JSON.parse(JSON.stringify(staffMe([FACILITY_A]))) as {
    status: number;
    body: { principal: { staffRoles: string[]; personId: string } };
  };
  me.body.principal.staffRoles = ['coach'];
  const threads = options.threads ?? [
    thread({
      id: TEAM_THREAD,
      kind: 'team',
      family: null,
      subject: null,
      lastMessagePreview: 'Extra practice on Sunday.',
      lastMessageSide: 'coach',
      unreadCount: 0,
    }),
    thread(),
  ];
  return {
    'GET /me': me,
    'GET /me/permissions': mePermissions({ enabled: ['coach_messaging'] }),
    'GET /me/team-entries': {
      status: 200,
      body: [
        {
          teamEntry: { id: TEAM, teamName: 'Hawks U10' },
          teamName: 'Hawks U10',
          seasonId: 's-1',
          seasonName: 'Fall season',
          divisionName: 'U10',
          members: [{ personId: ME, roles: ['captain'], rosterStatus: null }],
          nextFixture: null,
        },
      ],
    },
    'GET /me/fixtures': { status: 200, body: [game()] },
    'GET /me/message-threads': {
      status: 200,
      body: { items: threads, unreadTotal: threads.reduce((n, t) => n + Number(t.unreadCount), 0) },
    },
    'GET /message-threads/{id}/messages': (request: FakeRequest) =>
      fakeResponse(200, {
        items: request.params['id'] === TEAM_THREAD ? [TEAM_POST] : [message()],
        lastSeq: 1,
      }),
    'POST /message-threads': { status: 200, body: thread({ id: TEAM_THREAD, kind: 'team' }) },
    'POST /message-threads/{id}/messages': { status: 201, body: message({ mine: true }) },
    'POST /message-threads/{id}/read': { status: 200, body: thread({ unreadCount: 0 }) },
    'POST /message-threads/{id}/messages/{messageId}/withdraw': {
      status: 200,
      body: message({ withdrawn: true, body: null }),
    },
    ...options.over,
  };
}

const posted = (app: ReturnType<typeof createTestApp>, route: string) =>
  app.fake.requests.filter((r) => r.method === 'POST' && r.route === route);

describe('Coach · Messages (SPK-COMMS-010, proposed)', () => {
  it('lists the team thread and each family conversation with what is unread', async () => {
    const app = createTestApp({ routes: routes() });
    render(app.at('/workspace/messages'));
    const card = await screen.findByRole('region', { name: 'Hawks U10 messages' });
    expect(
      await within(card).findByRole('button', { name: /Hawks U10 · everyone/ }),
    ).toBeInTheDocument();
    const family = within(card).getByRole('button', { name: /Dana Sample · about Maya Sample/ });
    expect(within(family).getByText('Is practice still on?')).toBeInTheDocument();
    expect(within(family).getByText('1 unread')).toBeInTheDocument();
    // The side is asked for by name: a coach who is also a parent sees the coach's threads here.
    const read = app.fake.requests.find((r) => r.route === '/me/message-threads');
    expect(read?.query).toEqual({ side: 'coach' });
  });

  it("a family's conversation: reads it, marks it read and answers in the same conversation", async () => {
    const app = createTestApp({ routes: routes() });
    render(app.at('/workspace/messages'));
    await userEvent.click(await screen.findByRole('button', { name: /Dana Sample · about/ }));
    expect(await screen.findByText('Is practice still on?')).toBeInTheDocument();
    expect(screen.getByText(/Phone numbers and email addresses stay hidden/)).toBeInTheDocument();
    await waitFor(() => expect(posted(app, '/message-threads/{id}/read')).toHaveLength(1));
    expect(posted(app, '/message-threads/{id}/read')[0]?.body).toEqual({ throughSeq: 1 });
    await userEvent.type(
      screen.getByLabelText('Message to Dana Sample · about Maya Sample'),
      'Yes, 5:30 on Field 1.',
    );
    await userEvent.click(screen.getByRole('button', { name: /Send/ }));
    await waitFor(() => expect(posted(app, '/message-threads/{id}/messages')).toHaveLength(1));
    const sent = posted(app, '/message-threads/{id}/messages')[0];
    expect(sent?.params['id']).toBe(DIRECT);
    expect(sent?.body).toEqual({ body: 'Yes, 5:30 on Field 1.' });
    expect(sent?.headers['idempotency-key']).toBeTruthy();
  });

  it('"Text them" stays a pending decision (DEC-020, DEC-062): disabled, and it says so', async () => {
    const app = createTestApp({ routes: routes() });
    render(app.at('/workspace/messages'));
    await userEvent.click(await screen.findByRole('button', { name: /Dana Sample · about/ }));
    const text = await screen.findByRole('button', { name: /Text them/ });
    expect(text).toBeDisabled();
    expect(text).toHaveAccessibleDescription(/Pending decision/);
    expectDecisions(document.body, 'DEC-020', 'DEC-062');
    expect(screen.queryByRole('button', { name: /Poll/ })).toBeNull();
  });

  it('the team thread shows read counts; a parent’s answer is "to you only" and is answered in that family’s conversation', async () => {
    const app = createTestApp({ routes: routes() });
    render(app.at('/workspace/messages'));
    await userEvent.click(await screen.findByRole('button', { name: /Hawks U10 · everyone/ }));
    expect(await screen.findByText('Extra practice on Sunday.')).toBeInTheDocument();
    expect(screen.getByText(/Read by 7 of 9/)).toBeInTheDocument();
    const answers = screen.getByRole('list', { name: 'Private answers' });
    expect(within(answers).getByText('Maya will be late.')).toBeInTheDocument();
    expect(within(answers).getByText(/To you only/)).toBeInTheDocument();
    await userEvent.click(within(answers).getByRole('button', { name: 'Answer Dana Sample' }));
    await userEvent.type(screen.getByLabelText('Private answer to Dana Sample'), 'No problem.');
    await userEvent.click(screen.getByRole('button', { name: /Send/ }));
    await waitFor(() => expect(posted(app, '/message-threads/{id}/messages')).toHaveLength(1));
    const sent = posted(app, '/message-threads/{id}/messages')[0];
    // To the family's own conversation, never to the team's thread.
    expect(sent?.params['id']).toBe(DIRECT);
    expect(sent?.body).toEqual({ body: 'No problem.', replyToMessageId: POST });
  });

  it('a post to the team can carry a game as its event card', async () => {
    const app = createTestApp({ routes: routes() });
    render(app.at('/workspace/messages'));
    await userEvent.click(await screen.findByRole('button', { name: /Hawks U10 · everyone/ }));
    await userEvent.type(await screen.findByLabelText('Message to Hawks U10'), 'See you there.');
    await userEvent.selectOptions(screen.getByLabelText('Attach a game'), GAME);
    await userEvent.click(screen.getByRole('button', { name: /Send/ }));
    await waitFor(() => expect(posted(app, '/message-threads/{id}/messages')).toHaveLength(1));
    const sent = posted(app, '/message-threads/{id}/messages')[0];
    expect(sent?.params['id']).toBe(TEAM_THREAD);
    expect(sent?.body).toEqual({ body: 'See you there.', about: { type: 'fixture', id: GAME } });
  });

  it('the first post of a team opens its thread, then posts', async () => {
    const app = createTestApp({ routes: routes({ threads: [] }) });
    render(app.at('/workspace/messages'));
    await userEvent.click(await screen.findByRole('button', { name: /Hawks U10 · everyone/ }));
    await userEvent.type(await screen.findByLabelText('Message to Hawks U10'), 'Welcome, all.');
    await userEvent.click(screen.getByRole('button', { name: /Send/ }));
    await waitFor(() => expect(posted(app, '/message-threads/{id}/messages')).toHaveLength(1));
    expect(posted(app, '/message-threads')[0]?.body).toEqual({
      kind: 'team',
      contextType: 'team_entry',
      contextId: TEAM,
    });
    expect(posted(app, '/message-threads/{id}/messages')[0]?.params['id']).toBe(TEAM_THREAD);
  });

  it('a send the API refuses keeps what was typed and shows the error', async () => {
    const app = createTestApp({
      routes: routes({
        over: {
          'POST /message-threads/{id}/messages': {
            status: 429,
            body: {
              code: 'RATE_LIMITED',
              message: 'Too many messages.',
              nextAction: 'retry_later',
              correlationId: 'c-1',
            },
          },
        },
      }),
    });
    render(app.at('/workspace/messages'));
    await userEvent.click(await screen.findByRole('button', { name: /Dana Sample · about/ }));
    const input = await screen.findByLabelText('Message to Dana Sample · about Maya Sample');
    await userEvent.type(input, 'On my way.');
    await userEvent.click(screen.getByRole('button', { name: /Send/ }));
    expect(await findErrorCode(document.body, 'RATE_LIMITED')).toBeInTheDocument();
    expect(input).toHaveValue('On my way.');
  });

  it('the writer can withdraw a message after confirming', async () => {
    const app = createTestApp({ routes: routes() });
    render(app.at('/workspace/messages'));
    await userEvent.click(await screen.findByRole('button', { name: /Hawks U10 · everyone/ }));
    await userEvent.click(await screen.findByRole('button', { name: 'Withdraw' }));
    expect(posted(app, '/message-threads/{id}/messages/{messageId}/withdraw')).toHaveLength(0);
    await userEvent.click(screen.getByRole('button', { name: 'Withdraw it' }));
    await waitFor(() =>
      expect(posted(app, '/message-threads/{id}/messages/{messageId}/withdraw')).toHaveLength(1),
    );
    expect(posted(app, '/message-threads/{id}/messages/{messageId}/withdraw')[0]?.params).toEqual({
      id: TEAM_THREAD,
      messageId: POST,
    });
  });
});
