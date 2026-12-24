/**
 * "Team chat" of Game day (handoff M 1i; SPK-COMMS-010 **Proposed**, PA-12): the coach posts to
 * everyone; a family's answer goes to the coach only and says so; an event card on a post answers
 * "Going" in place; turned off, the app's turned-off state shows and nothing can be written.
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import {
  DIRECT,
  fakeThreads,
  POST_ID,
  TEAM_THREAD,
  teamPost,
} from '../../../features/messages/__tests__/fake-threads';
import { CHILD, HOME_ENTRY } from '../../../features/today/__tests__/fixtures';
import { createTestApp, settleQueries } from '../../../testing/test-app';
import { TURNED_OFF_MESSAGE } from '../../../ui/StateView';
import { TeamChatScreen } from '../TeamChatScreen';
import { ThreadRoute } from '../ThreadScreen';

const mockPush = jest.fn();
let mockParams: Record<string, string> = {};
jest.mock('expo-router', () => ({
  ...jest.requireActual('expo-router'),
  useRouter: () => ({ push: mockPush, replace: jest.fn(), back: jest.fn(), canGoBack: () => true }),
  useLocalSearchParams: () => mockParams,
}));

const posts = (app: ReturnType<typeof createTestApp>, route: string) =>
  app.fake.requests.filter((r) => r.method === 'POST' && r.route === route);

describe('Team chat (SPK-COMMS-010, proposed)', () => {
  it("shows the coach's post to everyone with its event card, and answers Going in place", async () => {
    const fake = fakeThreads({ teamThreadId: TEAM_THREAD, team: [teamPost()] });
    const app = createTestApp({ routes: fake.routes, toasts: true });
    render(<TeamChatScreen teamEntryId={HOME_ENTRY} />, { wrapper: app.wrapper });
    expect(await screen.findByText('Extra practice on Sunday. Who is in?')).toBeOnTheScreen();
    expect(screen.getByRole('header', { name: 'Desert Foxes U9' })).toBeOnTheScreen();
    expect(screen.getByText('To everyone on the team')).toBeOnTheScreen();
    fireEvent.press(await screen.findByRole('button', { name: 'Going, Maya' }));
    expect(await screen.findByText('Maya is going')).toBeOnTheScreen();
    await waitFor(() => expect(posts(app, '/fixtures/{id}/availability')).toHaveLength(1));
    await settleQueries(app.queryClient);
  });

  it("a parent's answer goes to the coach only: it is written in the family's own conversation, under the post, and says who sees it", async () => {
    const fake = fakeThreads({ teamThreadId: TEAM_THREAD, team: [teamPost({ about: null })] });
    const app = createTestApp({ routes: fake.routes });
    render(<TeamChatScreen teamEntryId={HOME_ENTRY} />, { wrapper: app.wrapper });
    expect(await screen.findByText('Only the coach sees what you write here.')).toBeOnTheScreen();
    fireEvent.press(screen.getByRole('button', { name: 'Answer Ana Ruiz' }));
    expect(
      screen.getByText('Answering Ana Ruiz. Only the coach sees your answer.'),
    ).toBeOnTheScreen();
    fireEvent.changeText(screen.getByTestId('message-input'), 'Maya is in.');
    fireEvent.press(screen.getByRole('button', { name: 'Send' }));
    expect(screen.getByTestId('message-outgoing-sending')).toBeOnTheScreen();
    await waitFor(() => expect(screen.queryByTestId('message-outgoing-sending')).toBeNull());
    await settleQueries(app.queryClient);
    // Never to the team's thread: the family's conversation is opened and the answer names the post.
    expect(posts(app, '/message-threads')[0]?.body).toMatchObject({
      kind: 'direct',
      subjectPersonId: CHILD,
    });
    const sent = posts(app, '/message-threads/{id}/messages');
    expect(sent).toHaveLength(1);
    expect(sent[0]?.params.id).toBe(DIRECT);
    expect(sent[0]?.body).toEqual({ body: 'Maya is in.', replyToMessageId: POST_ID });
    const reply = await screen.findByTestId('message-reply');
    expect(within(reply).getByText('Maya is in.')).toBeOnTheScreen();
    expect(within(reply).getByText('Only the coach sees this')).toBeOnTheScreen();
  });

  it('turned off: the turned-off state, the posts stay readable and nothing can be written', async () => {
    const fake = fakeThreads({ enabled: false, teamThreadId: TEAM_THREAD, team: [teamPost()] });
    const app = createTestApp({ routes: fake.routes });
    render(<TeamChatScreen teamEntryId={HOME_ENTRY} />, { wrapper: app.wrapper });
    expect(await screen.findByText('Extra practice on Sunday. Who is in?')).toBeOnTheScreen();
    expect(screen.getByText(TURNED_OFF_MESSAGE)).toBeOnTheScreen();
    expect(screen.queryByTestId('message-input')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Answer Ana Ruiz' })).toBeNull();
    expect(screen.queryByText('Proposed')).toBeNull();
    await settleQueries(app.queryClient);
  });

  it('with no post yet the screen says so', async () => {
    const fake = fakeThreads();
    const app = createTestApp({ routes: fake.routes });
    render(<TeamChatScreen teamEntryId={HOME_ENTRY} />, { wrapper: app.wrapper });
    expect(await screen.findByText('The coach has not posted to the team yet.')).toBeOnTheScreen();
  });

  it('a notice about a conversation opens it: the family side of a direct thread is M 4d', async () => {
    const fake = fakeThreads({ directThreadId: DIRECT });
    const app = createTestApp({ routes: fake.routes });
    mockParams = { id: DIRECT };
    render(<ThreadRoute />, { wrapper: app.wrapper });
    expect(await screen.findByRole('header', { name: 'Coach Ana Ruiz' })).toBeOnTheScreen();
    const read = app.fake.requests.find((r) => r.route === '/message-contexts');
    expect(read?.query).toEqual({ teamEntryId: HOME_ENTRY });
    await settleQueries(app.queryClient);
  });
});
