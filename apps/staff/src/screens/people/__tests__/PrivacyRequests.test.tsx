/**
 * Requests to delete an account or copy a person's data (§4.13, §4.14, SPK-UX-006): the queue and
 * its two views; what has to be settled first keeps "Delete for good" off; only a system
 * administrator carries a deletion out, with a reason, and sees the sign-ins to remove once; a
 * command whose answer was lost says that it was done; the copy is one page without anything
 * executable in it; a refusal writes the answer the person reads; the desk writes a request down.
 */
import { apiErrorBody, fakeResponse } from '@sportspark/api-client/testing';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import { setFileSaver, type DownloadedFile } from '../../../features/insight-admin/download';
import { columnWords, copyAsPage } from '../../../features/people/data-copy';
import { createTestApp, mePermissions } from '../../../testing/test-app';
import { CHILD_ID, PERSON_ID, authority, grantView, person, timeline } from './fixtures';

const REQUEST_ID = '0192f1a0-0000-7000-8000-000000000701';
const PATH = `/people/privacy-requests/${REQUEST_ID}`;

const MANAGER = mePermissions({ actions: ['identity.handle_privacy_request'] });
const ADMINISTRATOR = mePermissions({
  actions: ['identity.handle_privacy_request', 'identity.erase_person'],
});

function request(overrides: Record<string, unknown> = {}) {
  return {
    id: REQUEST_ID,
    kind: 'delete',
    scope: 'account',
    status: 'received',
    people: [
      { personId: PERSON_ID, name: 'Alex Rivera' },
      { personId: CHILD_ID, name: 'Mia Rivera' },
    ],
    note: 'We are moving away.',
    requestedAt: '2026-10-20T12:00:00.000Z',
    dueAt: '2026-11-19T12:00:00.000Z',
    closedAt: null,
    answer: null,
    revision: 1,
    source: 'app',
    requestedBy: { personId: PERSON_ID, name: 'Alex Rivera' },
    startedAt: null,
    paymentsKeptUntil: null,
    formsKeptUntil: null,
    blockers: [],
    leftOut: [],
    ...overrides,
  };
}

const started = (overrides: Record<string, unknown> = {}) =>
  request({
    status: 'in_progress',
    revision: 2,
    startedAt: '2026-10-21T12:00:00.000Z',
    ...overrides,
  });

let restoreSaver: (() => void) | null = null;
afterEach(() => {
  restoreSaver?.();
  restoreSaver = null;
});

describe('Privacy requests (§4.14)', () => {
  it('lists what has to be answered, says which is late, and shows the finished ones on request', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        'GET /me/permissions': MANAGER,
        'GET /privacy-requests': (req) =>
          fakeResponse(200, {
            items:
              req.query['state'] === 'closed'
                ? [
                    request({
                      kind: 'export',
                      status: 'completed',
                      closedAt: '2026-10-22T12:00:00.000Z',
                    }),
                  ]
                : [
                    request({ dueAt: '2026-10-01T12:00:00.000Z' }),
                    request({
                      id: '0192f1a0-0000-7000-8000-000000000702',
                      requestedBy: null,
                      people: [],
                    }),
                  ],
            nextCursor: null,
          }),
      },
    });
    render(app.at('/people/privacy-requests'));
    const list = await screen.findByRole('list', { name: 'Privacy requests' });
    const [late, bare] = within(list).getAllByRole('listitem');
    expect(
      within(late!).getByRole('link', { name: 'Delete an account: Alex Rivera' }),
    ).toHaveAttribute('href', PATH);
    expect(within(late!).getByText('Late')).toBeInTheDocument();
    expect(within(late!).getByText('New')).toBeInTheDocument();
    expect(
      within(bare!).getByText('Delete an account: Someone who only has a sign-in here'),
    ).toBeInTheDocument();
    expect(within(bare!).queryByText('Late')).toBeNull();
    await user.selectOptions(screen.getByLabelText('Show'), 'closed');
    expect(
      await screen.findByRole('link', { name: "Copy of a family's data: Alex Rivera" }),
    ).toBeInTheDocument();
    expect(screen.getByText('Done')).toBeInTheDocument();
  });

  it('SPK-IAM-001: a role that does not handle them is told so and nothing is read', async () => {
    const app = createTestApp({
      routes: { 'GET /me/permissions': mePermissions({ actions: ['identity.lookup_person'] }) },
    });
    render(app.at('/people/privacy-requests'));
    expect(await screen.findByText('Not available to you')).toBeInTheDocument();
    expect(app.fake.requests.some((r) => r.route === '/privacy-requests')).toBe(false);
  });

  it('a manager starts a deletion and sees what has to be settled first; deleting is not theirs', async () => {
    const user = userEvent.setup();
    let current = request();
    const app = createTestApp({
      routes: {
        'GET /me/permissions': MANAGER,
        'GET /privacy-requests/{id}': () => fakeResponse(200, current),
        'POST /privacy-requests/{id}/start': () => {
          current = started({
            blockers: [
              {
                code: 'finance.balance_owed',
                text: 'Money is still owed.',
                person: { personId: PERSON_ID, name: 'Alex Rivera' },
              },
            ],
          });
          return fakeResponse(200, current);
        },
      },
    });
    render(app.at(PATH));
    expect(await screen.findByRole('heading', { name: 'Delete an account' })).toBeInTheDocument();
    expect(screen.getByText('We are moving away.')).toBeInTheDocument();
    expect(screen.getByText('Alex Rivera, Mia Rivera')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Start' }));
    const settle = await screen.findByRole('list', { name: 'Settle first' });
    expect(within(settle).getByText('Money is still owed.')).toBeInTheDocument();
    expect(
      await screen.findByText('Reviewed. A system administrator carries the deletion out.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Delete for good' })).toBeNull();
    const sent = app.fake.requests.find((r) => r.route === '/privacy-requests/{id}/start');
    expect(sent?.body).toEqual({ expectedRevision: 1 });
    expect(sent?.headers['idempotency-key']).toBeTruthy();
  });

  it('§4.14: "Delete for good" waits until everything is settled, asks why, and shows the sign-ins to remove once', async () => {
    const user = userEvent.setup();
    let current = started({
      blockers: [{ code: 'finance.balance_owed', text: 'Money is still owed.', person: null }],
    });
    const app = createTestApp({
      routes: {
        'GET /me/permissions': ADMINISTRATOR,
        'GET /privacy-requests/{id}': () => fakeResponse(200, current),
        'POST /privacy-requests/{id}/erase': () => {
          current = started({
            status: 'completed',
            revision: 3,
            closedAt: '2026-10-24T12:00:00.000Z',
            people: [{ personId: PERSON_ID, name: 'Removed person' }],
            requestedBy: { personId: PERSON_ID, name: 'Removed person' },
            note: null,
            paymentsKeptUntil: '2033-10-24',
          });
          return fakeResponse(200, {
            request: current,
            removed: { persons: 2 },
            signIns: [{ issuer: 'https://sign-in.example.test', subject: 'subject-1' }],
            confirmation: 'not_sent',
          });
        },
      },
    });
    const view = render(app.at(PATH));
    expect(await screen.findByRole('button', { name: 'Delete for good' })).toBeDisabled();
    view.unmount();

    current = started();
    render(app.at(PATH));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Delete for good' })).toBeEnabled(),
    );
    await user.click(screen.getByRole('button', { name: 'Delete for good' }));
    const dialog = screen.getByRole('dialog', { name: 'Delete for good' });
    expect(within(dialog).getByText(/Alex Rivera, Mia Rivera everywhere/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Delete for good now' }));
    expect(within(dialog).getByText('Say why it is deleted.')).toBeInTheDocument();
    expect(app.fake.requests.some((r) => r.route === '/privacy-requests/{id}/erase')).toBe(false);
    await user.type(within(dialog).getByLabelText(/Reason/), 'Asked for in the app.');
    await user.click(within(dialog).getByRole('button', { name: 'Delete for good now' }));
    const after = await screen.findByTestId('after-deletion');
    expect(within(after).getByText('subject-1')).toBeInTheDocument();
    expect(within(after).getByText('at https://sign-in.example.test')).toBeInTheDocument();
    expect(within(after).getByText(/No email was sent. Tell them yourself/)).toBeInTheDocument();
    expect(await screen.findByText('Payment records kept until')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Delete for good' })).toBeNull();
    expect(app.fake.requests.find((r) => r.route === '/privacy-requests/{id}/erase')?.body).toEqual(
      { reason: 'Asked for in the app.', expectedRevision: 2 },
    );
  });

  it('a request started and deleted in one visit no longer says it is being handled', async () => {
    const user = userEvent.setup();
    let current = started({ status: 'received', revision: 1 });
    const app = createTestApp({
      routes: {
        'GET /me/permissions': ADMINISTRATOR,
        'GET /privacy-requests/{id}': () => fakeResponse(200, current),
        'POST /privacy-requests/{id}/start': () => {
          current = started();
          return fakeResponse(200, current);
        },
        'POST /privacy-requests/{id}/erase': () => {
          current = started({ status: 'completed', closedAt: '2026-10-24T12:00:00.000Z' });
          return fakeResponse(200, {
            request: current,
            removed: { persons: 1 },
            signIns: [],
            confirmation: 'not_sent',
          });
        },
      },
    });
    render(app.at(PATH));
    await user.click(await screen.findByRole('button', { name: 'Start' }));
    expect(await screen.findByText(/Started\. They see/)).toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: 'Delete for good' }));
    await user.type(screen.getByLabelText(/Reason/), 'Asked for in the app.');
    await user.click(screen.getByRole('button', { name: 'Delete for good now' }));
    expect(await screen.findByTestId('after-deletion')).toBeInTheDocument();
    expect(await screen.findByText('Done')).toBeInTheDocument();
    expect(screen.queryByText(/Started\. They see/)).toBeNull();
  });

  it('§4.9: a deletion whose answer was lost is shown as done, without the sign-ins', async () => {
    const user = userEvent.setup();
    let current = started();
    const app = createTestApp({
      routes: {
        'GET /me/permissions': ADMINISTRATOR,
        'GET /privacy-requests/{id}': () => fakeResponse(200, current),
        'POST /privacy-requests/{id}/erase': () => {
          current = started({ status: 'completed', closedAt: '2026-10-24T12:00:00.000Z' });
          return fakeResponse(409, apiErrorBody('IDEMPOTENCY_SECRET_WITHHELD'));
        },
      },
    });
    render(app.at(PATH));
    await user.click(await screen.findByRole('button', { name: 'Delete for good' }));
    await user.type(screen.getByLabelText(/Reason/), 'Asked for in the app.');
    await user.click(screen.getByRole('button', { name: 'Delete for good now' }));
    expect(await screen.findByText(/The deletion was already carried out/)).toBeInTheDocument();
    expect(await screen.findByText('Done')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('§4.14: the copy is one page that runs nothing it was given, and finishing needs an answer', async () => {
    const user = userEvent.setup();
    const files: DownloadedFile[] = [];
    restoreSaver = setFileSaver((file) => files.push(file));
    let current = started({
      kind: 'export',
      people: [{ personId: PERSON_ID, name: 'Alex Rivera' }],
    });
    const app = createTestApp({
      routes: {
        'GET /me/permissions': MANAGER,
        'GET /privacy-requests/{id}': () => fakeResponse(200, current),
        'GET /privacy-requests/{id}/data': {
          status: 200,
          body: {
            requestId: REQUEST_ID,
            producedAt: '2026-10-24T12:00:00.000Z',
            people: [{ personId: PERSON_ID, name: 'Alex Rivera' }],
            sections: [
              {
                title: 'Care notes',
                rows: [
                  { body: '<script>alert(1)</script> peanuts', status: 'active', retired: null },
                ],
              },
            ],
          },
        },
        'POST /privacy-requests/{id}/complete': () => {
          current = started({
            kind: 'export',
            status: 'completed',
            closedAt: '2026-10-24T12:00:00.000Z',
            answer: 'Handed over at the desk.',
          });
          return fakeResponse(200, current);
        },
      },
    });
    render(app.at(PATH));
    await user.click(await screen.findByRole('button', { name: 'Download the copy' }));
    expect(await screen.findByText('Downloaded')).toBeInTheDocument();
    expect(files).toHaveLength(1);
    expect(files[0]!.filename).toMatch(/^data-copy-[0-9a-f]{8}\.html$/);
    expect(files[0]!.content).toContain('&lt;script&gt;alert(1)&lt;/script&gt; peanuts');
    expect(files[0]!.content).not.toContain('<script');
    // A column nobody filled in is not shown.
    expect(files[0]!.content).not.toContain('Retired');
    await user.click(screen.getByRole('button', { name: 'Finish' }));
    await user.click(screen.getByRole('button', { name: 'Finish the request' }));
    expect(screen.getByText('Write the answer they will read.')).toBeInTheDocument();
    await user.type(screen.getByLabelText(/Answer/), 'Handed over at the desk.');
    await user.click(screen.getByRole('button', { name: 'Finish the request' }));
    expect(await screen.findByText('Our answer')).toBeInTheDocument();
    expect(
      app.fake.requests.find((r) => r.route === '/privacy-requests/{id}/complete')?.body,
    ).toEqual({ answer: 'Handed over at the desk.', expectedRevision: 2 });
  });

  it('SPK-UX-008: a request that changed meanwhile offers Reload and keeps the answer typed', async () => {
    const user = userEvent.setup();
    let reads = 0;
    const app = createTestApp({
      routes: {
        'GET /me/permissions': MANAGER,
        'GET /privacy-requests/{id}': () => {
          reads += 1;
          return fakeResponse(200, request({ revision: reads }));
        },
        'POST /privacy-requests/{id}/decline': {
          status: 409,
          body: apiErrorBody('STALE_REVISION', { nextAction: 'reload_and_retry' }),
        },
      },
    });
    render(app.at(PATH));
    await user.click(await screen.findByRole('button', { name: 'Decline' }));
    await user.type(screen.getByLabelText(/Answer/), 'Please ask with your own sign-in.');
    await user.click(screen.getByRole('button', { name: 'Decline the request' }));
    await user.click(await screen.findByRole('button', { name: 'Reload' }));
    await waitFor(() => expect(reads).toBeGreaterThan(1));
    expect(screen.getByLabelText(/Answer/)).toHaveValue('Please ask with your own sign-in.');
  });

  it('writes down a request made at the desk, with how staff knew it was them', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        'GET /me/permissions': mePermissions({
          actions: ['identity.lookup_person', 'identity.record_privacy_request'],
        }),
        'GET /people/{id}': { status: 200, body: person() },
        'GET /people/{id}/authority': { status: 200, body: authority() },
        'GET /customers/{personId}/timeline': { status: 200, body: timeline() },
        'POST /privacy-requests': (req) => {
          // The desk's answer says nothing about what has to be settled first.
          const {
            note: _n,
            answer: _a,
            blockers: _b,
            leftOut: _l,
            startedAt: _s,
            paymentsKeptUntil: _p,
            formsKeptUntil: _f,
            ...summary
          } = request({ source: 'staff', kind: (req.body as { kind: string }).kind });
          return fakeResponse(201, summary);
        },
      },
    });
    render(app.at(`/people/${PERSON_ID}`));
    await user.click(await screen.findByRole('button', { name: 'They asked me' }));
    // Nobody is a child of this person, so nothing is offered about one.
    expect(screen.getAllByRole('radio')).toHaveLength(2);
    await user.click(screen.getByRole('button', { name: 'Write it down' }));
    expect(screen.getByText('Choose what they asked for.')).toBeInTheDocument();
    await user.click(screen.getByRole('radio', { name: 'Their account to be deleted' }));
    await user.type(screen.getByLabelText(/How they asked/), 'At the desk, with photo ID.');
    await user.click(screen.getByRole('button', { name: 'Write it down' }));
    expect(await screen.findByText('Written down. A manager answers it.')).toBeInTheDocument();
    expect(
      app.fake.requests.find((r) => r.method === 'POST' && r.route === '/privacy-requests')?.body,
    ).toEqual({ personId: PERSON_ID, kind: 'delete', reason: 'At the desk, with photo ID.' });
  });

  it("§4.14: a parent can ask at the desk for one child's record only", async () => {
    const user = userEvent.setup();
    const mia = {
      actorPersonId: PERSON_ID,
      actorDisplayName: 'Alex Rivera',
      subjectPersonId: CHILD_ID,
      subjectDisplayName: 'Mia Rivera',
    };
    const app = createTestApp({
      routes: {
        'GET /me/permissions': mePermissions({
          actions: [
            'identity.lookup_person',
            'identity.read_authority',
            'identity.record_privacy_request',
          ],
        }),
        'GET /people/{id}': { status: 200, body: person() },
        'GET /people/{id}/authority': {
          status: 200,
          body: authority({
            grants: [
              grantView('view', undefined, mia),
              // Somebody they only collect is not theirs to ask about.
              grantView('collect', '0192f1a0-0000-7000-8000-000000000799', {
                ...mia,
                relationshipKind: 'caregiver',
                subjectPersonId: '0192f1a0-0000-7000-8000-000000000798',
                subjectDisplayName: 'Leo Park',
              }),
            ],
          }),
        },
        'GET /customers/{personId}/timeline': { status: 200, body: timeline() },
        'POST /privacy-requests': () => fakeResponse(201, request({ scope: 'child' })),
      },
    });
    render(app.at(`/people/${PERSON_ID}`));
    await user.click(await screen.findByRole('button', { name: 'They asked me' }));
    await user.click(
      await screen.findByRole('radio', { name: "Only Mia Rivera's record to be deleted" }),
    );
    expect(screen.queryByRole('radio', { name: /Leo Park/ })).toBeNull();
    await user.type(screen.getByLabelText(/How they asked/), 'By phone, called back.');
    await user.click(screen.getByRole('button', { name: 'Write it down' }));
    expect(await screen.findByText('Written down. A manager answers it.')).toBeInTheDocument();
    expect(
      app.fake.requests.find((r) => r.method === 'POST' && r.route === '/privacy-requests')?.body,
    ).toEqual({
      personId: PERSON_ID,
      childPersonId: CHILD_ID,
      kind: 'delete',
      reason: 'By phone, called back.',
    });
  });

  it('SPK-IAM-005: a copy says whose data is left out, and what is never in it', async () => {
    const app = createTestApp({
      routes: {
        'GET /me/permissions': MANAGER,
        'GET /privacy-requests/{id}': {
          status: 200,
          body: started({
            kind: 'export',
            leftOut: [{ personId: CHILD_ID, name: 'Mia Rivera' }],
          }),
        },
      },
    });
    render(app.at(PATH));
    const left = await screen.findByRole('list', { name: 'Left out of the copy' });
    expect(within(left).getByRole('link', { name: 'Mia Rivera' })).toHaveAttribute(
      'href',
      `/people/${CHILD_ID}`,
    );
    expect(screen.getByText(/may not see this child now/)).toBeInTheDocument();
    expect(screen.getByText(/another adult's messages/)).toBeInTheDocument();
  });
});

describe('the copy as a page (§4.14)', () => {
  it('names columns in words, writes lists out and says when nothing is held', () => {
    expect(columnWords('dateOfBirth')).toBe('Date of birth');
    const page = copyAsPage({
      requestId: REQUEST_ID,
      producedAt: '2026-10-24T12:00:00.000Z',
      people: [{ personId: PERSON_ID, name: "Alex O'Neil" }],
      sections: [{ title: 'Teams', rows: [{ names: ['Red', 'Blue'], captain: true }] }],
    });
    const money = copyAsPage({
      requestId: REQUEST_ID,
      producedAt: '2026-10-24T12:00:00.000Z',
      people: [],
      sections: [
        {
          title: 'Fees',
          rows: [{ description: 'Fall term', amountMinor: 20_000, paidMinor: 0, currency: 'USD' }],
        },
      ],
    });
    // Money as money: never a number of cents under a column called "Amount minor".
    expect(money).toContain('<th scope="col">Amount</th><th scope="col">Paid</th>');
    expect(money).toContain('<td>$200.00</td><td>$0.00</td>');
    expect(money).not.toContain('Currency');
    expect(page).toContain('Alex O&#39;Neil');
    expect(page).toContain('<td>Red, Blue</td><td>yes</td>');
    expect(
      copyAsPage({
        requestId: REQUEST_ID,
        producedAt: '2026-10-24T12:00:00.000Z',
        people: [],
        sections: [],
      }),
    ).toContain('Nothing is held.');
  });
});
