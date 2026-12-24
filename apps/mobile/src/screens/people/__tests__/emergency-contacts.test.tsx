/**
 * A child's emergency contacts in the app (SPK-IAM-001, §4.9, §4.14): the step after adding a
 * child, the row on the child's profile, and saving the list with its revision.
 */
import { apiErrorBody, fakeResponse, type FakeHandler } from '@sportspark/api-client/testing';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { CHILD, me, ok, SELF } from '../../../features/today/__tests__/fixtures';
import { createTestApp } from '../../../testing/test-app';
import {
  contactProblems,
  emergencyContactWords,
  emergencyContactsRoute,
  isBlank,
} from '../emergency-contacts';
import { EmergencyContactsRow } from '../EmergencyContactsRow';
import { EmergencyContactsScreen } from '../EmergencyContactsScreen';

const mockPush = jest.fn();
const mockBack = jest.fn();
const mockReplace = jest.fn();
jest.mock('expo-router', () => ({
  ...jest.requireActual('expo-router'),
  useLocalSearchParams: () => ({}),
  useRouter: () => ({
    push: mockPush,
    replace: mockReplace,
    back: mockBack,
    canGoBack: () => true,
  }),
}));

beforeEach(() => {
  mockPush.mockClear();
  mockBack.mockClear();
  mockReplace.mockClear();
});

const NAMES: FakeHandler = ok({
  items: [
    {
      personId: CHILD,
      canonicalPersonId: CHILD,
      givenName: 'Maya',
      familyName: 'Ortiz',
      displayName: 'Maya Ortiz',
      kind: 'child',
      colour: null,
    },
  ],
});
const AUNT = { position: 1, name: 'Dana Example', phone: '555-010-0002', relationship: 'Aunt' };
const NONE = { personId: CHILD, contacts: [], revision: 0, updatedAt: null };
const ONE = {
  personId: CHILD,
  contacts: [AUNT],
  revision: 3,
  updatedAt: '2026-10-20T10:00:00.000Z',
};

function app(list: unknown, overrides: Record<string, FakeHandler> = {}) {
  return createTestApp({
    routes: {
      'GET /me': ok(me([{ subjectPersonId: CHILD, permissions: ['view', 'register'] }])),
      'GET /person-names': NAMES,
      'GET /people/{id}/emergency-contacts': ok(list),
      ...overrides,
    },
    toasts: true,
  });
}
const saved = (requests: { method: string; route: string | null; body: unknown }[]) =>
  requests.filter((r) => r.method === 'PUT' && r.route === '/people/{id}/emergency-contacts');

describe('the emergency contact step after adding a child (SPK-IAM-001)', () => {
  it('SPK-IAM-001: asks for one person to call, says what is missing in words, then saves name, phone and relation and leaves', async () => {
    const t = app(NONE, { 'PUT /people/{id}/emergency-contacts': ok(ONE) });
    render(<EmergencyContactsScreen personId={CHILD} after="added" />, { wrapper: t.wrapper });
    expect(
      await screen.findByRole('header', { name: "Maya's emergency contact" }),
    ).toBeOnTheScreen();
    // Nothing typed: nothing to save.
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    fireEvent.changeText(screen.getByLabelText('Name'), ' Dana Example ');
    await act(async () => {
      fireEvent.press(screen.getByRole('button', { name: 'Save' }));
    });
    expect(screen.getByText(/Enter a phone number we can call\./)).toBeOnTheScreen();
    expect(screen.getByText(/Say who they are to your child\./)).toBeOnTheScreen();
    expect(saved(t.fake.requests)).toHaveLength(0);

    fireEvent.changeText(screen.getByLabelText('Phone'), '555-010-0002');
    fireEvent.changeText(screen.getByLabelText('Who they are to Maya'), 'Aunt');
    await act(async () => {
      fireEvent.press(screen.getByRole('button', { name: 'Save' }));
    });
    await waitFor(() => expect(mockBack).toHaveBeenCalledTimes(1));
    expect(saved(t.fake.requests)).toMatchObject([
      {
        params: { id: CHILD },
        body: {
          expectedRevision: 0,
          contacts: [{ name: 'Dana Example', phone: '555-010-0002', relationship: 'Aunt' }],
        },
      },
    ]);
  });

  it('SPK-IAM-001: the step can be left for later without sending anything, and goes on to the care notes when they were asked for', async () => {
    const t = app(NONE);
    render(<EmergencyContactsScreen personId={CHILD} after="added_care" />, {
      wrapper: t.wrapper,
    });
    fireEvent.press(await screen.findByRole('button', { name: 'Not now' }));
    expect(mockReplace).toHaveBeenCalledWith({
      pathname: '/people/[id]/care-notes',
      params: { id: CHILD },
    });
    expect(saved(t.fake.requests)).toHaveLength(0);
  });

  it('SPK-UX-008: a list changed on another phone is refused in words, keeps what was typed, and nothing says it was saved', async () => {
    const t = app(ONE, {
      'PUT /people/{id}/emergency-contacts': () =>
        fakeResponse(409, apiErrorBody('STALE_REVISION')),
    });
    render(<EmergencyContactsScreen personId={CHILD} />, { wrapper: t.wrapper });
    const name = await screen.findByDisplayValue('Dana Example');
    // Opened from the profile, there is no "Not now": Close leaves.
    expect(screen.queryByRole('button', { name: 'Not now' })).toBeNull();
    fireEvent.changeText(name, 'Sam Example');
    await act(async () => {
      fireEvent.press(screen.getByRole('button', { name: 'Save' }));
    });
    await waitFor(() => expect(saved(t.fake.requests)).toHaveLength(1));
    expect(saved(t.fake.requests)[0]?.body).toMatchObject({ expectedRevision: 3 });
    expect(await screen.findByDisplayValue('Sam Example')).toBeOnTheScreen();
    expect(mockBack).not.toHaveBeenCalled();
    expect(screen.queryByText(/^Saved/)).toBeNull();
  });

  it('SPK-IAM-001: up to two people; removing everyone saves an empty list and says so', async () => {
    const t = app(ONE, { 'PUT /people/{id}/emergency-contacts': ok({ ...NONE, revision: 4 }) });
    render(<EmergencyContactsScreen personId={CHILD} />, { wrapper: t.wrapper });
    fireEvent.press(await screen.findByRole('button', { name: 'Add a second person' }));
    expect(screen.getAllByLabelText('Name')).toHaveLength(2);
    expect(screen.queryByRole('button', { name: 'Add a second person' })).toBeNull();
    fireEvent.press(screen.getByRole('button', { name: 'Remove' }));
    fireEvent.press(screen.getByRole('button', { name: 'Remove Dana Example' }));
    await act(async () => {
      fireEvent.press(screen.getByRole('button', { name: 'Save' }));
    });
    await waitFor(() => expect(saved(t.fake.requests)).toHaveLength(1));
    expect(saved(t.fake.requests)[0]?.body).toEqual({ expectedRevision: 3, contacts: [] });
    expect(await screen.findByText('Maya has no emergency contact now.')).toBeOnTheScreen();
  });

  it('§4.10: a child this adult may not register is not available, with nothing about contacts', async () => {
    const t = app(null, {
      'GET /people/{id}/emergency-contacts': () => fakeResponse(404, apiErrorBody('NOT_FOUND')),
    });
    render(<EmergencyContactsScreen personId={SELF} />, { wrapper: t.wrapper });
    await waitFor(() =>
      expect(t.fake.requests.some((r) => r.route === '/people/{id}/emergency-contacts')).toBe(true),
    );
    await waitFor(() => expect(screen.queryByLabelText('Loading')).toBeNull());
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  });
});

describe('the emergency contact row on a child’s profile (SPK-IAM-001)', () => {
  it('SPK-IAM-001: names who is called, and says in words when nobody is there; pressing it opens the list', async () => {
    const t = app(NONE);
    render(<EmergencyContactsRow personId={CHILD} />, { wrapper: t.wrapper });
    const row = await screen.findByRole('button', {
      name: 'Emergency contact. Nobody yet. Add someone we can call.',
    });
    fireEvent.press(row);
    expect(mockPush).toHaveBeenCalledWith(emergencyContactsRoute(CHILD));
  });

  it('SPK-IAM-001: shows the name and relation, never the phone number, on the profile', async () => {
    const t = app(ONE);
    render(<EmergencyContactsRow personId={CHILD} />, { wrapper: t.wrapper });
    expect(await screen.findByText('Dana Example, Aunt')).toBeOnTheScreen();
    expect(screen.queryByText(/555-010/)).toBeNull();
  });

  it('SPK-UX-006: a list that could not be read claims nothing', async () => {
    const t = app(null, {
      'GET /people/{id}/emergency-contacts': () => fakeResponse(404, apiErrorBody('NOT_FOUND')),
    });
    render(<EmergencyContactsRow personId={CHILD} />, { wrapper: t.wrapper });
    await waitFor(() =>
      expect(t.fake.requests.some((r) => r.route === '/people/{id}/emergency-contacts')).toBe(true),
    );
    expect(screen.queryByTestId('child-emergency-contacts')).toBeNull();
  });

  it('pure parts: what is missing in a started contact, and the row’s words', () => {
    expect(isBlank({ name: ' ', phone: '', relationship: '' })).toBe(true);
    expect(contactProblems({ name: '', phone: '', relationship: '' })).toEqual({});
    expect(contactProblems({ name: 'Dana', phone: 'soon', relationship: 'Aunt' })).toEqual({
      phone: 'Enter a phone number we can call.',
    });
    expect(
      contactProblems({ name: 'Dana', phone: '+1 (555) 010-0002', relationship: 'Aunt' }),
    ).toEqual({});
    expect(emergencyContactWords([])).toBe('Nobody yet. Add someone we can call.');
  });
});
