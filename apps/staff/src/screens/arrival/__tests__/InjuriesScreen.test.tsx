/**
 * The desk's injury list (SPK-DISC-001, SPK-DISC-004, SPK-COMMS-004, §4.14): who has not been
 * phoned comes first, the restricted note is not there, the family's numbers open for a session of
 * today, and only an answered call marks the family as reached.
 */
import { apiErrorBody, fakeResponse, type FakeHandler } from '@sportspark/api-client/testing';
import { onlineManager } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import {
  ADULT,
  CHILD_1,
  OFFERING,
  SESSION_1,
  oneFacilityMe,
} from '../../../features/operations/testing';
import { FACILITY_A, MENU_READS, createTestApp, mePermissions } from '../../../testing/test-app';

const NOAH = '0192f1a0-0000-7000-8000-0000000000d1';
const AVA = '0192f1a0-0000-7000-8000-0000000000d2';

const injury = (overrides: Record<string, unknown> = {}) => ({
  incidentId: NOAH,
  personId: CHILD_1,
  personDisplayName: 'Noah B.',
  occurredAt: '2026-10-24T11:40:00.000Z',
  severity: 'high',
  summary: 'Head: ice and rest',
  sessionId: SESSION_1,
  fixtureId: null,
  facilityId: FACILITY_A,
  reportedByName: 'Coach Kai',
  familyReachedAt: null,
  familyContacts: [] as Record<string, unknown>[],
  ...overrides,
});
const reached = injury({
  incidentId: AVA,
  personDisplayName: 'Ava K.',
  occurredAt: '2026-10-24T11:50:00.000Z',
  severity: 'low',
  summary: 'Knee / leg',
  familyReachedAt: '2026-10-24T11:55:00.000Z',
  familyContacts: [
    {
      id: 'call-0',
      contactedName: 'Dana Example',
      relationship: 'Parent or guardian',
      answered: true,
      contactedAt: '2026-10-24T11:55:00.000Z',
      phonedBy: 'Desk Kim',
    },
  ],
});

function routes(extra: Record<string, FakeHandler> = {}): Record<string, FakeHandler> {
  return {
    'GET /me': oneFacilityMe(),
    'GET /me/permissions': mePermissions(),
    'GET /sessions': {
      status: 200,
      body: {
        items: [
          {
            sessionId: SESSION_1,
            offeringId: OFFERING,
            offeringName: 'Junior skills',
            sequence: 1,
            title: null,
            scheduledStart: '2026-10-24T11:00:00.000Z',
            scheduledEnd: '2026-10-24T13:00:00.000Z',
            status: 'scheduled',
            facilityId: FACILITY_A,
            timezone: 'America/Los_Angeles',
          },
        ],
        nextCursor: null,
      },
    },
    'GET /injury-notices': { status: 200, body: { items: [reached, injury()] } },
    'GET /attendance/contacts': {
      status: 200,
      body: {
        personId: CHILD_1,
        guardians: [
          {
            personId: ADULT,
            givenName: 'Lena',
            displayName: 'Lena Example',
            phone: '+1 555 0100',
            mayCollect: true,
            isGuardian: true,
          },
        ],
        emergencyContacts: [],
        readAt: '2026-10-24T12:00:00.000Z',
      },
    },
    'GET /incidents/{id}/family-notice': {
      status: 200,
      body: {
        incidentId: NOAH,
        state: 'none',
        adults: 0,
        channels: [],
        opened: false,
        readAt: '2026-10-24T12:00:00.000Z',
      },
    },
    ...extra,
  };
}

describe('Injuries at the front desk', () => {
  it('SPK-DISC-001: a family nobody has reached comes first, and says so', async () => {
    const app = createTestApp({ routes: routes() });
    render(app.at('/arrival/injuries'));
    const list = await screen.findByRole('list', { name: 'Reported injuries' });
    const [first, second] = within(list).getAllByRole('listitem');
    expect(first).toHaveTextContent('Noah B.');
    expect(first).toHaveTextContent('Serious');
    expect(first).toHaveTextContent('Nobody has phoned the family yet');
    expect(second).toHaveTextContent(/Dana Example answered/);
    expect(app.fake.requests.find((r) => r.route === '/injury-notices')?.query['facilityId']).toBe(
      FACILITY_A,
    );
  });

  it('§4.15: without a connection the numbers do not load without an end; the desk is sent to the printed list', async () => {
    const user = userEvent.setup();
    const app = createTestApp({ routes: routes() });
    render(app.at('/arrival/injuries'));
    const phone = await screen.findByRole('button', { name: 'Phone the family: Noah B.' });
    act(() => {
      onlineManager.setOnline(false);
      app.connectivity.set(false);
    });
    await user.click(phone);
    expect(
      await screen.findByText('Phone numbers need a connection. Use the printed day list.'),
    ).toBeInTheDocument();
  });

  it('SPK-UX-006: numbers that cannot load never tell the desk to call itself', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'GET /attendance/contacts': {
          status: 500,
          body: apiErrorBody('INTERNAL_ERROR', { message: 'Failed.' }),
        },
      }),
    });
    render(app.at('/arrival/injuries'));
    await user.click(await screen.findByRole('button', { name: 'Phone the family: Noah B.' }));
    expect(await screen.findByText(/The phone numbers could not load/)).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent('Call the desk');
  });

  it("SPK-COMMS-004: opened from Today, the desk phones with the family's numbers and records the answer", async () => {
    const user = userEvent.setup();
    let calls: Record<string, unknown>[] = [];
    const app = createTestApp({
      routes: routes({
        'GET /injury-notices': () =>
          fakeResponse(200, { items: [injury({ familyContacts: calls })] }),
        'POST /incidents/{id}/family-contact': (request) => {
          const body = request.body as { contactedName: string; answered: boolean };
          calls = [
            {
              id: 'call-1',
              contactedName: body.contactedName,
              relationship: 'Parent or guardian',
              answered: body.answered,
              contactedAt: '2026-10-24T12:00:00.000Z',
              phonedBy: 'Desk Kim',
            },
          ];
          return fakeResponse(201, injury({ familyContacts: calls }));
        },
      }),
    });
    render(app.at(`/arrival/injuries?injury=${NOAH}`));
    const link = await screen.findByRole('link', { name: /Call Lena/ });
    expect(link).toHaveAttribute('href', 'tel:+15550100');
    expect(screen.getByText('No message reached the family. Phone them.')).toBeInTheDocument();
    link.addEventListener('click', (event) => event.preventDefault());
    await user.click(link);
    await user.click(screen.getByRole('button', { name: 'They answered' }));
    await waitFor(() =>
      expect(screen.getByRole('list', { name: 'Reported injuries' })).toHaveTextContent(
        /Lena Example answered/,
      ),
    );
    expect(
      app.fake.requests.find((r) => r.route === '/incidents/{id}/family-contact')?.body,
    ).toMatchObject({ contactedName: 'Lena Example', answered: true });
  });

  it('SPK-DISC-001: a call to somebody who is not on the list can be recorded by name', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'POST /incidents/{id}/family-contact': { status: 201, body: injury() },
      }),
    });
    render(app.at(`/arrival/injuries?injury=${NOAH}`));
    const save = await screen.findByRole('button', { name: 'No answer' });
    expect(save).toBeDisabled();
    await user.type(screen.getByLabelText('Who did you phone?'), 'Ira Example');
    await user.click(save);
    await waitFor(() =>
      expect(
        app.fake.requests.find((r) => r.route === '/incidents/{id}/family-contact')?.body,
      ).toMatchObject({ contactedName: 'Ira Example', answered: false }),
    );
  });

  it('SPK-UX-005: absent for a role that may not follow injuries up', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /me/permissions': mePermissions({
          actions: MENU_READS.filter((id) => id !== 'competition.read_injury_notices'),
        }),
      }),
    });
    render(app.at('/arrival'));
    await screen.findByRole('heading', { name: 'Arrival desk' });
    expect(screen.queryByRole('link', { name: 'Injuries' })).toBeNull();
  });
});
