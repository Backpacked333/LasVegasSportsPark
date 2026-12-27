/**
 * Open decisions (`/admin/decisions`; §6.6, SPK-UX-005, SPK-UX-010): one page for the
 * administrator with what is open, who decides it and what the system does until then; the codes
 * stay on the element; the other roles get neither the page nor its link.
 */
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { createTestApp, mePermissions } from '../../../testing/test-app';

function app(actions: string[]) {
  return createTestApp({
    routes: {
      'GET /me/permissions': mePermissions({ staffRoles: ['system_administrator'], actions }),
    },
  });
}

describe('OpenDecisionsScreen', () => {
  it('§6.6: lists each open question with who decides it and what happens until then', async () => {
    const { container } = render(app(['core.view_capabilities']).at('/admin/decisions'));
    const list = await screen.findByRole('list', { name: 'Leagues and games' });
    const row = within(list).getByText('Who makes a result official').closest('li')!;
    expect(row).toHaveTextContent('Decided by: League manager');
    expect(row).toHaveTextContent('Until then: The league manager does');
    expect(row).toHaveAttribute('data-decisions', 'DEC-065');
    expect(container.textContent).not.toMatch(/\bDEC-\d/u);
  });

  it('SPK-UX-005: links only the screens the viewer may open', async () => {
    render(app(['core.view_capabilities']).at('/admin/decisions'));
    const list = await screen.findByRole('list', { name: 'Outside services' });
    expect(within(list).getByRole('link', { name: 'Open Capability switches' })).toHaveAttribute(
      'href',
      '/admin/capabilities',
    );
    expect(within(list).queryByRole('link', { name: 'Open Migration' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Open decisions' })).toBeInTheDocument();
  });

  it('§4.10: a role that may not read the switches gets no list and no link to it', async () => {
    render(app(['core.view_audit']).at('/admin/decisions'));
    expect(await screen.findByTestId('state-unavailable')).toHaveTextContent(
      'This page is for the system administrator and the general manager.',
    );
    expect(screen.queryByText('Who makes a result official')).toBeNull();
    expect(screen.queryByRole('link', { name: 'Open decisions' })).toBeNull();
  });
});
