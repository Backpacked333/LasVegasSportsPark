/**
 * SPK-UX-005: an area's tab row waits for the viewer's permissions. It never lists every screen
 * and then takes away the ones the role may not open.
 */
import { apiErrorBody, fakeResponse } from '@sportspark/api-client/testing';
import { render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { createTestApp, mePermissions } from '../../testing/test-app';

const NAV = { name: 'Registrations and waitlists' } as const;

function withPermissions(answer: () => Promise<Response> | Response) {
  return createTestApp({ routes: { 'GET /me/permissions': answer } });
}

describe('SPK-UX-005: the tab row of an area', () => {
  it('holds its place until the permissions are known, then lists only what the role may open', async () => {
    const { status, body } = mePermissions({ actions: ['enrollment.manage_basket'] });
    let answer = () => undefined as void;
    const known = new Promise<void>((resolve) => (answer = resolve));
    // However late the page asks: every request waits for the same moment.
    const app = withPermissions(() => known.then(() => fakeResponse(status, body)));
    render(app.at('/registrations/assisted'));
    const nav = await screen.findByRole('navigation', NAV);
    expect(within(nav).getByTestId('tabs-held')).toBeInTheDocument();
    expect(within(nav).queryAllByRole('link')).toEqual([]);

    answer();
    await waitFor(() => expect(within(nav).queryByTestId('tabs-held')).toBeNull());
    const names = within(nav)
      .getAllByRole('link')
      .map((link) => link.textContent);
    expect(names).toContain('Assisted registration');
    expect(names).not.toContain('Approvals');
  });

  it('lists every screen when the permissions cannot be read: the API still decides', async () => {
    const app = withPermissions(() =>
      fakeResponse(503, apiErrorBody('INTEGRATION_UNAVAILABLE', { message: 'Down.' })),
    );
    render(app.at('/registrations/assisted'));
    const nav = await screen.findByRole('navigation', NAV);
    expect(await within(nav).findByRole('link', { name: 'Approvals' })).toBeInTheDocument();
    expect(within(nav).queryByTestId('tabs-held')).toBeNull();
  });
});
