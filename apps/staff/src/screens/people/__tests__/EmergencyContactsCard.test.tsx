/**
 * A child's emergency contacts on the person record (SPK-IAM-001, §4.14, §4.9): the desk reads the
 * numbers, and records them for a family at the counter.
 */
import { apiErrorBody, fakeResponse } from '@sportspark/api-client/testing';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { createTestApp, mePermissions } from '../../../testing/test-app';
import { PERSON_ID, person, timeline } from './fixtures';

const DESK = ['identity.read_emergency_contacts', 'identity.manage_emergency_contacts'];
const AUNT = { position: 1, name: 'Dana Example', phone: '555-010-0002', relationship: 'Aunt' };
const saved = (contacts: unknown[], revision: number) => ({
  personId: PERSON_ID,
  contacts,
  revision,
  updatedAt: revision === 0 ? null : '2026-10-20T16:00:00.000Z',
});
const routes = (extra: object = {}) => ({
  'GET /me/permissions': mePermissions({ actions: DESK }),
  'GET /people/{id}': { status: 200, body: person(PERSON_ID, { kind: 'child' }) },
  'GET /customers/{personId}/timeline': { status: 200, body: timeline() },
  'GET /people/{id}/emergency-contacts': { status: 200, body: saved([AUNT], 1) },
  ...extra,
});
const cardOf = async () => screen.findByRole('region', { name: 'Emergency contacts' });

describe('emergency contacts card', () => {
  it('§4.14: the desk reads who to phone, with a link to call, and is told the view is audited', async () => {
    const app = createTestApp({ routes: routes() });
    render(app.at(`/people/${PERSON_ID}`));
    const card = await cardOf();
    expect(await within(card).findByRole('link', { name: '555-010-0002' })).toHaveAttribute(
      'href',
      'tel:5550100002',
    );
    expect(card).toHaveTextContent('Dana Example, Aunt');
    expect(card).toHaveTextContent('recorded in the audit log');
  });

  it('SPK-IAM-001: the desk records one for a family without the app, under the revision it read', async () => {
    const user = userEvent.setup();
    let list = saved([], 0);
    const app = createTestApp({
      routes: routes({
        'GET /people/{id}/emergency-contacts': () => fakeResponse(200, list),
        'PUT /people/{id}/emergency-contacts': () => {
          list = saved([AUNT], 1);
          return fakeResponse(200, list);
        },
      }),
    });
    render(app.at(`/people/${PERSON_ID}`));
    const card = await cardOf();
    await user.click(await within(card).findByRole('button', { name: 'Add an emergency contact' }));
    const first = within(card).getByRole('group', { name: 'Call first' });
    await user.type(within(first).getByLabelText('Name'), 'Dana Example');
    await user.type(within(first).getByLabelText('Phone'), 'later');
    await user.type(within(first).getByLabelText('Who they are to the child'), 'Aunt');
    await user.click(within(card).getByRole('button', { name: 'Save' }));
    expect(within(first).getByText(/Enter a phone number staff can call/)).toBeInTheDocument();
    const puts = () => app.fake.requests.filter((r) => r.method === 'PUT');
    expect(puts()).toHaveLength(0);
    await user.clear(within(first).getByLabelText('Phone'));
    await user.type(within(first).getByLabelText('Phone'), '555-010-0002');
    await user.click(within(card).getByRole('button', { name: 'Save' }));
    expect(await within(card).findByText('Emergency contacts saved.')).toBeInTheDocument();
    expect(await within(card).findByText('555-010-0002')).toBeInTheDocument();
    expect(puts().map((r) => r.body)).toEqual([
      {
        expectedRevision: 0,
        contacts: [{ name: 'Dana Example', phone: '555-010-0002', relationship: 'Aunt' }],
      },
    ]);
  });

  it('§4.9: a change the family made meanwhile is not overwritten', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'PUT /people/{id}/emergency-contacts': {
          status: 409,
          body: apiErrorBody('STALE_REVISION', {
            message: 'The record changed.',
            nextAction: 'refresh_and_retry',
          }),
        },
      }),
    });
    render(app.at(`/people/${PERSON_ID}`));
    const card = await cardOf();
    await user.click(await within(card).findByRole('button', { name: 'Change' }));
    await user.click(within(card).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(app.fake.requests.some((r) => r.method === 'PUT')).toBe(true));
    expect(within(card).queryByText('Emergency contacts saved.')).toBeNull();
    expect(within(card).getByRole('form', { name: /Change the emergency contacts/ })).toBeVisible();
  });

  it('§4.10: an adult has no such card, and without the read nothing is asked', async () => {
    const adult = createTestApp({
      routes: routes({ 'GET /people/{id}': { status: 200, body: person(PERSON_ID) } }),
    });
    const page = render(adult.at(`/people/${PERSON_ID}`));
    await screen.findByRole('region', { name: 'Care notes' });
    expect(screen.queryByRole('region', { name: 'Emergency contacts' })).toBeNull();
    page.unmount();
    const closed = createTestApp({
      routes: routes({ 'GET /me/permissions': mePermissions() }),
    });
    render(closed.at(`/people/${PERSON_ID}`));
    expect(await cardOf()).toHaveTextContent('Emergency contacts are not available to you.');
    expect(closed.fake.requests.some((r) => r.route === '/people/{id}/emergency-contacts')).toBe(
      false,
    );
  });
});
