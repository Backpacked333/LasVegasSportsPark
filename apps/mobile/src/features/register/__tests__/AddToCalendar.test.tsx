/**
 * "Add to calendar" on Register · Done (handoff M 1g; INTERACTIONS "1e–1g" row 8; SPK-COMMS-008,
 * SPK-IAM-006, §4.14): the family's private calendar feed opened in the device's calendar app,
 * never a second feed beside an active one, and the link kept to the moment it is created.
 */
import { fakeResponse, type FakeHandler } from '@sportspark/api-client/testing';
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Linking, Share } from 'react-native';
import { familyRoutes, IDS } from '../../registration/testing/fixtures';
import { createRegistrationTestApp } from '../../registration/testing/registration-test-app';
import {
  AddToCalendar,
  calendarSchemeLink,
  coveringFeed,
  feedLink,
  feedPeopleText,
  openFeedLink,
} from '../AddToCalendar';

const mockPush = jest.fn();
jest.mock('expo-router', () => ({
  ...jest.requireActual('expo-router'),
  useRouter: () => ({ push: mockPush, replace: jest.fn(), back: jest.fn() }),
}));

const TOKEN = 'feed-token-value-0123456789';
const FEED = {
  id: '0192f1a0-0000-7000-8000-00000000f101',
  personId: IDS.parent,
  label: 'Phone calendar',
  scope: { subjectPersonIds: [IDS.childA, IDS.childB, IDS.viewOnlyChild] },
  lastAccessedAt: null,
  accessCount: 0,
  revokedAt: null as string | null,
  revision: 1,
  createdAt: '2026-10-20T10:00:00.000Z',
};
const CREATED = { ...FEED, token: TOKEN, path: `/v1/calendar-feeds/${TOKEN}.ics` };

function routes(overrides: Record<string, FakeHandler> = {}): Record<string, FakeHandler> {
  return {
    ...familyRoutes(),
    'GET /me/calendar-feeds': { status: 200, body: { feeds: [] } },
    'POST /me/calendar-feeds': { status: 201, body: CREATED },
    ...overrides,
  };
}

function renderSheet(overrides: Record<string, FakeHandler> = {}, reachable = true) {
  const onClose = jest.fn();
  const app = createRegistrationTestApp({ routes: routes(overrides), reachable });
  render(<AddToCalendar people={[IDS.childA]} onClose={onClose} />, { wrapper: app.wrapper });
  return { app, onClose };
}

beforeEach(() => mockPush.mockClear());
afterEach(() => jest.restoreAllMocks());

describe('M 1g "Add to calendar"', () => {
  it('creates one feed for the family, says whose events the link shows, and opens it with the calendar scheme', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
    const { app, onClose } = renderSheet();
    expect(
      await screen.findByText(
        'This creates a private calendar link for you, Ada, Ben and Cy and opens it in your calendar app. Your calendar then follows the schedule, changes included.',
      ),
    ).toBeOnTheScreen();
    expect(screen.getByText(/Anyone who has the link can see these events/)).toBeOnTheScreen();
    expect(openURL).not.toHaveBeenCalled();
    fireEvent.press(screen.getByRole('button', { name: 'Create link and open calendar' }));
    expect(await screen.findByTestId('add-to-calendar-created')).toBeOnTheScreen();
    const post = app.fake.requests.find(
      (r) => r.method === 'POST' && r.route === '/me/calendar-feeds',
    );
    // Everyone the person may view, so a later registration needs no second feed.
    expect(post?.body).toEqual({
      label: 'Phone calendar',
      subjectPersonIds: [IDS.childA, IDS.childB, IDS.viewOnlyChild],
    });
    expect(post?.headers['idempotency-key']).toBeTruthy();
    await waitFor(() =>
      expect(openURL).toHaveBeenCalledWith(`webcal://api.test/v1/calendar-feeds/${TOKEN}.ics`),
    );
    expect(openURL).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/The link is shown only now/)).toBeOnTheScreen();
    // The link itself is never drawn on the screen.
    expect(screen.queryByText(new RegExp(TOKEN))).toBeNull();
    fireEvent.press(screen.getByRole('button', { name: 'Done' }));
    expect(onClose).toHaveBeenCalled();
  });

  it('a device with nothing for the calendar scheme gets the plain link; with neither it can still be shared', async () => {
    const share = jest.spyOn(Share, 'share').mockResolvedValue({ action: 'sharedAction' });
    const openURL = jest
      .spyOn(Linking, 'openURL')
      .mockImplementation((url: string) =>
        url.startsWith('webcal:') ? Promise.reject(new Error('no handler')) : Promise.resolve(true),
      );
    renderSheet();
    fireEvent.press(await screen.findByRole('button', { name: 'Create link and open calendar' }));
    await screen.findByTestId('add-to-calendar-created');
    await waitFor(() =>
      expect(openURL).toHaveBeenLastCalledWith(`http://api.test/v1/calendar-feeds/${TOKEN}.ics`),
    );
    expect(screen.getByText(/Your calendar app opens with the feed/)).toBeOnTheScreen();

    openURL.mockRejectedValue(new Error('no handler'));
    fireEvent.press(screen.getByRole('button', { name: 'Open in calendar again' }));
    expect(
      await screen.findByText(
        'Your calendar app did not open. Share the link to a calendar app instead.',
      ),
    ).toBeOnTheScreen();
    fireEvent.press(screen.getByRole('button', { name: 'Share calendar link' }));
    expect(share).toHaveBeenCalledWith({
      message: `http://api.test/v1/calendar-feeds/${TOKEN}.ics`,
    });
  });

  it('§4.14: an active feed that carries the registered people is not created again; feeds are managed under You', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
    const { app, onClose } = renderSheet({
      'GET /me/calendar-feeds': { status: 200, body: { feeds: [{ ...FEED, label: 'Family' }] } },
    });
    expect(await screen.findByTestId('add-to-calendar-covered')).toBeOnTheScreen();
    expect(
      screen.getByText(
        'Your calendar feed "Family" already carries these sessions. A calendar that follows it shows them on its own.',
      ),
    ).toBeOnTheScreen();
    expect(screen.queryByRole('button', { name: 'Create link and open calendar' })).toBeNull();
    fireEvent.press(screen.getByRole('button', { name: 'Manage calendar feeds' }));
    expect(onClose).toHaveBeenCalled();
    expect(mockPush).toHaveBeenCalledWith('/preferences');
    expect(app.fake.requests.some((r) => r.method === 'POST')).toBe(false);
    expect(openURL).not.toHaveBeenCalled();
  });

  it('a revoked feed, or one without the registered child, does not count: the feed is offered', async () => {
    renderSheet({
      'GET /me/calendar-feeds': {
        status: 200,
        body: {
          feeds: [
            { ...FEED, revokedAt: '2026-10-21T10:00:00.000Z' },
            { ...FEED, id: 'feed-2', scope: { subjectPersonIds: [IDS.childB] } },
          ],
        },
      },
    });
    expect(
      await screen.findByRole('button', { name: 'Create link and open calendar' }),
    ).toBeOnTheScreen();
  });

  it('offline, the feed cannot be created and the sheet says why', async () => {
    renderSheet({}, false);
    const create = await screen.findByRole('button', { name: 'Create link and open calendar' });
    expect(create).toBeDisabled();
    expect(screen.getByText('Creating a calendar link needs a connection.')).toBeOnTheScreen();
  });

  it('a refusal is shown with its recovery and nothing is opened', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
    renderSheet({
      'POST /me/calendar-feeds': () =>
        fakeResponse(403, {
          code: 'ACCESS_DENIED',
          message: 'Not allowed.',
          correlationId: 'corr-feed',
          nextAction: 'contact_support',
        }),
    });
    fireEvent.press(await screen.findByRole('button', { name: 'Create link and open calendar' }));
    await waitFor(() => expect(screen.queryByTestId('add-to-calendar-created')).toBeNull());
    expect(await screen.findByTestId('add-to-calendar-offer')).toBeOnTheScreen();
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Create link and open calendar' })).toBeEnabled(),
    );
    expect(openURL).not.toHaveBeenCalled();
  });
});

describe('the calendar feed link', () => {
  it('is the API origin plus the feed path, and its calendar-scheme form', () => {
    const link = feedLink('https://api.example.test/v1', '/v1/calendar-feeds/abc.ics');
    expect(link).toBe('https://api.example.test/v1/calendar-feeds/abc.ics');
    expect(calendarSchemeLink(link)).toBe('webcal://api.example.test/v1/calendar-feeds/abc.ics');
  });

  it('names whose events the feed shows', () => {
    expect(feedPeopleText([])).toBe('you');
    expect(feedPeopleText(['Maya'])).toBe('you and Maya');
    expect(feedPeopleText(['Maya', 'Leo'])).toBe('you, Maya and Leo');
  });

  it('a feed covers a registration when it is active and carries everyone registered but the owner', () => {
    expect(coveringFeed([FEED], IDS.parent, [IDS.parent, IDS.childA])?.id).toBe(FEED.id);
    expect(coveringFeed([FEED], IDS.parent, ['someone-else'])).toBeNull();
    expect(coveringFeed([{ ...FEED, revokedAt: 'x' }], IDS.parent, [IDS.childA])).toBeNull();
    expect(coveringFeed(undefined, IDS.parent, [IDS.childA])).toBeNull();
  });

  it('reports false only when the device opened neither form', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockRejectedValue(new Error('none'));
    expect(await openFeedLink('https://api.example.test/v1/calendar-feeds/abc.ics')).toBe(false);
    expect(openURL.mock.calls.map((c) => c[0])).toEqual([
      'webcal://api.example.test/v1/calendar-feeds/abc.ics',
      'https://api.example.test/v1/calendar-feeds/abc.ics',
    ]);
  });
});
