/**
 * SCR-S-20 New person or family (SPK-IAM-001, SPK-IAM-002, SPK-IAM-003, SPK-IAM-007, §4.9, §4.14):
 * a walk-in adult and their children are added in one form: records are looked up first, each part
 * is its own command with its own key, a save that stops half-way goes on without repeating, and a
 * claim code hands the record to the customer. Only roles that may add people see it.
 */
import { apiErrorBody, fakeResponse, type FakeHandler } from '@sportspark/api-client/testing';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { createTestApp, mePermissions } from '../../../testing/test-app';
import { authority, person } from './fixtures';

const DESK = mePermissions({
  actions: [
    'identity.create_person',
    'identity.lookup_person',
    'identity.create_relationship',
    'identity.create_household',
    'identity.issue_claim',
    'identity.read_authority',
  ],
});
const ADULT = '0192f1a0-0000-7000-8000-000000000a01';
const KID = '0192f1a0-0000-7000-8000-000000000a02';
const HOUSEHOLD = '0192f1a0-0000-7000-8000-000000000a03';
const NOBODY = { status: 200, body: { items: [], nextCursor: null } };

function match(over: Record<string, unknown> = {}) {
  return {
    status: 200,
    body: {
      items: [
        {
          id: ADULT,
          givenName: 'Dana',
          familyName: 'Whitfield',
          kind: 'adult',
          status: 'active',
          matchedOn: 'contact',
          ...over,
        },
      ],
      nextCursor: null,
    },
  };
}

function routes(over: Record<string, FakeHandler> = {}): Record<string, FakeHandler> {
  return {
    'GET /me/permissions': DESK,
    'GET /people': NOBODY,
    'POST /people': (req) => {
      const body = req.body as { kind: string; givenName: string; familyName: string };
      return fakeResponse(
        201,
        person(body.kind === 'adult' ? ADULT : KID, {
          kind: body.kind,
          givenName: body.givenName,
          familyName: body.familyName,
        }),
      );
    },
    'POST /relationships': { status: 201, body: { relationship: { id: 'rel-1' }, grants: [] } },
    'POST /households': { status: 201, body: { id: HOUSEHOLD, name: 'x', members: [] } },
    'POST /households/{id}/members': {
      status: 201,
      body: { id: HOUSEHOLD, name: 'x', members: [] },
    },
    ...over,
  };
}

async function fillAdult(user: ReturnType<typeof userEvent.setup>) {
  await user.type(await screen.findByLabelText(/^First name/), 'Dana');
  await user.type(screen.getByLabelText(/^Last name/), 'Whitfield');
  await user.type(screen.getByLabelText(/^Phone number/), '(702) 555-0100');
}

async function addChild(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: 'Add a child' }));
  const child = screen.getByRole('group', { name: 'Child 1' });
  await user.type(within(child).getByLabelText(/^First name/), 'Mia');
  await user.type(within(child).getByLabelText(/^Date of birth/), '2017-05-04');
  return child;
}

const posts = (app: ReturnType<typeof createTestApp>, route: string) =>
  app.fake.requests.filter((r) => r.method === 'POST' && r.route === route);

describe('SCR-S-20 NewPersonScreen', () => {
  it('SPK-IAM-001: checks the form before any request, in words', async () => {
    const user = userEvent.setup();
    const app = createTestApp({ routes: routes() });
    render(app.at('/people/new'));
    await user.click(await screen.findByRole('button', { name: 'Save person' }));
    expect(screen.getByText('Enter the first name.')).toBeInTheDocument();
    expect(
      screen.getByText(/Enter a phone number or an email address, so the park can reach them/),
    ).toBeInTheDocument();
    await user.type(screen.getByLabelText(/^Date of birth/), '2015-01-01');
    expect(screen.getByText(/under 18. Add them as a child instead/)).toBeInTheDocument();
    expect(app.fake.requests.some((r) => r.method === 'POST')).toBe(false);
  });

  it('SPK-IAM-002, SPK-IAM-003: saves the parent with a confirmed phone, the child, the permissions and the household, then gives a claim code once', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'POST /people/{id}/claims': {
          status: 201,
          body: {
            id: 'claim-1',
            subjectPersonId: ADULT,
            kind: 'self',
            requestedPermissions: [],
            status: 'pending',
            expiresAt: '2026-10-31T12:00:00.000Z',
            acceptedAt: null,
            acceptedByPersonId: null,
            revokedAt: null,
            revision: 1,
            createdAt: '2026-10-24T12:00:00.000Z',
            token: 'code-shown-once-0123456789abcdef',
            emailDelivery: 'not_sent',
            emailedTo: null,
          },
        },
      }),
    });
    render(app.at('/people/new'));
    await fillAdult(user);
    await user.click(screen.getByRole('checkbox', { name: 'Phone number' }));
    const child = await addChild(user);
    // DEC-075: the form does not ask who takes the child home while nobody checks it; a parent who
    // may do everything asked holds it all the same, so that switching the check on is safe.
    expect(screen.queryByRole('checkbox', { name: 'Take them home afterwards' })).toBeNull();
    // The family name is carried over; siblings usually share it.
    expect(within(child).getByLabelText(/^Last name/)).toHaveValue('Whitfield');
    await user.click(screen.getByRole('button', { name: 'Save family' }));

    const saved = await screen.findByTestId('family-saved');
    expect(within(saved).getByText('Dana Whitfield and 1 child have records.')).toBeInTheDocument();
    expect(posts(app, '/people').map((r) => r.body)).toEqual([
      {
        kind: 'adult',
        givenName: 'Dana',
        familyName: 'Whitfield',
        contactPoints: [
          // The number is kept with its country code, as a sign-in proves it.
          { kind: 'phone', value: '+17025550100', isPrimary: true, verified: true },
        ],
        reason: 'Confirmed with the customer in person',
      },
      {
        kind: 'child',
        givenName: 'Mia',
        familyName: 'Whitfield',
        dateOfBirth: '2017-05-04',
        contactPoints: [],
      },
    ]);
    expect(posts(app, '/relationships')[0]?.body).toEqual({
      actorPersonId: ADULT,
      subjectPersonId: KID,
      kind: 'guardian',
      permissions: ['view', 'register', 'pay', 'receive_messages', 'complete_forms', 'collect'],
    });
    expect(posts(app, '/households/{id}/members').map((r) => r.body)).toEqual([
      { personId: ADULT },
      { personId: KID },
    ]);
    // §4.9: every command has its own key.
    const keys = app.fake.requests
      .filter((r) => r.method === 'POST')
      .map((r) => r.headers['idempotency-key']);
    expect(new Set(keys).size).toBe(6);

    await user.click(within(saved).getByRole('button', { name: 'Give a claim code' }));
    await user.click(within(saved).getByRole('button', { name: 'Make the code' }));
    expect(await screen.findByTestId('one-time-code')).toHaveTextContent(
      'code-shown-once-0123456789abcdef',
    );
    expect(
      screen.getByRole('img', { name: 'Claim code to scan with the phone camera' }),
    ).toBeInTheDocument();
    expect(posts(app, '/people/{id}/claims')[0]?.body).toEqual({
      expiresInHours: 168,
      kind: 'self',
      requestedPermissions: [],
    });
    await user.click(within(saved).getByRole('button', { name: 'Done' }));
    expect(screen.queryByTestId('one-time-code')).toBeNull();
  });

  it('SPK-REG-009, §4.14: "Register them" opens the registration with this family chosen, not named in the address', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'GET /me/permissions': mePermissions({
          actions: [
            'identity.create_person',
            'identity.lookup_person',
            'identity.create_relationship',
            'enrollment.manage_basket',
          ],
        }),
        'POST /baskets': { status: 503, body: apiErrorBody('INTEGRATION_UNAVAILABLE') },
      }),
    });
    render(app.at('/people/new'));
    await fillAdult(user);
    await addChild(user);
    await user.click(screen.getByRole('button', { name: 'Save family' }));
    const link = await screen.findByRole('link', { name: 'Register them' });
    expect(link).toHaveAttribute('href', '/registrations/assisted');
    await user.click(link);
    expect(
      await screen.findByText(/Dana Whitfield has a record and is chosen as the household adult/),
    ).toHaveTextContent('Mia Whitfield can be registered next.');
    await user.click(screen.getByRole('button', { name: 'Start basket' }));
    await waitFor(() =>
      expect(posts(app, '/baskets')[0]?.body).toMatchObject({ ownerPersonId: ADULT }),
    );
  });

  it('SPK-IAM-007: shows records that may be the same person first; using one adds the children to it', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'GET /people': (req) =>
          fakeResponse(
            200,
            req.query['kind'] === 'adult' && req.query['query'] === '+17025550100'
              ? match().body
              : NOBODY.body,
          ),
        'GET /people/{id}/authority': {
          status: 200,
          body: authority({
            personId: ADULT,
            households: [{ id: HOUSEHOLD, name: 'Whitfield', memberCount: 2 }],
          }),
        },
      }),
    });
    render(app.at('/people/new'));
    await fillAdult(user);
    await addChild(user);
    await user.click(screen.getByRole('button', { name: 'Save family' }));
    const question = await screen.findByTestId('possible-matches');
    expect(within(question).getByRole('heading')).toHaveFocus();
    expect(posts(app, '/people')).toHaveLength(0);
    await user.click(
      within(question).getByRole('button', { name: 'Use the record of Dana Whitfield' }),
    );
    await user.click(screen.getByRole('button', { name: 'Save family' }));
    await screen.findByTestId('family-saved');
    // Only the child is new, and they join the household the adult is in already.
    expect(posts(app, '/people').map((r) => (r.body as { kind: string }).kind)).toEqual(['child']);
    expect(posts(app, '/households')).toHaveLength(0);
    expect(posts(app, '/households/{id}/members').map((r) => r.body)).toEqual([{ personId: KID }]);
    // The record was theirs already: no claim code is pushed here, their record has it.
    expect(screen.queryByRole('button', { name: 'Give a claim code' })).toBeNull();
  });

  it('SPK-IAM-007: "None of these" adds a new record and does not ask again', async () => {
    const user = userEvent.setup();
    const app = createTestApp({ routes: routes({ 'GET /people': match({ matchedOn: 'name' }) }) });
    render(app.at('/people/new'));
    await fillAdult(user);
    await user.click(screen.getByRole('button', { name: 'Save person' }));
    await user.click(
      await screen.findByRole('button', { name: 'None of these: add a new record' }),
    );
    await screen.findByTestId('family-saved');
    expect(posts(app, '/people')).toHaveLength(1);
  });

  it('§4.9: a save that stops half-way says what is saved and goes on without adding anybody twice', async () => {
    const user = userEvent.setup();
    let refusals = 1;
    const app = createTestApp({
      routes: routes({
        'POST /relationships': () =>
          refusals-- > 0
            ? fakeResponse(
                503,
                apiErrorBody('INTEGRATION_UNAVAILABLE', { nextAction: 'retry_later' }),
              )
            : fakeResponse(201, { relationship: { id: 'rel-1' }, grants: [] }),
      }),
    });
    render(app.at('/people/new'));
    await fillAdult(user);
    await addChild(user);
    await user.click(screen.getByRole('button', { name: 'Save family' }));
    expect(await screen.findByTestId('partly-saved')).toHaveTextContent(
      'Saved so far: Dana Whitfield, Mia.',
    );
    // What is saved is not typed over here any more.
    expect(screen.getAllByLabelText(/^First name/)[0]).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Save family' }));
    await screen.findByTestId('family-saved');
    expect(posts(app, '/people')).toHaveLength(2);
    const links = posts(app, '/relationships').map((r) => r.headers['idempotency-key']);
    expect(links).toHaveLength(2);
    expect(links[0]).toBe(links[1]);
  });

  it('§4.9: a save that stops after the household is made still puts the parent in it', async () => {
    const user = userEvent.setup();
    let refusals = 1;
    const app = createTestApp({
      routes: routes({
        'POST /households/{id}/members': () =>
          refusals-- > 0
            ? fakeResponse(
                503,
                apiErrorBody('INTEGRATION_UNAVAILABLE', { nextAction: 'retry_later' }),
              )
            : fakeResponse(201, { id: HOUSEHOLD, name: 'x', members: [] }),
      }),
    });
    render(app.at('/people/new'));
    await fillAdult(user);
    await addChild(user);
    await user.click(screen.getByRole('button', { name: 'Save family' }));
    await screen.findByTestId('partly-saved');
    await user.click(screen.getByRole('button', { name: 'Save family' }));
    await screen.findByTestId('family-saved');
    expect(posts(app, '/households')).toHaveLength(1);
    // The refused try, then the parent and the child.
    expect(posts(app, '/households/{id}/members').map((r) => r.body)).toEqual([
      { personId: ADULT },
      { personId: ADULT },
      { personId: KID },
    ]);
  });

  it('§4.14: an adult who has a record is passed in memory, and the address names nobody', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'GET /people/{id}': { status: 200, body: person(ADULT, { givenName: 'Dana' }) },
        'GET /people/{id}/authority': { status: 200, body: authority({ personId: ADULT }) },
      }),
    });
    render(app.at(`/people/${ADULT}`));
    const link = await screen.findByRole('link', { name: 'Add a child' });
    expect(link).toHaveAttribute('href', '/people/new');
    await user.click(link);
    expect(await screen.findByRole('heading', { name: 'Add children' })).toBeInTheDocument();
    expect(screen.getByText('Dana Rivera')).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Child 1' })).toBeInTheDocument();
  });

  it('a role that may not add people is told so and offered no form', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /me/permissions': mePermissions({ actions: ['identity.lookup_person'] }),
      }),
    });
    render(app.at('/people/new'));
    expect(await screen.findByText(/Your role cannot add people/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save person' })).toBeNull();
    render(app.at('/people'));
    await screen.findByRole('search', { name: 'Search people' });
    expect(screen.queryByRole('link', { name: 'New person or family' })).toBeNull();
  });
});
