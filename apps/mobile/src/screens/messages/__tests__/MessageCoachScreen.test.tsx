/**
 * Handoff M 4d Message the coach (SPK-COMMS-010 **Proposed**, PA-12): a conversation between a
 * family and the coach through the park. It starts with the event it is about, sends with a
 * "Sending" state and a "Not sent" state with Try again (no Undo: the writer withdraws instead),
 * marks what the coach wrote as read, answers "Going" on an event card, and shows the app's
 * turned-off state, not a mock, while the organization's switch is off.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import {
  COACH,
  coachMessage,
  DIRECT,
  fakeThreads,
  GAME_CARD,
  threadMessage,
} from '../../../features/messages/__tests__/fake-threads';
import { CHILD, FIXTURE, HOME_ENTRY } from '../../../features/today/__tests__/fixtures';
import { createTestApp, dropAnswers, settleQueries } from '../../../testing/test-app';
import { coachTitle, MessageCoachScreen, quickReplies } from '../MessageCoachScreen';

const mockPush = jest.fn();
jest.mock('expo-router', () => ({
  ...jest.requireActual('expo-router'),
  useRouter: () => ({ push: mockPush, replace: jest.fn(), back: jest.fn(), canGoBack: () => true }),
}));

const posts = (app: ReturnType<typeof createTestApp>, route: string) =>
  app.fake.requests.filter((r) => r.method === 'POST' && r.route === route);

describe('handoff M 4d Message the coach (SPK-COMMS-010, proposed)', () => {
  beforeEach(() => mockPush.mockClear());

  it('starts with the game it is about, names the coach and the team, and says both sides stay private', async () => {
    const fake = fakeThreads({ about: { ...GAME_CARD, status: 'canceled' } });
    const app = createTestApp({ routes: fake.routes });
    render(<MessageCoachScreen fixtureId={FIXTURE} />, { wrapper: app.wrapper });
    expect(await screen.findByRole('header', { name: 'Coach Ana Ruiz' })).toBeOnTheScreen();
    // The child's name comes from the family read, which may land after the thread's.
    expect(await screen.findByText('Desert Foxes U9 · about Maya')).toBeOnTheScreen();
    expect(screen.getByTestId('message-event-open')).toHaveProp(
      'accessibilityLabel',
      expect.stringMatching(/^Lions vs Tigers, cancelled, /),
    );
    expect(screen.getByText(/Phone numbers and email addresses stay private/)).toBeOnTheScreen();
    expect(screen.queryByText('Proposed')).toBeNull();
    // The coach comes from the API's read of the team, asked by the game alone.
    const read = app.fake.requests.find((r) => r.route === '/message-contexts');
    expect(read?.query).toEqual({ fixtureId: FIXTURE });
  });

  it('the first message opens the conversation, carries the game, and shows as Sending until delivered', async () => {
    const fake = fakeThreads({ about: GAME_CARD });
    const app = createTestApp({ routes: fake.routes });
    render(<MessageCoachScreen fixtureId={FIXTURE} />, { wrapper: app.wrapper });
    fireEvent.changeText(await screen.findByTestId('message-input'), 'Is the game still on?');
    fireEvent.press(screen.getByRole('button', { name: 'Send' }));
    // At once, before any answer: the message with its sending state.
    expect(screen.getByTestId('message-outgoing-sending')).toBeOnTheScreen();
    expect(screen.getByText('Sending')).toBeOnTheScreen();
    await settleQueries(app.queryClient);
    await waitFor(() => expect(screen.queryByTestId('message-outgoing-sending')).toBeNull());
    expect(screen.getByText('Is the game still on?')).toBeOnTheScreen();
    expect(posts(app, '/message-threads')[0]?.body).toEqual({
      kind: 'direct',
      contextType: 'team_entry',
      contextId: HOME_ENTRY,
      subjectPersonId: CHILD,
    });
    const sent = posts(app, '/message-threads/{id}/messages');
    expect(sent).toHaveLength(1);
    expect(sent[0]?.params.id).toBe(DIRECT);
    expect(sent[0]?.body).toEqual({
      body: 'Is the game still on?',
      about: { type: 'fixture', id: FIXTURE },
    });
    // A sent message is delivered: there is no Undo, only withdrawing.
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Withdraw this message' })).toBeOnTheScreen();
  });

  it('a send whose answer is lost shows Not sent with Try again, which repeats the same key and never sends twice', async () => {
    const fake = fakeThreads({ directThreadId: DIRECT, direct: [coachMessage({ seq: 1 })] });
    const app = createTestApp({ routes: fake.routes });
    dropAnswers(app, 'POST', /\/messages$/);
    render(<MessageCoachScreen fixtureId={FIXTURE} />, { wrapper: app.wrapper });
    fireEvent.press(await screen.findByRole('button', { name: 'Send: Thank you!' }));
    const failed = await screen.findByTestId('message-outgoing-failed');
    expect(within(failed).getByText(/^Not sent\. Check your connection/)).toBeOnTheScreen();
    fireEvent.press(within(failed).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.queryByTestId('message-outgoing-failed')).toBeNull());
    await settleQueries(app.queryClient);
    const sent = posts(app, '/message-threads/{id}/messages');
    expect(sent).toHaveLength(2);
    expect(sent[0]?.headers['idempotency-key']).toBeTruthy();
    expect(sent[1]?.headers['idempotency-key']).toBe(sent[0]?.headers['idempotency-key']);
    expect(fake.state.direct.filter((m) => m.body === 'Thank you!')).toHaveLength(1);
    expect(screen.getAllByText('Thank you!')).toHaveLength(2); // the message and the quick reply
  });

  it('a failed message can be removed instead of sent again', async () => {
    const fake = fakeThreads({ directThreadId: DIRECT });
    fake.routes['POST /message-threads/{id}/messages'] = {
      status: 429,
      body: {
        code: 'RATE_LIMITED',
        message: 'Too many',
        correlationId: 'c',
        nextAction: 'retry_later',
      },
    };
    const app = createTestApp({ routes: fake.routes });
    render(<MessageCoachScreen fixtureId={FIXTURE} />, { wrapper: app.wrapper });
    fireEvent.press(await screen.findByRole('button', { name: 'Send: Maya will be late' }));
    const failed = await screen.findByTestId('message-outgoing-failed');
    expect(within(failed).getByText(/a lot of messages in a short time/)).toBeOnTheScreen();
    fireEvent.press(within(failed).getByRole('button', { name: 'Remove' }));
    expect(screen.queryByTestId('message-outgoing-failed')).toBeNull();
  });

  it("marks the coach's messages read, and shows Read on the family's own once the coach has read them", async () => {
    const fake = fakeThreads({
      directThreadId: DIRECT,
      direct: [threadMessage({ readByOtherSide: true }), coachMessage()],
    });
    const app = createTestApp({ routes: fake.routes });
    render(<MessageCoachScreen fixtureId={FIXTURE} />, { wrapper: app.wrapper });
    expect(await screen.findByText('Yes, 5:30 on Field 1.')).toBeOnTheScreen();
    expect(screen.getByText(/ · Read$/)).toBeOnTheScreen();
    await waitFor(() => expect(posts(app, '/message-threads/{id}/read')).toHaveLength(1));
    expect(posts(app, '/message-threads/{id}/read')[0]?.body).toEqual({ throughSeq: 2 });
    await settleQueries(app.queryClient);
  });

  it('withdrawing asks first, then both sides read "Message withdrawn"', async () => {
    const fake = fakeThreads({ directThreadId: DIRECT, direct: [threadMessage()] });
    const app = createTestApp({ routes: fake.routes });
    render(<MessageCoachScreen fixtureId={FIXTURE} />, { wrapper: app.wrapper });
    fireEvent.press(await screen.findByRole('button', { name: 'Withdraw this message' }));
    expect(posts(app, '/message-threads/{id}/messages/{messageId}/withdraw')).toHaveLength(0);
    fireEvent.press(
      within(screen.getByTestId('message-withdraw-confirm')).getByRole('button', {
        name: 'Withdraw',
      }),
    );
    expect(await screen.findByText('Message withdrawn')).toBeOnTheScreen();
    expect(screen.queryByText('Is practice still on?')).toBeNull();
    await settleQueries(app.queryClient);
  });

  it('an event card answers Going in place with the availability command', async () => {
    const fake = fakeThreads({
      directThreadId: DIRECT,
      direct: [coachMessage({ seq: 1, about: GAME_CARD })],
    });
    const app = createTestApp({ routes: fake.routes, toasts: true });
    render(<MessageCoachScreen fixtureId={null} teamEntryId={HOME_ENTRY} />, {
      wrapper: app.wrapper,
    });
    fireEvent.press(await screen.findByRole('button', { name: 'Going, Maya' }));
    expect(await screen.findByText('Maya is going')).toBeOnTheScreen();
    await waitFor(() => expect(posts(app, '/fixtures/{id}/availability')).toHaveLength(1));
    expect(posts(app, '/fixtures/{id}/availability')[0]?.body).toEqual({
      personId: CHILD,
      state: 'available',
    });
    await settleQueries(app.queryClient);
  });

  it('turned off: the turned-off state, what was written stays readable, no composer, and the desk is offered', async () => {
    const fake = fakeThreads({
      enabled: false,
      directThreadId: DIRECT,
      direct: [threadMessage(), coachMessage()],
    });
    const app = createTestApp({ routes: fake.routes });
    render(<MessageCoachScreen fixtureId={FIXTURE} />, { wrapper: app.wrapper });
    expect(await screen.findByText('Yes, 5:30 on Field 1.')).toBeOnTheScreen();
    expect(screen.getByText(/Messages with the coach/)).toBeOnTheScreen();
    expect(screen.queryByText('Proposed')).toBeNull();
    expect(screen.queryByTestId('message-input')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Send' })).toBeNull();
    fireEvent.press(screen.getByRole('button', { name: 'Write to the desk' }));
    expect(mockPush).toHaveBeenLastCalledWith('/support');
    expect(
      app.fake.requests.some((r) => r.method === 'POST' && r.route?.endsWith('/messages')),
    ).toBe(false);
    await settleQueries(app.queryClient);
  });

  it('offline: sending is disabled with the reason and nothing is queued', async () => {
    const fake = fakeThreads({ directThreadId: DIRECT, direct: [coachMessage({ seq: 1 })] });
    const app = createTestApp({ routes: fake.routes });
    render(<MessageCoachScreen fixtureId={FIXTURE} />, { wrapper: app.wrapper });
    await screen.findByText('Yes, 5:30 on Field 1.');
    await settleQueries(app.queryClient);
    act(() => app.sources.setReachable(false));
    expect(await screen.findByText('Sending needs a connection.')).toBeOnTheScreen();
    expect(screen.getByRole('button', { name: 'Send: Thank you!' })).toBeDisabled();
    fireEvent.press(screen.getByRole('button', { name: 'Send: Thank you!' }));
    expect(posts(app, '/message-threads/{id}/messages')).toHaveLength(0);
  });

  it('a team with no coach yet says so and offers the desk', async () => {
    const fake = fakeThreads({ coaches: [] });
    const app = createTestApp({ routes: fake.routes });
    render(<MessageCoachScreen fixtureId={FIXTURE} />, { wrapper: app.wrapper });
    expect(await screen.findByRole('header', { name: 'The coach' })).toBeOnTheScreen();
    expect(screen.getByText(/no coach to write to yet/)).toBeOnTheScreen();
    expect(screen.queryByTestId('message-input')).toBeNull();
    expect(screen.getByRole('button', { name: 'Write to the desk' })).toBeOnTheScreen();
  });

  it('quick replies name the child when there is one; the title names every coach', () => {
    expect(quickReplies('Maya')[0]).toBe('Maya will be late');
    expect(quickReplies(null)[0]).toBe("We'll be late");
    expect(coachTitle([])).toBe('The coach');
    expect(coachTitle([{ displayName: 'Ana Ruiz' }, { displayName: 'Ben Ortiz' }])).toBe(
      'Coach Ana Ruiz and Coach Ben Ortiz',
    );
    expect(COACH).toBeTruthy();
  });
});
