/**
 * Policies and waivers (SPK-REG-002, SPK-REG-011, SPK-PAY-003, SPK-CAT-004; §4.4, §6.6): the
 * versions an offering needs are written, approved, replaced and retired here, each with the
 * version's revision; a role that may not approve reads who does.
 */
import { fakeResponse, type FakeHandler } from '@sportspark/api-client/testing';
import type { Schema } from '@sportspark/api-client';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import {
  MANAGER_ID,
  NOW,
  POLICY_CANCELLATION_ID,
  POLICY_ELIGIBILITY_ID,
  apiError,
  facilitiesRoute,
  ok,
  policy,
} from '../../../features/registration-finance/__tests__/fixtures';
import { FACILITY_A, createTestApp, mePermissions } from '../../../testing/test-app';

type Version = Schema<'PolicyVersion'>;
type FakeOptions = NonNullable<Parameters<typeof mePermissions>[0]>;
type Enabled = NonNullable<FakeOptions['enabled']>;

const ALL = [
  'catalog.create_policy_version',
  'catalog.approve_participation_policy',
  'catalog.approve_financial_policy',
];
const draftRule: Version = {
  ...policy(POLICY_ELIGIBILITY_ID, 'eligibility', 'Open to all ages'),
  approvalStatus: 'draft',
  approvedAt: null,
  content: { text: 'Everyone in the age range may register.', requiresApproval: false },
};
const terms: Version = {
  ...policy(POLICY_CANCELLATION_ID, 'cancellation', 'Standard terms'),
  revision: 2,
  content: { text: 'Cancel a week before for half back.', refundBasisPoints: 5000 },
};

function setup(
  versions: Version[],
  {
    actions = ALL as FakeOptions['actions'],
    enabled = [] as Enabled,
    extra = {} as Record<string, FakeHandler>,
  } = {},
) {
  const app = createTestApp({
    routes: {
      'GET /me/permissions': mePermissions({ actions, enabled }),
      'GET /facilities': facilitiesRoute,
      'GET /policy-versions': (request) =>
        fakeResponse(200, {
          items: versions.filter(
            (v) =>
              (!request.query['kind'] || v.kind === request.query['kind']) &&
              (!request.query['approvalStatus'] ||
                v.approvalStatus === request.query['approvalStatus']),
          ),
          nextCursor: null,
        }),
      'POST /policy-versions': (request) =>
        fakeResponse(201, { ...draftRule, ...(request.body as object), version: 1 }),
      ...extra,
    },
  });
  const sent = (route: string) =>
    app.fake.requests.filter((r) => r.method === 'POST' && r.route === route);
  return { app, sent };
}

describe('policies and waivers', () => {
  it('SPK-CAT-004: an empty organization reads what publishing needs and writes the first rule from there', async () => {
    const user = userEvent.setup();
    const { app, sent } = setup([]);
    render(app.at('/programs/policies'));
    const needs = await screen.findByRole('list', { name: 'What publishing needs' });
    expect(within(needs).getAllByText('Needs one')).toHaveLength(2);
    await user.click(within(needs).getByRole('button', { name: 'Write it: Who may register' }));
    const form = await screen.findByRole('form', { name: 'Write a policy' });
    await user.type(within(form).getByRole('textbox', { name: /^Name/ }), 'Youth under tens');
    await user.click(within(form).getByRole('button', { name: 'Save draft' }));
    expect(within(form).getByText('Say in a sentence who may register.')).toBeInTheDocument();
    expect(sent('/policy-versions')).toHaveLength(0);
    await user.type(
      within(form).getByRole('textbox', { name: /^Who may register/ }),
      'Children under ten.',
    );
    await user.type(within(form).getByRole('textbox', { name: /^Oldest age/ }), '9');
    await user.click(within(form).getByRole('button', { name: 'Save draft' }));
    await waitFor(() => expect(sent('/policy-versions')).toHaveLength(1));
    expect(sent('/policy-versions')[0]?.body).toEqual({
      kind: 'eligibility',
      key: 'youth-under-tens',
      title: 'Youth under tens',
      content: { text: 'Children under ten.', requiresApproval: false, maxAgeYears: 9 },
      effectiveFrom: NOW,
    });
    expect(sent('/policy-versions')[0]?.headers['idempotency-key']).toMatch(/^key-/);
    expect(await screen.findByText(/version 1, is saved as a draft/)).toBeInTheDocument();
  });

  it('SPK-CAT-004: a policy already written says it waits for approval, and is not asked for again', async () => {
    const { app } = setup([draftRule]);
    render(app.at('/programs/policies'));
    const needs = await screen.findByRole('list', { name: 'What publishing needs' });
    expect(within(needs).getByText('Written, waiting for approval below')).toBeInTheDocument();
    expect(within(needs).queryByRole('button', { name: 'Write it: Who may register' })).toBeNull();
    expect(
      within(needs).getByRole('button', { name: 'Write it: Cancellation terms' }),
    ).toBeInTheDocument();
  });

  it('§2.1: a role limited to one facility reads who approves a policy for all of them, and gets no approve or retire', async () => {
    const actions = ALL.map((id) => ({ id, facilityIds: [FACILITY_A] }));
    const { app } = setup([draftRule, terms], { actions });
    render(app.at('/programs/policies'));
    expect(
      await screen.findByText(
        /applies to every facility, and your role covers only some of them\. Waiting for a program manager, .*or a system administrator whose role covers all of them to approve it\./,
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Approve / })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Retire / })).toBeNull();
    // Writing the next version is still theirs.
    expect(
      screen.getByRole('button', { name: /^Write a new version of Open to all ages/ }),
    ).toBeInTheDocument();
  });

  it('§6.6: approving shows the wording, sends the revision and says who approved an earlier one', async () => {
    const user = userEvent.setup();
    const { app, sent } = setup([draftRule, terms], {
      extra: {
        'POST /policy-versions/{id}/approve': ok({ ...draftRule, approvalStatus: 'approved' }),
        'GET /policy-versions/{id}/approvals': ok([
          {
            id: 'a1',
            action: 'policy.approve',
            actorPersonId: MANAGER_ID,
            reason: 'Agreed with the board',
            occurredAt: NOW,
          },
        ]),
        'GET /person-names': ok({
          items: [{ personId: MANAGER_ID, displayName: 'Dana Cole' }],
        }),
      },
    });
    render(app.at('/programs/policies'));
    const draft = await screen.findByRole('listitem', { name: 'Open to all ages, version 1' });
    expect(within(draft).getByText('Waiting for approval')).toBeInTheDocument();
    await user.click(
      within(draft).getByRole('button', { name: 'Approve Open to all ages, version 1…' }),
    );
    expect(within(draft).getByText('Everyone in the age range may register.')).toBeInTheDocument();
    await user.click(within(draft).getByRole('button', { name: 'Approve this version' }));
    await waitFor(() => expect(sent('/policy-versions/{id}/approve')).toHaveLength(1));
    expect(sent('/policy-versions/{id}/approve')[0]?.body).toEqual({ expectedRevision: 1 });

    const approved = screen.getByRole('listitem', { name: 'Standard terms, version 1' });
    expect(within(approved).getByText('50% of the price is refunded.')).toBeInTheDocument();
    await user.click(
      within(approved).getByRole('button', { name: 'Read Standard terms, version 1' }),
    );
    expect(
      await within(approved).findByText(/Approved by Dana Cole.*Agreed with the board/),
    ).toBeInTheDocument();
  });

  it('a correction is a new version of the same policy, started from the one in force', async () => {
    const user = userEvent.setup();
    const { app, sent } = setup([terms]);
    render(app.at('/programs/policies'));
    const row = await screen.findByRole('listitem', { name: 'Standard terms, version 1' });
    await user.click(
      within(row).getByRole('button', {
        name: 'Write a new version of Standard terms from version 1',
      }),
    );
    const form = await screen.findByRole('form', { name: 'New version of Standard terms' });
    const share = within(form).getByRole('textbox', { name: /^Share of the price/ });
    expect(share).toHaveValue('50');
    await user.clear(share);
    await user.type(share, '75');
    await user.click(within(form).getByRole('button', { name: 'Save draft' }));
    await waitFor(() => expect(sent('/policy-versions')).toHaveLength(1));
    expect(sent('/policy-versions')[0]?.body).toMatchObject({
      kind: 'cancellation',
      key: terms.key,
      content: { text: 'Cancel a week before for half back.', refundBasisPoints: 7500 },
    });
  });

  it('SPK-REG-011: an earlier version says which one counts now', async () => {
    const waiver = (version: number, over: Partial<Version> = {}): Version => ({
      ...policy(
        `0192f1a0-0000-7000-8000-0000000077${String(version).padStart(2, '0')}`,
        'waiver',
        'Youth waiver',
      ),
      key: 'youth-waiver',
      version,
      content: { text: `Wording ${version}` },
      ...over,
    });
    const { app } = setup([
      terms,
      { ...terms, id: POLICY_ELIGIBILITY_ID, version: 2 },
      waiver(1),
      waiver(2),
      waiver(3, { approvalStatus: 'draft', approvedAt: null }),
    ]);
    render(app.at('/programs/policies'));
    const row = (name: string) => screen.findByRole('listitem', { name });
    expect(await row('Youth waiver, version 1')).toHaveTextContent(
      'Version 2 replaces this one: people sign that one.',
    );
    expect(await row('Youth waiver, version 2')).not.toHaveTextContent('replaces this one');
    expect(await row('Standard terms, version 1')).toHaveTextContent(
      'Version 2 is newer. An offering that names this one keeps it until you change the offering.',
    );
    expect(await row('Standard terms, version 2')).not.toHaveTextContent('is newer');
  });

  it('retiring needs a reason, and a stale revision offers the latest instead of failing silently', async () => {
    const user = userEvent.setup();
    const { app, sent } = setup([terms], {
      extra: { 'POST /policy-versions/{id}/retire': apiError(409, 'STALE_REVISION') },
    });
    render(app.at('/programs/policies'));
    const row = await screen.findByRole('listitem', { name: 'Standard terms, version 1' });
    await user.click(
      within(row).getByRole('button', { name: 'Retire Standard terms, version 1…' }),
    );
    const retire = within(row).getByRole('button', { name: 'Retire this version' });
    expect(retire).toBeDisabled();
    await user.type(within(row).getByRole('textbox', { name: /Why it is retired/ }), 'Replaced');
    await user.click(retire);
    const reload = await within(row).findByRole('button', { name: /Reload/ });
    expect(sent('/policy-versions/{id}/retire')[0]?.body).toEqual({
      expectedRevision: 2,
      reason: 'Replaced',
    });
    const reads = app.fake.requests.filter((r) => r.route === '/policy-versions').length;
    await user.click(reload);
    await waitFor(() =>
      expect(
        app.fake.requests.filter((r) => r.route === '/policy-versions').length,
      ).toBeGreaterThan(reads),
    );
    expect(within(row).getByRole('textbox', { name: /Why it is retired/ })).toHaveValue('Replaced');
  });

  it('§6.6: a role that may write but not approve is told who approves; there is no dead button', async () => {
    const { app } = setup([draftRule], { actions: ['catalog.create_policy_version'] });
    render(app.at('/programs/policies'));
    const row = await screen.findByRole('listitem', { name: 'Open to all ages, version 1' });
    expect(
      within(row).getByText(
        /Waiting for a program manager, a league manager, a general manager or a system administrator/,
      ),
    ).toBeInTheDocument();
    expect(within(row).queryByRole('button', { name: /Approve/ })).toBeNull();
  });

  it('a viewer without any policy action reads the list and is offered nothing to press', async () => {
    const { app } = setup([terms], { actions: ['catalog.read_catalog'] });
    render(app.at('/programs/policies'));
    await screen.findByRole('listitem', { name: 'Standard terms, version 1' });
    expect(screen.queryByRole('button', { name: 'Write a policy' })).toBeNull();
    expect(screen.queryByRole('button', { name: /New version|Retire|Approve/ })).toBeNull();
  });

  it('SPK-REG-011: a waiver is written with its default rules, once waivers are turned on', async () => {
    const user = userEvent.setup();
    const { app, sent } = setup([], { enabled: ['liability_waivers'] });
    render(app.at('/programs/policies?new=waiver'));
    const form = await screen.findByRole('form', { name: 'Write a policy' });
    await user.type(within(form).getByRole('textbox', { name: /^Name/ }), 'Adult league waiver');
    await user.type(within(form).getByRole('textbox', { name: /^Waiver wording/ }), 'I accept.');
    await user.click(within(form).getByRole('button', { name: 'Save draft' }));
    await waitFor(() => expect(sent('/policy-versions')).toHaveLength(1));
    expect(sent('/policy-versions')[0]?.body).toMatchObject({
      kind: 'waiver',
      key: 'adult-league-waiver',
      content: {
        text: 'I accept.',
        renewal: { reacceptOnNewVersion: true, renewEveryMonths: 12 },
        enforcement: 'warn',
        overrideRoles: ['general_manager'],
      },
    });
  });

  it('SPK-REG-011: with waivers turned off the form says where they are turned on', async () => {
    const { app } = setup([]);
    render(app.at('/programs/policies?new=waiver'));
    expect(
      await screen.findByText(/Liability waivers are turned off for your organization/),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('link', { name: 'Administration, Capability switches' }),
    ).toHaveAttribute('href', '/admin/capabilities');
    expect(screen.queryByRole('button', { name: 'Save draft' })).toBeNull();
  });

  it('an answer the API refuses is shown on the form and nothing is lost', async () => {
    const user = userEvent.setup();
    const { app } = setup([], {
      extra: { 'POST /policy-versions': apiError(403, 'ACCESS_DENIED') },
    });
    render(app.at('/programs/policies?new=form'));
    const form = await screen.findByRole('form', { name: 'Write a policy' });
    await user.type(within(form).getByRole('textbox', { name: /^Name/ }), 'Code of conduct');
    await user.type(within(form).getByRole('textbox', { name: /^Text to accept/ }), 'Play fair.');
    await user.click(within(form).getByRole('button', { name: 'Save draft' }));
    expect(await within(form).findByTestId('state-unavailable')).toBeInTheDocument();
    expect(within(form).getByRole('textbox', { name: /^Text to accept/ })).toHaveValue(
      'Play fair.',
    );
  });
});
