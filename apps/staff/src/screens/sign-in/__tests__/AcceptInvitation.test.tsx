import { render, screen, waitFor, within } from '@testing-library/react';
import { fakeResponse, type FakeHandler } from '@sportspark/api-client/testing';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ManagedSignIn } from '../../../session/managed-sign-in';
import {
  PENDING_INVITATION_KEY,
  parseStaffInvitation,
  staffInvitationLink,
} from '../../../session/pending-invitation';
import { createTestApp } from '../../../testing/test-app';

const ID = '0192f1a0-0000-7000-8000-000000000701';
const TOKEN = 'Zm9vYmFyYmF6cXV4Zm9vYmFyYmF6cXV4Zm9vYmFyYmE';
const LINK = `https://staff.example.test/accept-invitation#id=${ID}&token=${TOKEN}`;
const PERSON = '0192f1a0-0000-7000-8000-0000000000dd';

function managed(overrides: Partial<ManagedSignIn> = {}): ManagedSignIn {
  return {
    start: vi.fn(async () => undefined),
    complete: vi.fn(async () => {
      throw new Error('not used');
    }),
    renew: vi.fn(),
    signOut: vi.fn(async () => false),
    ...overrides,
  };
}

const me = (options: { person?: boolean; staff?: boolean }) => ({
  status: 200,
  body: {
    principal: {
      kind: options.staff ? 'staff' : 'customer',
      organizationId: '0192f1a0-0000-7000-8000-0000000000aa',
      accountId: '0192f1a0-0000-7000-8000-0000000000cc',
      personId: options.person ? PERSON : null,
      staffRoles: options.staff ? ['front_desk'] : [],
      facilityIds: [],
    },
    person: options.person
      ? {
          id: PERSON,
          kind: 'adult',
          givenName: 'Robin',
          familyName: 'Desk',
          dateOfBirth: null,
          status: 'active',
          mergedIntoPersonId: null,
          colour: null,
          revision: 1,
          createdAt: '2026-10-24T12:00:00.000Z',
        }
      : null,
    staffMemberships: [],
    authorities: [],
  },
});
/** `GET /v1/me` as it is at each read: the steps change it. */
const meNow =
  (now: () => { person?: boolean; staff?: boolean }): FakeHandler =>
  () =>
    fakeResponse(200, me(now()).body);
const refuse = (status: number, code: string, details: unknown = null): FakeHandler => ({
  status,
  body: { code, message: 'refused', correlationId: 'c-1', nextAction: 'x', details },
});
const accepted = () =>
  fakeResponse(200, { staffMembershipId: ID, invitation: { id: ID, status: 'accepted' } });

afterEach(() => {
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/');
});

/** As if the person had opened the link: the fragment is in the address bar. */
function open(routes: Record<string, FakeHandler>, options: { signedOut?: boolean } = {}) {
  window.history.replaceState(null, '', `/accept-invitation#id=${ID}&token=${TOKEN}`);
  const service = managed();
  const app = createTestApp({
    routes,
    managedSignIn: service,
    ...(options.signedOut ? { session: null } : {}),
  });
  const view = render(app.at('/accept-invitation'));
  return { app, service, view };
}

describe('staff invitation links (SPK-IAM-004, §4.14)', () => {
  it('the link carries the code in its fragment and reads back whole, as a fragment or inside a message', () => {
    expect(staffInvitationLink({ id: ID, token: TOKEN }, 'https://staff.example.test')).toBe(LINK);
    const expected = { id: ID, token: TOKEN };
    expect(parseStaffInvitation(LINK)).toEqual(expected);
    expect(parseStaffInvitation(`#id=${ID}&token=${TOKEN}`)).toEqual(expected);
    expect(parseStaffInvitation(`Invitation ${ID}\nOne-time code ${TOKEN}`)).toEqual(expected);
    for (const nothing of ['', TOKEN, ID, `#id=${ID}&token=short`, 'https://example.test/']) {
      expect(parseStaffInvitation(nothing)).toBeNull();
    }
  });
});

describe('accepting a staff invitation (SPK-IAM-001, SPK-IAM-002, SPK-IAM-004, SPK-UX-008)', () => {
  it('opened signed out: the code leaves the address bar, waits in this tab, and sign-in returns here', async () => {
    const { service } = open({}, { signedOut: true });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Continue to sign-in' }));
    expect(service.start).toHaveBeenCalledWith('/accept-invitation');
    expect(window.location.hash).toBe('');
    expect(window.sessionStorage.getItem(PENDING_INVITATION_KEY)).toContain(TOKEN);
  });

  it('a new colleague adds their details, accepts, and the dashboard opens with their new access', async () => {
    let stage: 'new' | 'person' | 'staff' = 'new';
    const { app } = open({
      'GET /me': meNow(() => ({ person: stage !== 'new', staff: stage === 'staff' })),
      'POST /me/person': () => {
        stage = 'person';
        return fakeResponse(201, { id: PERSON, contactPoints: [] });
      },
      'POST /staff-invitations/{id}/accept': () => {
        stage = 'staff';
        return accepted();
      },
    });
    const user = userEvent.setup();
    const form = await screen.findByRole('form', { name: 'Your details' });
    await user.click(within(form).getByRole('button', { name: 'Save and continue' }));
    expect(within(form).getByText('Enter your first name.')).toBeInTheDocument();
    expect(within(form).getByText('Enter your date of birth.')).toBeInTheDocument();
    expect(app.fake.requests.some((r) => r.route === '/me/person')).toBe(false);
    await user.type(within(form).getByLabelText(/First name/), 'Robin');
    await user.type(within(form).getByLabelText(/Last name/), 'Desk');
    await user.type(within(form).getByLabelText(/Date of birth/), '1994-06-01');
    await user.click(within(form).getByRole('button', { name: 'Save and continue' }));

    expect(await screen.findByText(/Welcome, Robin\./)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Accept the invitation' }));
    expect(await screen.findByRole('heading', { name: 'Today' })).toBeInTheDocument();
    const sent = app.fake.requests.find((r) => r.route === '/staff-invitations/{id}/accept');
    expect(sent?.params).toEqual({ id: ID });
    expect(sent?.body).toEqual({ token: TOKEN });
    expect(sent?.headers['idempotency-key']).toBeTruthy();
    // Used once: nothing of it stays in this browser.
    expect(window.sessionStorage.getItem(PENDING_INVITATION_KEY)).toBeNull();
  });

  it('SPK-IAM-002: when the park already has their record, the claim code links it', async () => {
    let linked = false;
    const { app } = open({
      'GET /me': meNow(() => ({ person: linked })),
      'POST /me/person': refuse(409, 'RESOURCE_CONFLICT', {
        kind: 'email',
        resolution: 'claim_existing_record',
      }),
      'POST /claims/accept': () => {
        linked = true;
        return fakeResponse(200, {});
      },
    });
    const user = userEvent.setup();
    const form = await screen.findByRole('form', { name: 'Your details' });
    await user.type(within(form).getByLabelText(/First name/), 'Robin');
    await user.type(within(form).getByLabelText(/Last name/), 'Desk');
    await user.type(within(form).getByLabelText(/Date of birth/), '1994-06-01');
    await user.click(within(form).getByRole('button', { name: 'Save and continue' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The park already has a record with your email address or phone number.',
    );
    await user.type(
      screen.getByRole('textbox', { name: /Claim code/ }),
      'claim-code-0123456789abcdef',
    );
    await user.click(screen.getByRole('button', { name: 'Use this code' }));
    expect(await screen.findByRole('button', { name: 'Accept the invitation' })).toBeEnabled();
    const claimed = app.fake.requests.find((r) => r.route === '/claims/accept');
    expect(claimed?.body).toEqual({ token: 'claim-code-0123456789abcdef' });
    expect(claimed?.path).not.toContain('claim-code');
  });

  it('each refusal says what to do, and a spent invitation is forgotten', async () => {
    const cases: [FakeHandler, string, boolean][] = [
      [
        refuse(403, 'ACCESS_DENIED', { reason: 'email_not_verified' }),
        'This invitation was sent to another email address than the one you signed in with.',
        true,
      ],
      [
        refuse(409, 'INVALID_TRANSITION', { machine: 'StaffInvitation', from: 'expired' }),
        'This invitation has expired.',
        false,
      ],
      [
        refuse(409, 'INVALID_TRANSITION', { machine: 'StaffInvitation', from: 'accepted' }),
        'This invitation has already been used.',
        false,
      ],
      [
        refuse(409, 'INVALID_TRANSITION', { machine: 'StaffInvitation', from: 'revoked' }),
        'This invitation was withdrawn.',
        false,
      ],
      [refuse(404, 'NOT_FOUND'), 'This invitation was not found.', false],
    ];
    for (const [answer, words, kept] of cases) {
      const { view } = open({
        'GET /me': me({ person: true }),
        'POST /staff-invitations/{id}/accept': answer,
      });
      await userEvent
        .setup()
        .click(await screen.findByRole('button', { name: 'Accept the invitation' }));
      expect(await screen.findByRole('alert')).toHaveTextContent(words);
      expect(window.sessionStorage.getItem(PENDING_INVITATION_KEY) !== null).toBe(kept);
      if (!kept) expect(screen.getByLabelText(/Invitation link/)).toBeInTheDocument();
      view.unmount();
      window.sessionStorage.clear();
    }
  });

  it('a colleague who works here already is told why a spent invitation did nothing', async () => {
    open({
      'GET /me': me({ person: true, staff: true }),
      'POST /staff-invitations/{id}/accept': refuse(409, 'INVALID_TRANSITION', {
        machine: 'StaffInvitation',
        from: 'expired',
      }),
    });
    await userEvent
      .setup()
      .click(await screen.findByRole('button', { name: 'Accept the invitation' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('This invitation has expired.');
    expect(screen.getByRole('link', { name: 'Open the dashboard' })).toHaveAttribute('href', '/');
  });

  it('§4.14: a new link opened while the page is open replaces the spent one, and leaves the address bar', async () => {
    const second = '0192f1a0-0000-7000-8000-000000000702';
    const { app } = open({
      'GET /me': me({ person: true }),
      'POST /staff-invitations/{id}/accept': (request) =>
        request.params['id'] === ID
          ? fakeResponse(409, {
              code: 'INVALID_TRANSITION',
              message: 'refused',
              correlationId: 'c-1',
              nextAction: 'x',
              details: { machine: 'StaffInvitation', from: 'expired' },
            })
          : accepted(),
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Accept the invitation' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('This invitation has expired.');
    // Only the fragment differs, so the browser does not load the page again.
    window.location.hash = `#id=${second}&token=${TOKEN}`;
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(window.location.hash).toBe('');
    expect(screen.queryByLabelText(/Invitation link/)).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Accept the invitation' }));
    await waitFor(() =>
      expect(
        app.fake.requests
          .filter((r) => r.route === '/staff-invitations/{id}/accept')
          .map((r) => r.params['id']),
      ).toEqual([ID, second]),
    );
  });

  it('signed in without a link: a pasted link is accepted, anything else is asked for again', async () => {
    let staff = false;
    const app = createTestApp({
      routes: {
        'GET /me': meNow(() => ({ person: true, staff })),
        'POST /staff-invitations/{id}/accept': () => {
          staff = true;
          return accepted();
        },
      },
    });
    // Any dashboard page of an account without a staff role opens this one.
    render(app.at('/finance'));
    expect(await screen.findByRole('heading', { name: 'No staff access yet' })).toBeInTheDocument();
    const user = userEvent.setup();
    await user.type(screen.getByLabelText(/Invitation link/), 'hello');
    await user.click(screen.getByRole('button', { name: 'Accept the invitation' }));
    expect(screen.getByText('Paste the whole link from your invitation.')).toBeInTheDocument();
    await user.clear(screen.getByLabelText(/Invitation link/));
    await user.click(screen.getByLabelText(/Invitation link/));
    await user.paste(LINK);
    await user.click(screen.getByRole('button', { name: 'Accept the invitation' }));
    expect(await screen.findByRole('heading', { name: 'Today' })).toBeInTheDocument();
  });

  it('someone who already has staff access and no invitation goes to the dashboard; offline, accepting is disabled', async () => {
    const app = createTestApp();
    const first = render(app.at('/accept-invitation'));
    expect(await screen.findByRole('heading', { name: 'Today' })).toBeInTheDocument();
    first.unmount();

    const { app: offline } = open({ 'GET /me': me({ person: true }) });
    const button = await screen.findByRole('button', { name: 'Accept the invitation' });
    offline.connectivity.set(false);
    await waitFor(() => expect(button).toBeDisabled());
    expect(screen.getByText('This needs a connection.')).toBeInTheDocument();
  });
});
