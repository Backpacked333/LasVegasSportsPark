import type { Schema } from '@sportspark/api-client';
import { fakeResponse } from '@sportspark/api-client/testing';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import {
  ADULT_ID,
  BASKET_ID,
  OFFERING_ID,
  PERSON_ID,
  basket,
  checkout,
  hold,
  nameRoutes,
  offering,
  ok,
  quote,
} from '../../../features/registration-finance/__tests__/fixtures';
import { FACILITY_A, createTestApp } from '../../../testing/test-app';

const RESERVATION: Schema<'DeskReservation'> = {
  id: '0192f1a0-0000-7000-8000-000000000a01',
  basketId: BASKET_ID,
  code: 'K7M4QP',
  status: 'waiting',
  reservedAt: '2026-10-24T11:30:00.000Z',
  payBy: '2026-10-24T14:00:00.000Z',
  facility: { id: FACILITY_A, name: 'North Park 1', timezone: 'America/Los_Angeles' },
  closedAt: null,
};

const ITEM: Schema<'DeskReservationListItem'> = {
  ...RESERVATION,
  basketStatus: 'held',
  payer: { personId: ADULT_ID, displayName: 'Dana Rivera' },
  participants: [
    {
      personId: PERSON_ID,
      displayName: 'Maya Rivera',
      offeringId: OFFERING_ID,
      offeringName: 'Spring academy U10',
    },
  ],
  subtotalMinor: 12500,
  currency: 'USD',
};

const HELD = basket({
  status: 'held',
  assistedByPersonId: null,
  holdExpiresAt: RESERVATION.payBy,
  holds: [hold()],
  deskReservation: RESERVATION,
});

const list = (items: unknown[]) => ({
  items,
  nextCursor: null,
  waitingCount: items.length,
});

describe('SPK-REG-006, SPK-PAY-012: the desk list of who is waiting to pay', () => {
  it('finds a family by name or code and opens the payment of its own basket', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...nameRoutes(),
        'GET /desk-reservations': (request) =>
          fakeResponse(200, list(request.query['q'] === 'nobody' ? [] : [ITEM])),
        'GET /baskets/{id}': ok(HELD),
        'GET /offerings/{id}': ok(offering()),
        'POST /registration-quotes': ok(quote(), 201),
        'POST /registration-checkouts': ok(checkout(), 201),
      },
    });
    render(app.at('/registrations/waiting-to-pay'));
    const row = (await screen.findByText('K7M-4QP')).closest('tr') as HTMLElement;
    expect(within(row).getByText('Dana Rivera')).toBeInTheDocument();
    expect(within(row).getByText('Maya Rivera: Spring academy U10')).toBeInTheDocument();
    // The deadline in the facility's time, and how long is left.
    expect(within(row).getByText(/7:00 AM PDT/)).toBeInTheDocument();
    expect(within(row).getByText(/2 h left/)).toBeInTheDocument();
    expect(within(row).getByText('$125.00')).toBeInTheDocument();

    const search = screen.getByLabelText(/^Name or code/);
    await user.type(search, 'nobody');
    expect(await screen.findByText('Nobody found')).toBeInTheDocument();
    await user.clear(search);
    await user.type(search, 'k7m');
    await waitFor(() =>
      expect(
        app.fake.requests
          .filter((r) => r.route === '/desk-reservations')
          .some((r) => r.query['q'] === 'k7m'),
      ).toBe(true),
    );
    await user.click(
      await screen.findByRole('link', { name: 'Take payment from Dana Rivera, code K7M-4QP' }),
    );

    // The family's own basket: the reservation, then the price and the payment.
    const note = await screen.findByRole('region', { name: 'Pay at the front desk' });
    expect(within(note).getByText('Reserved, waiting to pay')).toBeInTheDocument();
    expect(within(note).queryByRole('button')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Price the basket' }));
    const pay = await screen.findByRole('form', { name: 'Take payment' });
    // Where the family was told to pay is already chosen; cash needs no number.
    expect(await within(pay).findByLabelText(/^Facility/)).toHaveValue(FACILITY_A);
    await user.selectOptions(within(pay).getByLabelText(/^Payment method/), 'cash');
    await user.click(within(pay).getByRole('button', { name: 'Record payment and check out' }));
    await waitFor(() =>
      expect(
        app.fake.requests.find((r) => r.route === '/registration-checkouts')?.body,
      ).toMatchObject({
        payment: {
          method: 'cash',
          tenderKind: 'cash',
          facilityId: FACILITY_A,
          evidence: { reference: 'Cash at the front desk' },
        },
      }),
    );
  });

  it('SPK-REG-006: staff reserve a held place for a family that pays later', async () => {
    const user = userEvent.setup();
    let current = basket({ status: 'held', holdExpiresAt: '2026-10-24T12:10:00.000Z' });
    const app = createTestApp({
      routes: {
        ...nameRoutes(),
        'GET /baskets/{id}': () => fakeResponse(200, current),
        'GET /offerings/{id}': ok(offering()),
        'GET /baskets/{id}/desk-reservation': ok({
          available: true,
          refusal: null,
          message: null,
          payBy: RESERVATION.payBy,
          facility: RESERVATION.facility,
          reservation: null,
          cardPaymentAvailable: false,
        }),
        'POST /baskets/{id}/reserve-for-desk': () => {
          current = { ...current, revision: 3, deskReservation: RESERVATION };
          return fakeResponse(200, current);
        },
      },
    });
    render(app.at(`/registrations/assisted/${BASKET_ID}`));
    await user.click(await screen.findByRole('button', { name: 'Reserve and pay later' }));
    expect(await screen.findByText('K7M-4QP')).toBeInTheDocument();
    expect(
      app.fake.requests.find((r) => r.route === '/baskets/{id}/reserve-for-desk')?.body,
    ).toEqual({ expectedRevision: 2 });
    expect(screen.queryByRole('button', { name: 'Reserve and pay later' })).toBeNull();
  });

  it('SPK-UX-008: says when nobody is waiting', async () => {
    const app = createTestApp({ routes: { 'GET /desk-reservations': ok(list([])) } });
    render(app.at('/registrations/waiting-to-pay'));
    expect(await screen.findByText('Nobody is waiting to pay')).toBeInTheDocument();
  });
});
