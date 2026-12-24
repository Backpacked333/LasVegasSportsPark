/**
 * Staff S 4c household record (SPK-IAM-001, SPK-SUPPORT-001, §4.10, §4.14) and S 4a front desk
 * sale with the family chosen (SPK-PAY-009, SPK-PAY-012, money never optimistic).
 */
import { cashTender } from '../../../../features/registration-finance/__tests__/fixtures';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { FACILITY_A, createTestApp, mePermissions, staffMe } from '../../../../testing/test-app';
import { expectNothingUndecided } from '../../../../testing/decisions';

const HOUSEHOLD = '0192f1a0-0000-7000-8000-0000000000f9';
const DANA = '0192f1a0-0000-7000-8000-00000000da11';
const MAYA = '0192f1a0-0000-7000-8000-00000000aa01';
const FEE_2 = '0192f1a0-0000-7000-8000-00000000f002';
const FEE_3 = '0192f1a0-0000-7000-8000-00000000f003';
const CREDIT = '0192f1a0-0000-7000-8000-00000000cc01';

function person(id: string, givenName: string, kind: 'adult' | 'child', dateOfBirth: string) {
  return {
    id,
    kind,
    givenName,
    familyName: 'Ortiz',
    dateOfBirth,
    status: 'active',
    mergedIntoPersonId: null,
    revision: 1,
    createdAt: '2023-01-01T00:00:00.000Z',
    updatedAt: '2023-01-01T00:00:00.000Z',
    contactPoints:
      kind === 'adult'
        ? [
            {
              id: '0192f1a0-0000-7000-8000-0000000c0001',
              personId: id,
              kind: 'phone',
              value: '+17025550148',
              isPrimary: true,
              verifiedAt: null,
              createdAt: '2023-01-01T00:00:00.000Z',
            },
          ]
        : [],
  };
}

function obligation(id: string, description: string, dueAt: string) {
  return {
    id,
    debtor: { kind: 'person', personId: DANA },
    mode: 'individual',
    responsiblePayerPersonId: null,
    source: { kind: 'manual' },
    orderId: null,
    description,
    dueAt,
    status: 'open',
    totals: {
      amountMinor: 4_000,
      receivedMinor: 0,
      allocatedMinor: 0,
      remainingMinor: 4_000,
      excessMinor: 0,
      currency: 'USD',
    },
    contributions: [],
    liveAttempt: null,
    lastReminderAt: null,
    revision: 1,
    createdAt: '2026-10-01T00:00:00.000Z',
  };
}

/** `GET /v1/people/{id}/money-summary` for one member: Dana $80 in two fees and $25 credit, Maya $120. */
function moneySummary(personId: string) {
  const dana = personId === DANA;
  return {
    personId,
    accountBalance: [{ currency: 'USD', amountMinor: dana ? 8_000 : 12_000 }],
    openObligations: dana ? 2 : 1,
    pastDueObligations: 0,
    creditsAvailable: dana ? [{ currency: 'USD', amountMinor: 2_500 }] : [],
    creditsPendingApproval: [],
    paidThisYear: [],
    refundedThisYear: [],
    paidSince: '2026-01-01T00:00:00.000Z',
    yearTimeZone: 'America/Los_Angeles',
    asOf: '2026-10-24T12:00:00.000Z',
  };
}

function routes({ pickupChecked = false }: { pickupChecked?: boolean } = {}) {
  const me = staffMe([FACILITY_A]);
  return {
    'GET /me': me,
    'GET /me/permissions': mePermissions({
      actions: ['identity.read_care_notes', 'finance.record_tender'],
      enabled: ['point_of_sale', ...(pickupChecked ? (['supervised_pickup'] as const) : [])],
    }),
    'GET /households/{id}': {
      status: 200,
      body: {
        id: HOUSEHOLD,
        name: 'Ortiz household',
        members: [
          { personId: DANA, label: null },
          { personId: MAYA, label: null },
        ],
        revision: 1,
        createdAt: '2023-05-01T00:00:00.000Z',
      },
    },
    'GET /people/{id}': (request: { params: Record<string, string> }) =>
      new Response(
        JSON.stringify(
          request.params['id'] === DANA
            ? person(DANA, 'Dana', 'adult', '1990-04-11')
            : person(MAYA, 'Maya', 'child', '2018-03-01'),
        ),
        { status: 200 },
      ),
    // Each member's own summary: Dana owes two fees, Maya's league fee is hers (tour issue 6).
    'GET /people/{id}/money-summary': (request: { params: Record<string, string> }) =>
      new Response(JSON.stringify(moneySummary(request.params['id'] ?? '')), { status: 200 }),
    'GET /credits': {
      status: 200,
      body: {
        items: [
          {
            id: CREDIT,
            ownerPersonId: DANA,
            currency: 'USD',
            originalMinor: 2_500,
            remainingMinor: 2_500,
            permittedUses: ['obligation', 'registration'],
            sourceKind: 'goodwill',
            sourceId: null,
            status: 'active',
            expiresAt: null,
            reason: 'Make-up class, Oct',
            approvedAt: null,
            redemptions: [],
            revision: 1,
            createdAt: '2026-10-01T00:00:00.000Z',
          },
        ],
        nextCursor: null,
      },
    },
    'GET /people/{id}/waivers': {
      status: 200,
      body: {
        personId: MAYA,
        evaluated: true,
        waivers: [
          {
            policyKey: 'liability',
            title: 'Liability waiver',
            status: 'current',
            reason: null,
            currentVersion: null,
            acceptance: null,
            validUntil: '2026-11-03T00:00:00.000Z',
            lapsedAt: null,
            rule: null,
            evaluatedAt: '2026-10-24T12:00:00.000Z',
            history: [],
            overrides: [],
          },
        ],
      },
    },
    'GET /visits': { status: 200, body: { items: [], nextCursor: null } },
    'GET /enrollments': {
      status: 200,
      body: {
        items: [
          {
            id: '0192f1a0-0000-7000-8000-00000000e001',
            status: 'confirmed',
            offering: { name: 'Desert Foxes U9 training' },
            price: { basePriceMinor: 12_000, currency: 'USD', chargeLines: [], priceRuleId: 'x' },
          },
        ],
        nextCursor: null,
      },
    },
    'GET /people/{id}/care-notes': {
      status: 200,
      body: {
        personId: MAYA,
        notes: [
          {
            id: '0192f1a0-0000-7000-8000-0000000000c9',
            personId: MAYA,
            kind: 'allergy',
            body: 'Peanuts. Carries an adrenaline pen.',
            status: 'active',
            recordedAt: '2026-01-01T00:00:00.000Z',
            retiredAt: null,
            revision: 1,
          },
        ],
      },
    },
    'GET /people/{id}/authority': {
      status: 200,
      body: {
        personId: MAYA,
        relationships: [],
        grants: [
          {
            grantId: '0192f1a0-0000-7000-8000-0000000a0001',
            relationshipId: '0192f1a0-0000-7000-8000-0000000000e9',
            relationshipKind: 'guardian',
            actorPersonId: DANA,
            actorDisplayName: 'Dana Ortiz',
            subjectPersonId: MAYA,
            subjectDisplayName: null,
            permission: 'collect',
            source: 'staff',
            effectiveFrom: '2026-01-01T00:00:00.000Z',
            effectiveTo: null,
            revokedAt: null,
            status: 'effective',
            underReview: false,
            revision: 1,
          },
        ],
        households: [{ id: HOUSEHOLD, name: 'Ortiz household', memberCount: 2 }],
        pendingInvitations: [],
        accountLinked: false,
        claims: [],
      },
    },
    'GET /customers/{personId}/timeline': {
      status: 200,
      body: {
        person: null,
        scope: [],
        sources: [],
        generatedAt: '2026-10-24T12:00:00.000Z',
        nextCursor: null,
        entries: [
          {
            id: 'e1',
            occurredAt: '2026-10-24T15:31:00.000Z',
            category: 'payment',
            kind: 'payment',
            title: 'Paid instalment 1 of 3',
            personId: DANA,
            record: { type: 'payment', id: 'p' },
            status: null,
            amount: { amountMinor: 4_000, currency: 'USD' },
            facilityId: null,
            details: {},
          },
          // PA-19 (SPK-SUPPORT-004): the staff contact log is a source of the same timeline.
          {
            id: 'contact_log_entry:c1',
            occurredAt: '2026-10-24T15:52:00.000Z',
            category: 'support',
            kind: 'contact.phone',
            title: 'Called about a waitlist offer · no answer',
            personId: DANA,
            record: { type: 'contact_log_entry', id: 'c1' },
            status: 'no_answer',
            amount: null,
            facilityId: null,
            details: {},
          },
          {
            id: 'contact_log_entry:c2',
            occurredAt: '2026-10-24T15:40:00.000Z',
            category: 'support',
            kind: 'contact.phone',
            title: 'Called',
            personId: DANA,
            record: { type: 'contact_log_entry', id: 'c2' },
            status: 'retracted',
            amount: null,
            facilityId: null,
            details: {},
          },
        ],
      },
    },
    'GET /obligations': {
      status: 200,
      body: {
        items: [
          obligation(
            FEE_2,
            'Spring Rec League · instalment 2 of 3 · Maya',
            '2026-10-27T01:00:00.000Z',
          ),
          obligation(
            FEE_3,
            'Spring Rec League · instalment 3 of 3 · Maya',
            '2026-11-27T01:00:00.000Z',
          ),
        ],
        nextCursor: null,
      },
    },
    'GET /pos-products': { status: 200, body: { items: [], nextCursor: null } },
    'GET /pos-registers': { status: 200, body: { items: [], nextCursor: null } },
    'POST /credits/{id}/redeem': { status: 201, body: { id: CREDIT } },
    'POST /cash-tenders': {
      status: 201,
      body: cashTender({ amountMinor: 1_500, payerPersonId: DANA, tenderKind: 'cash' }),
    },
  } as NonNullable<Parameters<typeof createTestApp>[0]>['routes'];
}

describe('S 4c household record', () => {
  it('SPK-UX-008: opens after the record of one of its members was read on another screen', async () => {
    const app = createTestApp({
      routes: {
        ...routes(),
        'GET /me/permissions': mePermissions({ actions: ['finance.read_person_money'] }),
      },
    });
    const record = render(app.at(`/people/${DANA}`));
    expect(await screen.findByLabelText('Account summary')).toHaveTextContent('$80.00');
    record.unmount();
    render(app.at(`/people/households/${HOUSEHOLD}`));
    expect(await screen.findByText('$200.00')).toBeInTheDocument();
  });

  it('S 4c (tour issue 6): money of the whole household, forms, each child with activities, flags and who may pick up, and the family timeline; Take payment opens the sale for this family', async () => {
    const app = createTestApp({ routes: routes({ pickupChecked: true }) });
    render(app.at(`/people/households/${HOUSEHOLD}`));
    expect(await screen.findByRole('heading', { name: 'Ortiz household' })).toBeVisible();
    expect(await screen.findByText(/\(702\) 555-0148/)).toBeInTheDocument();
    // Tour issue 6: the household's balance is every member's, Maya's league fee included, as the
    // family's app counts it.
    expect(await screen.findByText('$200.00')).toBeInTheDocument();
    expect(screen.getByText('3 open fees')).toBeInTheDocument();
    expect(screen.getByText('$25.00')).toBeInTheDocument();
    expect(await screen.findByText('Make-up class, Oct')).toBeInTheDocument();
    expect(await screen.findByText("Maya's waiver ends Nov 3")).toBeInTheDocument();
    const maya = await screen.findByRole('region', { name: 'Maya Ortiz' });
    expect(await within(maya).findByText('Desert Foxes U9 training')).toBeInTheDocument();
    expect(await within(maya).findByText('✕ Peanuts allergy')).toBeInTheDocument();
    expect(await within(maya).findByText('Dana Ortiz')).toBeInTheDocument();
    expect(await screen.findByText(/Paid instalment 1 of 3/)).toBeInTheDocument();
    // SPK-SUPPORT-004 (PA-19): logged calls are on the family's log; one taken back says so.
    expect(screen.getByText('Called about a waitlist offer · no answer')).toBeInTheDocument();
    expect(screen.getByText('Called · taken back')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Take payment' })).toHaveAttribute(
      'href',
      `/finance/point-of-sale/desk?household=${HOUSEHOLD}`,
    );
    // A staff note on a household has no API: not offered.
    expect(screen.queryByRole('button', { name: /staff note/ })).toBeNull();
    expectNothingUndecided();
  });

  it("DEC-075: while staff do not check who collects a child, a child's card says nothing about it", async () => {
    const app = createTestApp({ routes: routes() });
    render(app.at(`/people/households/${HOUSEHOLD}`));
    const maya = await screen.findByRole('region', { name: 'Maya Ortiz' });
    expect(await within(maya).findByText('Desert Foxes U9 training')).toBeInTheDocument();
    expect(await within(maya).findByText('✕ Peanuts allergy')).toBeInTheDocument();
    expect(maya).not.toHaveTextContent(/pick ?up|collect/i);
    expect(app.fake.requests.some((r) => r.route === '/people/{id}/authority')).toBe(false);
  });
});

describe('S 4a front desk sale', () => {
  it('S 4a SPK-PAY-009: with the family chosen, owed fees come first; a tap adds and a second tap removes; credit applies by itself; cash settles through the API, never optimistically', async () => {
    const user = userEvent.setup();
    const app = createTestApp({ routes: routes() });
    render(app.at(`/finance/point-of-sale/desk?household=${HOUSEHOLD}`));
    const fee = await screen.findByRole('button', { name: /instalment 2 of 3/ });
    expect(screen.getByRole('tab', { name: 'Owed by this family' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await user.click(fee);
    expect(fee).toHaveAttribute('aria-pressed', 'true');
    await user.click(fee);
    expect(fee).toHaveAttribute('aria-pressed', 'false');
    await user.click(fee);
    const cart = screen.getByRole('list', { name: 'In the cart' });
    expect(within(cart).getByText('Family credit')).toBeInTheDocument();
    expect(within(cart).getByText('−$25.00')).toBeInTheDocument();
    expect(screen.getByText('$15.00')).toBeInTheDocument();
    // A fee cannot go on a card from the desk, so that is not offered.
    expect(screen.queryByRole('button', { name: /^Charge card/ })).toBeNull();
    await user.click(screen.getByRole('radio', { name: 'Cash' }));
    await user.click(screen.getByRole('button', { name: 'Record the payment · $15.00' }));
    expect(await screen.findByText('Paid $15.00 by cash')).toBeInTheDocument();
    const posts = app.fake.requests.filter((r) => r.method === 'POST');
    expect(posts.map((r) => r.route)).toEqual(['/credits/{id}/redeem', '/cash-tenders']);
    expect(posts[0]?.body).toEqual({ obligationId: FEE_2, amountMinor: 2_500 });
    expect(posts[1]?.body).toEqual(
      expect.objectContaining({
        obligationId: FEE_2,
        tenderKind: 'cash',
        amountMinor: 1_500,
        payerPersonId: DANA,
      }),
    );
    await waitFor(() => expect(posts[1]?.headers['idempotency-key']).toBeTruthy());
  });

  it("S 4a (tour issue 6, SPK-PAY-009): a child's own fee is owed by the family too, with the child named", async () => {
    const LEAGUE_FEE = '0192f1a0-0000-7000-8000-00000000f004';
    const app = createTestApp({
      routes: {
        ...routes(),
        'GET /obligations': (request: { query: Record<string, string> }) =>
          new Response(
            JSON.stringify({
              items:
                request.query['debtorPersonId'] === MAYA
                  ? [
                      {
                        ...obligation(LEAGUE_FEE, 'Spring league fee', '2026-10-30T01:00:00.000Z'),
                        debtor: { kind: 'person', personId: MAYA },
                      },
                    ]
                  : [
                      obligation(
                        FEE_2,
                        'Spring Rec League · instalment 2 of 3 · Maya',
                        '2026-10-27T01:00:00.000Z',
                      ),
                    ],
              nextCursor: null,
            }),
            { status: 200 },
          ),
      },
    });
    render(app.at(`/finance/point-of-sale/desk?household=${HOUSEHOLD}`));
    const league = await screen.findByRole('button', { name: /Spring league fee/ });
    expect(league).toHaveTextContent('Maya');
    expect(screen.getByRole('button', { name: /instalment 2 of 3/ })).toBeInTheDocument();
    // SPK-PAY-004: a child by what they owe, an adult by everything they may pay for.
    expect(
      app.fake.requests
        .filter((r) => r.route === '/obligations')
        .map((r) => [r.query['debtorPersonId'], r.query['payablePersonId'], r.query['status']]),
    ).toEqual([
      [undefined, DANA, 'open'],
      [MAYA, undefined, 'open'],
    ]);
  });
});
