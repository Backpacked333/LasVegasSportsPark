/**
 * Who has access to a child, on the child's page (SPK-IAM-003, SPK-IAM-005, SPK-IAM-006): a parent
 * sees the other parent and every helper with what they may do; an adult they invited can be
 * removed, permission by permission under one press; another parent's access is a question to staff
 * that opens a review; a list that changed meanwhile is read again; an adult who only helps out is
 * shown no list.
 */
import { apiErrorBody, fakeResponse, type FakeHandler } from '@sportspark/api-client/testing';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import { CHILD, me, ok, SELF } from '../../../features/today/__tests__/fixtures';
import { createTestApp, mePermissions, waitForAbsent } from '../../../testing/test-app';
import type { GrantView } from '../../family/grants';
import { ChildAccessList, collectorsAmong, holdersOver, useChildAccess } from '../ChildAccess';

const PARENT = '0192f1a0-0000-7000-8000-00000000e001';
const SITTER = '0192f1a0-0000-7000-8000-00000000e002';
const AT = '2026-09-01T10:00:00.000Z';

function grant(
  actor: { id: string; name: string | null },
  permission: GrantView['permission'],
  overrides: Partial<GrantView> = {},
): GrantView {
  return {
    grantId: `${actor.id.slice(0, -4)}${permission.length.toString().padStart(4, '0')}${actor.id.slice(-1)}`,
    relationshipId: actor.id,
    relationshipKind: 'delegate',
    actorPersonId: actor.id,
    actorDisplayName: actor.name,
    subjectPersonId: CHILD,
    subjectDisplayName: 'Maya Ortiz',
    permission,
    source: 'invitation',
    effectiveFrom: AT,
    effectiveTo: null,
    revokedAt: null,
    status: 'effective',
    underReview: false,
    invitedBy: null,
    mayRevoke: false,
    revision: 1,
    ...overrides,
  };
}

const sitter = { id: SITTER, name: 'Jo Park' };
const parent = { id: PARENT, name: 'Sam Ortiz' };
const invited = { invitedBy: { personId: SELF, displayName: 'Alex Ortiz' }, mayRevoke: true };

const LIST: GrantView[] = [
  grant(sitter, 'collect', invited),
  grant(sitter, 'view', { ...invited, revision: 3 }),
  grant(parent, 'pay', { relationshipKind: 'guardian', source: 'staff', underReview: true }),
  grant(parent, 'view', { relationshipKind: 'guardian', source: 'staff' }),
];

function List() {
  const { read, holders, more } = useChildAccess(CHILD);
  if (!read.data || !holders) return null;
  return (
    <ChildAccessList
      child={{ id: CHILD, givenName: 'Maya' }}
      me={SELF}
      holders={holders}
      more={more}
    />
  );
}

function start(state: { grants: GrantView[] }, routes: Record<string, FakeHandler> = {}) {
  const app = createTestApp({
    routes: {
      'GET /me': ok(me()),
      'GET /me/access-grants': () => fakeResponse(200, { items: state.grants, nextCursor: null }),
      ...routes,
    },
  });
  render(<List />, { wrapper: app.wrapper });
  return app;
}

/** Staff check who collects a child (`supervised_pickup`, DEC-075). */
const PICKUP_ON: Record<string, FakeHandler> = {
  'GET /me/permissions': mePermissions({ enabled: ['supervised_pickup'] }),
};

const posts = (app: ReturnType<typeof createTestApp>) =>
  app.fake.requests.filter((r) => r.method === 'POST');

describe('who has access to a child (SPK-IAM-003, SPK-IAM-005, SPK-IAM-006)', () => {
  it('DEC-075: while nobody checks who collects a child, the list does not speak of it', async () => {
    start({ grants: LIST });
    const helper = within(await screen.findByTestId(`access-${SITTER}`));
    expect(helper.getByText('Can: View')).toBeOnTheScreen();
  });

  it('SPK-IAM-003: names every other adult with what they may do and how they got it', async () => {
    const app = start({ grants: LIST }, PICKUP_ON);
    const list = await screen.findByLabelText('Who has access to Maya');
    const helper = within(within(list).getByTestId(`access-${SITTER}`));
    expect(helper.getByText('Jo Park')).toBeOnTheScreen();
    expect(helper.getByText('You invited them')).toBeOnTheScreen();
    expect(await helper.findByText('Can: View and Collect')).toBeOnTheScreen();
    expect(helper.getByRole('button', { name: 'Remove Jo Park' })).toBeOnTheScreen();
    const other = within(within(list).getByTestId(`access-${PARENT}`));
    expect(other.getByText('Parent or guardian')).toBeOnTheScreen();
    expect(other.getByText('Can: View and Pay')).toBeOnTheScreen();
    expect(other.getByText('Under review')).toBeOnTheScreen();
    // Another parent is never removed from the app.
    expect(other.queryByRole('button', { name: 'Remove Sam Ortiz' })).toBeNull();
    expect(
      other.getByRole('button', { name: 'Ask staff to change what Sam Ortiz may do' }),
    ).toBeOnTheScreen();
    expect(app.fake.requests.find((r) => r.route === '/me/access-grants')?.query).toEqual({
      direction: 'over_my_children',
      limit: '100',
    });
  });

  it('SPK-IAM-006: removing an adult one invited needs a reason and ends each permission with its revision', async () => {
    const state = { grants: LIST };
    const app = start(state, {
      ...PICKUP_ON,
      'POST /access-grants/{id}/revoke': (req) => {
        state.grants = state.grants.filter((g) => g.grantId !== req.params.id);
        return fakeResponse(200, { id: req.params.id, permission: 'view', revision: 9 });
      },
    });
    await screen.findByText('Can: View and Collect');
    fireEvent.press(await screen.findByRole('button', { name: 'Remove Jo Park' }));
    const sheet = within(screen.getByTestId('access-remove'));
    expect(
      sheet.getByText(
        'Jo Park loses this for Maya at once: View and Collect. To let them back in, invite them again.',
      ),
    ).toBeOnTheScreen();
    fireEvent.press(sheet.getByRole('button', { name: 'Remove Jo Park now' }));
    expect(sheet.getByText(/Say why, so staff know if you ask later\./)).toBeOnTheScreen();
    expect(posts(app)).toHaveLength(0);
    fireEvent.changeText(sheet.getByTestId('access-reason'), 'New sitter');
    fireEvent.press(sheet.getByRole('button', { name: 'Remove Jo Park now' }));
    await waitForAbsent(() => screen.queryByTestId(`access-${SITTER}`), 'the removed adult');
    expect(screen.queryByTestId('access-remove')).toBeNull();
    expect(posts(app).map((r) => [r.params.id, r.body])).toEqual([
      [LIST[0]!.grantId, { reason: 'New sitter', expectedRevision: 1 }],
      [LIST[1]!.grantId, { reason: 'New sitter', expectedRevision: 3 }],
    ]);
    // Two commands, two keys (§4.9).
    expect(new Set(posts(app).map((r) => r.headers['idempotency-key'])).size).toBe(2);
    expect(screen.getByTestId(`access-${PARENT}`)).toBeOnTheScreen();
  });

  it('SPK-UX-008: when the list changed meanwhile, "Reload" reads it again and the next press sends the new revision', async () => {
    const state = { grants: [LIST[0]!] };
    let answers = 0;
    const app = start(state, {
      'POST /access-grants/{id}/revoke': () => {
        answers += 1;
        if (answers === 1) {
          state.grants = [{ ...LIST[0]!, revision: 2 }];
          return fakeResponse(
            409,
            apiErrorBody('STALE_REVISION', { nextAction: 'reload_and_retry' }),
          );
        }
        state.grants = [];
        return fakeResponse(200, { id: LIST[0]!.grantId, permission: 'collect', revision: 3 });
      },
    });
    fireEvent.press(await screen.findByRole('button', { name: 'Remove Jo Park' }));
    fireEvent.changeText(screen.getByTestId('access-reason'), 'New sitter');
    fireEvent.press(screen.getByRole('button', { name: 'Remove Jo Park now' }));
    const reads = () => app.fake.requests.filter((r) => r.route === '/me/access-grants').length;
    fireEvent.press(await screen.findByRole('button', { name: 'Reload' }));
    await waitFor(() => expect(reads()).toBeGreaterThan(2));
    // What was typed is kept.
    expect(screen.getByTestId('access-reason')).toHaveProp('value', 'New sitter');
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Remove Jo Park now' })).toBeEnabled(),
    );
    fireEvent.press(screen.getByRole('button', { name: 'Remove Jo Park now' }));
    await waitForAbsent(() => screen.queryByTestId('access-remove'), 'the sheet');
    expect(
      posts(app).map((r) => (r.body as { expectedRevision: number }).expectedRevision),
    ).toEqual([1, 2]);
  });

  it('§4.9: what was ended stays ended when a later one fails, and trying again goes on with the same request', async () => {
    const state = { grants: LIST.slice(0, 2) };
    let answers = 0;
    const app = start(state, {
      'POST /access-grants/{id}/revoke': (req) => {
        answers += 1;
        if (answers === 2) return fakeResponse(500, apiErrorBody('INTERNAL_ERROR'));
        state.grants = state.grants.filter((g) => g.grantId !== req.params.id);
        return fakeResponse(200, { id: req.params.id, permission: 'view', revision: 9 });
      },
    });
    fireEvent.press(await screen.findByRole('button', { name: 'Remove Jo Park' }));
    fireEvent.changeText(screen.getByTestId('access-reason'), 'New sitter');
    fireEvent.press(screen.getByRole('button', { name: 'Remove Jo Park now' }));
    fireEvent.press(await screen.findByRole('button', { name: /try again|check again/i }));
    await waitForAbsent(() => screen.queryByTestId('access-remove'), 'the sheet');
    const sent = posts(app);
    expect(sent.map((r) => r.params.id)).toEqual([
      LIST[0]!.grantId,
      LIST[1]!.grantId,
      LIST[1]!.grantId,
    ]);
    expect(sent[2]!.headers['idempotency-key']).toBe(sent[1]!.headers['idempotency-key']);
  });

  it("SPK-IAM-005: another parent's access is a question to a manager, which opens a review", async () => {
    const app = start(
      { grants: LIST },
      { 'POST /access-reviews': { status: 201, body: { id: 'review', status: 'open' } } },
    );
    fireEvent.press(
      await screen.findByRole('button', { name: 'Ask staff to change what Sam Ortiz may do' }),
    );
    const sheet = within(screen.getByTestId('access-ask'));
    expect(sheet.getByText(/Nothing changes until they decide\./)).toBeOnTheScreen();
    expect(
      sheet.getByText(/must not pick up Maya today, tell the front desk now\./),
    ).toBeOnTheScreen();
    fireEvent.changeText(sheet.getByTestId('access-ask-reason'), 'Only I should pick Maya up.');
    await act(async () => {
      fireEvent.press(sheet.getByTestId('access-ask-send'));
    });
    expect(await screen.findByText('Staff have your question')).toBeOnTheScreen();
    expect(screen.queryByTestId('access-ask')).toBeNull();
    expect(posts(app)[0]?.body).toEqual({
      subjectPersonId: CHILD,
      reason: 'Only I should pick Maya up.',
      parties: [{ personId: PARENT, description: 'The adult this is about' }],
      ownerRole: 'general_manager',
    });
  });

  it('pure parts: one child at a time, only what still counts, and who may collect now', () => {
    const list = holdersOver(CHILD, [
      ...LIST,
      grant({ id: SITTER, name: 'Jo Park' }, 'pay', { subjectPersonId: SELF }),
      grant({ id: '0192f1a0-0000-7000-8000-00000000e003', name: null }, 'collect', {
        status: 'suspended',
      }),
      grant({ id: '0192f1a0-0000-7000-8000-00000000e004', name: 'Gone' }, 'view', {
        status: 'revoked',
      }),
    ]);
    expect(list.map((h) => h.name)).toEqual([
      'An adult whose name is not shown',
      'Sam Ortiz',
      'Jo Park',
    ]);
    // A paused permission does not let anybody collect.
    expect(collectorsAmong(list)).toEqual(['Jo Park']);
  });
});
