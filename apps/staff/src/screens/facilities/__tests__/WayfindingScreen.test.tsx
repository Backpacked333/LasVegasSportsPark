/**
 * Gates and walk times (SPK-UX-004, SPK-SCHED-008; `GET /v1/facilities/{id}/wayfinding`): the
 * recorded facts the parent app shows, maintained by the facilities role with the revision read
 * (§4.9), read only for everyone else.
 */
import { apiErrorBody, fakeResponse, type FakeHandler } from '@sportspark/api-client/testing';
import type { Schema } from '@sportspark/api-client';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { oneFacilityRoutes } from '../../../features/schedule-facilities/test-fixtures';
import { FACILITY_A, createTestApp } from '../../../testing/test-app';
import { parseCoordinate, parseMinutes, walkLabel } from '../wayfinding-model';
import { findErrorCode } from '../../../testing/error-code';

const GATE_A = '0198c0de-0000-7000-8000-00000000a001';
const GATE_B = '0198c0de-0000-7000-8000-00000000a002';
const FIELD_2 = '0198c0de-0000-7000-8000-00000000b002';
const COURT_2 = '0198c0de-0000-7000-8000-00000000b003';
const FIELD_5 = '0198c0de-0000-7000-8000-00000000b005';

function wayfinding(
  over: Partial<Schema<'FacilityWayfinding'>> = {},
): Schema<'FacilityWayfinding'> {
  return {
    facilityId: FACILITY_A,
    gates: [
      {
        id: GATE_A,
        facilityId: FACILITY_A,
        name: 'Gate A',
        latitude: 36.1151,
        longitude: -115.1702,
        revision: 1,
      },
      {
        id: GATE_B,
        facilityId: FACILITY_A,
        name: 'Gate B',
        latitude: 36.1146,
        longitude: -115.1728,
        revision: 3,
      },
    ],
    spaces: [
      { resourceId: COURT_2, name: 'Court 2', gateId: GATE_A, gateRevision: 1 },
      { resourceId: FIELD_2, name: 'Field 2', gateId: GATE_B, gateRevision: 2 },
      { resourceId: FIELD_5, name: 'Field 5', gateId: null, gateRevision: null },
    ],
    walkTimes: [
      {
        id: '0198c0de-0000-7000-8000-00000000c001',
        facilityId: FACILITY_A,
        fromGateId: null,
        fromResourceId: COURT_2,
        toResourceId: FIELD_2,
        minutes: 4,
        revision: 2,
      },
    ],
    availableActions: ['manage'],
    ...over,
  };
}

function routes(overrides: Record<string, FakeHandler> = {}): Record<string, FakeHandler> {
  return {
    ...oneFacilityRoutes(),
    'GET /facilities/{id}/wayfinding': { status: 200, body: wayfinding() },
    ...overrides,
  };
}

const sent = (app: ReturnType<typeof createTestApp>, route: string) =>
  app.fake.requests.filter((r) => r.method !== 'GET' && r.route === route).map((r) => r.body);

describe('Gates and walk times', () => {
  it('SPK-UX-004: lists the gates with their pins, the gate of each space and the recorded walk times', async () => {
    const app = createTestApp({ routes: routes() });
    render(app.at('/facilities/wayfinding'));
    const gates = await screen.findByRole('list', { name: 'Gates' });
    expect(within(gates).getAllByRole('listitem')[1]).toHaveTextContent(
      'Gate BMap pin 36.1146, -115.1728 · 1 space',
    );
    expect(screen.getByLabelText('Gate for Field 2')).toHaveValue(GATE_B);
    expect(screen.getByLabelText('Gate for Field 5')).toHaveValue('');
    expect(screen.getByRole('list', { name: 'Walk times' })).toHaveTextContent(
      'Court 2 and Field 24 min walk',
    );
  });

  it('SPK-UX-004: adding a gate needs a name and a pin on the globe', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'POST /facility-gates': { status: 201, body: wayfinding().gates[0] as object },
      }),
    });
    render(app.at('/facilities/wayfinding'));
    const form = await screen.findByRole('region', { name: 'Add a gate' });
    await user.click(within(form).getByRole('button', { name: 'Add the gate' }));
    expect(within(form).getByText('Enter the name on the gate.')).toBeInTheDocument();
    expect(sent(app, '/facility-gates')).toEqual([]);
    await user.type(within(form).getByLabelText(/^Name/), ' Gate C ');
    await user.type(within(form).getByLabelText(/^Latitude/), '95');
    await user.type(within(form).getByLabelText(/^Longitude/), '-115.1701');
    await user.click(within(form).getByRole('button', { name: 'Add the gate' }));
    expect(within(form).getByText('Enter a latitude between -90 and 90.')).toBeInTheDocument();
    await user.clear(within(form).getByLabelText(/^Latitude/));
    await user.type(within(form).getByLabelText(/^Latitude/), '36.1149');
    await user.click(within(form).getByRole('button', { name: 'Add the gate' }));
    await waitFor(() =>
      expect(sent(app, '/facility-gates')).toEqual([
        { facilityId: FACILITY_A, name: 'Gate C', latitude: 36.1149, longitude: -115.1701 },
      ]),
    );
  });

  it('§4.9: changing a space’s gate, moving a gate and removing one each send the revision read', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'POST /space-gates': {
          status: 200,
          body: {
            space: { resourceId: FIELD_2, name: 'Field 2', gateId: GATE_A, gateRevision: 3 },
          },
        },
        'PATCH /facility-gates/{id}': { status: 200, body: wayfinding().gates[1] as object },
        'POST /facility-gates/{id}/remove': {
          status: 200,
          body: { gateId: GATE_B, removedSpaceLinks: 1, removedWalkTimes: 0 },
        },
      }),
    });
    render(app.at('/facilities/wayfinding'));
    await user.selectOptions(await screen.findByLabelText('Gate for Field 2'), GATE_A);
    await waitFor(() =>
      expect(sent(app, '/space-gates')).toEqual([
        { facilityId: FACILITY_A, resourceId: FIELD_2, gateId: GATE_A, expectedRevision: 2 },
      ]),
    );
    // A space with no gate yet has no revision to send.
    await user.selectOptions(screen.getByLabelText('Gate for Field 5'), GATE_B);
    await waitFor(() =>
      expect(sent(app, '/space-gates')[1]).toEqual({
        facilityId: FACILITY_A,
        resourceId: FIELD_5,
        gateId: GATE_B,
      }),
    );
    await user.click(screen.getByRole('button', { name: 'Change Gate B' }));
    const change = screen.getByRole('region', { name: 'Change Gate B' });
    await user.clear(within(change).getByLabelText(/^Name/));
    await user.type(within(change).getByLabelText(/^Name/), 'Gate B · North');
    await user.click(within(change).getByRole('button', { name: 'Save the gate' }));
    await waitFor(() =>
      expect(sent(app, '/facility-gates/{id}')).toEqual([
        { name: 'Gate B · North', latitude: 36.1146, longitude: -115.1728, expectedRevision: 3 },
      ]),
    );
    await user.click(await screen.findByRole('button', { name: 'Remove Gate B' }));
    const confirm = screen.getByRole('group', { name: 'Remove Gate B' });
    expect(confirm).toHaveTextContent(
      'Removing Gate B also removes the gate from 1 space and every walk time from it.',
    );
    await user.click(within(confirm).getByRole('button', { name: 'Remove the gate' }));
    expect(await within(screen.getByRole('main')).findByRole('status')).toHaveTextContent(
      'Gate B was removed, with 1 space link and 0 walk times recorded through it.',
    );
    expect(sent(app, '/facility-gates/{id}/remove')).toEqual([{ expectedRevision: 3 }]);
  });

  it('M 1h: a walk time is whole minutes between two different spaces or from a gate; saving a recorded pair replaces it', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'POST /walk-times': {
          status: 200,
          body: { walkTime: wayfinding().walkTimes[0] as object },
        },
      }),
    });
    render(app.at('/facilities/wayfinding'));
    const form = await screen.findByRole('region', { name: 'Record a walk time' });
    await user.selectOptions(within(form).getByLabelText(/^From/), `space:${FIELD_2}`);
    await user.selectOptions(within(form).getByLabelText(/^To/), FIELD_2);
    await user.type(within(form).getByLabelText(/^Minutes/), '4.5');
    await user.click(within(form).getByRole('button', { name: 'Save the walk time' }));
    expect(within(form).getByText('Choose two different spaces.')).toBeInTheDocument();
    expect(within(form).getByText('Enter whole minutes from 1 to 120.')).toBeInTheDocument();
    expect(sent(app, '/walk-times')).toEqual([]);
    // The recorded pair, asked the other way round, is the same record.
    await user.selectOptions(within(form).getByLabelText(/^To/), COURT_2);
    expect(
      within(form).getByText('4 min is recorded for this walk; saving replaces it.'),
    ).toBeInTheDocument();
    await user.clear(within(form).getByLabelText(/^Minutes/));
    await user.type(within(form).getByLabelText(/^Minutes/), '5');
    await user.click(within(form).getByRole('button', { name: 'Save the walk time' }));
    await waitFor(() =>
      expect(sent(app, '/walk-times')).toEqual([
        {
          facilityId: FACILITY_A,
          fromResourceId: FIELD_2,
          toResourceId: COURT_2,
          minutes: 5,
          expectedRevision: 2,
        },
      ]),
    );
    await user.click(
      screen.getByRole('button', { name: 'Remove the walk time Court 2 and Field 2' }),
    );
    await waitFor(() =>
      expect(sent(app, '/walk-times')[1]).toEqual({
        facilityId: FACILITY_A,
        fromResourceId: COURT_2,
        toResourceId: FIELD_2,
        minutes: null,
        expectedRevision: 2,
      }),
    );
  });

  it('without the facilities role the facts are read only, and a refusal names the permission', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /facilities/{id}/wayfinding': {
          status: 200,
          body: wayfinding({ availableActions: [] }),
        },
      }),
    });
    render(app.at('/facilities/wayfinding'));
    expect(await screen.findByRole('list', { name: 'Gates' })).toBeInTheDocument();
    expect(
      screen.getByText(
        'You can read these facts. Changing them needs the facilities role at this facility.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Add a gate' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Remove/ })).toBeNull();
    expect(screen.queryByLabelText('Gate for Field 2')).toBeNull();
    expect(screen.getByRole('list', { name: 'The gate for each space' })).toHaveTextContent(
      'Field 2Gate B',
    );
  });

  it('§4.9: a stale revision is shown with the way to recover, and nothing is assumed saved', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'POST /space-gates': () => fakeResponse(409, apiErrorBody('STALE_REVISION')),
      }),
    });
    render(app.at('/facilities/wayfinding'));
    await user.selectOptions(await screen.findByLabelText('Gate for Field 2'), GATE_A);
    expect(await findErrorCode(document.body, 'STALE_REVISION')).toBeInTheDocument();
    expect(screen.getByLabelText('Gate for Field 2')).toHaveValue(GATE_B);
  });
});

describe('wayfinding model', () => {
  it('reads a pin and minutes only when they are what the API accepts', () => {
    expect(parseCoordinate(' 36.114647 ', 90)).toBe(36.114647);
    expect(parseCoordinate('-115.17', 180)).toBe(-115.17);
    expect(parseCoordinate('-115.17', 90)).toBeNull();
    expect(parseCoordinate('36,11', 90)).toBeNull();
    expect(parseCoordinate('', 90)).toBeNull();
    expect(parseMinutes('4')).toBe(4);
    expect(parseMinutes('0')).toBeNull();
    expect(parseMinutes('121')).toBeNull();
    expect(parseMinutes('4.5')).toBeNull();
  });

  it('names a walk by its two ends', () => {
    const data = wayfinding();
    expect(walkLabel(data, data.walkTimes[0] as Schema<'WalkTime'>)).toBe('Court 2 and Field 2');
    expect(
      walkLabel(data, {
        ...(data.walkTimes[0] as Schema<'WalkTime'>),
        fromGateId: GATE_B,
        fromResourceId: null,
      }),
    ).toBe('Gate B to Field 2');
  });
});
