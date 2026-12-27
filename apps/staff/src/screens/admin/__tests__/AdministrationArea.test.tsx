/**
 * SPK-UX-005: the Administration area page links the built screens SCR-S-46 to SCR-S-48 and the
 * Reports area renders its own screens instead of the placeholder.
 */
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import {
  capability,
  integrations,
  ok,
  page,
  staffMembershipView,
} from '../../../features/insight-admin/__tests__/fixtures';
import { createTestApp } from '../../../testing/test-app';

describe('Administration and Reports areas', () => {
  it('links SCR-S-46 (with audit records), SCR-S-47 (with capability switches and provider events), SCR-S-48 and the conditional SCR-S-56', async () => {
    // For a viewer who holds each screen's read; a tile without it is not offered (SPK-UX-005).
    render(createTestApp().at('/admin'));
    const nav = await screen.findByRole('navigation', { name: 'Administration screens' });
    expect(
      within(nav).getByRole('link', { name: 'Accounts, roles and permissions' }),
    ).toHaveAttribute('href', '/admin/accounts');
    expect(
      within(nav).getByRole('link', { name: 'Integrations and configuration' }),
    ).toHaveAttribute('href', '/admin/integrations');
    expect(
      within(nav).getByRole('link', { name: 'Migration imports and reconciliation' }),
    ).toHaveAttribute('href', '/admin/migration');
    expect(
      await within(nav).findByRole('link', { name: 'Access hardware (conditional)' }),
    ).toHaveAttribute('href', '/admin/access-hardware');
    expect(within(nav).getByRole('link', { name: 'Audit records' })).toHaveAttribute(
      'href',
      '/admin/audit',
    );
    expect(within(nav).getByRole('link', { name: 'Capability switches' })).toHaveAttribute(
      'href',
      '/admin/capabilities',
    );
    expect(within(nav).getByRole('link', { name: 'Provider events' })).toHaveAttribute(
      'href',
      '/admin/provider-events',
    );
  });

  it('§5.2: says which providers are chosen and which are not, from the register', async () => {
    const register = integrations();
    render(
      createTestApp({
        routes: {
          'GET /staff-memberships': page([]),
          'GET /admin/capabilities': ok({ items: [] }),
          'GET /admin/integrations': ok({
            gates: register.gates.map((g) =>
              g.gate === 'identity' ? { ...g, status: 'decision_recorded' } : g,
            ),
          }),
        },
      }).at('/admin'),
    );
    const gates = await screen.findByRole('list', { name: 'Provider gates' });
    const [identity, payments] = within(gates).getAllByRole('listitem');
    expect(identity).toHaveTextContent('Provider chosen');
    expect(identity).not.toHaveTextContent('No provider chosen');
    expect(payments).toHaveTextContent('No provider chosen');
  });

  it('SPK-UX-008: previews active staff roles, capability switches (written on or off) and provider gates', async () => {
    render(
      createTestApp({
        routes: {
          'GET /staff-memberships': page([staffMembershipView({ roles: ['scheduler'] })]),
          'GET /admin/capabilities': ok({
            items: [capability('rentals', { enabled: true }), capability('parties')],
          }),
          'GET /admin/integrations': ok(integrations()),
        },
      }).at('/admin'),
    );
    const people = await screen.findByRole('list', { name: 'Active staff roles' });
    expect(people).toHaveTextContent('Alex Rivera');
    expect(people).toHaveTextContent('Scheduler');
    const switches = await screen.findByRole('list', { name: 'Capability switches' });
    const [rentals, parties] = within(switches).getAllByRole('listitem');
    expect(rentals).toHaveTextContent('RentalsDescription of rentals');
    expect(rentals).toHaveTextContent('On');
    expect(parties).toHaveTextContent('Off');
    const gates = await screen.findByRole('list', { name: 'Provider gates' });
    expect(gates).toHaveTextContent('No provider chosen');
    expect(gates.querySelector('[data-decisions="DEC-019"]')).not.toBeNull();
    expect(gates).not.toHaveTextContent(/DEC-/);
    expect(screen.getByRole('link', { name: /Switches/ })).toHaveAttribute(
      'href',
      '/admin/capabilities',
    );
  });

  it('opens the Reports area on the operating reports, not a placeholder', async () => {
    render(
      createTestApp({ routes: { 'GET /reports/metric-definitions': page([]) } }).at('/reports'),
    );
    expect(await screen.findByRole('heading', { name: 'Operating reports' })).toBeInTheDocument();
    expect(screen.queryByText(/Not built yet/)).toBeNull();
    const main = screen.getByRole('navigation', { name: 'Main' });
    // The areas come from GET /v1/me/permissions: wait for the link before checking it.
    expect(await within(main).findByRole('link', { name: 'Reports' })).toHaveAttribute(
      'aria-current',
      'page',
    );
  });
});
