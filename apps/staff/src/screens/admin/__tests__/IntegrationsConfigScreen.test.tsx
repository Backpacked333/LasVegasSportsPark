/**
 * SCR-S-47 Integrations and configuration: the integration register (`GET /v1/admin/integrations`,
 * K-09) with each §5.2 provider-selection gate pending its decision and owner (no vendor named or
 * invented), its §5.1 fields "not recorded" and the adapters behind it; API connection test;
 * organization and facility settings (`GET /v1/admin/settings`) read-only with revisions and the
 * time zone checked as IANA (SPK-SCHED-008); policy versions with effective dates and approvals;
 * INTEGRATION_UNAVAILABLE with its owner (recovery required); ACCESS_DENIED not available.
 */
import { apiErrorBody, fakeResponse, type FakeHandler } from '@sportspark/api-client/testing';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import {
  adminSettings,
  integrations,
  ok,
  page,
  policyVersion,
} from '../../../features/insight-admin/__tests__/fixtures';
import { formatInstant } from '../../../features/insight-admin/format';
import { createTestApp, mePermissions } from '../../../testing/test-app';
import { findErrorCode } from '../../../testing/error-code';

function app(routes: Record<string, FakeHandler> = {}) {
  return createTestApp({
    routes: {
      'GET /admin/integrations': ok(integrations()),
      'GET /admin/settings': ok(adminSettings()),
      'GET /health': ok({ status: 'ok', version: '1.4.0', database: 'ok' }),
      'GET /policy-versions': page([
        policyVersion(1),
        policyVersion(2, { approvalStatus: 'draft', approvedAt: null }),
      ]),
      ...routes,
    },
  });
}

describe('SCR-S-47 IntegrationsConfigScreen', () => {
  it('SPK-UX-006: says what does not work because a setting has no value, and names the setting', async () => {
    const settings = adminSettings();
    render(
      app({
        'GET /admin/settings': ok({
          ...settings,
          unsetSettings: [
            {
              name: 'COMMUNICATIONS_ACTIVITY_REMINDER_LEAD_MINUTES',
              effect: 'No reminder of a coming game or session is sent.',
            },
          ],
        }),
      }).at('/admin/integrations'),
    );
    const list = await screen.findByRole('list', { name: 'Settings without a value' });
    expect(
      within(list).getByText('No reminder of a coming game or session is sent.'),
    ).toBeInTheDocument();
    expect(
      within(list).getByText('COMMUNICATIONS_ACTIVITY_REMINDER_LEAD_MINUTES'),
    ).toBeInTheDocument();
  });

  it('SPK-UX-006: says nothing about settings when every one has a value', async () => {
    render(app().at('/admin/integrations'));
    await screen.findByRole('list', { name: 'Facility settings' });
    expect(screen.queryByText('Settings without a value')).toBeNull();
  });

  it('§5.2, K-09: shows every provider-selection gate from the register as waiting on its decision', async () => {
    render(app().at('/admin/integrations'));
    const gates = await screen.findByRole('list', { name: 'Provider-selection gates' });
    const items = within(gates).getAllByRole('listitem', { name: /./ });
    const decisions = ['DEC-018', 'DEC-019', 'DEC-020', 'DEC-021', 'DEC-022', 'DEC-023', 'DEC-013'];
    expect(items).toHaveLength(decisions.length);
    for (const [index, decision] of decisions.entries()) {
      const item = items[index] as HTMLElement;
      expect(within(item).getByText('Waiting on a decision')).toBeInTheDocument();
      const caption = within(item).getByText(
        /^Provider not chosen yet: waiting on the decision on /,
      );
      // The decision stays on the element for whoever settles it, never in the words.
      expect(caption).toHaveAttribute('data-decisions', decision);
      expect(caption).toHaveTextContent('(owner: Technical lead/account owners).');
      expect(item).not.toHaveTextContent(/DEC-/);
      expect(
        within(item).getByText(/Evidence \(documented → tested → accepted → live\): not recorded/),
      ).toBeInTheDocument();
    }
    expect(within(items[6] as HTMLElement).getByText('Operational assistant')).toBeInTheDocument();
    expect(
      screen.getByText(/No provider is selected: the system runs against its test adapters only/),
    ).toBeInTheDocument();
  });

  it('§5.1: shows each register field as not recorded and the adapters behind a gate', async () => {
    const user = userEvent.setup();
    render(app().at('/admin/integrations'));
    const payments = await screen.findByRole('listitem', {
      name: 'Payment processor and merchant arrangement',
    });
    await user.click(within(payments).getByText('Register fields: 0 of 12 recorded'));
    expect(within(payments).getByText('Product and vendor')).toBeInTheDocument();
    expect(within(payments).getByText('Exit procedure')).toBeInTheDocument();
    expect(within(payments).getAllByText('Not recorded until a provider is chosen')).toHaveLength(
      12,
    );
    const adapters = within(payments).getByRole('list', {
      name: 'Adapters behind Payment processor and merchant arrangement',
    });
    expect(within(adapters).getByText('Payment provider (test)')).toBeInTheDocument();
    expect(adapters).not.toHaveTextContent(/FakePaymentProvider|fake-payments/);
    expect(within(adapters).getByText('Test adapter (deterministic fake)')).toBeInTheDocument();
    expect(within(adapters).getByText('never serves production')).toBeInTheDocument();
    expect(
      within(adapters).getByText(
        /Reproduces success, failure, timeout or unknown outcome, duplicate webhook\. Outcomes reconciled by Finance operator\./,
      ),
    ).toBeInTheDocument();
    const identity = screen.getByRole('listitem', { name: 'Identity provider' });
    expect(
      within(identity).getByText('No adapter is registered behind this gate.'),
    ).toBeInTheDocument();
  });

  it('shows the integration register the API refuses as not available to the viewer', async () => {
    render(
      app({
        'GET /admin/integrations': () =>
          fakeResponse(
            403,
            apiErrorBody('ACCESS_DENIED', { message: 'You may not read the register.' }),
          ),
      }).at('/admin/integrations'),
    );
    const section = await screen.findByRole('region', { name: 'Provider connections' });
    expect(await within(section).findByText('Not available to you')).toBeInTheDocument();
    expect(within(section).getByText(/You may not read the register\./)).toBeInTheDocument();
  });

  it('links the capability switches and the provider events pages', async () => {
    render(app().at('/admin/integrations'));
    expect(
      await screen.findByRole('link', {
        name: 'Capability switches (conditional capabilities)',
      }),
    ).toHaveAttribute('href', '/admin/capabilities');
    expect(
      screen.getByRole('link', { name: 'Provider events received by the inbox' }),
    ).toHaveAttribute('href', '/admin/provider-events');
    const nav = screen.getByRole('navigation', { name: 'Administration pages' });
    expect(within(nav).getByRole('link', { name: 'Integrations and settings' })).toHaveAttribute(
      'aria-current',
      'page',
    );
  });

  it('tests the API connection and shows versions and database status', async () => {
    const user = userEvent.setup();
    const test = app();
    render(test.at('/admin/integrations'));
    expect(await screen.findByText('API ok')).toBeInTheDocument();
    expect(screen.getByText('database ok')).toBeInTheDocument();
    expect(screen.getByText('version 0.1.0')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Check again' }));
    await waitFor(() =>
      expect(test.fake.requests.filter((r) => r.route === '/health').length).toBeGreaterThan(1),
    );
  });

  it('SCR-S-47: a failed connection re-check shows the failure, not the earlier result', async () => {
    const user = userEvent.setup();
    let checks = 0;
    const test = app({
      'GET /health': () => {
        checks += 1;
        return checks === 1
          ? fakeResponse(200, { status: 'ok', version: '1.2.3', database: 'ok' })
          : fakeResponse(502, apiErrorBody('INTERNAL_ERROR'));
      },
    });
    render(test.at('/admin/integrations'));
    expect(await screen.findByText('API ok')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Check again' }));
    expect(await screen.findByText('Connection test failed')).toBeInTheDocument();
    expect(screen.queryByText('API ok')).toBeNull();
    expect(screen.getByText(/Last successful check/)).toBeInTheDocument();
  });

  it('SPK-UX-008: settings that cannot be read are an error with its code, not an empty list', async () => {
    const test = app({
      'GET /admin/settings': () => fakeResponse(500, apiErrorBody('INTERNAL_ERROR')),
    });
    render(test.at('/admin/integrations'));
    const settings = await screen.findByRole('region', {
      name: 'Organization and facility settings',
    });
    expect((await within(settings).findAllByText(/INTERNAL_ERROR/)).length).toBeGreaterThan(0);
    expect(within(settings).queryByText(/No facility is configured/)).toBeNull();
    expect(within(settings).getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('§4.3 / §4.9: the system administrator corrects a facility name and address with its revision and a reason; other roles see no form', async () => {
    const user = userEvent.setup();
    let saved = adminSettings([
      { name: 'Main park', address: { line1: '1 Park Way', line2: 'Example City, NV 89000' } },
    ]);
    const routes = {
      'GET /admin/settings': () => fakeResponse(200, saved),
      'GET /me/permissions': mePermissions({ actions: ['core.manage_facility'] }),
      'PATCH /facilities/{id}': () => {
        saved = adminSettings([
          { name: 'Main park', address: { line1: '2 Park Way' }, revision: 8 },
        ]);
        return fakeResponse(200, saved.facilities[0]);
      },
    };
    const admin = app(routes);
    const { unmount } = render(admin.at('/admin/integrations'));
    const list = await screen.findByRole('list', { name: 'Facility settings' });
    expect(list).toHaveTextContent('Address: 1 Park Way, Example City, NV 89000');
    await user.click(
      await within(list).findByRole('button', { name: 'Change the name or address of Main park' }),
    );
    const form = within(list).getByRole('form', { name: 'Name and address of Main park' });
    const save = within(form).getByRole('button', { name: 'Save' });
    await user.type(within(form).getByLabelText(/^Reason/), 'Moved next door');
    // nothing changed yet
    expect(save).toBeDisabled();
    await user.clear(within(form).getByLabelText(/^Street/));
    await user.type(within(form).getByLabelText(/^Street/), '2 Park Way');
    await user.clear(within(form).getByLabelText(/^City/));
    await user.click(save);
    expect(await within(list).findByText(/Address: 2 Park Way/)).toBeInTheDocument();
    const sent = admin.fake.requests.find((r) => r.method === 'PATCH');
    expect(sent?.body).toEqual({
      name: 'Main park',
      addressLines: ['2 Park Way'],
      expectedRevision: expect.any(Number),
      reason: 'Moved next door',
    });
    unmount();

    render(
      app({ ...routes, 'GET /me/permissions': mePermissions({ actions: [] }) }).at(
        '/admin/integrations',
      ),
    );
    expect(await screen.findByText(/Address: 2 Park Way/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Change the name or address/ })).toBeNull();
  });

  it('SPK-SCHED-008: reads the settings with revisions, checks each time zone, which cannot be changed', async () => {
    render(
      app({
        'GET /admin/settings': ok(
          adminSettings([
            { settings: { checkInOpensMinutesBefore: 30 } },
            { timezone: 'Pacific Standard', revision: 4 },
          ]),
        ),
      }).at('/admin/integrations'),
    );
    const settings = await screen.findByRole('region', {
      name: 'Organization and facility settings',
    });
    expect(
      await within(settings).findByText(/Sports Park Organization \(sports-park\)/),
    ).toBeInTheDocument();
    expect(within(settings).getByText(/· revision 3/)).toBeInTheDocument();
    const list = within(settings).getByRole('list', { name: 'Facility settings' });
    const [first, second] = within(list).getAllByRole('listitem') as HTMLElement[];
    expect(within(first!).getByText('valid IANA time zone')).toBeInTheDocument();
    expect(within(first!).getByText(/Local date 2026-10-24/)).toBeInTheDocument();
    expect(within(first!).getByText('checkInOpensMinutesBefore')).toBeInTheDocument();
    expect(
      within(first!).getByText(/Address: not set, so directions search for the name/),
    ).toBeInTheDocument();
    expect(within(second!).getByText('not a recognised IANA time zone')).toBeInTheDocument();
    expect(within(second!).getByText(/revision 4/)).toBeInTheDocument();
    expect(
      within(second!).getByText(/Facility-local times cannot be shown until the time zone/),
    ).toBeInTheDocument();
    expect(settings).toHaveTextContent('time zone cannot be changed here');
  });

  it('shows settings the API refuses as not available to the viewer', async () => {
    render(
      app({
        'GET /admin/settings': () =>
          fakeResponse(403, apiErrorBody('ACCESS_DENIED', { message: 'Settings are restricted.' })),
      }).at('/admin/integrations'),
    );
    const settings = await screen.findByRole('region', {
      name: 'Organization and facility settings',
    });
    expect(await within(settings).findByText('Not available to you')).toBeInTheDocument();
  });

  it('lists policy versions with status and effective dates, and their approvals on request', async () => {
    const user = userEvent.setup();
    const test = app({
      'GET /policy-versions/{id}/approvals': ok([
        {
          id: 'a1',
          subjectType: 'policy_version',
          subjectId: policyVersion(1).id,
          decision: 'approved',
          actorPersonId: null,
          reason: 'Finance sign-off',
          occurredAt: '2026-08-30T07:00:00.000Z',
        },
      ]),
    });
    render(test.at('/admin/integrations'));
    const list = await screen.findByRole('list', { name: 'Policy versions' });
    expect(within(list).getByText('approved')).toBeInTheDocument();
    expect(within(list).getByText('draft')).toBeInTheDocument();
    // Policy keys and kinds read as words; the key stays on the element (walkthrough wording).
    expect(within(list).queryByText(/refund-terms-1/)).toBeNull();
    expect(within(list).getAllByText('Refunds')[0]).toHaveAttribute('data-policy-kind', 'refund');
    expect(
      within(screen.getByLabelText('Kind')).getByRole('option', { name: 'Booking terms' }),
    ).toHaveValue('booking_terms');
    expect(
      within(list).getAllByText((text) =>
        text.includes(`effective ${formatInstant('2026-09-01T07:00:00.000Z')}`),
      ).length,
    ).toBe(2);
    await user.click(screen.getByRole('button', { name: 'Approvals of Refund terms 1 version 1' }));
    expect(await screen.findByText(/Approved .*: Finance sign-off/)).toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText('Approval status'), 'draft');
    await waitFor(() =>
      expect(
        test.fake.requests.some(
          (r) => r.route === '/policy-versions' && r.query.approvalStatus === 'draft',
        ),
      ).toBe(true),
    );
  });

  it('recovery required: INTEGRATION_UNAVAILABLE names the owner and offers a retry', async () => {
    render(
      app({
        'GET /policy-versions': () =>
          fakeResponse(
            503,
            apiErrorBody('INTEGRATION_UNAVAILABLE', {
              nextAction: 'retry_later',
              message: 'A dependency is unavailable.',
            }),
          ),
      }).at('/admin/integrations'),
    );
    expect(await findErrorCode(document.body, 'INTEGRATION_UNAVAILABLE')).toBeInTheDocument();
    expect(screen.getByText(/Owner: Technical lead\/account owners\./)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('shows policy versions the viewer may not read as not available to them', async () => {
    render(
      app({
        'GET /policy-versions': () =>
          fakeResponse(
            403,
            apiErrorBody('ACCESS_DENIED', {
              message: 'You are not permitted to perform this action.',
            }),
          ),
      }).at('/admin/integrations'),
    );
    expect(await screen.findByText('Not available to you')).toBeInTheDocument();
  });
});
