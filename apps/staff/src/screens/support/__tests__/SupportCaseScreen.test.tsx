/**
 * SCR-S-49 Support cases (SPK-SUPPORT-001, SPK-SUPPORT-002, SPK-SUPPORT-003): the queue with
 * filters and paging; opening a case needs a category; the case shows owner, category, related
 * records with their own state, history and actions; status changes are exactly the API's
 * `allowedEvents` with the expected revision; a note is history only; STALE_REVISION offers
 * Reload; an unknown action outcome says not to repeat it; a case the viewer may not see is not
 * available. Stage 3: the queue filters by origin (the customer's own requests) and marks customer
 * requests; the subject is named (and a merged subject links to its surviving record); ending a
 * case while related records or operations recover needs an acknowledgment with a reason, sent as
 * `acknowledgeOpenRecovery` (the API refuses RELATED_RECORD_IN_RECOVERY otherwise, listing the
 * operations); the case's audit history is offered to roles that may read the audit log.
 */
import { apiErrorBody, fakeResponse } from '@sportspark/api-client/testing';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { FACILITY_A, createTestApp, mePermissions, staffMe } from '../../../testing/test-app';
import { CHECKOUT_ID, EXCEPTION_ID, operationalException } from '../../today/__tests__/fixtures';
import { findErrorCode } from '../../../testing/error-code';

const CASE_ID = '0192f1a0-0000-7000-8000-000000000c01';
const SUBJECT_ID = '0192f1a0-0000-7000-8000-000000000101';
const SURVIVOR_ID = '0192f1a0-0000-7000-8000-000000000109';
const OPERATION_ID = '0192f1a0-0000-7000-8000-000000000c0f';
const ACTOR = { kind: 'staff', accountId: null, personId: null, actorLabel: 'Support Sam' };

function names(...people: [string, string, string][]) {
  return {
    status: 200,
    body: {
      items: people.map(([personId, givenName, familyName]) => ({
        personId,
        canonicalPersonId: personId,
        givenName,
        familyName,
        displayName: `${givenName} ${familyName}`,
        kind: 'adult',
      })),
    },
  };
}

function supportCase(overrides: Record<string, unknown> = {}) {
  return {
    id: CASE_ID,
    facilityId: FACILITY_A,
    category: 'payment',
    priority: 'high',
    status: 'open',
    title: 'Charged but not registered',
    description: 'Customer says the card was charged.',
    subject: { personId: SUBJECT_ID, householdId: null, canonicalPersonId: SUBJECT_ID },
    owner: { personId: null, queue: 'support_operator' },
    relatedRecords: [{ type: 'checkout', id: CHECKOUT_ID }],
    origin: { type: 'operational_exception', id: EXCEPTION_ID },
    dueAt: '2026-10-24T18:00:00.000Z',
    overdue: false,
    resolution: null,
    resolvedAt: null,
    closedAt: null,
    openedBy: ACTOR,
    openedVia: 'staff',
    allowedEvents: ['wait_customer', 'wait_internal', 'resolve', 'close'],
    revision: 3,
    createdAt: '2026-10-24T10:00:00.000Z',
    updatedAt: '2026-10-24T11:00:00.000Z',
    events: [
      {
        id: 'ev-1',
        sequence: 1,
        kind: 'status',
        body: null,
        fromStatus: null,
        toStatus: 'open',
        caseActionId: null,
        details: {},
        actor: ACTOR,
        occurredAt: '2026-10-24T10:00:00.000Z',
      },
      {
        id: 'ev-2',
        sequence: 2,
        kind: 'note',
        body: 'Called the customer back',
        fromStatus: null,
        toStatus: null,
        caseActionId: null,
        details: {},
        actor: ACTOR,
        occurredAt: '2026-10-24T10:30:00.000Z',
      },
    ],
    actions: [
      {
        id: 'act-1',
        caseId: CASE_ID,
        actionId: 'finance.refund',
        via: 'helper',
        status: 'unknown',
        commandOperationId: null,
        auditRecordId: null,
        supportOperationId: null,
        record: null,
        input: {},
        error: null,
        note: null,
        actor: ACTOR,
        requestedAt: '2026-10-24T10:45:00.000Z',
        completedAt: null,
        revision: 1,
      },
    ],
    ...overrides,
  };
}

function detailRoutes(extra: Record<string, unknown> = {}) {
  return {
    'GET /cases/{id}': { status: 200, body: supportCase() },
    'GET /exceptions/{id}': { status: 200, body: operationalException() },
    'GET /registration-checkouts/{id}': {
      status: 200,
      body: { id: CHECKOUT_ID, status: 'recovery_required' },
    },
    'GET /person-names': names(
      [SUBJECT_ID, 'Alex', 'Rivera'],
      [SURVIVOR_ID, 'Alexandra', 'Rivera'],
    ),
    ...extra,
  };
}

describe('SCR-S-49 SupportCasesScreen', () => {
  it('lists cases with owner, category, priority and status as text, filtered by the API', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        'GET /cases': { status: 200, body: { items: [supportCase()], nextCursor: null } },
      },
    });
    render(app.at('/admin/cases'));
    const list = await screen.findByRole('list', { name: 'Support cases' });
    const row = within(list)
      .getByRole('link', { name: 'Charged but not registered' })
      .closest('li');
    expect(within(row as HTMLElement).getByText('Status: open')).toBeInTheDocument();
    expect(within(row as HTMLElement).getByText('Priority: high')).toBeInTheDocument();
    expect(
      within(row as HTMLElement).getByText(/payment · owner Support operator/),
    ).toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText('Status'), 'waiting_customer');
    await waitFor(() =>
      expect(
        app.fake.requests.some(
          (r) => r.route === '/cases' && r.query['status'] === 'waiting_customer',
        ),
      ).toBe(true),
    );
  });

  it('SPK-SUPPORT-002: filters customer-originated requests through the API and marks them', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        'GET /cases': {
          status: 200,
          body: { items: [supportCase({ openedVia: 'customer', origin: null })], nextCursor: null },
        },
      },
    });
    render(app.at('/admin/cases'));
    const list = await screen.findByRole('list', { name: 'Support cases' });
    expect(within(list).getByText('Customer request')).toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText('Origin'), 'customer');
    await waitFor(() =>
      expect(
        app.fake.requests.some((r) => r.route === '/cases' && r.query['origin'] === 'customer'),
      ).toBe(true),
    );
  });

  it('filters "assigned to me" with the viewer’s person id from GET /me', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: { 'GET /cases': { status: 200, body: { items: [], nextCursor: null } } },
    });
    render(app.at('/admin/cases'));
    await screen.findByText(/No cases match/);
    await user.click(screen.getByLabelText('Assigned to me'));
    const personId = staffMe().body.principal.personId;
    await waitFor(() =>
      expect(
        app.fake.requests.some(
          (r) => r.route === '/cases' && r.query['ownerPersonId'] === personId,
        ),
      ).toBe(true),
    );
  });

  it('pages with the API cursor', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        'GET /cases': (req) =>
          fakeResponse(200, {
            items: [
              supportCase(
                req.query['cursor'] === 'n-2'
                  ? { id: '0192f1a0-0000-7000-8000-000000000c02', title: 'Second page case' }
                  : {},
              ),
            ],
            nextCursor: req.query['cursor'] === 'n-2' ? null : 'n-2',
          }),
      },
    });
    render(app.at('/admin/cases'));
    await user.click(await screen.findByRole('button', { name: 'Show more cases' }));
    const more = await screen.findByRole('list', { name: 'More support cases' });
    expect(within(more).getByText('Second page case')).toBeInTheDocument();
  });

  it('shows ACCESS_DENIED as not available', async () => {
    const app = createTestApp({
      routes: { 'GET /cases': () => fakeResponse(403, apiErrorBody('ACCESS_DENIED')) },
    });
    render(app.at('/admin/cases'));
    expect(await screen.findByText('Not available')).toBeInTheDocument();
  });

  it('is reachable from the Administration area when support.read_case is permitted', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        'GET /me/permissions': mePermissions({ actions: ['support.read_case'] }),
        'GET /cases': { status: 200, body: { items: [], nextCursor: null } },
      },
    });
    render(app.at('/admin'));
    await user.click(await screen.findByRole('link', { name: 'Support cases' }));
    expect(await screen.findByRole('heading', { name: 'Support cases' })).toBeInTheDocument();
  });
});

describe('SCR-S-49 OpenCaseScreen', () => {
  it('requires a category and opens the case for the subject from the person record', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        'GET /people/{id}': () => fakeResponse(404, apiErrorBody('NOT_FOUND')),
        'POST /cases': { status: 201, body: supportCase() },
        ...detailRoutes(),
      },
    });
    render(app.at(`/admin/cases/new?subject=${SUBJECT_ID}`));
    const form = await screen.findByRole('form', { name: 'Open a support case' });
    await user.type(within(form).getByLabelText(/^Title/), 'Charged but not registered');
    await user.click(within(form).getByRole('button', { name: 'Open case' }));
    expect(within(form).getByText('Choose a category.')).toBeInTheDocument();
    expect(app.fake.requests.some((r) => r.route === '/cases' && r.method === 'POST')).toBe(false);
    await user.selectOptions(within(form).getByLabelText(/^Category/), 'payment');
    await user.click(within(form).getByRole('button', { name: 'Open case' }));
    expect(
      await screen.findByRole('heading', { name: 'Charged but not registered' }),
    ).toBeInTheDocument();
    const post = app.fake.requests.find((r) => r.route === '/cases' && r.method === 'POST');
    expect(post?.body).toEqual({
      category: 'payment',
      priority: 'normal',
      title: 'Charged but not registered',
      subjectPersonId: SUBJECT_ID,
      relatedRecords: [],
    });
  });
});

describe('SPK-UX-010: opening a case in the desk’s words', () => {
  const people = {
    'GET /me/permissions': mePermissions({
      actions: ['support.open_case', 'identity.lookup_person'],
    }),
    'GET /people': {
      status: 200,
      body: {
        items: [
          {
            id: SUBJECT_ID,
            kind: 'adult',
            status: 'active',
            givenName: 'Alex',
            familyName: 'Rivera',
            preferredName: null,
          },
        ],
        nextCursor: null,
      },
    },
    'GET /people/{id}': {
      status: 200,
      body: {
        id: SUBJECT_ID,
        kind: 'adult',
        status: 'active',
        givenName: 'Alex',
        familyName: 'Rivera',
        preferredName: null,
      },
    },
  };

  it('the customer is chosen by name, the team and the record by what they are called; the codes go in the request only', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: { ...detailRoutes(), ...people, 'POST /cases': { status: 201, body: supportCase() } },
    });
    render(app.at('/admin/cases/new'));
    const form = await screen.findByRole('form', { name: 'Open a support case' });
    await user.selectOptions(within(form).getByLabelText(/^Category/), 'Payment');
    await user.type(within(form).getByLabelText(/^Title/), 'Paid twice');
    await user.click(await within(form).findByRole('button', { name: /^Find by name/ }));
    await user.type(within(form).getByLabelText('Find by name or contact'), 'Alex{Enter}');
    await user.click(await within(form).findByRole('button', { name: /^Use Alex Rivera/ }));
    expect(await within(form).findByText(/^Alex Rivera/)).toBeInTheDocument();
    await user.selectOptions(
      within(form).getByLabelText('Team that works on it'),
      'Finance operator',
    );
    await user.selectOptions(within(form).getByLabelText('What it is about'), 'A payment');
    await user.click(within(form).getByRole('button', { name: 'Open case' }));
    expect(within(form).getByText('Paste the web address of its page.')).toBeInTheDocument();
    // The customer's own page is no payment: a wrong address is said, never sent as one.
    const address = within(form).getByLabelText('Web address of its page');
    await user.type(address, `https://staff.example.test/people/${SUBJECT_ID}`);
    await user.click(within(form).getByRole('button', { name: 'Open case' }));
    expect(within(form).getByText(/^This is the address of another page\./)).toBeInTheDocument();
    expect(app.fake.requests.some((r) => r.route === '/cases' && r.method === 'POST')).toBe(false);
    await user.clear(address);
    await user.type(
      address,
      `https://staff.example.test/finance/payments/${CHECKOUT_ID}?from=today`,
    );
    expect(form.textContent).not.toMatch(/[a-z]+_[a-z]+|[0-9a-f]{8}-[0-9a-f]{4}/);
    expect(form.textContent).not.toMatch(/\b(queue|reference|slug|system)\b/i);
    await user.click(within(form).getByRole('button', { name: 'Open case' }));
    await waitFor(() =>
      expect(
        app.fake.requests.find((r) => r.route === '/cases' && r.method === 'POST')?.body,
      ).toEqual({
        category: 'payment',
        priority: 'normal',
        title: 'Paid twice',
        subjectPersonId: SUBJECT_ID,
        ownerQueue: 'finance_operator',
        relatedRecords: [{ type: 'payment_attempt', id: CHECKOUT_ID }],
      }),
    );
  });
});

describe('SCR-S-49 SupportCaseScreen', () => {
  it('SPK-SUPPORT-002: shows owner, category, related records with their own state, history and actions', async () => {
    const app = createTestApp({ routes: detailRoutes() });
    render(app.at(`/admin/cases/${CASE_ID}`));
    expect(
      await screen.findByRole('heading', { name: 'Charged but not registered' }),
    ).toBeInTheDocument();
    expect(screen.getByText('Status: open')).toBeInTheDocument();
    const facts = screen.getByLabelText('Case');
    expect(within(facts).getByText('Support operator')).toBeInTheDocument();
    expect(await within(facts).findByRole('link', { name: 'Alex Rivera' })).toHaveAttribute(
      'href',
      `/people/${SUBJECT_ID}`,
    );
    expect(within(facts).getByText('By staff')).toBeInTheDocument();
    // The related checkout is in recovery: shown beside the case.
    const related = screen.getByRole('list', { name: 'What it is about' });
    expect(await within(related).findByText('Recovery required')).toBeInTheDocument();
    // The origin exception and its own status.
    expect(await screen.findByText('Task: open')).toBeInTheDocument();
    const history = screen.getByRole('list', { name: 'Case history' });
    expect(within(history).getByText('Called the customer back')).toBeInTheDocument();
    const actions = screen.getByRole('list', { name: 'What was done' });
    expect(within(actions).getByText('Refund')).toBeInTheDocument();
    expect(within(actions).getByText('not known yet')).toBeInTheDocument();
    // SPK-SCHED-008: in the facility's time, like the rest of the page.
    expect(await within(actions).findByText(/ P[SD]T$/)).toBeInTheDocument();
    expect(within(actions).getByText(/Do not do it again/)).toBeInTheDocument();
  });

  it('SUP-06: a customer reply is marked in the history as from the customer and visible to them', async () => {
    const reply = {
      id: 'ev-3',
      sequence: 3,
      kind: 'customer_reply',
      body: 'The second charge was on 3 January.',
      fromStatus: null,
      toStatus: null,
      caseActionId: null,
      details: {},
      actor: { ...ACTOR, kind: 'customer', actorLabel: 'Alex Rivera' },
      occurredAt: '2026-10-24T10:45:00.000Z',
    };
    const base = supportCase();
    const app = createTestApp({
      routes: detailRoutes({
        'GET /cases/{id}': {
          status: 200,
          body: { ...base, openedVia: 'customer', events: [...base.events, reply] },
        },
      }),
    });
    render(app.at(`/admin/cases/${CASE_ID}`));
    const history = await screen.findByRole('list', { name: 'Case history' });
    expect(
      within(history).getByText('Reply from the customer (visible to them)'),
    ).toBeInTheDocument();
    expect(within(history).getByText('The second charge was on 3 January.')).toBeInTheDocument();
    // A staff note stays a plain note: nothing marks it as visible to the customer.
    expect(within(history).getAllByText(/visible to them/)).toHaveLength(1);
  });

  it('offers exactly the allowed events; resolving needs a resolution and sends the expected revision', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: detailRoutes({
        'GET /exceptions/{id}': { status: 200, body: operationalException({ status: 'resolved' }) },
        'GET /registration-checkouts/{id}': {
          status: 200,
          body: { id: CHECKOUT_ID, status: 'completed' },
        },
        'POST /cases/{id}/transition': {
          status: 200,
          body: supportCase({
            status: 'resolved',
            revision: 4,
            allowedEvents: ['reopen', 'close'],
          }),
        },
      }),
    });
    render(app.at(`/admin/cases/${CASE_ID}`));
    const panel = await screen.findByRole('region', { name: 'Status' });
    expect(within(panel).queryByRole('button', { name: 'Reopen' })).toBeNull();
    expect(
      within(panel).getByRole('button', { name: 'Wait for the customer' }),
    ).toBeInTheDocument();
    await user.click(within(panel).getByRole('button', { name: 'Resolve' }));
    expect(
      within(panel).getByText('Write in a sentence what you answered or did.'),
    ).toBeInTheDocument();
    expect(app.fake.requests.some((r) => r.route === '/cases/{id}/transition')).toBe(false);
    // SPK-UX-010: the everyday end is the one offered: a question answered needs one sentence.
    expect(within(panel).getByLabelText('How it ended')).toHaveDisplayValue(
      'The question was answered',
    );
    await user.type(within(panel).getByLabelText('What you answered or did'), 'Explained the hold');
    await user.click(within(panel).getByRole('button', { name: 'Resolve' }));
    expect(await within(panel).findByText('Saved. The case is now resolved.')).toBeInTheDocument();
    const post = app.fake.requests.find((r) => r.route === '/cases/{id}/transition');
    expect(post?.body).toEqual({
      event: 'resolve',
      expectedRevision: 3,
      resolution: { kind: 'information_provided', summary: 'Explained the hold' },
    });
  });

  it('SCR-S-49 recovery state: a related record in recovery is named beside Resolve and Close, and ending the case needs an acknowledgment', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: detailRoutes({
        'POST /cases/{id}/transition': {
          status: 200,
          body: supportCase({ status: 'closed', revision: 4, allowedEvents: [] }),
        },
      }),
    });
    render(app.at(`/admin/cases/${CASE_ID}`));
    const panel = await screen.findByRole('region', { name: 'Status' });
    const notice = await within(panel).findByRole('list', { name: 'Not put right yet' });
    expect(within(notice).getByText('Checkout: somebody has to finish it')).toBeInTheDocument();
    expect(
      within(notice).getByText('The task on Today: nobody has started on it'),
    ).toBeInTheDocument();
    await user.click(within(panel).getByRole('button', { name: 'Close' }));
    expect(
      within(panel).getByText('Confirm that the case can end although this is not put right yet.'),
    ).toBeInTheDocument();
    expect(app.fake.requests.some((r) => r.route === '/cases/{id}/transition')).toBe(false);
    await user.click(within(panel).getByLabelText(/I know that this is not put right yet/));
    // The acknowledgment needs a reason, recorded on the audit record.
    await user.click(within(panel).getByRole('button', { name: 'Close' }));
    expect(within(panel).getByText('Write why the case can end now.')).toBeInTheDocument();
    expect(app.fake.requests.some((r) => r.route === '/cases/{id}/transition')).toBe(false);
    await user.type(
      within(panel).getByLabelText(/Why the case may end now/),
      'Finance owns the recovery',
    );
    await user.click(within(panel).getByRole('button', { name: 'Close' }));
    expect(await within(panel).findByText('Saved. The case is now closed.')).toBeInTheDocument();
    const post = app.fake.requests.find((r) => r.route === '/cases/{id}/transition');
    expect(post?.body).toEqual({
      event: 'close',
      expectedRevision: 3,
      acknowledgeOpenRecovery: true,
      reason: `Finance owns the recovery. Still in recovery: checkout ${CHECKOUT_ID} (recovery_required), operational_exception ${EXCEPTION_ID} (open)`,
    });
  });

  it('SUP-04: an ending the API refuses with RELATED_RECORD_IN_RECOVERY lists its operations and is sent again only with an acknowledgment', async () => {
    const user = userEvent.setup();
    let calls = 0;
    const app = createTestApp({
      routes: {
        'GET /cases/{id}': {
          status: 200,
          body: supportCase({ relatedRecords: [], origin: null }),
        },
        'GET /person-names': names([SUBJECT_ID, 'Alex', 'Rivera']),
        'POST /cases/{id}/transition': () => {
          calls += 1;
          return calls === 1
            ? fakeResponse(
                409,
                apiErrorBody('RESOURCE_CONFLICT', {
                  message: 'A record related to this case is still in recovery.',
                  details: {
                    code: 'RELATED_RECORD_IN_RECOVERY',
                    operations: [
                      {
                        operationId: OPERATION_ID,
                        kind: 'finance.refund',
                        status: 'recovery_required',
                      },
                    ],
                  },
                }),
              )
            : fakeResponse(200, supportCase({ status: 'closed', revision: 4, allowedEvents: [] }));
        },
      },
    });
    render(app.at(`/admin/cases/${CASE_ID}`));
    const panel = await screen.findByRole('region', { name: 'Status' });
    await user.click(within(panel).getByRole('button', { name: 'Close' }));
    expect(await findErrorCode(panel, 'RESOURCE_CONFLICT')).toBeInTheDocument();
    const notice = await within(panel).findByRole('list', { name: 'Not put right yet' });
    expect(within(notice).getByText('Refund: somebody has to finish it')).toBeInTheDocument();
    await user.click(within(panel).getByLabelText(/I know that this is not put right yet/));
    await user.type(within(panel).getByLabelText(/Why the case may end now/), 'Refund reconciled');
    await user.click(within(panel).getByRole('button', { name: 'Close' }));
    expect(await within(panel).findByText('Saved. The case is now closed.')).toBeInTheDocument();
    const posts = app.fake.requests.filter((r) => r.route === '/cases/{id}/transition');
    expect(posts[0]?.body).toEqual({ event: 'close', expectedRevision: 3 });
    expect(posts[1]?.body).toEqual({
      event: 'close',
      expectedRevision: 3,
      acknowledgeOpenRecovery: true,
      reason: `Refund reconciled. Still in recovery: operation ${OPERATION_ID} (recovery_required)`,
    });
    // A changed intent (the acknowledgment) is a new idempotency key.
    expect(posts[1]?.headers['idempotency-key']).not.toBe(posts[0]?.headers['idempotency-key']);
  });

  it('SPK-SUPPORT-003: a closing refused with ACTION_OUTCOME_UNKNOWN names the actions to record first', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        'GET /cases/{id}': { status: 200, body: supportCase({ relatedRecords: [], origin: null }) },
        'GET /person-names': names([SUBJECT_ID, 'Alex', 'Rivera']),
        'POST /cases/{id}/transition': () =>
          fakeResponse(
            409,
            apiErrorBody('RESOURCE_CONFLICT', {
              message: 'This case has an action whose outcome is not recorded yet.',
              nextAction: 'settle_case_action',
              details: { code: 'ACTION_OUTCOME_UNKNOWN', caseActionIds: ['act-1'] },
            }),
          ),
      },
    });
    render(app.at(`/admin/cases/${CASE_ID}`));
    const panel = await screen.findByRole('region', { name: 'Status' });
    await user.click(within(panel).getByRole('button', { name: 'Close' }));
    expect(await findErrorCode(panel, 'RESOURCE_CONFLICT')).toBeInTheDocument();
    const unsettled = within(panel).getByRole('list', { name: 'Not known yet how it ended' });
    expect(within(unsettled).getByRole('link', { name: 'Refund' })).toHaveAttribute(
      'href',
      '#case-action-act-1',
    );
  });

  it('SPK-SUPPORT-003: an exception manager records an unknown action’s outcome with evidence, so the case can close', async () => {
    const user = userEvent.setup();
    const settledAction = {
      ...(supportCase().actions[0] as Record<string, unknown>),
      status: 'succeeded',
      commandOperationId: OPERATION_ID,
      revision: 2,
    };
    let settled = false;
    const app = createTestApp({
      routes: {
        'GET /me/permissions': mePermissions({ actions: ['exceptions.manage'] }),
        'GET /cases/{id}': () =>
          fakeResponse(
            200,
            supportCase({
              relatedRecords: [],
              origin: null,
              revision: settled ? 4 : 3,
              actions: [settled ? settledAction : supportCase().actions[0]],
            }),
          ),
        'GET /person-names': names([SUBJECT_ID, 'Alex', 'Rivera']),
        'POST /cases/{id}/actions/{actionId}/settle': () => {
          settled = true;
          return fakeResponse(200, { case: supportCase({ revision: 4 }), action: settledAction });
        },
      },
    });
    render(app.at(`/admin/cases/${CASE_ID}`));
    const form = await screen.findByRole('form', { name: 'How it ended: Refund' });
    // Succeeded needs the command that ran; nothing is sent until the form is complete.
    await user.click(within(form).getByLabelText(/^It went through/));
    await user.type(within(form).getByLabelText(/^How you know/), 'Refund shown');
    await user.click(within(form).getByRole('button', { name: 'Write down how it ended' }));
    expect(
      within(form).getByText('Give the reference of what was done, or of its audit entry.'),
    ).toBeInTheDocument();
    expect(app.fake.requests.some((r) => r.route?.endsWith('/settle'))).toBe(false);
    await user.type(within(form).getByLabelText(/^Reference of what was done/), OPERATION_ID);
    await user.click(within(form).getByRole('button', { name: 'Write down how it ended' }));
    expect(await screen.findByText('Written down. Refund: done.')).toBeInTheDocument();
    const post = app.fake.requests.find((r) => r.route === '/cases/{id}/actions/{actionId}/settle');
    expect(post?.params).toEqual({ id: CASE_ID, actionId: 'act-1' });
    expect(post?.body).toEqual({
      outcome: 'succeeded',
      expectedRevision: 1,
      reason: 'Refund shown',
      operationId: OPERATION_ID,
    });
    expect(post?.headers['idempotency-key']).toMatch(/^key-/);
    // The case is re-read: the action is settled and its form is gone; the outcome stays announced.
    const actions = screen.getByRole('list', { name: 'What was done' });
    await waitFor(() => expect(within(actions).getByText('done')).toBeInTheDocument());
    expect(screen.queryByRole('form', { name: 'How it ended: Refund' })).toBeNull();
    expect(screen.getByText('Written down. Refund: done.')).toBeInTheDocument();
  });

  it('records a failed outcome with a reason only; an API refusal shows its code; without the role nothing is offered', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        'GET /me/permissions': mePermissions({ actions: ['exceptions.manage'] }),
        'GET /cases/{id}': {
          status: 200,
          body: supportCase({ relatedRecords: [], origin: null }),
        },
        'GET /person-names': names([SUBJECT_ID, 'Alex', 'Rivera']),
        'POST /cases/{id}/actions/{actionId}/settle': () =>
          fakeResponse(
            403,
            apiErrorBody('ACCESS_DENIED', {
              message: 'This outcome belongs to a queue outside your scope.',
            }),
          ),
      },
    });
    const first = render(app.at(`/admin/cases/${CASE_ID}`));
    const form = await screen.findByRole('form', { name: 'How it ended: Refund' });
    await user.click(within(form).getByLabelText(/^It did not/));
    await user.type(within(form).getByLabelText(/^How you know/), 'No refund in finance');
    await user.click(within(form).getByRole('button', { name: 'Write down how it ended' }));
    expect(await within(form).findByText('Not available to you')).toBeInTheDocument();
    expect(within(form).getByText(/a queue outside your scope/)).toBeInTheDocument();
    const post = app.fake.requests.find((r) => r.route === '/cases/{id}/actions/{actionId}/settle');
    expect(post?.body).toEqual({
      outcome: 'failed',
      expectedRevision: 1,
      reason: 'No refund in finance',
    });
    first.unmount();

    const reader = createTestApp({
      routes: {
        'GET /cases/{id}': { status: 200, body: supportCase({ relatedRecords: [], origin: null }) },
        'GET /person-names': names([SUBJECT_ID, 'Alex', 'Rivera']),
      },
    });
    render(reader.at(`/admin/cases/${CASE_ID}`));
    const actions = await screen.findByRole('list', { name: 'What was done' });
    expect(
      within(actions).getByText(/A general manager or support operator writes down how it ended/),
    ).toBeInTheDocument();
    expect(screen.queryByRole('form', { name: /^How it ended/ })).toBeNull();
  });

  it('Enter in the owner’s find-by-name box searches and never sends the assign command', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...detailRoutes({
          'GET /cases/{id}': {
            status: 200,
            body: supportCase({ owner: { personId: SUBJECT_ID, queue: 'support_operator' } }),
          },
        }),
        'GET /me/permissions': mePermissions({ actions: ['identity.lookup_person'] }),
        'GET /people': { status: 200, body: { items: [], nextCursor: null } },
      },
    });
    render(app.at(`/admin/cases/${CASE_ID}`));
    const form = await screen.findByRole('form', { name: 'Assign the case' });
    await user.click(
      within(form).getByRole('button', {
        name: 'Find by name for person',
      }),
    );
    await user.type(within(form).getByLabelText('Find by name or contact'), 'Sam{Enter}');
    await waitFor(() => expect(app.fake.requests.some((r) => r.route === '/people')).toBe(true));
    expect(app.fake.requests.some((r) => r.route === '/cases/{id}/assign')).toBe(false);
  });

  it('SCR-S-49: steps that do not end the case need no acknowledgment while records are in recovery', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: detailRoutes({
        'POST /cases/{id}/transition': {
          status: 200,
          body: supportCase({ status: 'waiting_customer', revision: 4 }),
        },
      }),
    });
    render(app.at(`/admin/cases/${CASE_ID}`));
    const panel = await screen.findByRole('region', { name: 'Status' });
    await within(panel).findByRole('list', { name: 'Not put right yet' });
    await user.click(within(panel).getByRole('button', { name: 'Wait for the customer' }));
    expect(
      await within(panel).findByText('Saved. The case is now waiting for the customer.'),
    ).toBeInTheDocument();
    const post = app.fake.requests.find((r) => r.route === '/cases/{id}/transition');
    expect(post?.body).toEqual({ event: 'wait_customer', expectedRevision: 3 });
  });

  it('reports STALE_REVISION with "Reload", which re-reads the case', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: detailRoutes({
        'POST /cases/{id}/transition': () =>
          fakeResponse(409, apiErrorBody('STALE_REVISION', { nextAction: 'reload_and_retry' })),
      }),
    });
    render(app.at(`/admin/cases/${CASE_ID}`));
    const panel = await screen.findByRole('region', { name: 'Status' });
    await user.click(within(panel).getByRole('button', { name: 'Wait for the customer' }));
    expect(await findErrorCode(panel, 'STALE_REVISION')).toBeInTheDocument();
    const reads = app.fake.requests.filter((r) => r.route === '/cases/{id}').length;
    await user.click(within(panel).getByRole('button', { name: 'Reload' }));
    await waitFor(() =>
      expect(app.fake.requests.filter((r) => r.route === '/cases/{id}').length).toBe(reads + 1),
    );
  });

  it('SPK-SUPPORT-003: a note is history only and is sent as a note', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: detailRoutes({ 'POST /cases/{id}/notes': { status: 201, body: supportCase() } }),
    });
    render(app.at(`/admin/cases/${CASE_ID}`));
    const panel = await screen.findByRole('region', { name: 'Add a note' });
    expect(
      within(panel).getByText(/A note changes nothing: a refund, a transfer/),
    ).toBeInTheDocument();
    await user.type(within(panel).getByLabelText(/^Note/), 'Refund requested in Finance');
    await user.click(within(panel).getByRole('button', { name: 'Add note' }));
    expect(await within(panel).findByText('Note added to the history.')).toBeInTheDocument();
    const post = app.fake.requests.find((r) => r.route === '/cases/{id}/notes');
    expect(post?.body).toEqual({ body: 'Refund requested in Finance' });
    expect(post?.headers['idempotency-key']).toMatch(/^key-/);
  });

  it('SPK-SUPPORT-003: something staff did is added by name with its reference, and only what their role can do', async () => {
    const user = userEvent.setup();
    const linked = { ...(supportCase().actions[0] as object), status: 'succeeded', via: 'linked' };
    const app = createTestApp({
      routes: detailRoutes({
        'GET /me/permissions': mePermissions({
          actions: [
            'support.work_case',
            'core.view_audit',
            'enrollment.transfer_enrollment',
            'entry.sync_offline',
          ],
        }),
        'POST /cases/{id}/actions': {
          status: 201,
          body: {
            case: supportCase(),
            action: { ...linked, actionId: 'enrollment.transfer_enrollment' },
          },
        },
      }),
    });
    render(app.at(`/admin/cases/${CASE_ID}`));
    // Closed until asked for: answering a question needs none of it.
    await user.click(await screen.findByRole('button', { name: 'Add something you did' }));
    const panel = screen.getByRole('region', { name: 'Add something you did' });
    const what = within(panel).getByLabelText(/^What you did/);
    expect(within(what).getAllByRole('option')).toHaveLength(2);
    await user.selectOptions(what, 'Move a registration');
    await user.click(within(panel).getByRole('button', { name: 'Add it' }));
    expect(within(panel).getByText('Enter the whole reference (36 characters).')).toBeVisible();
    expect(app.fake.requests.some((r) => r.route === '/cases/{id}/actions')).toBe(false);
    await user.type(within(panel).getByLabelText(/^Its reference/), OPERATION_ID);
    await user.click(within(panel).getByRole('button', { name: 'Add it' }));
    expect(await within(panel).findByText('Added. Move a registration: done.')).toBeInTheDocument();
    expect(app.fake.requests.find((r) => r.route === '/cases/{id}/actions')?.body).toEqual({
      actionId: 'enrollment.transfer_enrollment',
      operationId: OPERATION_ID,
    });
  });

  it('SPK-SUPPORT-002, SPK-SUPPORT-003: an outcome that needs something done says so in words, and sends nothing the service would refuse', async () => {
    const user = userEvent.setup();
    const asked = supportCase({
      openedVia: 'customer',
      origin: null,
      relatedRecords: [],
      actions: [],
    });
    const app = createTestApp({
      routes: detailRoutes({
        'GET /cases/{id}': { status: 200, body: asked },
        'POST /cases/{id}/transition': {
          status: 200,
          body: { ...asked, status: 'resolved', revision: 4, allowedEvents: ['reopen', 'close'] },
        },
      }),
    });
    render(app.at(`/admin/cases/${CASE_ID}`));
    const panel = await screen.findByRole('region', { name: 'Status' });
    const ended = within(panel).getByLabelText('How it ended');
    expect(within(panel).queryByText(/needs something that was done/)).toBeNull();
    await user.selectOptions(ended, 'Something was done for the customer');
    // Said as soon as it is chosen, before anything is refused.
    expect(within(panel).getByText(/^This needs something that was done/)).toBeInTheDocument();
    await user.type(within(panel).getByLabelText('What you answered or did'), 'Told them 9:00');
    await user.click(within(panel).getByRole('button', { name: 'Resolve' }));
    expect(ended).toHaveAccessibleDescription(/This needs something that was done/);
    expect(app.fake.requests.some((r) => r.route === '/cases/{id}/transition')).toBe(false);
    await user.selectOptions(ended, 'The question was answered');
    expect(within(panel).queryByText(/needs something that was done/)).toBeNull();
    await user.click(within(panel).getByRole('button', { name: 'Resolve' }));
    expect(await within(panel).findByText('Saved. The case is now resolved.')).toBeInTheDocument();
    expect(app.fake.requests.find((r) => r.route === '/cases/{id}/transition')?.body).toEqual({
      event: 'resolve',
      expectedRevision: 3,
      resolution: { kind: 'information_provided', summary: 'Told them 9:00' },
    });
  });

  describe('SPK-SUPPORT-002, SPK-UX-010: a request of a family, as the desk works on it', () => {
    const request = (over: Record<string, unknown> = {}) =>
      supportCase({
        title: 'Cancel a week: Winter camp',
        openedVia: 'customer',
        origin: null,
        // The child it is about; the parent wrote.
        openedBy: { ...ACTOR, kind: 'customer', personId: SURVIVOR_ID, actorLabel: 'customer' },
        relatedRecords: [
          { type: 'enrollment', id: OPERATION_ID },
          { type: 'payment_attempt', id: CHECKOUT_ID },
        ],
        actions: [],
        allowedEvents: ['wait_customer', 'wait_internal', 'resolve'],
        ...over,
      });
    const open = (body: unknown, extra: Record<string, unknown> = {}) => {
      const app = createTestApp({
        routes: detailRoutes({
          'GET /me/permissions': mePermissions({
            actions: ['support.work_case', 'enrollment.transfer_enrollment'],
          }),
          'GET /cases/{id}': { status: 200, body },
          'GET /enrollments/{id}': {
            status: 200,
            body: { id: OPERATION_ID, status: 'confirmed' },
          },
          'GET /payments/{id}': { status: 200, body: { id: CHECKOUT_ID, status: 'succeeded' } },
          ...extra,
        }),
      });
      render(app.at(`/admin/cases/${CASE_ID}`));
      return app;
    };

    it('whoever sent it is one click away, apart from the child it is about', async () => {
      open(request());
      const facts = await screen.findByLabelText('Case');
      expect(await within(facts).findByRole('link', { name: 'Alexandra Rivera' })).toHaveAttribute(
        'href',
        `/people/${SURVIVOR_ID}`,
      );
      expect(within(facts).getByText('Sent by')).toBeInTheDocument();
      expect(within(facts).getByText('Who it is about')).toBeInTheDocument();
      expect(within(facts).getByRole('link', { name: 'Alex Rivera' })).toBeInTheDocument();
      const about = screen.getByRole('list', { name: 'What it is about' });
      expect(within(about).getByText('Registration')).toBeInTheDocument();
      expect(within(about).getByText('Payment')).toBeInTheDocument();
    });

    it('a payment request that names a registration opens as a refund request, while it is not ended', async () => {
      open(request());
      expect(
        await screen.findByRole('link', { name: 'Open it as a refund request' }),
      ).toHaveAttribute('href', `/finance/refund-requests/${CASE_ID}`);
      cleanup();
      open(request({ category: 'schedule' }));
      await screen.findByRole('region', { name: 'Status' });
      expect(screen.queryByRole('link', { name: 'Open it as a refund request' })).toBeNull();
      cleanup();
      open(request({ status: 'resolved', allowedEvents: ['reopen', 'close'] }));
      await screen.findByRole('region', { name: 'Status' });
      expect(screen.queryByRole('link', { name: 'Open it as a refund request' })).toBeNull();
    });

    it('what the page says to do stays true after the answer', async () => {
      const onToday = /that also takes the request off Today/;
      open(request());
      expect(await screen.findByText(onToday)).toBeInTheDocument();
      cleanup();
      open(request({ status: 'waiting_customer', allowedEvents: ['resume', 'resolve'] }));
      expect(
        await screen.findByText(/It is off Today, and comes back when they reply in the app\./),
      ).toBeInTheDocument();
      expect(screen.queryByText(onToday)).toBeNull();
      cleanup();
      open(request({ status: 'resolved', allowedEvents: ['reopen', 'close'] }));
      expect(
        await screen.findByText(/It is off Today, and opens again when they reply in the app\./),
      ).toBeInTheDocument();
      expect(screen.queryByText(onToday)).toBeNull();
    });

    it('text that goes only with “Resolve” is not said to be saved with another step', async () => {
      const user = userEvent.setup();
      open(request(), {
        'POST /cases/{id}/transition': {
          status: 200,
          body: request({ status: 'waiting_customer', revision: 4 }),
        },
      });
      const panel = await screen.findByRole('region', { name: 'Status' });
      const answer = within(panel).getByLabelText('What you answered or did');
      await user.type(answer, 'Left a voicemail');
      await user.click(within(panel).getByRole('button', { name: 'Wait for the customer' }));
      expect(
        await within(panel).findByText(
          /^Saved\. The case is now waiting for the customer\. What you wrote .* is not kept yet/,
        ),
      ).toBeInTheDocument();
      expect(answer).toHaveValue('Left a voicemail');
    });

    it('SPK-SUPPORT-003: a role that cannot give the reference of what was done is not sent looking for it', async () => {
      const user = userEvent.setup();
      open(request());
      const panel = await screen.findByRole('region', { name: 'Status' });
      await user.selectOptions(
        within(panel).getByLabelText('How it ended'),
        'Something was done for the customer',
      );
      expect(
        within(panel).getByText(
          /There is none yet\. Choose “The question was answered” and write what you did\.$/,
        ),
      ).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Add something you did' })).toBeNull();
    });
  });

  it('SPK-UX-010: no code or internal word of the case is read on the page, whatever its state', async () => {
    const base = supportCase();
    const event = (over: object) => ({ ...base.events[0], id: JSON.stringify(over), ...over });
    const app = createTestApp({
      routes: detailRoutes({
        'GET /me/permissions': mePermissions({
          actions: [
            'exceptions.manage',
            'identity.lookup_person',
            'core.view_audit',
            'finance.refund',
          ],
        }),
        'GET /people/{id}': () => fakeResponse(404, apiErrorBody('NOT_FOUND')),
        'GET /cases/{id}': {
          status: 200,
          body: supportCase({
            status: 'waiting_internal',
            openedVia: 'hook',
            owner: { personId: SURVIVOR_ID, queue: 'finance_operator' },
            subject: {
              personId: SUBJECT_ID,
              householdId: '0192f1a0-0000-7000-8000-000000000201',
              canonicalPersonId: SUBJECT_ID,
            },
            resolution: { kind: 'customer_unreachable', summary: 'Three calls' },
            relatedRecords: [
              { type: 'checkout', id: CHECKOUT_ID },
              { type: 'enrollment', id: OPERATION_ID },
              { type: 'payment_attempt', id: SURVIVOR_ID },
            ],
            allowedEvents: ['resume', 'resolve', 'close'],
            events: [
              ...base.events,
              event({ fromStatus: 'open', toStatus: 'waiting_internal' }),
              event({ kind: 'assignment', toStatus: null }),
              event({ kind: 'action_link', toStatus: null }),
              event({ kind: 'update', toStatus: null }),
            ],
            actions: [
              ...base.actions,
              {
                ...base.actions[0],
                id: 'act-2',
                actionId: 'enrollment.transfer_enrollment',
                via: 'linked',
                status: 'failed',
                commandOperationId: OPERATION_ID,
                error: { code: 'CAPACITY_UNAVAILABLE', message: 'The class is full.' },
              },
            ],
          }),
        },
      }),
    });
    render(app.at(`/admin/cases/${CASE_ID}`));
    await screen.findByText('Status: waiting for another team');
    await screen.findByRole('list', { name: 'Not put right yet' });
    await userEvent.setup().click(screen.getByRole('button', { name: 'Add something you did' }));
    const text = [
      document.querySelector('main')?.textContent ?? document.body.textContent ?? '',
      // The name of the person who works on it, not the reference, is what a person reads.
      ...screen.getAllByRole('textbox').map((box) => (box as HTMLInputElement).value),
    ].join(' ');
    expect(text).toContain('Changed from open to waiting for another team');
    expect(text).toContain('The customer could not be reached');
    expect(text).toContain('Finance operator');
    expect(text).not.toMatch(/[a-z]+_[a-z]+/);
    expect(text).not.toMatch(/[a-z]+\.[a-z]+_?[a-z]*\b(?<!\.\s)/);
    expect(text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}/);
    expect(text).not.toMatch(/\b(command|operation|exception|module|queue|revision|linked)\b/i);
    // What the case is about has the desk's names, not the names of the records.
    expect(text).not.toMatch(/enrollment|attempt|obligation/i);
  });

  it('shows a case the viewer may not see as not available', async () => {
    const app = createTestApp({
      routes: { 'GET /cases/{id}': () => fakeResponse(404, apiErrorBody('NOT_FOUND')) },
    });
    render(app.at(`/admin/cases/${CASE_ID}`));
    expect(await screen.findByText('Not available')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Status' })).toBeNull();
  });

  it('SPK-SUPPORT-002: a customer’s own request says so, and a merged subject links to the surviving record', async () => {
    const app = createTestApp({
      routes: detailRoutes({
        'GET /cases/{id}': {
          status: 200,
          body: supportCase({
            openedVia: 'customer',
            subject: { personId: SUBJECT_ID, householdId: null, canonicalPersonId: SURVIVOR_ID },
          }),
        },
      }),
    });
    render(app.at(`/admin/cases/${CASE_ID}`));
    expect(await screen.findByText('Customer request')).toBeInTheDocument();
    expect(screen.getByText(/The customer sent this request/)).toBeInTheDocument();
    const facts = screen.getByLabelText('Case');
    expect(within(facts).getByText('As the customer’s own request')).toBeInTheDocument();
    expect(await within(facts).findByRole('link', { name: 'Alexandra Rivera' })).toHaveAttribute(
      'href',
      `/people/${SURVIVOR_ID}`,
    );
    expect(within(facts).getByText(/merged into/)).toBeInTheDocument();
  });

  it('a subject the viewer may not view is named as not available, never by id', async () => {
    const app = createTestApp({
      routes: detailRoutes({ 'GET /person-names': { status: 200, body: { items: [] } } }),
    });
    render(app.at(`/admin/cases/${CASE_ID}`));
    const facts = await screen.findByLabelText('Case');
    expect(await within(facts).findByText('a person not available to you')).toBeInTheDocument();
    expect(within(facts).queryByText(SUBJECT_ID)).toBeNull();
  });

  it('offers the case’s audit history only to roles that may read the audit log', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: detailRoutes({
        'GET /me/permissions': mePermissions({ actions: ['core.view_audit'] }),
        'GET /audit-records': { status: 200, body: { items: [], nextCursor: null } },
      }),
    });
    const first = render(app.at(`/admin/cases/${CASE_ID}`));
    const audit = await screen.findByRole('region', { name: 'Audit history' });
    await user.click(within(audit).getByRole('button', { name: 'Show audit history' }));
    expect(await within(audit).findByText('No audited actions')).toBeInTheDocument();
    expect(app.fake.requests.find((r) => r.route === '/audit-records')?.query).toMatchObject({
      targetType: 'support_case',
      targetId: CASE_ID,
    });
    first.unmount();

    const plain = createTestApp({
      routes: detailRoutes({
        'GET /me/permissions': mePermissions({ actions: ['support.read_case'] }),
      }),
    });
    render(plain.at(`/admin/cases/${CASE_ID}`));
    await screen.findByRole('heading', { name: 'Charged but not registered' });
    expect(screen.queryByRole('region', { name: 'Audit history' })).toBeNull();
  });
});
