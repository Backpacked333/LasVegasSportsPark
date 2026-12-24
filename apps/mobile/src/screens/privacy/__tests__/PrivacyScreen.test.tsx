/** §4.13, §4.14: "Privacy and your data": a copy of one's data, and deleting the account. */
import { apiErrorBody, fakeResponse, type FakeHandler } from '@sportspark/api-client/testing';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import { createTestApp, waitForAbsent, type TestAppOptions } from '../../../testing/test-app';
import type { PrivacyRequest } from '../../../features/privacy/queries';
import { listOf, PrivacyScreen } from '../PrivacyScreen';

jest.mock('../../../features/today/device-time-zone', () => ({
  deviceTimeZone: () => 'America/Los_Angeles',
}));
let mockAsk: string | undefined;
const mockPush = jest.fn();
jest.mock('expo-router', () => ({
  ...jest.requireActual('expo-router'),
  useLocalSearchParams: () => ({ ask: mockAsk }),
  useRouter: () => ({ push: mockPush }),
}));

const SELF = '0192f1a0-0000-7000-8000-00000000a001';
const MAYA = '0192f1a0-0000-7000-8000-00000000b001';
const LEO = '0192f1a0-0000-7000-8000-00000000b002';

const OPTIONS = {
  answeredWithinDays: 30,
  paymentsKeptYears: 7,
  formsKeptUntilAge: 21,
  children: [
    { personId: MAYA, name: 'Maya', deletedWithAccount: true },
    { personId: LEO, name: 'Leo', deletedWithAccount: false },
  ],
};

const request = (over: Partial<PrivacyRequest> = {}): PrivacyRequest => ({
  id: '0192f1a0-0000-7000-8000-00000000ac01',
  kind: 'delete',
  scope: 'account',
  status: 'received',
  people: [
    { personId: SELF, name: 'Dana Ortiz' },
    { personId: MAYA, name: 'Maya' },
  ],
  note: null,
  requestedAt: '2026-11-02T18:00:00.000Z',
  dueAt: '2026-12-02T18:00:00.000Z',
  closedAt: null,
  answer: null,
  revision: 1,
  ...over,
});

/** The API: what was asked is in the next answer. */
function start(options: { requests?: PrivacyRequest[]; app?: TestAppOptions } = {}) {
  const state = { requests: options.requests ?? [] };
  const routes: Record<string, FakeHandler> = {
    'GET /me/privacy-requests': () =>
      fakeResponse(200, { requests: state.requests, options: OPTIONS }),
    'POST /me/privacy-requests': (r) => {
      const body = r.body as { kind: 'delete' | 'export'; childPersonId?: string };
      const asked = request({
        kind: body.kind,
        ...(body.childPersonId
          ? { scope: 'child', people: [{ personId: MAYA, name: 'Maya' }] }
          : {}),
      });
      state.requests = [asked, ...state.requests];
      return fakeResponse(201, asked);
    },
    ...options.app?.routes,
  };
  const app = createTestApp({ toasts: true, ...options.app, routes });
  render(<PrivacyScreen />, { wrapper: app.wrapper });
  return { app, state };
}

beforeEach(() => {
  mockAsk = undefined;
  mockPush.mockClear();
});

describe('Privacy and your data (§4.13, §4.14)', () => {
  it('Delete my account says what goes, who stays, what is kept and until when it is answered, then asks once and shows the status', async () => {
    const { app } = start();
    fireEvent.press(await screen.findByRole('button', { name: /^Delete my account/ }));
    const sheet = await screen.findByTestId('privacy-ask');
    expect(within(sheet).getByText(/the records of Maya, with their birth dates/)).toBeTruthy();
    expect(
      within(sheet).getByText('Leo: another parent or guardian also looks after them.'),
    ).toBeTruthy();
    expect(
      within(sheet).getByText(
        'Payment records, for 7 years, without your name. Signed waivers and injury reports, with the names in them, until a child turns 21, and at least 7 years.',
      ),
    ).toBeTruthy();
    expect(within(sheet).getByText(/handles your request within 30 days/)).toBeTruthy();
    expect(within(sheet).getByText(/You can take your request back here until then/)).toBeTruthy();
    // Nothing was asked by opening it.
    expect(app.fake.requests.some((r) => r.method === 'POST')).toBe(false);

    fireEvent.changeText(
      within(sheet).getByLabelText('Anything we should know? (optional)'),
      ' We moved away. ',
    );
    fireEvent.press(within(sheet).getByRole('button', { name: 'Ask to delete my account' }));
    await waitForAbsent(() => screen.queryByTestId('privacy-ask'), 'The question');
    expect(
      await screen.findByText('We received your request. We answer within 30 days.'),
    ).toBeOnTheScreen();
    const card = await screen.findByTestId(`privacy-request-${request().id}`);
    expect(within(card).getByText('Delete your account')).toBeOnTheScreen();
    expect(within(card).getByText('Received')).toBeOnTheScreen();
    expect(within(card).getByText('Asked Mon, Nov 2, also for Maya')).toBeOnTheScreen();
    expect(
      within(card).getByText('We answer by Wed, Dec 2. Until then your account works as before.'),
    ).toBeOnTheScreen();
    const posts = app.fake.requests.filter((r) => r.method === 'POST');
    expect(posts.map((r) => r.body)).toEqual([{ kind: 'delete', note: 'We moved away.' }]);
    expect(
      posts[0]?.headers['idempotency-key'] ?? posts[0]?.headers['Idempotency-Key'],
    ).toBeTruthy();
    // Asked: the row says so and does not ask again.
    expect(screen.queryByRole('button', { name: /^Delete my account/ })).toBeNull();
    expect(screen.getByText('Asked. Answered by Wed, Dec 2')).toBeOnTheScreen();
  });

  it('SPK-IAM-002: only a child nobody else looks after can be deleted on its own', async () => {
    const { app } = start();
    fireEvent.press(await screen.findByRole('button', { name: /^Delete Maya's record/ }));
    expect(screen.queryByText(/^Delete Leo's record/)).toBeNull();
    fireEvent.press(await screen.findByRole('button', { name: "Ask to delete Maya's record" }));
    await waitFor(() =>
      expect(app.fake.requests.find((r) => r.method === 'POST')?.body).toEqual({
        kind: 'delete',
        childPersonId: MAYA,
      }),
    );
  });

  it.each(['delete', 'export'] as const)(
    'the row of You opens the question at once (%s), unless it was asked before',
    async (ask) => {
      mockAsk = ask;
      start();
      expect(await screen.findByTestId('privacy-ask')).toBeOnTheScreen();
      screen.unmount();
      start({ requests: [request({ kind: ask })] });
      expect(await screen.findByText('Your requests')).toBeOnTheScreen();
      expect(screen.queryByTestId('privacy-ask')).toBeNull();
    },
  );

  it('a request can be taken back until it is done; when it changed meanwhile the list is read again', async () => {
    let answers = 0;
    const { app, state } = start({
      requests: [request({ status: 'in_progress', revision: 2 })],
      app: {
        routes: {
          'POST /me/privacy-requests/{id}/withdraw': () => {
            answers += 1;
            if (answers === 1)
              return fakeResponse(
                409,
                apiErrorBody('STALE_REVISION', { nextAction: 'reload_and_retry' }),
              );
            state.requests = [request({ status: 'withdrawn', revision: 4 })];
            return fakeResponse(200, state.requests[0]);
          },
        },
      },
    });
    expect(await screen.findByText('Being handled')).toBeOnTheScreen();
    const back = { name: 'Take back my request, Delete your account' };
    fireEvent.press(screen.getByRole('button', back));
    state.requests = [request({ status: 'in_progress', revision: 3 })];
    fireEvent.press(await screen.findByRole('button', { name: 'Reload' }));
    await waitForAbsent(() => screen.queryByRole('button', { name: 'Reload' }), 'Reload');
    await waitFor(() => expect(screen.getByRole('button', back)).toBeEnabled());
    fireEvent.press(screen.getByRole('button', back));
    expect(await screen.findByText('Taken back')).toBeOnTheScreen();
    expect(screen.queryByRole('button', back)).toBeNull();
    expect(
      app.fake.requests
        .filter((r) => r.method === 'POST')
        .map((r) => (r.body as { expectedRevision: number }).expectedRevision),
    ).toEqual([2, 3]);
  });

  it('shows what staff answered', async () => {
    start({
      requests: [
        request({
          kind: 'export',
          status: 'completed',
          closedAt: '2026-11-05T18:00:00.000Z',
          answer: 'Handed over at the desk on November 5.',
        }),
      ],
    });
    expect(await screen.findByText('Copy of your data')).toBeOnTheScreen();
    expect(screen.getByText('Done')).toBeOnTheScreen();
    expect(screen.getByText('Handed over at the desk on November 5.')).toBeOnTheScreen();
    expect(screen.queryByRole('button', { name: /Take back/ })).toBeNull();
    // It is finished, so another copy can be asked for.
    expect(screen.getByRole('button', { name: /^Get my data/ })).toBeOnTheScreen();
  });

  it("§4.14: a child's record that was deleted is not called by the name the deletion left", async () => {
    start({
      requests: [
        request({
          scope: 'child',
          status: 'completed',
          closedAt: '2026-11-05T18:00:00.000Z',
          people: [{ personId: MAYA, name: 'Removed person' }],
        }),
      ],
    });
    expect(await screen.findByText("Delete a child's record")).toBeOnTheScreen();
    expect(screen.queryByText(/Removed person/)).toBeNull();
  });

  it('§4.15: with no connection nothing can be sent, and it says so', async () => {
    mockAsk = 'delete';
    const { app } = start();
    expect(await screen.findByTestId('privacy-ask')).toBeOnTheScreen();
    app.sources.setReachable(false);
    expect(await screen.findByText('Asking needs a connection.')).toBeOnTheScreen();
    expect(screen.getByRole('button', { name: 'Ask to delete my account' })).toBeDisabled();
  });

  it('links the documents this build names, and shows no empty link', async () => {
    start({
      app: {
        config: { documents: [{ document: 'privacy', url: 'https://www.example.org/privacy' }] },
      },
    });
    expect(await screen.findByRole('button', { name: /^Privacy notice/ })).toBeOnTheScreen();
    expect(screen.queryByText('Terms')).toBeNull();
    screen.unmount();
    start();
    expect(await screen.findByRole('button', { name: /^Get my data/ })).toBeOnTheScreen();
    expect(screen.queryByText('Our documents')).toBeNull();
  });

  it('pure part: a list of names', () => {
    expect([[], ['Maya'], ['Maya', 'Leo'], ['Maya', 'Leo', 'Ana']].map(listOf)).toEqual([
      '',
      'Maya',
      'Maya and Leo',
      'Maya, Leo and Ana',
    ]);
  });
});
