/**
 * SCR-C-05 Facility pass (SPK-ENTRY-002, SPK-ENTRY-003, SPK-UX-002, §4.9, §4.13, §4.14, §4.15),
 * with the holder's own passes from GET /v1/me/passes (ENT-01): a revoked pass is detected and
 * passes whose reference is not on this device can be withdrawn.
 */
import { apiErrorBody, fakeResponse, type FakeHandler } from '@sportspark/api-client/testing';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import * as SecureStore from 'expo-secure-store';
import { AccessibilityInfo, StyleSheet, type TextStyle, type ViewStyle } from 'react-native';
import type { ReactNode } from 'react';
import { me, ok, SELF } from '../../../features/today/__tests__/fixtures';
import {
  createTestApp,
  dropAnswers,
  mePermissions,
  TEST_SESSION,
  waitForAbsent,
} from '../../../testing/test-app';
import {
  MemoryPassStore,
  PassStoreContext,
  SecurePassStore,
  passStorageKey,
  type StoredPass,
} from '../pass-store';
import {
  BROWSER_PASS_TEXT,
  BROWSER_PASS_TITLE,
  groupReference,
  referenceRuns,
  heldPassState,
  ISSUE_WITHHELD_LABEL,
  otherActivePasses,
  PassScreen,
  REPLACE_REASON,
  SYMBOL_NOTE,
  WITHDRAW_REASON,
} from '../PassScreen';
import {
  openSupportDetails,
  pullToRefresh,
  mockFontScale,
  truncatedTexts,
} from '../../../testing/ui-surfaces';
import { classicTheme } from '../../../ui/theme';
import { Path } from 'react-native-svg';
import { SYMBOL_LABEL } from '../PassCard';
import { qrMatrix, qrPath } from '../qr-code';

jest.mock('../../../features/today/device-time-zone', () => ({
  deviceTimeZone: () => 'America/Los_Angeles',
}));

jest.mock('expo-secure-store', () => {
  const values = new Map<string, string>();
  return {
    WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'WHEN_UNLOCKED_THIS_DEVICE_ONLY',
    getItemAsync: jest.fn(async (key: string) => values.get(key) ?? null),
    setItemAsync: jest.fn(async (key: string, value: string) => void values.set(key, value)),
    deleteItemAsync: jest.fn(async (key: string) => void values.delete(key)),
  };
});

const ACCOUNT = TEST_SESSION.accountId as string;
const PASS_ONE = '0192f1a0-0000-7000-8000-00000000aa01';
const PASS_TWO = '0192f1a0-0000-7000-8000-00000000aa02';
const REF_ONE = 'spk_AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHH';
const REF_TWO = 'spk_ZZZZYYYYXXXXWWWWVVVVUUUUTTTTSSSS';

function issued(id: string, reference: string) {
  return {
    pass: {
      id,
      holderKind: 'person',
      holderPersonId: SELF,
      holderHouseholdId: null,
      status: 'active',
      issuedAt: '2026-10-24T11:00:00.000Z',
      revokedAt: null,
      revokedReason: null,
      revision: 1,
    },
    reference,
  };
}

/** A row of GET /v1/me/passes: state and dates, never the reference (MyPass). */
function listed(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    holderKind: 'person',
    holderPersonId: SELF,
    status: 'active',
    issuedAt: '2026-10-22T17:00:00.000Z',
    revokedAt: null,
    revokedReason: null,
    referenceAvailable: false,
    revision: 1,
    ...overrides,
  };
}

const myPasses = (...rows: unknown[]): FakeHandler => ok(rows);

/** Opens the pass's "More" fold, where "Replace pass" and the scanner note are (ADR-008). */
async function openMore() {
  fireEvent.press(await screen.findByRole('button', { name: 'More' }));
}

const STORED: StoredPass = {
  passId: PASS_ONE,
  reference: REF_ONE,
  issuedAt: '2026-10-22T17:00:00.000Z',
  revision: 1,
};

function setup(
  routes: Record<string, FakeHandler>,
  options: {
    stored?: StoredPass;
    reachable?: boolean;
    now?: () => Date;
    /** Requests whose answer is lost after the fake API recorded them (`dropAnswers`). */
    drop?: { method: string; url: RegExp };
    /** False as in a browser, which keeps no pass (ADR-010). */
    keeps?: boolean;
  } = {},
) {
  const store = new MemoryPassStore(options.keeps);
  if (options.stored) store.values.set(ACCOUNT, options.stored);
  const app = createTestApp({ routes, reachable: options.reachable, now: options.now });
  if (options.drop) dropAnswers(app, options.drop.method, options.drop.url);
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <app.wrapper>
      <PassStoreContext.Provider value={store}>{children}</PassStoreContext.Provider>
    </app.wrapper>
  );
  render(<PassScreen />, { wrapper: Wrapper });
  return { app, store };
}

describe('SCR-C-05 PassScreen', () => {
  it('ADR-010: a browser keeps no pass, says so, and never promises one without a connection', async () => {
    setup(
      {
        'GET /me': ok(me()),
        'GET /me/passes': myPasses(),
        'POST /passes': { status: 201, body: issued(PASS_ONE, REF_ONE) },
      },
      { keeps: false },
    );
    expect(await screen.findByRole('header', { name: BROWSER_PASS_TITLE })).toBeOnTheScreen();
    expect(screen.getByText(BROWSER_PASS_TEXT)).toBeOnTheScreen();
    fireEvent.press(await screen.findByRole('button', { name: 'Get my pass' }));
    expect(await screen.findByText(groupReference(REF_ONE))).toBeOnTheScreen();
    expect(screen.getByText('Show at the front desk')).toBeOnTheScreen();
    expect(screen.queryByText(/Works offline/)).toBeNull();
  });

  it('SPK-ENTRY-002: issues a personal pass and shows only the opaque reference, kept on this device', async () => {
    const { app, store } = setup({
      'GET /me': ok(me()),
      'GET /me/passes': myPasses(),
      'POST /passes': { status: 201, body: issued(PASS_ONE, REF_ONE) },
    });
    expect(await screen.findByRole('header', { name: 'No pass on this device' })).toBeOnTheScreen();
    fireEvent.press(await screen.findByRole('button', { name: 'Get my pass' }));

    expect(await screen.findByText(groupReference(REF_ONE))).toBeOnTheScreen();
    expect(screen.getByLabelText(/^Facility pass reference: /)).toBeOnTheScreen();
    const post = app.fake.requests.find((r) => r.route === '/passes');
    expect(post?.body).toEqual({ holder: { kind: 'person', personId: SELF } });
    expect(post?.headers['idempotency-key']).toMatch(/^key-/);
    expect(await store.load(ACCOUNT)).toEqual({
      passId: PASS_ONE,
      reference: REF_ONE,
      issuedAt: '2026-10-24T11:00:00.000Z',
      revision: 1,
      pendingRevoke: null,
    });
    // No name, household or child detail anywhere on the pass (§4.14).
    expect(screen.queryByText(/Alex|Morgan/)).toBeNull();
    // SPK-UX-011: with the symbol off, "More" says nothing about a code that is not there.
    await openMore();
    expect(screen.queryByText(/scannable/i)).toBeNull();
  });

  it('§4.15: offline, shows the stored pass with its age and says the desk may refuse it if revoked', async () => {
    const { app } = setup({ 'GET /me': ok(me()) }, { stored: STORED, reachable: false });
    expect(await screen.findByText(groupReference(REF_ONE))).toBeOnTheScreen();
    expect(screen.getByText(/^Issued Thu, Oct 22, 10:00 AM PDT \(1 day ago\)\./)).toBeOnTheScreen();
    expect(screen.getByLabelText('Shown from this device')).toBeOnTheScreen();
    expect(screen.getByText(/may refuse it if it was revoked/)).toBeOnTheScreen();
    expect(app.fake.requests).toHaveLength(0);
  });

  it('replaces a pass: issues the new one first, then revokes the old with reason and expected revision', async () => {
    const { app, store } = setup(
      {
        'GET /me': ok(me()),
        'GET /me/passes': myPasses(listed(PASS_ONE)),
        'POST /passes': { status: 201, body: issued(PASS_TWO, REF_TWO) },
        'POST /passes/{id}/revoke': ok({ ...issued(PASS_ONE, REF_ONE).pass, status: 'revoked' }),
      },
      { stored: STORED },
    );
    await openMore();
    fireEvent.press(await screen.findByRole('button', { name: 'Replace pass' }));
    expect(screen.getByText(/the current one stops working/)).toBeOnTheScreen();
    fireEvent.press(screen.getByRole('button', { name: 'Replace' }));
    expect(await screen.findByText(groupReference(REF_TWO))).toBeOnTheScreen();
    const routes = app.fake.requests.map((r) => r.route);
    expect(routes.indexOf('/passes')).toBeLessThan(routes.indexOf('/passes/{id}/revoke'));
    const revoke = app.fake.requests.find((r) => r.route === '/passes/{id}/revoke');
    expect(revoke?.params.id).toBe(PASS_ONE);
    expect(revoke?.body).toEqual({ reason: REPLACE_REASON, expectedRevision: 1 });
    expect((await store.load(ACCOUNT))?.passId).toBe(PASS_TWO);
    expect(screen.queryByTestId('pass-revoke-problem')).toBeNull();
  });

  it('keeps the new pass and says the old one may still be active when revoking fails', async () => {
    setup(
      {
        'GET /me': ok(me()),
        'POST /passes': { status: 201, body: issued(PASS_TWO, REF_TWO) },
        'POST /passes/{id}/revoke': () =>
          fakeResponse(503, apiErrorBody('INTEGRATION_UNAVAILABLE', { nextAction: 'retry_later' })),
      },
      { stored: STORED },
    );
    await openMore();
    fireEvent.press(await screen.findByRole('button', { name: 'Replace pass' }));
    fireEvent.press(screen.getByRole('button', { name: 'Replace' }));
    expect(await screen.findByLabelText('Previous pass may still be active')).toBeOnTheScreen();
    // The code is in the "Details for support" fold (PA-11).
    await openSupportDetails(screen);
    expect(screen.getByText('Error code: INTEGRATION_UNAVAILABLE')).toBeOnTheScreen();
    expect(screen.getByText(groupReference(REF_TWO))).toBeOnTheScreen();
  });

  it('§4.9: an unconfirmed revoke (no answer) offers Try again, which resends the same revoke with the same key', async () => {
    let revokes = 0;
    const { app, store } = setup(
      {
        'GET /me': ok(me()),
        'POST /passes': { status: 201, body: issued(PASS_TWO, REF_TWO) },
        'POST /passes/{id}/revoke': () => {
          revokes += 1;
          if (revokes === 1) throw new TypeError('Network request failed');
          return fakeResponse(200, { ...issued(PASS_ONE, REF_ONE).pass, status: 'revoked' });
        },
      },
      { stored: STORED },
    );
    await openMore();
    fireEvent.press(await screen.findByRole('button', { name: 'Replace pass' }));
    fireEvent.press(screen.getByRole('button', { name: 'Replace' }));
    expect(
      await screen.findByText(/We could not confirm the previous pass was withdrawn/),
    ).toBeOnTheScreen();
    expect((await store.load(ACCOUNT))?.pendingRevoke).toEqual({ passId: PASS_ONE, revision: 1 });
    await act(async () => {
      fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
    });
    const sent = app.fake.requests.filter((r) => r.route === '/passes/{id}/revoke');
    expect(sent).toHaveLength(2);
    expect(sent[1]?.headers['idempotency-key']).toBe(sent[0]?.headers['idempotency-key']);
    expect(sent[1]?.body).toEqual(sent[0]?.body);
    expect(screen.queryByTestId('pass-revoke-unconfirmed')).toBeNull();
    expect((await store.load(ACCOUNT))?.pendingRevoke).toBeNull();
  });

  it('§4.9: a replace whose withdrawal of the previous pass committed with its answer lost reads "This may already have been done", never "still active"; Reload settles it from the list', async () => {
    let revoked = false;
    const { store } = setup(
      {
        'GET /me': ok(me()),
        'GET /me/passes': () =>
          fakeResponse(200, [
            listed(PASS_ONE, revoked ? { status: 'revoked', revision: 2 } : {}),
            listed(PASS_TWO, { issuedAt: '2026-10-24T11:00:00.000Z' }),
          ]),
        'POST /passes': { status: 201, body: issued(PASS_TWO, REF_TWO) },
        'POST /passes/{id}/revoke': () => {
          revoked = true;
          return fakeResponse(
            409,
            apiErrorBody('IDEMPOTENCY_OUTCOME_UNAVAILABLE', { nextAction: 'reload_current_state' }),
          );
        },
      },
      { stored: STORED },
    );
    await openMore();
    fireEvent.press(await screen.findByRole('button', { name: 'Replace pass' }));
    fireEvent.press(screen.getByRole('button', { name: 'Replace' }));
    const lost = await screen.findByTestId('pass-revoke-outcome-lost');
    expect(within(lost).getByLabelText('This may already have been done')).toBeOnTheScreen();
    expect(
      within(lost).getByText(/the withdrawal of your previous pass may already/),
    ).toBeOnTheScreen();
    expect(screen.queryByLabelText('Previous pass still active')).toBeNull();
    expect(screen.queryByText(/Ask the front desk to revoke it/)).toBeNull();
    // The pending withdrawal is kept (and its key) until the list says the pass is revoked.
    expect((await store.load(ACCOUNT))?.pendingRevoke).toEqual({ passId: PASS_ONE, revision: 1 });
    expect(AccessibilityInfo.announceForAccessibilityWithOptions).toHaveBeenCalledWith(
      expect.stringMatching(/^This may already have been done\./),
      { queue: true },
    );
    await act(async () => {
      fireEvent.press(within(lost).getByRole('button', { name: 'Reload' }));
    });
    await waitForAbsent(() => screen.queryByTestId('pass-revoke-outcome-lost'));
    expect((await store.load(ACCOUNT))?.pendingRevoke).toBeNull();
    expect(screen.getByText(groupReference(REF_TWO))).toBeOnTheScreen();
  });

  it('SPK-UX-009: a withdrawal of the previous pass that is refused is announced as "Previous pass still active"', async () => {
    setup(
      {
        'GET /me': ok(me()),
        'POST /passes': { status: 201, body: issued(PASS_TWO, REF_TWO) },
        'POST /passes/{id}/revoke': () =>
          fakeResponse(403, apiErrorBody('ACCESS_DENIED', { nextAction: 'contact_support' })),
      },
      { stored: STORED },
    );
    await openMore();
    fireEvent.press(await screen.findByRole('button', { name: 'Replace pass' }));
    fireEvent.press(screen.getByRole('button', { name: 'Replace' }));
    expect(await screen.findByTestId('pass-revoke-problem')).toBeOnTheScreen();
    expect(AccessibilityInfo.announceForAccessibilityWithOptions).toHaveBeenCalledWith(
      'Previous pass still active. Your new pass is ready, but the previous one could not be withdrawn. Ask the front desk to revoke it.',
      { queue: true },
    );
  });

  it('never revokes the previous pass when the new one could not be saved on the device', async () => {
    const { app, store } = setup(
      {
        'GET /me': ok(me()),
        'POST /passes': { status: 201, body: issued(PASS_TWO, REF_TWO) },
        'POST /passes/{id}/revoke': ok({ ...issued(PASS_ONE, REF_ONE).pass, status: 'revoked' }),
      },
      { stored: STORED },
    );
    store.save = jest.fn(async () => {
      throw new Error('keychain locked');
    });
    await openMore();
    fireEvent.press(await screen.findByRole('button', { name: 'Replace pass' }));
    await act(async () => {
      fireEvent.press(screen.getByRole('button', { name: 'Replace' }));
    });
    expect(
      await screen.findByText(/your previous pass was kept and\s+still works/),
    ).toBeOnTheScreen();
    expect(app.fake.requests.filter((r) => r.route === '/passes/{id}/revoke')).toHaveLength(0);
  });

  it('§4.14: a session without an account id never reads or writes a shared pass key', async () => {
    const store = new MemoryPassStore();
    store.values.set('account', STORED);
    const app = createTestApp({
      session: { ...TEST_SESSION, accountId: null },
      routes: { 'GET /me': ok({ ...me(), principal: { ...me().principal, accountId: null } }) },
    });
    const Wrapper = ({ children }: { children: ReactNode }) => (
      <app.wrapper>
        <PassStoreContext.Provider value={store}>{children}</PassStoreContext.Provider>
      </app.wrapper>
    );
    render(<PassScreen />, { wrapper: Wrapper });
    expect(await screen.findByLabelText('Pass unavailable')).toBeOnTheScreen();
    expect(screen.queryByText(groupReference(REF_ONE))).toBeNull();
  });

  it('SPK-UX-009: screen readers hear the reference itself, spelled out', async () => {
    setup({ 'GET /me': ok(me()) }, { stored: STORED });
    const reference = await screen.findByTestId('pass-reference');
    const label = String(reference.props.accessibilityLabel);
    expect(label).toContain(groupReference(REF_ONE).split('').join(' '));
  });

  it('§4.9: a 503 INTEGRATION_UNAVAILABLE is "No answer yet"; "Check again" reuses the idempotency key, so one pass is issued', async () => {
    let calls = 0;
    const { app } = setup({
      'GET /me': ok(me()),
      'POST /passes': () => {
        calls += 1;
        return calls === 1
          ? fakeResponse(
              503,
              apiErrorBody('INTEGRATION_UNAVAILABLE', {
                nextAction: 'retry_later',
                correlationId: 'corr-pass',
              }),
            )
          : fakeResponse(201, issued(PASS_ONE, REF_ONE));
      },
    });
    fireEvent.press(await screen.findByRole('button', { name: 'Get my pass' }));
    await openSupportDetails(screen);
    expect(await screen.findByText('Error code: INTEGRATION_UNAVAILABLE')).toBeOnTheScreen();
    expect(await screen.findByText('Reference: corr-pass')).toBeOnTheScreen();
    // A 5xx may follow a committed issue (mayHaveTakenEffect): never "Something went wrong".
    expect(
      screen.getByLabelText('No answer yet: this may already have been recorded'),
    ).toBeOnTheScreen();
    expect(screen.queryByLabelText('Something went wrong')).toBeNull();
    fireEvent.press(screen.getByRole('button', { name: 'Check again' }));
    expect(await screen.findByText(groupReference(REF_ONE))).toBeOnTheScreen();
    const posts = app.fake.requests.filter((r) => r.route === '/passes');
    expect(posts).toHaveLength(2);
    expect(posts[0]?.headers['idempotency-key']).toBe(posts[1]?.headers['idempotency-key']);
  });

  it('SPK-UX-008 / §4.9, §4.14: an issue whose answer was lost reads "No answer yet"; "Check again" under the same key gets IDEMPOTENCY_SECRET_WITHHELD, read as issued with its reference not shown again, and the pass is listed to withdraw', async () => {
    let issues = 0;
    let passes: unknown[] = [];
    const { app, store } = setup(
      {
        'GET /me': ok(me()),
        'GET /me/passes': () => fakeResponse(200, passes),
        'POST /passes': () => {
          issues += 1;
          if (issues === 1) {
            // The pass is issued, and the answer carrying its reference is lost (below).
            passes = [listed(PASS_ONE, { issuedAt: '2026-10-24T11:00:00.000Z' })];
            return fakeResponse(201, issued(PASS_ONE, REF_ONE));
          }
          // The replay: the reference is a one-time secret and never rests in the idempotency
          // store, so the API names the pass without it (SPK-ENTRY-002, §4.14).
          return fakeResponse(
            409,
            apiErrorBody('IDEMPOTENCY_SECRET_WITHHELD', {
              message: 'The request succeeded; its one-time secret is not shown again.',
              nextAction: 'revoke_and_reissue',
              details: { resourceId: PASS_ONE },
            }),
          );
        },
      },
      { drop: { method: 'POST', url: /\/passes$/ } },
    );
    fireEvent.press(await screen.findByRole('button', { name: 'Get my pass' }));
    expect(
      await screen.findByLabelText('No answer yet: this may already have been recorded'),
    ).toBeOnTheScreen();
    expect(screen.queryByLabelText('Something went wrong')).toBeNull();
    // Nothing was saved from a request without an answer.
    expect(store.values.get(ACCOUNT)).toBeUndefined();
    fireEvent.press(screen.getByRole('button', { name: 'Check again' }));
    expect(await screen.findByLabelText(ISSUE_WITHHELD_LABEL)).toBeOnTheScreen();
    expect(screen.queryByLabelText('Done, but the link cannot be shown again')).toBeNull();
    expect(
      screen.getByText(/It is listed under "Other active passes": withdraw it there/),
    ).toBeOnTheScreen();
    expect(store.values.get(ACCOUNT)).toBeUndefined();
    // The passes are read again, so the pass it made can be withdrawn.
    const row = await screen.findByTestId(`pass-other-${PASS_ONE}`);
    expect(within(row).getByRole('button', { name: 'Withdraw this pass' })).toBeOnTheScreen();
    expect(AccessibilityInfo.announceForAccessibilityWithOptions).toHaveBeenCalledWith(
      expect.stringMatching(/^Pass issued, but its reference cannot be shown again\./),
      { queue: true },
    );
    const keys = app.fake.requests
      .filter((r) => r.route === '/passes')
      .map((r) => r.headers['idempotency-key']);
    expect(keys).toEqual(['key-00000001', 'key-00000001']);
  });

  it('SPK-UX-008 / §4.9: an issue answered IDEMPOTENCY_OUTCOME_UNAVAILABLE reads "This may already have been done" with "Reload", which reads the passes again', async () => {
    const { app } = setup({
      'GET /me': ok(me()),
      'GET /me/passes': myPasses(),
      'POST /passes': () =>
        fakeResponse(
          409,
          apiErrorBody('IDEMPOTENCY_OUTCOME_UNAVAILABLE', {
            nextAction: 'reload_current_state',
            correlationId: 'corr-lost',
          }),
        ),
    });
    fireEvent.press(await screen.findByRole('button', { name: 'Get my pass' }));
    expect(await screen.findByLabelText('This may already have been done')).toBeOnTheScreen();
    expect(screen.queryByLabelText('Something went wrong')).toBeNull();
    const reads = app.fake.requests.filter((r) => r.route === '/me/passes').length;
    fireEvent.press(screen.getByRole('button', { name: 'Reload' }));
    await waitFor(() =>
      expect(app.fake.requests.filter((r) => r.route === '/me/passes').length).toBeGreaterThan(
        reads,
      ),
    );
  });

  it('shows a denied issue as "Pass not available", without the code, and an unlinked account as not available', async () => {
    setup({
      'GET /me': ok(me()),
      'POST /passes': () => fakeResponse(403, apiErrorBody('ACCESS_DENIED')),
    });
    fireEvent.press(await screen.findByRole('button', { name: 'Get my pass' }));
    expect(await screen.findByLabelText('Pass not available')).toBeOnTheScreen();
    expect(screen.queryByText(/ACCESS_DENIED/)).toBeNull();

    screen.unmount();
    const unlinked = me();
    unlinked.principal.personId = null as unknown as string;
    setup({ 'GET /me': ok(unlinked) });
    expect(
      await screen.findByText(/needs your account to be linked to a person/),
    ).toBeOnTheScreen();
    expect(screen.queryByRole('button', { name: 'Get my pass' })).toBeNull();
  });

  it('disables getting a pass offline and says it needs a connection', async () => {
    const { app } = setup({ 'GET /me': ok(me()) });
    expect(await screen.findByRole('button', { name: 'Get my pass' })).toBeEnabled();
    act(() => app.sources.setReachable(false));
    expect(screen.getByRole('button', { name: 'Get my pass' })).toBeDisabled();
    expect(screen.getByText('Getting or replacing a pass needs a connection.')).toBeOnTheScreen();
    expect(app.fake.requests.filter((r) => r.method === 'POST')).toHaveLength(0);
  });
});

describe('SCR-C-05 the pass card (ADR-008, PA-11)', () => {
  it('SPK-UX-009 200% text: the reference, where to show it and the issue time are whole', async () => {
    const fontScale = mockFontScale(2);
    setup(
      { 'GET /me': ok(me()), 'GET /me/passes': myPasses(listed(PASS_ONE)) },
      { stored: STORED },
    );
    expect(await screen.findByText(groupReference(REF_ONE))).toBeOnTheScreen();
    expect(screen.getByText('Works offline · show at the front desk')).toBeOnTheScreen();
    expect(truncatedTexts(screen)).toEqual([]);
    fontScale.mockRestore();
  });

  it('handoff 1j, SPK-ENTRY-002: the full-screen night pass: title and ✕, the reference in groups of four, monospace, digits in floodlight, no stand-in for a code, "Works offline · show at the front desk"', async () => {
    setup(
      { 'GET /me': ok(me()), 'GET /me/passes': myPasses(listed(PASS_ONE)) },
      { stored: STORED },
    );
    const reference = await screen.findByText(groupReference(REF_ONE));
    const style = StyleSheet.flatten(reference.props.style) as TextStyle;
    expect(style.fontVariant).toEqual(['tabular-nums']);
    expect(style.fontSize).toBeGreaterThanOrEqual(26);
    // A monospaced face (distinct l, I, 1 and O, 0), in groups of four; the digits stand out.
    expect(style.fontFamily).toBe('Menlo');
    expect(groupReference('spp_OQ0lI1x')).toBe('spp_ OQ0l I1x');
    expect(referenceRuns('OQ0l')).toEqual([
      ['OQ', false],
      ['0', true],
      ['l', false],
    ]);
    expect(screen.getByRole('header', { name: 'Facility pass' })).toBeOnTheScreen();
    expect(screen.getByRole('button', { name: 'Close' })).toBeOnTheScreen();
    const page = StyleSheet.flatten(screen.getByTestId('pass-content').props.style) as ViewStyle;
    expect(page.backgroundColor).toBe(classicTheme.colors.night);
    const card = screen.getByTestId('pass-card');
    // SPK-UX-011: nothing that looks like a working code, and no note about one.
    expect(screen.queryByTestId('pass-code-area')).toBeNull();
    expect(within(card).queryByText(/scannable|proposed/i)).toBeNull();
    expect(within(screen.getByTestId('pass-words')).getByTestId('pass-issued')).toHaveTextContent(
      'Issued Thu, Oct 22, 10:00 AM PDT (1 day ago).',
    );
    expect(screen.getByText('Works offline · show at the front desk')).toBeOnTheScreen();
    // Nothing on the card names a holder who has no household to choose from (SPK-ENTRY-002).
    expect(within(card).queryByText(/Alex|Morgan/)).toBeNull();
  });

  it('SPK-ENTRY-002: "Replace pass" and the scanner note are behind the "More" fold, closed at first', async () => {
    const { app } = setup(
      { 'GET /me': ok(me()), 'GET /me/passes': myPasses(listed(PASS_ONE)) },
      { stored: STORED },
    );
    const more = await screen.findByRole('button', { name: 'More' });
    expect(more).toHaveProp('accessibilityState', expect.objectContaining({ expanded: false }));
    expect(screen.queryByRole('button', { name: 'Replace pass' })).toBeNull();
    fireEvent.press(more);
    expect(screen.getByRole('button', { name: 'More' })).toHaveProp(
      'accessibilityState',
      expect.objectContaining({ expanded: true }),
    );
    expect(screen.getByRole('button', { name: 'Replace pass' })).toBeOnTheScreen();
    expect(
      screen.getByText(
        'The pass carries no name or family details. At the front desk, staff choose who is arriving.',
      ),
    ).toBeOnTheScreen();
    // Opening the fold sends nothing.
    expect(app.fake.requests.filter((r) => r.method === 'POST')).toHaveLength(0);
  });

  it('SPK-ENTRY-002: with no pass on this device, says so on the card and offers "Get my pass"', async () => {
    setup({ 'GET /me': ok(me()), 'GET /me/passes': myPasses() });
    expect(await screen.findByRole('header', { name: 'No pass on this device' })).toBeOnTheScreen();
    expect(
      screen.getByText(
        'Get your own pass to show at the front desk. A pass for your whole family comes from the front desk.',
      ),
    ).toBeOnTheScreen();
    expect(screen.getByRole('button', { name: 'Get my pass' })).toBeOnTheScreen();
    expect(screen.queryByRole('button', { name: 'More' })).toBeNull();
  });

  it('SPK-UX-008: pull to refresh reads the passes again', async () => {
    const { app } = setup(
      { 'GET /me': ok(me()), 'GET /me/passes': myPasses(listed(PASS_ONE)) },
      { stored: STORED },
    );
    await screen.findByLabelText('Active');
    const reads = app.fake.requests.filter((r) => r.route === '/me/passes').length;
    await pullToRefresh(screen);
    await waitFor(() =>
      expect(app.fake.requests.filter((r) => r.route === '/me/passes').length).toBeGreaterThan(
        reads,
      ),
    );
    expect(screen.getByText(groupReference(REF_ONE))).toBeOnTheScreen();
  });
});

describe('handoff M 1j the scannable symbol (SPK-ENTRY-010 Proposed, PA-22, capability pass_symbol)', () => {
  const on = { 'GET /me/permissions': mePermissions({ enabled: ['pass_symbol'] }) };

  it('with the switch on, the card draws the symbol of the reference and nothing else, named for screen readers; the reference stays under it', async () => {
    const { app, store } = setup(
      { 'GET /me': ok(me()), 'GET /me/passes': myPasses(listed(PASS_ONE)), ...on },
      { stored: STORED },
    );
    const symbol = await screen.findByTestId('pass-symbol');
    expect(symbol).toHaveProp('accessibilityRole', 'image');
    expect(symbol).toHaveProp('accessibilityLabel', SYMBOL_LABEL);
    // Exactly the encoder's drawing of the stored reference (the encoder's own test decodes it).
    expect(within(symbol).UNSAFE_getByType(Path).props.d).toBe(qrPath(qrMatrix(REF_ONE), 4));
    expect(within(symbol).UNSAFE_getByType(Path).props.fill).toBe(classicTheme.colors.night);
    const card = screen.getByTestId('pass-card');
    expect(within(card).queryByText(/proposed/i)).toBeNull();
    expect(screen.getByText(groupReference(REF_ONE))).toBeOnTheScreen();
    // The symbol is made on the device: only reads were sent, and the reference left in none.
    expect(app.fake.requests.every((r) => r.method === 'GET')).toBe(true);
    expect(JSON.stringify(app.fake.requests)).not.toContain(REF_ONE);
    // The switch's last known state is kept with the pass, for offline.
    await waitFor(() => expect(store.values.get(ACCOUNT)).toEqual({ ...STORED, symbol: true }));
    await openMore();
    expect(screen.getByTestId('pass-symbol-note')).toHaveTextContent(SYMBOL_NOTE);
  });

  it('§4.15: offline, a pass last seen with the switch on still shows its symbol, with no request', async () => {
    const { app } = setup(
      { 'GET /me': ok(me()) },
      { stored: { ...STORED, symbol: true }, reachable: false },
    );
    expect(await screen.findByTestId('pass-symbol')).toBeOnTheScreen();
    expect(screen.getByText(groupReference(REF_ONE))).toBeOnTheScreen();
    expect(app.fake.requests).toHaveLength(0);
  });

  it('with the switch off, the pass is the reference alone, and a remembered "on" is forgotten', async () => {
    const { store } = setup(
      { 'GET /me': ok(me()), 'GET /me/passes': myPasses(listed(PASS_ONE)) },
      { stored: { ...STORED, symbol: true } },
    );
    await waitFor(() => expect(store.values.get(ACCOUNT)).toEqual(STORED));
    expect(screen.queryByTestId('pass-symbol')).toBeNull();
    expect(screen.queryByTestId('pass-code-area')).toBeNull();
    await openMore();
    expect(screen.queryByText(/scannable/i)).toBeNull();
  });
});

describe('SCR-C-05 pass state from GET /v1/me/passes (ENT-01)', () => {
  it('SPK-ENTRY-002: says the pass on this device is active, with when it was checked', async () => {
    const { app } = setup(
      { 'GET /me': ok(me()), 'GET /me/passes': myPasses(listed(PASS_ONE)) },
      {
        stored: STORED,
      },
    );
    expect(await screen.findByTestId('pass-state')).toHaveProp('accessibilityLabel', 'Active');
    expect(screen.getByText('Checked just now.')).toBeOnTheScreen();
    expect(screen.getByText(groupReference(REF_ONE))).toBeOnTheScreen();
    // The reference never travels: the read has no query and the list carries none.
    const read = app.fake.requests.find((r) => r.route === '/me/passes');
    expect(read?.query).toEqual({});
    expect(screen.queryByTestId('pass-others')).toBeNull();
  });

  it('SPK-ENTRY-002: a pass staff revoked is shown as revoked, its reference is no longer offered, and a new pass is issued without revoking anything', async () => {
    let passes: unknown[] = [
      listed(PASS_ONE, { status: 'revoked', revokedAt: '2026-10-23T18:00:00.000Z', revision: 2 }),
    ];
    const { app, store } = setup(
      {
        'GET /me': ok(me()),
        'GET /me/passes': () => fakeResponse(200, passes),
        'POST /passes': () => {
          passes = [listed(PASS_TWO, { issuedAt: '2026-10-24T11:00:00.000Z' }), ...passes];
          return fakeResponse(201, issued(PASS_TWO, REF_TWO));
        },
      },
      { stored: STORED },
    );
    expect(await screen.findByLabelText('Pass revoked')).toBeOnTheScreen();
    expect(
      screen.getByText(
        /withdrawn on Fri, Oct 23, 11:00 AM PDT, so the front\s+desk will not accept it/,
      ),
    ).toBeOnTheScreen();
    // No staff reason is shown (the API withholds it) and the dead reference is not offered.
    expect(screen.queryByText(groupReference(REF_ONE))).toBeNull();
    expect(screen.queryByRole('button', { name: 'Replace pass' })).toBeNull();
    // Nothing to replace: a revoked pass has no "More" fold either.
    expect(screen.queryByRole('button', { name: 'More' })).toBeNull();

    fireEvent.press(screen.getByRole('button', { name: 'Get a new pass' }));
    expect(await screen.findByText(groupReference(REF_TWO))).toBeOnTheScreen();
    expect(app.fake.requests.filter((r) => r.route === '/passes/{id}/revoke')).toHaveLength(0);
    expect((await store.load(ACCOUNT))?.pendingRevoke).toBeNull();
    // The list is read again after the issue and the new pass shows as active.
    await waitFor(() =>
      expect(screen.getByTestId('pass-state')).toHaveProp('accessibilityLabel', 'Active'),
    );
  });

  it('§4.9: replacing sends the revision the API lists now for the old pass', async () => {
    const { app } = setup(
      {
        'GET /me': ok(me()),
        'GET /me/passes': myPasses(listed(PASS_ONE, { revision: 3 })),
        'POST /passes': { status: 201, body: issued(PASS_TWO, REF_TWO) },
        'POST /passes/{id}/revoke': ok({ ...issued(PASS_ONE, REF_ONE).pass, status: 'revoked' }),
      },
      { stored: STORED },
    );
    await screen.findByLabelText('Active');
    await openMore();
    fireEvent.press(screen.getByRole('button', { name: 'Replace pass' }));
    fireEvent.press(screen.getByRole('button', { name: 'Replace' }));
    expect(await screen.findByText(groupReference(REF_TWO))).toBeOnTheScreen();
    await waitFor(() =>
      expect(app.fake.requests.find((r) => r.route === '/passes/{id}/revoke')?.body).toEqual({
        reason: REPLACE_REASON,
        expectedRevision: 3,
      }),
    );
  });

  it('after a reinstall, lists the active pass whose reference is not on this device and withdraws it with reason and revision', async () => {
    const { app } = setup({
      'GET /me': ok(me()),
      // The list keeps the pass, so its row stays to show the outcome (the re-read is covered by
      // "a withdrawn pass shows only Withdrawn").
      'GET /me/passes': myPasses(listed(PASS_ONE, { revision: 4 })),
      'POST /passes/{id}/revoke': () =>
        fakeResponse(200, { ...issued(PASS_ONE, REF_ONE).pass, status: 'revoked' }),
    });
    const others = await screen.findByTestId('pass-others');
    expect(within(others).getByRole('header', { name: 'Other active passes' })).toBeOnTheScreen();
    expect(within(others).getByText(/its reference is not on this device/)).toBeOnTheScreen();
    expect(within(others).getByText('Pass issued Thu, Oct 22, 10:00 AM PDT')).toBeOnTheScreen();
    // Nothing is withdrawn without asking.
    fireEvent.press(within(others).getByRole('button', { name: 'Withdraw this pass' }));
    expect(app.fake.requests.filter((r) => r.method === 'POST')).toHaveLength(0);
    fireEvent.press(within(others).getByRole('button', { name: 'Withdraw' }));
    const row = within(others).getByTestId(`pass-other-${PASS_ONE}`);
    expect(await within(row).findByLabelText('Withdrawn')).toBeOnTheScreen();
    const revoke = app.fake.requests.find((r) => r.route === '/passes/{id}/revoke');
    expect(revoke?.params.id).toBe(PASS_ONE);
    expect(revoke?.body).toEqual({ reason: WITHDRAW_REASON, expectedRevision: 4 });
    expect(revoke?.headers['idempotency-key']).toMatch(/^key-/);
    // Getting a new pass stays available.
    expect(screen.getByRole('button', { name: 'Get my pass' })).toBeOnTheScreen();
  });

  it('a withdrawn pass shows only "Withdrawn", never also "Active", even when the list cannot be read again', async () => {
    let calls = 0;
    setup({
      'GET /me': ok(me()),
      'GET /me/passes': () => {
        calls += 1;
        // The re-read after the withdrawal fails (for example the connection dropped).
        return calls === 1
          ? fakeResponse(200, [listed(PASS_ONE, { revision: 4 })])
          : fakeResponse(503, apiErrorBody('INTEGRATION_UNAVAILABLE'));
      },
      'POST /passes/{id}/revoke': () =>
        fakeResponse(200, { ...issued(PASS_ONE, REF_ONE).pass, status: 'revoked' }),
    });
    const row = await screen.findByTestId(`pass-other-${PASS_ONE}`);
    expect(within(row).getByLabelText('Active')).toBeOnTheScreen();
    fireEvent.press(within(row).getByRole('button', { name: 'Withdraw this pass' }));
    fireEvent.press(within(row).getByRole('button', { name: 'Withdraw' }));
    expect(await within(row).findByLabelText('Withdrawn')).toBeOnTheScreen();
    await waitFor(() => expect(calls).toBeGreaterThan(1));
    expect(within(row).queryByLabelText('Active')).toBeNull();
  });

  it('SPK-UX-008 / §4.9: a withdrawal whose answer was lost reads "No answer yet"; "Check again" resends it under the same key', async () => {
    const { app } = setup(
      {
        'GET /me': ok(me()),
        // The list keeps the pass, so its row stays to show the outcome of "Check again".
        'GET /me/passes': myPasses(listed(PASS_ONE, { revision: 4 })),
        'POST /passes/{id}/revoke': () =>
          fakeResponse(200, { ...issued(PASS_ONE, REF_ONE).pass, status: 'revoked' }),
      },
      { drop: { method: 'POST', url: /\/revoke$/ } },
    );
    const row = await screen.findByTestId(`pass-other-${PASS_ONE}`);
    fireEvent.press(within(row).getByRole('button', { name: 'Withdraw this pass' }));
    fireEvent.press(within(row).getByRole('button', { name: 'Withdraw' }));
    expect(
      await within(row).findByLabelText('No answer yet: this may already have been recorded'),
    ).toBeOnTheScreen();
    expect(within(row).queryByLabelText('Something went wrong')).toBeNull();
    fireEvent.press(within(row).getByRole('button', { name: 'Check again' }));
    expect(await within(row).findByLabelText('Withdrawn')).toBeOnTheScreen();
    const revokes = app.fake.requests.filter((r) => r.route === '/passes/{id}/revoke');
    expect(revokes.map((r) => r.headers['idempotency-key'])).toEqual([
      'key-00000001',
      'key-00000001',
    ]);
    expect(revokes[1]?.body).toEqual({ reason: WITHDRAW_REASON, expectedRevision: 4 });
  });

  it('a withdrawal answered STALE_REVISION shows the code with "Reload", which reads the list again', async () => {
    const { app } = setup({
      'GET /me': ok(me()),
      'GET /me/passes': myPasses(listed(PASS_ONE)),
      'POST /passes/{id}/revoke': () =>
        fakeResponse(
          409,
          apiErrorBody('STALE_REVISION', {
            nextAction: 'reload_and_retry',
            correlationId: 'corr-w',
          }),
        ),
    });
    fireEvent.press(await screen.findByRole('button', { name: 'Withdraw this pass' }));
    fireEvent.press(screen.getByRole('button', { name: 'Withdraw' }));
    await openSupportDetails(screen);
    expect(await screen.findByText('Error code: STALE_REVISION')).toBeOnTheScreen();
    expect(await screen.findByText('Reference: corr-w')).toBeOnTheScreen();
    const reads = app.fake.requests.filter((r) => r.route === '/me/passes').length;
    fireEvent.press(screen.getByRole('button', { name: 'Reload' }));
    await waitFor(() =>
      expect(app.fake.requests.filter((r) => r.route === '/me/passes').length).toBeGreaterThan(
        reads,
      ),
    );
  });

  it('a pass the API no longer lets the holder withdraw is "Pass not available", without the code', async () => {
    setup({
      'GET /me': ok(me()),
      'GET /me/passes': myPasses(listed(PASS_ONE)),
      'POST /passes/{id}/revoke': () => fakeResponse(404, apiErrorBody('NOT_FOUND')),
    });
    fireEvent.press(await screen.findByRole('button', { name: 'Withdraw this pass' }));
    fireEvent.press(screen.getByRole('button', { name: 'Withdraw' }));
    expect(await screen.findByLabelText('Pass not available')).toBeOnTheScreen();
    expect(screen.queryByText(/NOT_FOUND/)).toBeNull();
  });

  it('SPK-UX-008: when the state cannot be read, shows the code and "Try again" and keeps the stored pass', async () => {
    let calls = 0;
    setup(
      {
        'GET /me': ok(me()),
        'GET /me/passes': () => {
          calls += 1;
          return calls === 1
            ? fakeResponse(500, apiErrorBody('INTERNAL_ERROR', { correlationId: 'corr-p' }))
            : fakeResponse(200, [listed(PASS_ONE)]);
        },
      },
      { stored: STORED },
    );
    await openSupportDetails(screen);
    expect(await screen.findByText('Error code: INTERNAL_ERROR')).toBeOnTheScreen();
    expect(await screen.findByText('Reference: corr-p')).toBeOnTheScreen();
    expect(
      screen.getByText('Could not check whether this pass is still active.'),
    ).toBeOnTheScreen();
    expect(screen.getByText(groupReference(REF_ONE))).toBeOnTheScreen();
    fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByLabelText('Active')).toBeOnTheScreen();
  });

  it('a stored pass the API does not list is "Not confirmed", never claimed active', async () => {
    setup({ 'GET /me': ok(me()), 'GET /me/passes': myPasses() }, { stored: STORED });
    expect(await screen.findByLabelText('Not confirmed')).toBeOnTheScreen();
    expect(screen.queryByLabelText('Active')).toBeNull();
  });

  it('§4.15: offline, the last known state is given with its age and withdrawing waits for a connection', async () => {
    let now = new Date('2026-10-24T12:00:00.000Z');
    const { app } = setup(
      {
        'GET /me': ok(me()),
        'GET /me/passes': myPasses(listed(PASS_ONE), listed(PASS_TWO)),
      },
      { stored: STORED, now: () => now },
    );
    expect(await screen.findByTestId('pass-state')).toHaveProp('accessibilityLabel', 'Active');
    now = new Date('2026-10-24T12:30:00.000Z');
    act(() => app.sources.setReachable(false));
    expect(screen.getByLabelText('Shown from this device')).toBeOnTheScreen();
    expect(
      screen.getByText(
        /it was active when checked 30 minutes ago\.\s+The desk checks it when scanned and may refuse it if it was revoked/,
      ),
    ).toBeOnTheScreen();
    expect(screen.getByRole('button', { name: 'Withdraw this pass' })).toBeDisabled();
  });

  it('heldPassState and otherActivePasses read the list without guessing', () => {
    const rows = [
      listed(PASS_ONE),
      listed(PASS_TWO, { status: 'revoked', revokedAt: '2026-10-23T18:00:00.000Z' }),
    ] as Parameters<typeof heldPassState>[1];
    expect(heldPassState(PASS_ONE, undefined)).toEqual({ kind: 'unknown' });
    expect(heldPassState(PASS_ONE, rows)).toEqual({ kind: 'active' });
    expect(heldPassState(PASS_TWO, rows)).toEqual({
      kind: 'revoked',
      revokedAt: '2026-10-23T18:00:00.000Z',
    });
    expect(heldPassState('0192f1a0-0000-7000-8000-00000000aa09', rows)).toEqual({
      kind: 'unlisted',
    });
    expect(otherActivePasses(rows, STORED)).toEqual([]);
    expect(otherActivePasses(rows, null).map((p) => p.id)).toEqual([PASS_ONE]);
    expect(
      otherActivePasses(rows, {
        ...STORED,
        passId: PASS_TWO,
        pendingRevoke: { passId: PASS_ONE, revision: 1 },
      }),
    ).toEqual([]);
  });
});

describe('SecurePassStore (§4.13)', () => {
  it('keeps the pass in the secure store under the account, readable only on this unlocked device', async () => {
    const store = new SecurePassStore();
    await store.save('acct-1', STORED);
    expect(SecureStore.setItemAsync).toHaveBeenCalledWith(
      'sportspark.pass.acct-1',
      JSON.stringify(STORED),
      { keychainAccessible: 'WHEN_UNLOCKED_THIS_DEVICE_ONLY' },
    );
    expect(await store.load('acct-1')).toEqual({ ...STORED, pendingRevoke: null });
    expect(await store.load('acct-2')).toBeNull();
    await store.clear('acct-1');
    expect(await store.load('acct-1')).toBeNull();
    expect(passStorageKey('a b/c')).toBe('sportspark.pass.a_b_c');
  });
});
