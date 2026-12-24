/**
 * Facilities and maintenance area navigation (SPK-UX-005): the section tabs open
 * /facilities/maintenance and /facilities/restrictions from every page of the area, and /facilities
 * always opens SCR-S-41, also when a second navigation to it arrives while the first one's
 * redirect is still on its way (the demo tour's Next right after the sidebar link).
 */
import { type FakeHandler } from '@sportspark/api-client/testing';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useEffect, useRef } from 'react';
import { MemoryRouter, useLocation, useNavigate } from 'react-router';
import { describe, expect, it } from 'vitest';
import { AppRoutes } from '../../../App';
import {
  INVENTORY,
  oneFacilityRoutes,
  page,
  restriction,
  task,
} from '../../../features/schedule-facilities/test-fixtures';
import { createTestApp } from '../../../testing/test-app';

const TASK = task({ id: 't-1', issue: 'Torn net on north goal' });
const RESTRICTION = restriction({ id: 'r-1', taskId: 't-1' });

function routes(): Record<string, FakeHandler> {
  return {
    ...oneFacilityRoutes(),
    'GET /maintenance-tasks': page([TASK]),
    'GET /maintenance-tasks/{id}': { status: 200, body: TASK },
    'GET /maintenance-restrictions': { status: 200, body: [RESTRICTION] },
    'GET /maintenance-restrictions/{id}': { status: 200, body: RESTRICTION },
    'GET /resources': { status: 200, body: INVENTORY },
    'GET /assets': { status: 200, body: [] },
    'GET /preventive-schedules': { status: 200, body: [] },
  };
}

/** The address the router is at, as text. */
function LocationProbe() {
  const { pathname } = useLocation();
  return <output data-testid="location">{pathname}</output>;
}

/**
 * Opens `path` a second time, once, in the same commit that first shows it. Effects run in tree
 * order, so placed after the routes this navigates after a redirect on that page has asked for
 * its destination and before the router has rendered it: the moment a quick second click lands in.
 */
function OpenAgainOnArrival({ path }: { path: string }) {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const done = useRef(false);
  useEffect(() => {
    if (pathname !== path || done.current) return;
    done.current = true;
    void navigate(path);
  }, [navigate, path, pathname]);
  return null;
}

function renderDashboard(path: string, openAgain?: string) {
  const app = createTestApp({ routes: routes() });
  render(
    <MemoryRouter initialEntries={[path]}>
      <AppRoutes />
      <LocationProbe />
      {openAgain ? <OpenAgainOnArrival path={openAgain} /> : null}
    </MemoryRouter>,
    { wrapper: app.wrapper },
  );
  return app;
}

async function tabs() {
  const nav = await screen.findByRole('navigation', { name: 'Facilities sections' });
  return {
    // The row waits for the viewer's permissions.
    maintenance: await within(nav).findByRole('link', { name: 'Assets and maintenance tasks' }),
    restrictions: within(nav).getByRole('link', { name: 'Operating restrictions' }),
  };
}

const maintenanceHeading = () =>
  screen.findByRole('heading', { level: 3, name: 'Assets and maintenance tasks' });

describe('FacilitiesArea navigation', () => {
  it.each([
    { path: '/facilities/maintenance', current: 'maintenance' },
    { path: '/facilities/maintenance/tasks/t-1', current: 'maintenance' },
    { path: '/facilities/restrictions', current: 'restrictions' },
    { path: '/facilities/restrictions/r-1', current: 'restrictions' },
  ] as const)(
    'SPK-UX-005: from $path the tabs open /facilities/maintenance and /facilities/restrictions',
    async ({ path, current }) => {
      renderDashboard(path);
      const tab = await tabs();
      expect(tab.maintenance).toHaveAttribute('href', '/facilities/maintenance');
      expect(tab.restrictions).toHaveAttribute('href', '/facilities/restrictions');
      // The section being viewed is the one marked current, also on its record pages.
      const other = current === 'maintenance' ? 'restrictions' : 'maintenance';
      expect(tab[current]).toHaveAttribute('aria-current', 'page');
      expect(tab[other]).not.toHaveAttribute('aria-current');
    },
  );

  it('SPK-UX-005: an address the area does not have is not available, and its tabs still open the two sections', async () => {
    renderDashboard('/facilities/maintenance/restrictions');
    const tab = await tabs();
    expect(screen.getByRole('region', { name: 'Page not available' })).toBeInTheDocument();
    expect(tab.maintenance).toHaveAttribute('href', '/facilities/maintenance');
    expect(tab.restrictions).toHaveAttribute('href', '/facilities/restrictions');
  });

  it('SPK-UX-005: a tab opens its section from the other section', async () => {
    const user = userEvent.setup();
    renderDashboard('/facilities/maintenance');
    await user.click((await tabs()).restrictions);
    expect(
      await screen.findByRole('heading', {
        level: 3,
        name: 'Operating restrictions and release to service',
      }),
    ).toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent('/facilities/restrictions');

    await user.click((await tabs()).maintenance);
    expect(await maintenanceHeading()).toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent('/facilities/maintenance');
  });

  it('SPK-UX-005: /facilities opens the maintenance section', async () => {
    renderDashboard('/facilities');
    expect(await maintenanceHeading()).toBeInTheDocument();
    expect(await screen.findByTestId('task-t-1')).toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent('/facilities/maintenance');
    expect((await tabs()).maintenance).toHaveAttribute('aria-current', 'page');
  });

  it('SPK-UX-005: navigating to /facilities from /facilities/maintenance shows the maintenance section', async () => {
    const user = userEvent.setup();
    renderDashboard('/facilities/maintenance');
    expect(await screen.findByTestId('task-t-1')).toBeInTheDocument();

    // The sidebar's link to the area is /facilities.
    const sidebar = screen.getByRole('navigation', { name: 'Main' });
    const areaLink = within(sidebar).getByRole('link', { name: 'Facilities and maintenance' });
    expect(areaLink).toHaveAttribute('href', '/facilities');
    await user.click(areaLink);

    expect(await maintenanceHeading()).toBeInTheDocument();
    expect(await screen.findByTestId('task-t-1')).toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent('/facilities/maintenance');
    expect((await tabs()).maintenance).toHaveAttribute('aria-current', 'page');
  });

  it('SPK-UX-005: a second navigation to /facilities while its redirect is pending still shows the maintenance section', async () => {
    const user = userEvent.setup();
    renderDashboard('/today', '/facilities');
    const sidebar = await screen.findByRole('navigation', { name: 'Main' });
    await user.click(
      await within(sidebar).findByRole('link', { name: 'Facilities and maintenance' }),
    );

    expect(await maintenanceHeading()).toBeInTheDocument();
    expect(await screen.findByTestId('task-t-1')).toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent('/facilities/maintenance');
  });
});
