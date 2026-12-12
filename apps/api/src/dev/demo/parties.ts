import type { Booking } from '@sportspark/contracts';
import { BookingsService } from '../../modules/enrollment/services/bookings.service';
import { CheckoutService, FakePaymentTokens, QuotesService } from '../../modules/finance';
import type { DemoCatalog } from './catalog';
import { service, settle, type DemoContext } from './context';
import type { DemoAdult, DemoStaff } from './people';
import type { DemoSpaces } from './spaces';

/** The party already booked for the host at that start, if any (a second run books nothing). */
export async function bookedParty(
  ctx: DemoContext,
  staff: DemoStaff,
  host: DemoAdult,
  start: string,
): Promise<Booking | null> {
  const listed = await service(ctx, BookingsService).list(staff.desk.principal, {
    facilityId: ctx.facilityId,
    kind: 'party',
    limit: 200,
  });
  return (
    listed.items.find((b) => b.bookerPersonId === host.personId && b.firstStart === start) ?? null
  );
}

/**
 * A birthday party booked and paid (SPK-COND-003, tour issue 4-3). The parties on the day
 * timeline used to be scheduling events of kind `party` only, so Bookings & parties › Parties said
 * "No parties" while the timeline showed two: now each is a booking of the demo's party package,
 * entered at the desk for the host and paid by card, which reserves the party room through its
 * scheduling event as any booking does. Idempotent by host and start.
 */
export async function bookParty(
  ctx: DemoContext,
  staff: DemoStaff,
  spaces: DemoSpaces,
  catalog: DemoCatalog,
  host: DemoAdult,
  start: string,
  guestCount: number,
): Promise<Booking> {
  const known = await bookedParty(ctx, staff, host, start);
  if (known) return known;
  const desk = staff.desk.principal;
  const created = await service(ctx, BookingsService).create(
    desk,
    {
      offeringId: catalog.party.id,
      bookerPersonId: host.personId,
      start,
      resourceIds: [spaces.partyRoom],
      guestCount,
      policyReferences: [],
    },
    null,
  );
  if (created.basketId) {
    const quote = await service(ctx, QuotesService).create(
      host.principal,
      {
        basketId: created.basketId,
        discountCodes: [],
        creditIds: [],
        paymentPlan: { kind: 'full' },
        policyReferences: [],
      },
      null,
    );
    await service(ctx, CheckoutService).create(
      host.principal,
      {
        quoteId: quote.id,
        payment: { method: 'provider', paymentMethodToken: FakePaymentTokens.succeed },
        authorizeFutureInstallments: false,
        policyReferences: [],
      },
      null,
    );
    await settle(ctx);
  }
  return created;
}
