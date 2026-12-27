/**
 * Handoff M 2f You, M 3e Child profile, M 5c Care notes and M 3h Add a child (INTERACTIONS 2f;
 * SPK-IAM-001, SPK-IAM-003, SPK-REG-011, SPK-DISC-005, §4.10, §4.14).
 */
import fs from 'node:fs';
import path from 'node:path';
import { apiErrorBody, fakeResponse, type FakeHandler } from '@sportspark/api-client/testing';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import { obligation } from '../../../features/money/testing/fixtures';
import { CHILD, CHILD_TWO, me, ok, SELF } from '../../../features/today/__tests__/fixtures';
import { createTestApp, mePermissions } from '../../../testing/test-app';
import { pickDate } from '../../../testing/ui';
import { YouHub } from '../../account/YouHub';
import {
  AddChildScreen,
  GUARDIAN_STATEMENT,
  addLabel,
  nextFreeColour,
  OWN_CHILD_PERMISSIONS,
} from '../AddChildScreen';
import { coloursInUse } from '../colours-in-use';
import { CareNotesEditorScreen } from '../CareNotesEditorScreen';
import { careChanges, careSummary, draftOf, whoSees } from '../care-notes-model';
import {
  ageOn,
  ChildProfileRoute,
  ChildProfileScreen,
  feedbackWords,
  formToShow,
  offeringDates,
  pickupWords,
} from '../ChildProfileScreen';

jest.mock('../../../features/today/device-time-zone', () => ({
  deviceTimeZone: () => 'America/Los_Angeles',
}));

const mockPush = jest.fn();
const mockBack = jest.fn();
const mockReplace = jest.fn();
/** The stack titles a route sets (`<Stack.Screen options>`), outside a navigator. */
const mockStackTitles: string[] = [];
let mockRouteId: string | undefined;
jest.mock('expo-router', () => ({
  ...jest.requireActual('expo-router'),
  Stack: {
    Screen: ({ options }: { options?: { title?: string } }) => {
      mockStackTitles.push(options?.title ?? '');
      return null;
    },
  },
  useLocalSearchParams: () => ({ id: mockRouteId }),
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

const ALL = ['view', 'register', 'pay', 'complete_forms', 'collect'];
const FAMILY = [
  { subjectPersonId: CHILD, permissions: ALL },
  { subjectPersonId: CHILD_TWO, permissions: ALL },
];
const HOUSEHOLD = '0192f1a0-0000-7000-8000-00000000a0f1';
const AT = '2026-10-20T10:00:00.000Z';

/** `GET /person-names` for the family; `colours` are the ones the family chose. */
function namesWith(colours: Record<string, string> = {}): FakeHandler {
  return (req) => {
    const known: Record<string, string> = { [CHILD]: 'Maya', [CHILD_TWO]: 'Leo' };
    const ids = req.queryAll?.ids ?? (req.query.ids ?? '').split(',');
    return fakeResponse(200, {
      items: ids.flatMap((id) =>
        known[id]
          ? [
              {
                personId: id,
                canonicalPersonId: id,
                givenName: known[id],
                familyName: 'Ortiz',
                displayName: `${known[id]} Ortiz`,
                kind: 'child',
                colour: colours[id] ?? null,
              },
            ]
          : [],
      ),
    });
  };
}
const familyNames = namesWith();

const version = {
  policyVersionId: '0192f1a0-0000-7000-8000-00000000e501',
  version: 4,
  title: 'Liability waiver',
  effectiveFrom: '2026-01-01T00:00:00.000Z',
};
function waiver(overrides: Record<string, unknown> = {}) {
  return {
    policyKey: 'liability',
    title: 'Liability waiver',
    status: 'missing',
    reason: 'never_accepted',
    currentVersion: version,
    acceptance: null,
    validUntil: null,
    lapsedAt: null,
    rule: null,
    evaluatedAt: AT,
    history: [],
    overrides: [],
    ...overrides,
  };
}

const POLICY = {
  id: version.policyVersionId,
  kind: 'form',
  key: 'liability',
  version: 4,
  title: 'Liability waiver',
  content: { text: '1. Assumption of risk. I understand that participation involves risks.' },
  effectiveFrom: '2026-01-01T00:00:00.000Z',
  effectiveTo: null,
  approvalStatus: 'approved',
  approvedAt: '2026-01-01T00:00:00.000Z',
  retiredAt: null,
  retiredReason: null,
  revision: 1,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const fee = obligation({
  id: '0192f1a0-0000-7000-8000-00000000b0b1',
  description: 'Spring Rec League',
  debtor: { kind: 'person', personId: CHILD, teamEntryId: null },
  totals: {
    amountMinor: 12000,
    receivedMinor: 0,
    allocatedMinor: 0,
    remainingMinor: 12000,
    excessMinor: 0,
    currency: 'USD',
  },
  liveAttempt: null,
});

function note(id: string, kind: 'allergy' | 'care_instruction', body: string, at: string) {
  return {
    id,
    personId: CHILD,
    kind,
    body,
    status: 'active',
    recordedAt: at,
    retiredAt: null,
    revision: 2,
    flagAtCheckIn: true,
  };
}
const NOTES = {
  personId: CHILD,
  notes: [
    note('0192f1a0-0000-7000-8000-00000000c101', 'allergy', 'Peanuts · severe', AT),
    note(
      '0192f1a0-0000-7000-8000-00000000c102',
      'care_instruction',
      'EpiPen in the front pocket of her bag. Use it, then call 911 and me.',
      '2026-10-21T10:00:00.000Z',
    ),
  ],
  visibleToRoles: ['front_desk', 'coach'],
  readAudited: true,
};

function routes(overrides: Record<string, FakeHandler> = {}): Record<string, FakeHandler> {
  return {
    'GET /me': ok({
      ...me(FAMILY),
      person: { ...me(FAMILY).person, givenName: 'Dana', familyName: 'Ortiz' },
    }),
    'GET /person-names': familyNames,
    'GET /me/households': ok({
      items: [
        {
          id: HOUSEHOLD,
          name: 'Ortiz household',
          members: [SELF, CHILD, CHILD_TWO].map((personId) => ({
            personId,
            displayName: 'x',
            kind: personId === SELF ? 'adult' : 'child',
            label: null,
            isSelf: personId === SELF,
          })),
          otherMemberCount: 0,
          revision: 1,
          createdAt: AT,
        },
      ],
    }),
    'GET /obligations': (req) =>
      fakeResponse(200, {
        items: req.query.debtorPersonId === CHILD ? [fee] : [],
        nextCursor: null,
      }),
    'GET /people/{id}/waivers': (req) =>
      fakeResponse(200, {
        personId: req.params.id,
        evaluated: true,
        waivers: req.params.id === CHILD_TWO ? [waiver()] : [],
      }),
    'GET /me/team-invitations': ok({ items: [], nextCursor: null }),
    'GET /people/{id}/money-summary': ok({
      personId: SELF,
      accountBalance: [],
      openObligations: 1,
      pastDueObligations: 0,
      creditsAvailable: [{ amountMinor: 2500, currency: 'USD' }],
      creditsPendingApproval: [],
      paidThisYear: [],
      refundedThisYear: [],
      paidSince: AT,
      yearTimeZone: 'America/Los_Angeles',
      asOf: AT,
    }),
    'GET /enrollments': ok({ items: [], nextCursor: null }),
    'GET /people/{id}/care-notes': ok(NOTES),
    ...overrides,
  };
}

describe('handoff M 2f You', () => {
  async function renderYou(overrides: Record<string, FakeHandler> = {}) {
    const app = createTestApp({ routes: routes(overrides), toasts: true });
    render(
      <YouHub
        me={
          {
            ...me(FAMILY),
            person: { ...me(FAMILY).person, givenName: 'Dana', familyName: 'Ortiz' },
          } as never
        }
        linked
      />,
      { wrapper: app.wrapper },
    );
    await screen.findByTestId('you-family');
    return app;
  }

  it('the family comes first, with a flag on whoever needs something; a child opens their profile', async () => {
    await renderYou();
    expect(await screen.findByText('Ortiz household · 3 people')).toBeOnTheScreen();
    // Maya has a fee to pay and Leo a form to sign: both are flagged, in words for screen readers.
    expect(await screen.findByRole('button', { name: 'Maya, needs something' })).toBeOnTheScreen();
    expect(await screen.findByRole('button', { name: 'Leo, needs something' })).toBeOnTheScreen();
    fireEvent.press(screen.getByRole('button', { name: 'Maya, needs something' }));
    expect(mockPush).toHaveBeenLastCalledWith({ pathname: '/people/[id]', params: { id: CHILD } });
    fireEvent.press(screen.getByRole('button', { name: 'Add a child' }));
    expect(mockPush).toHaveBeenLastCalledWith('/people/new');
  });

  it('money is two tiles: one fee due opens the Pay sheet; credits from the money summary', async () => {
    await renderYou();
    const due = await screen.findByRole('button', { name: 'Due now, $120. Pay' });
    expect(await screen.findByLabelText('Credits, $25')).toBeOnTheScreen();
    fireEvent.press(due);
    expect(await screen.findByTestId('pay-sheet')).toBeOnTheScreen();
  });

  it('SPK-PAY-009 (tour issue 4-2): the credits tile never reads $0 before the money summary answered, nor when it failed', async () => {
    await renderYou({
      'GET /people/{id}/money-summary': () =>
        fakeResponse(500, { code: 'INTERNAL_ERROR', message: 'Something went wrong.' }),
    });
    expect(await screen.findByLabelText('Credits, not available right now')).toBeOnTheScreen();
    expect(screen.queryByLabelText('Credits, none')).toBeNull();
    expect(screen.queryByText('$0')).toBeNull();
  });

  it('nothing due reads "✓ All paid"; one form to sign opens its sign sheet directly', async () => {
    await renderYou({ 'GET /obligations': ok({ items: [], nextCursor: null }) });
    expect(await screen.findByLabelText('Due now, nothing. All paid')).toBeOnTheScreen();
    const forms = await screen.findByRole('button', { name: 'Forms, 1 to sign' });
    fireEvent.press(forms);
    expect(await screen.findByText('Liability waiver')).toBeOnTheScreen();
  });

  it('SPK-REG-011 (family walkthrough): once signed, the sheet closes and Forms no longer offers the same waiver', async () => {
    let signed = false;
    const app = await renderYou({
      'GET /obligations': ok({ items: [], nextCursor: null }),
      'GET /people/{id}/waivers': (req) =>
        fakeResponse(200, {
          personId: req.params.id,
          evaluated: true,
          waivers:
            req.params.id === CHILD_TWO
              ? [signed ? waiver({ status: 'current', reason: null }) : waiver()]
              : [],
        }),
      'GET /policy-versions/{id}': ok(POLICY),
      'POST /waiver-acceptances': () => {
        signed = true;
        return fakeResponse(201, { id: 'ack' });
      },
    });
    fireEvent.press(await screen.findByRole('button', { name: 'Forms, 1 to sign' }));
    const sheet = await screen.findByTestId('sign-sheet');
    await within(sheet).findByText(/Assumption of risk/);
    fireEvent.press(within(sheet).getByRole('button', { name: /^Sign for / }));
    await waitFor(() => expect(screen.queryAllByTestId('sign-sheet')).toHaveLength(0));
    expect(await screen.findByRole('button', { name: 'Forms' })).toBeOnTheScreen();
    expect(app.fake.requests.filter((r) => r.route === '/waiver-acceptances')).toHaveLength(1);
  });

  it('SPK-REG-011: a waiver already signed elsewhere (409 WAIVER_ALREADY_CURRENT) counts as signed and every waiver read is asked again', async () => {
    let signed = false;
    const app = await renderYou({
      'GET /obligations': ok({ items: [], nextCursor: null }),
      'GET /people/{id}/waivers': (req) =>
        fakeResponse(200, {
          personId: req.params.id,
          evaluated: true,
          waivers:
            req.params.id === CHILD_TWO
              ? [signed ? waiver({ status: 'current', reason: null }) : waiver()]
              : [],
        }),
      'GET /policy-versions/{id}': ok(POLICY),
      'POST /waiver-acceptances': () => {
        signed = true;
        return fakeResponse(
          409,
          apiErrorBody('RESOURCE_CONFLICT', {
            message: 'An active acknowledgment of this policy already exists.',
            details: { code: 'WAIVER_ALREADY_CURRENT' },
          }),
        );
      },
    });
    fireEvent.press(await screen.findByRole('button', { name: 'Forms, 1 to sign' }));
    const sheet = await screen.findByTestId('sign-sheet');
    await within(sheet).findByText(/Assumption of risk/);
    const reads = app.fake.requests.filter((r) => r.route === '/people/{id}/waivers').length;
    fireEvent.press(within(sheet).getByRole('button', { name: /^Sign for / }));
    await waitFor(() => expect(screen.queryAllByTestId('sign-sheet')).toHaveLength(0));
    expect(
      app.fake.requests.filter((r) => r.route === '/people/{id}/waivers').length,
    ).toBeGreaterThan(reads);
    expect(await screen.findByRole('button', { name: 'Forms' })).toBeOnTheScreen();
    expect(screen.queryByText(/didn't save/)).toBeNull();
  });

  it('Help & contact the desk opens a sheet; without a configured contact it says what to do (DEC-015)', async () => {
    await renderYou();
    fireEvent.press(screen.getByRole('button', { name: 'Help & contact the desk' }));
    expect(await screen.findByTestId('you-help')).toBeOnTheScreen();
    fireEvent.press(screen.getByRole('button', { name: 'Write to the desk' }));
    expect(mockPush).toHaveBeenLastCalledWith('/support');
  });

  it('Legends mode switches at once from You and is kept on this device', async () => {
    const app = await renderYou();
    const toggle = screen.getByRole('switch', { name: 'Legends mode' });
    expect(toggle).not.toBeChecked();
    fireEvent.press(toggle);
    expect(screen.getByRole('switch', { name: 'Legends mode' })).toBeChecked();
    expect(app.themeStore.read()).toBe('legends');
  });

  it('Notifications opens the notification settings; several children make care notes ask whose', async () => {
    await renderYou();
    fireEvent.press(screen.getByRole('button', { name: 'Notifications' }));
    expect(mockPush).toHaveBeenLastCalledWith('/notifications');
    await screen.findByRole('button', { name: /^Leo/ });
    fireEvent.press(screen.getByRole('button', { name: 'Care & allergy notes' }));
    fireEvent.press(await screen.findByRole('button', { name: "Leo's care notes" }));
    expect(mockPush).toHaveBeenLastCalledWith({
      pathname: '/people/[id]/care-notes',
      params: { id: CHILD_TWO },
    });
  });
});

describe('handoff M 3e Child profile', () => {
  const maya = {
    id: CHILD,
    kind: 'child',
    givenName: 'Maya',
    familyName: 'Ortiz',
    dateOfBirth: '2018-03-14',
    status: 'active',
    mergedIntoPersonId: null,
    revision: 3,
    createdAt: AT,
    updatedAt: AT,
    contactPoints: [],
    colour: null,
  };

  it("tour issue 10 (SPK-IAM-003): shows the name, age and colour in words, the care notes summary, and who can pick up from the parent's own grant without the staff-only authority read", async () => {
    const app = createTestApp({
      routes: routes({
        'GET /people/{id}': ok(maya),
        'GET /me/waitlist-entries': ok({ items: [], nextCursor: null }),
        // As the API answers a customer: the authority is a staff read (tour issue 10).
        'GET /people/{id}/authority': {
          status: 404,
          body: apiErrorBody('NOT_FOUND'),
        },
        // The organization's staff check who collects a child (DEC-075).
        'GET /me/permissions': mePermissions({ enabled: ['supervised_pickup'] }),
      }),
    });
    render(<ChildProfileScreen personId={CHILD} />, { wrapper: app.wrapper });
    expect(await screen.findByRole('header', { name: 'Maya Ortiz' })).toBeOnTheScreen();
    expect(await screen.findByText(/8 years · born Mar 14, 2018/)).toBeOnTheScreen();
    expect(await screen.findByText('pink', { exact: false })).toBeOnTheScreen();
    expect(
      await screen.findByLabelText(
        'Care notes. Peanuts allergy · EpiPen in the front pocket of her bag',
      ),
    ).toBeOnTheScreen();
    expect(
      await screen.findByLabelText(
        'Who can pick up: You can pick up Maya. To let another adult pick up, invite them from Family with Collect. Managers can change this list too.',
      ),
    ).toBeOnTheScreen();
    expect(app.fake.requests.some((r) => r.route === '/people/{id}/authority')).toBe(false);
    // SPK-UX-011: the API stores no photos, so none is offered.
    expect(screen.queryByText(/photo/i)).toBeNull();
    expect(screen.queryByLabelText(/photo/i)).toBeNull();
  });

  it('SPK-IAM-003: an adult who may only view the child is not offered to change the record', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /me': ok(me([{ subjectPersonId: CHILD, permissions: ['view'] }])),
        'GET /people/{id}': ok(maya),
        'GET /me/waitlist-entries': ok({ items: [], nextCursor: null }),
      }),
    });
    render(<ChildProfileScreen personId={CHILD} />, { wrapper: app.wrapper });
    expect(await screen.findByRole('header', { name: 'Maya Ortiz' })).toBeOnTheScreen();
    await waitFor(() => expect(screen.queryByTestId('child-edit')).toBeNull());
  });

  it('SPK-IAM-008 (Proposed): with person colours on, Edit offers the five colours and saves the choice with the revision', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /me/permissions': mePermissions({ enabled: ['person_colours'] }),
        // Maya's family already chose teal; Leo keeps the first free colour (pink).
        'GET /person-names': namesWith({ [CHILD]: 'teal' }),
        'GET /people/{id}': ok({ ...maya, colour: 'teal' }),
        'GET /me/waitlist-entries': ok({ items: [], nextCursor: null }),
        'GET /people/{id}/authority': ok({
          personId: CHILD,
          relationships: [],
          grants: [],
          households: [],
          pendingInvitations: [],
          accountLinked: false,
          claims: [],
        }),
        'PATCH /people/{id}': ok({ ...maya, colour: 'purple', revision: 4 }),
      }),
    });
    render(<ChildProfileScreen personId={CHILD} />, { wrapper: app.wrapper });
    expect(await screen.findByRole('header', { name: 'Maya Ortiz' })).toBeOnTheScreen();
    // The stored colour, in words beside its dot.
    expect(await screen.findByText('teal', { exact: false })).toBeOnTheScreen();
    fireEvent.press(screen.getByRole('button', { name: "Edit Maya's details" }));
    const picker = await screen.findByTestId('child-colour');
    expect(within(picker).getByRole('radio', { name: 'Teal' })).toBeChecked();
    // Leo's colour is named, not only faded.
    expect(within(picker).getByRole('radio', { name: 'Pink, used by Leo' })).not.toBeChecked();
    fireEvent.press(within(picker).getByRole('radio', { name: 'Purple' }));
    expect(within(picker).getByRole('radio', { name: 'Purple' })).toBeChecked();
    await act(async () => {
      fireEvent.press(screen.getByRole('button', { name: 'Save' }));
    });
    await waitFor(() =>
      expect(
        app.fake.requests.some((r) => r.method === 'PATCH' && r.route === '/people/{id}'),
      ).toBe(true),
    );
    const patch = app.fake.requests.find((r) => r.method === 'PATCH');
    expect(patch?.body).toEqual({
      givenName: 'Maya',
      familyName: 'Ortiz',
      dateOfBirth: '2018-03-14',
      colour: 'purple',
      expectedRevision: 3,
    });
  });

  it('with person colours off, Edit offers no colour and sends none', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /people/{id}': ok(maya),
        'GET /me/waitlist-entries': ok({ items: [], nextCursor: null }),
        'GET /people/{id}/authority': ok({
          personId: CHILD,
          relationships: [],
          grants: [],
          households: [],
          pendingInvitations: [],
          accountLinked: false,
          claims: [],
        }),
        'PATCH /people/{id}': ok({ ...maya, revision: 4 }),
      }),
    });
    render(<ChildProfileScreen personId={CHILD} />, { wrapper: app.wrapper });
    await screen.findByRole('header', { name: 'Maya Ortiz' });
    fireEvent.press(screen.getByRole('button', { name: "Edit Maya's details" }));
    await screen.findByText('Edit Maya');
    expect(screen.queryByTestId('child-colour')).toBeNull();
    await act(async () => {
      fireEvent.press(screen.getByRole('button', { name: 'Save' }));
    });
    await waitFor(() => expect(app.fake.requests.some((r) => r.method === 'PATCH')).toBe(true));
    expect(app.fake.requests.find((r) => r.method === 'PATCH')?.body).toEqual({
      givenName: 'Maya',
      familyName: 'Ortiz',
      dateOfBirth: '2018-03-14',
      expectedRevision: 3,
    });
  });

  it('tour issue 10 (handoff M 3e): the route names the child in the header, never an empty title once the record is read', async () => {
    mockStackTitles.length = 0;
    mockRouteId = CHILD;
    const app = createTestApp({
      routes: routes({
        'GET /people/{id}': ok(maya),
        'GET /me/waitlist-entries': ok({ items: [], nextCursor: null }),
      }),
    });
    render(<ChildProfileRoute />, { wrapper: app.wrapper });
    expect(await screen.findByRole('header', { name: 'Maya Ortiz' })).toBeOnTheScreen();
    await waitFor(() => expect(mockStackTitles.at(-1)).toBe('Maya'));
    mockRouteId = undefined;
  });

  it('SPK-UX-010 (family walkthrough issue 21): a waiver signed today says the year it counts until, and a one-day activity names its day once', async () => {
    const maya = {
      id: CHILD,
      kind: 'child',
      givenName: 'Maya',
      familyName: 'Ortiz',
      dateOfBirth: '2018-03-14',
      status: 'active',
      mergedIntoPersonId: null,
      revision: 1,
      createdAt: AT,
      updatedAt: AT,
      contactPoints: [],
    };
    const app = createTestApp({
      routes: routes({
        'GET /people/{id}': ok(maya),
        'GET /me/waitlist-entries': ok({ items: [], nextCursor: null }),
        'GET /people/{id}/waivers': (req) =>
          fakeResponse(200, {
            personId: req.params.id,
            evaluated: true,
            waivers: [waiver({ status: 'current', reason: null, validUntil: '2027-12-12' })],
          }),
      }),
    });
    render(<ChildProfileScreen personId={CHILD} />, { wrapper: app.wrapper });
    expect(await screen.findByText('✓ Signed until Dec 12, 2027')).toBeOnTheScreen();
    expect(offeringDates('2026-12-12', '2026-12-12')).toBe('Sat, Dec 12');
    expect(offeringDates('2026-12-12', '2027-02-06')).toBe('Sat, Dec 12 to Sat, Feb 6');
  });

  it('SCR-C-37 (family walkthrough issue 5): with youth progression on, the child profile opens the coach feedback; off and with nothing shared, no row', async () => {
    const maya = {
      id: CHILD,
      kind: 'child',
      givenName: 'Maya',
      familyName: 'Ortiz',
      dateOfBirth: '2018-03-14',
      status: 'active',
      mergedIntoPersonId: null,
      revision: 1,
      createdAt: AT,
      updatedAt: AT,
      contactPoints: [],
    };
    const base = {
      'GET /people/{id}': ok(maya),
      'GET /me/waitlist-entries': ok({ items: [], nextCursor: null }),
      'GET /me/youth-feedback': ok({ assessments: [], recommendations: [] }),
    };
    const off = createTestApp({ routes: routes(base) });
    const { unmount } = render(<ChildProfileScreen personId={CHILD} />, { wrapper: off.wrapper });
    expect(await screen.findByRole('header', { name: 'Maya Ortiz' })).toBeOnTheScreen();
    await waitFor(() =>
      expect(off.fake.requests.some((r) => r.route === '/me/youth-feedback')).toBe(true),
    );
    await act(async () => undefined);
    expect(screen.queryByTestId('child-feedback')).toBeNull();
    // DEC-075: with the pickup check off, the profile does not speak of it.
    expect(screen.queryByTestId('child-pickup')).toBeNull();
    expect(screen.queryByText(/pick ?up/i)).toBeNull();
    unmount();
    const on = createTestApp({
      routes: routes({
        ...base,
        'GET /me/permissions': mePermissions({ enabled: ['youth_progression'] }),
      }),
    });
    render(<ChildProfileScreen personId={CHILD} />, { wrapper: on.wrapper });
    fireEvent.press(
      await screen.findByRole('button', { name: 'Coach feedback. Nothing shared yet' }),
    );
    expect(mockPush).toHaveBeenCalledWith('/youth-feedback');
    expect(feedbackWords(2)).toBe('2 shared with you');
  });

  it('tour issue 10: the pickup line names whoever may collect and says who changes the list', () => {
    expect(pickupWords('Leo', false)).toBe('Managers can change this list. Ask at the front desk.');
    expect(pickupWords('Leo', true, ['Jo Park'])).toMatch(/^You and Jo Park can pick up Leo\./);
    expect(pickupWords('Leo', false, ['Jo Park', 'Sam Ortiz'])).toBe(
      'Jo Park and Sam Ortiz can pick up Leo. Managers can change this list. Ask at the front desk.',
    );
  });

  it('pure parts: age on a day, the form to show', () => {
    expect(ageOn('2018-03-14', new Date('2026-03-13T12:00:00Z'))).toBe(7);
    expect(ageOn('2018-03-14', new Date('2026-03-14T12:00:00Z'))).toBe(8);
    const current = waiver({ status: 'current', validUntil: '2027-01-01T00:00:00Z' });
    const missing = waiver({ policyKey: 'photo', title: 'Photo consent' });
    expect(formToShow([current, missing] as never)?.title).toBe('Photo consent');
    expect(formToShow([current] as never)?.status).toBe('current');
    // SPK-REG-011: one that nothing the child is in needs is not shown as "To sign".
    expect(formToShow([waiver({ needed: false })] as never)).toBeNull();
  });
});

describe('handoff M 5c Care notes', () => {
  it('the model: chips with severity, two instructions, and saving as retire then record', () => {
    const draft = draftOf(NOTES.notes as never);
    expect(draft.allergies.map((a) => [a.name, a.severity])).toEqual([['Peanuts', 'severe']]);
    expect(draft.ifItHappens).toMatch(/^EpiPen/);
    const changed = {
      ...draft,
      allergies: [],
      other: 'Asthma when it is very hot.',
    };
    expect(careChanges(NOTES.notes as never, changed).map((c) => c.kind)).toEqual([
      'retire',
      'record',
    ]);
    expect(careSummary(NOTES.notes as never)).toBe(
      'Peanuts allergy · EpiPen in the front pocket of her bag',
    );
    expect(whoSees('Maya', ['front_desk', 'coach'])).toBe("the desk and Maya's coaches");
    expect(
      whoSees('Maya', ['front_desk', 'program_manager', 'general_manager', 'coach', 'official']),
    ).toBe("the desk, program managers, managers, Maya's coaches and officials");
  });

  it('saving retires a removed allergy with its revision and records new text; who sees it is said', async () => {
    const app = createTestApp({
      routes: routes({
        'POST /care-notes/{id}/retire': ok({ ...NOTES.notes[0], status: 'retired' }),
        'POST /people/{id}/care-notes': (req) =>
          fakeResponse(
            201,
            note(
              '0192f1a0-0000-7000-8000-00000000c199',
              'care_instruction',
              String((req.body as { body: string }).body),
              AT,
            ),
          ),
      }),
      toasts: true,
    });
    render(<CareNotesEditorScreen personId={CHILD} />, { wrapper: app.wrapper });
    expect(await screen.findByText('✕ Peanuts · severe')).toBeOnTheScreen();
    // §4.14: who will read it is said before the first field, not after the last.
    const order = JSON.stringify(screen.toJSON());
    expect(order.indexOf('Who sees this')).toBeGreaterThan(-1);
    expect(order.indexOf('Who sees this')).toBeLessThan(order.indexOf('Allergies'));
    // The child's name is a read of its own: it may arrive after the notes.
    expect(
      await within(screen.getByTestId('care-who-sees')).findByText(/the desk and Maya's coaches/),
    ).toBeOnTheScreen();
    fireEvent.press(screen.getByRole('button', { name: 'Remove Peanuts' }));
    fireEvent.changeText(screen.getByLabelText('Other notes for coaches'), 'Inhaler in the bag.');
    fireEvent.press(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mockBack).toHaveBeenCalled());
    const retire = app.fake.requests.find((r) => r.route === '/care-notes/{id}/retire');
    expect(retire?.body).toEqual({
      expectedRevision: 2,
      reason: 'Changed by the family in the app',
    });
    const record = app.fake.requests.find(
      (r) => r.route === '/people/{id}/care-notes' && r.method === 'POST',
    );
    expect(record?.body).toEqual({ kind: 'care_instruction', body: 'Inhaler in the bag.' });
  });

  it('SPK-IAM-003: an adult who may only view the child reads the notes; nothing there offers to change them', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /me': ok(me([{ subjectPersonId: CHILD, permissions: ['view'] }])),
        'GET /me/permissions': mePermissions({ enabled: ['care_note_flags'] }),
      }),
      toasts: true,
    });
    render(<CareNotesEditorScreen personId={CHILD} />, { wrapper: app.wrapper });
    expect(
      await screen.findByText(
        'You can read these notes. Only someone who may complete forms for Maya can change them.',
      ),
    ).toBeOnTheScreen();
    expect(screen.getByText('✕ Peanuts · severe')).toBeOnTheScreen();
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Remove Peanuts' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Add an allergy' })).toBeNull();
    expect(screen.queryByTestId('care-flags')).toBeNull();
    expect(screen.getByLabelText('If it happens').props.editable).toBe(false);
    expect(screen.getByLabelText('Other notes for coaches').props.editable).toBe(false);
  });

  it('SPK-IAM-009 (Proposed) model: a flag changed on a kept note is changed in place; a new note is recorded with its flag', () => {
    const draft = draftOf(NOTES.notes as never);
    expect(draft.allergies[0]?.flag).toBe(true);
    expect(draft.ifItHappensFlag).toBe(true);
    const changed = {
      ...draft,
      ifItHappensFlag: false,
      other: 'Asthma when it is very hot.',
      otherFlag: false,
    };
    expect(careChanges(NOTES.notes as never, changed, { flags: true })).toEqual([
      {
        kind: 'record',
        noteKind: 'care_instruction',
        body: 'Asthma when it is very hot.',
        flagAtCheckIn: false,
      },
      { kind: 'flag', note: NOTES.notes[1], flagAtCheckIn: false },
    ]);
    // With the choice off nothing about flags is sent.
    expect(careChanges(NOTES.notes as never, changed)).toEqual([
      { kind: 'record', noteKind: 'care_instruction', body: 'Asthma when it is very hot.' },
    ]);
  });

  it('SPK-IAM-009 (Proposed): with care note flags on, each note has its switch and saving sends the choice with the revision', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /me/permissions': mePermissions({ enabled: ['care_note_flags'] }),
        'POST /care-notes/{id}/check-in-flag': ok({ ...NOTES.notes[1], flagAtCheckIn: false }),
        'POST /people/{id}/care-notes': (req) =>
          fakeResponse(
            201,
            note(
              '0192f1a0-0000-7000-8000-00000000c199',
              'care_instruction',
              String((req.body as { body: string }).body),
              AT,
            ),
          ),
      }),
      toasts: true,
    });
    render(<CareNotesEditorScreen personId={CHILD} />, { wrapper: app.wrapper });
    const flags = await screen.findByTestId('care-flags');
    // No "Proposed" box once the organization has turned the choice on.
    expect(screen.queryByText('Show a red allergy flag at check-in')).toBeNull();
    expect(within(flags).getByRole('switch', { name: 'Flag Peanuts at check-in' })).toBeChecked();
    const instruction = within(flags).getByRole('switch', {
      name: 'Flag “If it happens” at check-in',
    });
    expect(instruction).toBeChecked();
    // A note that is not written has nothing to flag.
    expect(
      within(flags).queryByRole('switch', { name: 'Flag “Other notes for coaches” at check-in' }),
    ).toBeNull();
    fireEvent.press(instruction);
    expect(instruction).not.toBeChecked();
    fireEvent.changeText(screen.getByLabelText('Other notes for coaches'), 'Inhaler in the bag.');
    fireEvent.press(
      within(flags).getByRole('switch', { name: 'Flag “Other notes for coaches” at check-in' }),
    );
    fireEvent.press(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mockBack).toHaveBeenCalled());
    const record = app.fake.requests.find(
      (r) => r.route === '/people/{id}/care-notes' && r.method === 'POST',
    );
    expect(record?.body).toEqual({
      kind: 'care_instruction',
      body: 'Inhaler in the bag.',
      flagAtCheckIn: false,
    });
    const flag = app.fake.requests.find((r) => r.route === '/care-notes/{id}/check-in-flag');
    expect(flag?.params.id).toBe(NOTES.notes[1]?.id);
    expect(flag?.body).toEqual({
      flagAtCheckIn: false,
      expectedRevision: 2,
      reason: 'Changed by the family in the app',
    });
    expect(app.fake.requests.some((r) => r.route === '/care-notes/{id}/retire')).toBe(false);
  });

  it('SPK-UX-011: with care note flags off, nothing about flags is offered', async () => {
    const app = createTestApp({ routes: routes() });
    render(<CareNotesEditorScreen personId={CHILD} />, { wrapper: app.wrapper });
    await screen.findByText('✕ Peanuts · severe');
    expect(screen.queryByText('Show a red allergy flag at check-in')).toBeNull();
    expect(screen.queryByText(/proposed/i)).toBeNull();
    expect(screen.queryByTestId('care-flags')).toBeNull();
  });

  it('closing with unsaved changes asks "Save changes?" first; Discard leaves without saving', async () => {
    const app = createTestApp({ routes: routes() });
    render(<CareNotesEditorScreen personId={CHILD} />, { wrapper: app.wrapper });
    await screen.findByText('✕ Peanuts · severe');
    // Nothing changed: Close leaves at once.
    fireEvent.press(screen.getByRole('button', { name: 'Close' }));
    expect(mockBack).toHaveBeenCalledTimes(1);
    fireEvent.changeText(screen.getByLabelText('If it happens'), 'Call 911.');
    fireEvent.press(screen.getByRole('button', { name: 'Close' }));
    expect(await screen.findByText('Save changes?')).toBeOnTheScreen();
    fireEvent.press(screen.getByRole('button', { name: 'Discard' }));
    expect(mockBack).toHaveBeenCalledTimes(2);
    expect(app.fake.requests.some((r) => r.method === 'POST')).toBe(false);
  });
});

describe('handoff M 3h Add a child', () => {
  /** What the API answers once the statement is recorded; the screen reads nothing from it. */
  const STATEMENT_KEPT = {
    status: 201,
    body: { version: null, documents: [], toAccept: [], accepted: [] },
  };
  const tickStatement = () =>
    fireEvent.press(screen.getByRole('checkbox', { name: "I am this child's parent or guardian" }));

  it('SPK-IAM-001 §4.14: nobody is added until the parent says they are the parent or guardian; the words match the ones the API records', async () => {
    const app = createTestApp({ routes: routes() });
    render(<AddChildScreen />, { wrapper: app.wrapper });
    await screen.findByTestId('add-child-submit');
    // The birth date says what it is used for and who sees it.
    expect(
      screen.getByText('Used for age groups and to find an existing record. Staff can see it.'),
    ).toBeOnTheScreen();
    fireEvent.changeText(screen.getByLabelText('First name'), 'Sofia');
    pickDate(screen, 'Birth date', '2019-05-02');
    const statement = screen.getByRole('checkbox', {
      name: "I am this child's parent or guardian",
    });
    expect(statement).not.toBeChecked();
    const add = () => screen.getByRole('button', { name: 'Add Sofia' });
    expect(add()).toBeDisabled();
    fireEvent.press(add());
    fireEvent.press(statement);
    await waitFor(() => expect(add()).toBeEnabled());
    tickStatement();
    await waitFor(() => expect(add()).toBeDisabled());
    expect(app.fake.requests.some((r) => r.method === 'POST')).toBe(false);

    const contract = fs.readFileSync(
      path.resolve(__dirname, '../../../../../../packages/contracts/src/api/identity-privacy.ts'),
      'utf8',
    );
    expect(contract).toContain(`version: '${GUARDIAN_STATEMENT.version}'`);
    expect(contract).toContain(GUARDIAN_STATEMENT.text);
  });

  it('the button stays grey until first name and birth date, and names the child', async () => {
    const created = {
      id: '0192f1a0-0000-7000-8000-00000000b003',
      kind: 'child',
      givenName: 'Sofia',
      familyName: 'Ortiz',
      dateOfBirth: '2019-05-02',
      status: 'active',
      mergedIntoPersonId: null,
      revision: 1,
      createdAt: AT,
      updatedAt: AT,
      contactPoints: [],
    };
    const app = createTestApp({
      routes: routes({
        'POST /people': { status: 201, body: created },
        'POST /relationships': { status: 201, body: {} },
        'POST /me/agreements': STATEMENT_KEPT,
        'POST /households/{id}/members': { status: 201, body: {} },
      }),
      toasts: true,
    });
    render(<AddChildScreen />, { wrapper: app.wrapper });
    const submit = await screen.findByTestId('add-child-submit');
    expect(submit).toBeDisabled();
    fireEvent.changeText(screen.getByLabelText('First name'), 'Sofia');
    expect(screen.getByRole('button', { name: 'Add Sofia' })).toBeDisabled();
    pickDate(screen, 'Birth date', '2019-05-02');
    tickStatement();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add Sofia' })).toBeEnabled());
    // SPK-UX-011: no photo control, and no colours to look at while they cannot be chosen.
    expect(screen.queryByText(/photo|colour|proposed/i)).toBeNull();
    await act(async () => {
      fireEvent.press(screen.getByRole('button', { name: 'Add Sofia' }));
    });
    // SPK-IAM-001: next comes who to call when no parent answers.
    await waitFor(() =>
      expect(mockReplace).toHaveBeenCalledWith({
        pathname: '/people/[id]/emergency-contacts',
        params: { id: created.id, after: 'added' },
      }),
    );
    const create = app.fake.requests.find((r) => r.route === '/people' && r.method === 'POST');
    expect(create?.body).toEqual({
      kind: 'child',
      givenName: 'Sofia',
      familyName: 'Ortiz',
      dateOfBirth: '2019-05-02',
    });
    // The parent becomes the child's guardian before the household join, which needs their view.
    const guardian = app.fake.requests.find((r) => r.route === '/relationships');
    expect(guardian?.body).toEqual({
      actorPersonId: SELF,
      subjectPersonId: created.id,
      kind: 'guardian',
      permissions: [...OWN_CHILD_PERMISSIONS],
    });
    const join = app.fake.requests.find((r) => r.route === '/households/{id}/members');
    expect(join?.params.id).toBe(HOUSEHOLD);
    expect(join?.body).toEqual({ personId: created.id });
    const order = app.fake.requests.filter((r) => r.method === 'POST').map((r) => r.route);
    expect(order).toEqual([
      '/people',
      '/relationships',
      '/me/agreements',
      '/households/{id}/members',
    ]);
    // The statement names the child it is about.
    const statement = app.fake.requests.find((r) => r.route === '/me/agreements');
    expect(statement?.body).toEqual({
      accept: [{ document: 'guardian_statement', version: '1', childPersonId: created.id }],
      client: 'ios',
    });
    // The account is read again, so the new chip appears everywhere.
    expect(app.fake.requests.filter((r) => r.route === '/me').length).toBeGreaterThan(1);
  });

  it('SPK-IAM-001: a retry after the household join failed goes on from there and never creates a second child (family walkthrough issue 22)', async () => {
    const created = {
      id: '0192f1a0-0000-7000-8000-00000000b003',
      kind: 'child',
      givenName: 'Sofia',
      familyName: 'Ortiz',
      dateOfBirth: '2019-05-02',
      status: 'active',
      mergedIntoPersonId: null,
      revision: 1,
      createdAt: AT,
      updatedAt: AT,
      contactPoints: [],
    };
    let joins = 0;
    const app = createTestApp({
      routes: routes({
        'POST /people': { status: 201, body: created },
        'POST /relationships': { status: 201, body: {} },
        'POST /me/agreements': STATEMENT_KEPT,
        'POST /households/{id}/members': () => {
          joins += 1;
          return joins === 1
            ? fakeResponse(503, apiErrorBody('SERVICE_UNAVAILABLE'))
            : fakeResponse(201, {});
        },
      }),
      toasts: true,
    });
    render(<AddChildScreen />, { wrapper: app.wrapper });
    await screen.findByTestId('add-child-submit');
    fireEvent.changeText(screen.getByLabelText('First name'), 'Sofia');
    pickDate(screen, 'Birth date', '2019-05-02');
    tickStatement();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add Sofia' })).toBeEnabled());
    await act(async () => {
      fireEvent.press(screen.getByRole('button', { name: 'Add Sofia' }));
    });
    await waitFor(() => expect(joins).toBe(1));
    expect(mockReplace).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.press(screen.getByRole('button', { name: 'Add Sofia' }));
    });
    // SPK-IAM-001: next comes who to call when no parent answers.
    await waitFor(() =>
      expect(mockReplace).toHaveBeenCalledWith({
        pathname: '/people/[id]/emergency-contacts',
        params: { id: created.id, after: 'added' },
      }),
    );
    const posts = app.fake.requests.filter((r) => r.method === 'POST').map((r) => r.route);
    expect(posts.filter((r) => r === '/people')).toHaveLength(1);
    expect(posts.filter((r) => r === '/relationships')).toHaveLength(1);
    expect(posts.filter((r) => r === '/me/agreements')).toHaveLength(1);
    expect(joins).toBe(2);
  });

  it('SPK-IAM-008 (Proposed): with person colours on, the next free colour is chosen, another can be picked, and it is stored with the child', async () => {
    const created = {
      id: '0192f1a0-0000-7000-8000-00000000b003',
      kind: 'child',
      givenName: 'Sofia',
      familyName: 'Ortiz',
      dateOfBirth: '2019-05-02',
      status: 'active',
      mergedIntoPersonId: null,
      revision: 1,
      createdAt: AT,
      updatedAt: AT,
      contactPoints: [],
      colour: 'teal',
    };
    const app = createTestApp({
      routes: routes({
        'GET /me/permissions': mePermissions({ enabled: ['person_colours'] }),
        'POST /people': { status: 201, body: created },
        'POST /relationships': { status: 201, body: {} },
        'POST /me/agreements': STATEMENT_KEPT,
        'POST /households/{id}/members': { status: 201, body: {} },
      }),
      toasts: true,
    });
    render(<AddChildScreen />, { wrapper: app.wrapper });
    const picker = await screen.findByTestId('add-child-colour');
    // "Choosing another colour · Proposed" is gone: the choice works.
    expect(screen.queryByText('Choosing another colour')).toBeNull();
    // Maya is pink and Leo blue, so orange is the next free one; theirs are named.
    await waitFor(() =>
      expect(within(picker).getByRole('radio', { name: 'Pink, used by Maya' })).toBeOnTheScreen(),
    );
    expect(within(picker).getByRole('radio', { name: 'Blue, used by Leo' })).toBeOnTheScreen();
    expect(within(picker).getByRole('radio', { name: 'Orange' })).toBeChecked();
    fireEvent.press(within(picker).getByRole('radio', { name: 'Teal' }));
    expect(within(picker).getByRole('radio', { name: 'Teal' })).toBeChecked();
    expect(within(picker).getByText(/^Teal\./)).toBeOnTheScreen();
    fireEvent.changeText(screen.getByLabelText('First name'), 'Sofia');
    pickDate(screen, 'Birth date', '2019-05-02');
    tickStatement();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add Sofia' })).toBeEnabled());
    await act(async () => {
      fireEvent.press(screen.getByRole('button', { name: 'Add Sofia' }));
    });
    // SPK-IAM-001: next comes who to call when no parent answers.
    await waitFor(() =>
      expect(mockReplace).toHaveBeenCalledWith({
        pathname: '/people/[id]/emergency-contacts',
        params: { id: created.id, after: 'added' },
      }),
    );
    const create = app.fake.requests.find((r) => r.route === '/people' && r.method === 'POST');
    expect(create?.body).toEqual({
      kind: 'child',
      givenName: 'Sofia',
      familyName: 'Ortiz',
      dateOfBirth: '2019-05-02',
      colour: 'teal',
    });
  });

  it('pure parts: who has each colour, and the next free one', () => {
    const used = coloursInUse([
      { givenName: 'Dana', self: true, slot: 'self' },
      { givenName: 'Maya', self: false, slot: 0 },
      { givenName: 'Leo', self: false, slot: 0 },
    ]);
    expect(used).toEqual({ pink: ['Maya', 'Leo'] });
    expect(nextFreeColour(used)).toBe('blue');
    expect(nextFreeColour({ pink: 1, blue: 1, orange: 1, teal: 1, purple: 1 })).toBe('pink');
  });

  it('labels the button with the typed name', () => {
    expect(addLabel('')).toBe('Add');
    expect(addLabel('  Sofia ')).toBe('Add Sofia');
  });
});
