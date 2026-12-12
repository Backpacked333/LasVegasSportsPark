/**
 * A small fake of the conversation routes for screen tests (SPK-COMMS-010): one team, one coach,
 * one family conversation, kept in memory and idempotent by key as the API is.
 */
import { fakeResponse, type FakeHandler } from '@sportspark/api-client/testing';
import {
  CHILD,
  FIXTURE,
  fixtureDetail,
  GUARDIAN_OF_CHILD,
  HOME_ENTRY,
  me,
  names,
  ok,
  SELF,
} from '../../today/__tests__/fixtures';
import { mePermissions } from '../../../testing/test-app';

export const COACH = '0192f1a0-0000-7000-8000-00000000a101';
export const DIRECT = '0192f1a0-0000-7000-8000-00000000a201';
export const TEAM_THREAD = '0192f1a0-0000-7000-8000-00000000a202';
export const POST_ID = '0192f1a0-0000-7000-8000-00000000a301';
const AT = '2026-10-24T11:41:00.000Z';

export const GAME_CARD = {
  type: 'fixture',
  id: FIXTURE,
  title: 'Lions vs Tigers',
  status: 'scheduled',
  scheduledStart: '2026-10-25T17:00:00.000Z',
  scheduledEnd: '2026-10-25T18:30:00.000Z',
  timezone: 'America/Los_Angeles',
};

export function threadMessage(overrides: Record<string, unknown> = {}) {
  return {
    id: '0192f1a0-0000-7000-8000-00000000a401',
    threadId: DIRECT,
    seq: 1,
    authorSide: 'family',
    author: { personId: SELF, displayName: 'Dana Sample' },
    mine: true,
    body: 'Is practice still on?',
    withdrawn: false,
    withdrawnAt: null,
    about: null,
    replyTo: null,
    readByOtherSide: false,
    readCount: null,
    audienceCount: null,
    replies: [],
    createdAt: AT,
    ...overrides,
  };
}

export function coachMessage(overrides: Record<string, unknown> = {}) {
  return threadMessage({
    id: '0192f1a0-0000-7000-8000-00000000a402',
    seq: 2,
    authorSide: 'coach',
    author: { personId: COACH, displayName: 'Ana Ruiz' },
    mine: false,
    body: 'Yes, 5:30 on Field 1.',
    readByOtherSide: null,
    ...overrides,
  });
}

export function teamPost(overrides: Record<string, unknown> = {}) {
  return coachMessage({
    id: POST_ID,
    threadId: TEAM_THREAD,
    seq: 1,
    body: 'Extra practice on Sunday. Who is in?',
    about: GAME_CARD,
    ...overrides,
  });
}

export interface FakeThreads {
  routes: Record<string, FakeHandler>;
  state: {
    directThreadId: string | null;
    direct: Record<string, unknown>[];
    team: Record<string, unknown>[];
    posts: { key: string; threadId: string; body: Record<string, unknown> }[];
  };
}

export function fakeThreads(
  options: {
    enabled?: boolean;
    directThreadId?: string | null;
    teamThreadId?: string | null;
    direct?: Record<string, unknown>[];
    team?: Record<string, unknown>[];
    about?: Record<string, unknown> | null;
    coaches?: { personId: string; displayName: string }[];
    fixture?: Record<string, unknown>;
  } = {},
): FakeThreads {
  const enabled = options.enabled ?? true;
  const coaches = options.coaches ?? [{ personId: COACH, displayName: 'Ana Ruiz' }];
  const state: FakeThreads['state'] = {
    directThreadId: options.directThreadId ?? null,
    direct: [...(options.direct ?? [])],
    team: [...(options.team ?? [])],
    posts: [],
  };
  const context = () => ({
    contextType: 'team_entry',
    contextId: HOME_ENTRY,
    contextName: 'Desert Foxes U9',
    subject: { personId: CHILD, displayName: 'Maya Sample' },
    coaches,
    directThreadId: state.directThreadId,
    teamThreadId: options.teamThreadId ?? null,
    about: options.about === undefined ? null : options.about,
    canMessageCoach: enabled && coaches.length > 0,
    maxBodyLength: 1000,
  });
  const thread = {
    id: DIRECT,
    kind: 'direct',
    contextType: 'team_entry',
    contextId: HOME_ENTRY,
    contextName: 'Desert Foxes U9',
    viewerSide: 'family',
    family: { personId: SELF, displayName: 'Dana Sample' },
    subject: { personId: CHILD, displayName: 'Maya Sample' },
    coaches,
    messageCount: 0,
    lastMessageAt: null,
    lastMessagePreview: null,
    lastMessageSide: null,
    unreadCount: 0,
    canPost: true,
    maxBodyLength: 1000,
    revision: 1,
    createdAt: AT,
  };
  const list = (items: Record<string, unknown>[]) =>
    fakeResponse(200, { items, lastSeq: items.length });
  const routes: Record<string, FakeHandler> = {
    'GET /me': ok(me(GUARDIAN_OF_CHILD)),
    'GET /person-names': names({ [CHILD]: 'Maya' }),
    'GET /me/permissions': mePermissions(enabled ? { enabled: ['coach_messaging'] } : {}),
    'GET /message-contexts': () => fakeResponse(200, { items: [context()] }),
    'GET /message-threads/{id}': ok(thread),
    'POST /message-threads': () => {
      state.directThreadId = DIRECT;
      return fakeResponse(200, thread);
    },
    'GET /message-threads/{id}/messages': (req) =>
      list(req.params.id === TEAM_THREAD ? state.team : state.direct),
    'POST /message-threads/{id}/messages': (req) => {
      const key = req.headers['idempotency-key'] ?? '';
      const body = req.body as Record<string, unknown>;
      const before = state.posts.find((p) => p.key === key);
      state.posts.push({ key, threadId: req.params.id ?? '', body });
      if (!before) {
        const replyTo = body.replyToMessageId as string | undefined;
        const message = threadMessage({
          id: `0192f1a0-0000-7000-8000-0000000b0${String(state.posts.length).padStart(3, '0')}`,
          seq: state.direct.length + 1,
          body: body.body,
          about: body.about ? GAME_CARD : null,
          replyTo: replyTo ? { messageId: replyTo, threadId: TEAM_THREAD, preview: null } : null,
        });
        state.direct.push(message);
        if (replyTo) {
          state.team = state.team.map((post) =>
            post.id === replyTo
              ? {
                  ...post,
                  replies: [
                    ...(post.replies as unknown[]),
                    {
                      id: message.id,
                      threadId: DIRECT,
                      author: message.author,
                      subject: { personId: CHILD, displayName: 'Maya Sample' },
                      authorSide: 'family',
                      mine: true,
                      body: message.body,
                      withdrawn: false,
                      createdAt: AT,
                    },
                  ],
                }
              : post,
          );
        }
      }
      return fakeResponse(201, state.direct[state.direct.length - 1]);
    },
    'POST /message-threads/{id}/read': ok(thread),
    'POST /message-threads/{id}/messages/{messageId}/withdraw': (req) => {
      state.direct = state.direct.map((m) =>
        m.id === req.params.messageId ? { ...m, body: null, withdrawn: true, withdrawnAt: AT } : m,
      );
      return fakeResponse(
        200,
        state.direct.find((m) => m.id === req.params.messageId),
      );
    },
    'GET /fixtures/{id}': ok(fixtureDetail(options.fixture ?? {})),
    'POST /fixtures/{id}/availability': ok({
      id: '0192f1a0-0000-7000-8000-00000000a501',
      fixtureId: FIXTURE,
      personId: CHILD,
      state: 'available',
      revision: 1,
    }),
  };
  return { routes, state };
}
