/** What a registration gives (§4.4 EntitlementDefinition): added, changed and taken out of use. */
import { fakeResponse } from '@sportspark/api-client/testing';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { entitlement, ok } from '../../../features/registration-finance/__tests__/fixtures';
import { createTestApp, mePermissions } from '../../../testing/test-app';

function setup(actions: string[], list = [entitlement()]) {
  const app = createTestApp({
    routes: {
      'GET /me/permissions': mePermissions({ actions }),
      'GET /entitlement-definitions': ok(list),
      'POST /entitlement-definitions': (request) =>
        fakeResponse(201, { ...entitlement(), ...(request.body as object) }),
      'PATCH /entitlement-definitions/{id}': (request) =>
        fakeResponse(200, { ...entitlement(), ...(request.body as object) }),
    },
  });
  const sent = (method: string) => app.fake.requests.filter((r) => r.method === method);
  return { app, sent };
}
const MANAGE = ['catalog.manage_entitlement_definitions'];

describe('what a registration gives', () => {
  it('SPK-CAT-001: a place in a class is added with a name alone', async () => {
    const user = userEvent.setup();
    const { app, sent } = setup(MANAGE, []);
    render(app.at('/programs/entitlements?new=1'));
    const form = await screen.findByRole('form', { name: 'Add what a registration gives' });
    await user.click(within(form).getByRole('button', { name: 'Save' }));
    expect(within(form).getByText('Enter a name.')).toBeInTheDocument();
    await user.type(within(form).getByRole('textbox', { name: /^Name/ }), 'Camp week');
    await user.selectOptions(within(form).getByRole('combobox', { name: /^It gives/ }), 'seat');
    await user.click(within(form).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(sent('POST')).toHaveLength(1));
    expect(sent('POST')[0]?.body).toEqual({
      name: 'Camp week',
      kind: 'seat',
      scope: { sessionsIncluded: 'all' },
      equivalenceScope: 'offering',
      equivalenceRule: {},
    });
    expect(await screen.findByText('Camp week is saved.')).toBeInTheDocument();
  });

  it('§4.9: a change and taking one out of use send the revision', async () => {
    const user = userEvent.setup();
    const { app, sent } = setup(MANAGE);
    render(app.at('/programs/entitlements'));
    await user.click(await screen.findByRole('button', { name: 'Change Term seat' }));
    const form = await screen.findByRole('form', { name: 'Change Term seat' });
    const name = within(form).getByRole('textbox', { name: /^Name/ });
    await user.clear(name);
    await user.type(name, 'Season seat');
    await user.click(within(form).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(sent('PATCH')).toHaveLength(1));
    expect(sent('PATCH')[0]?.body).toEqual({
      expectedRevision: 1,
      name: 'Season seat',
      description: null,
      equivalenceScope: 'offering',
    });
    await user.click(await screen.findByRole('button', { name: 'Stop offering: Term seat' }));
    await waitFor(() => expect(sent('PATCH')).toHaveLength(2));
    expect(sent('PATCH')[1]?.body).toEqual({ expectedRevision: 1, status: 'archived' });
  });

  it('a viewer who may not change them reads them and is offered nothing to press', async () => {
    const { app } = setup([]);
    render(app.at('/programs/entitlements'));
    await screen.findByRole('listitem', { name: 'Term seat' });
    expect(screen.queryByRole('button', { name: /Add one|Change|Stop offering/ })).toBeNull();
  });
});
