import { SessionsService } from '../../modules/catalog';
import { EnrollmentsService, WaitlistService } from '../../modules/enrollment';
import { ExpectedAbsencesService } from '../../modules/entry';
import { SlotHoldsService } from '../../modules/scheduling';
import { ContactLogService } from '../../modules/support';
import type { DemoCatalog } from './catalog';
import { calendarOf, optional, service, type DemoContext } from './context';
import type { DemoStaff } from './people';
import type { DemoSpaces } from './spaces';

/**
 * The desk and schedule rules of PA-18 and PA-19 (proposed; each behind its own capability, which
 * the demo turns on), shown once each. Built through the modules' own services by the staff who
 * would do it, after every other stage, so nothing here changes what those stages rely on:
 *
 * - a live slot hold on the schedule (`slot_holds`, S 2b "Hold", S 5a): the front desk holds an
 *   hour for a party enquiry. No command changes how long a hold lasts, so it lives for the
 *   policy's hold time from the moment the seed ran and then lapses by itself, as a real one does;
 * - a call logged about the waitlist offer in flight (`contact_log`, S 2c "Called 8:52");
 * - a child of a class starting within the next hour and a half noted "not coming"
 *   (`expected_absence`, S 2a "Still expected", S 2d tiles). Late in the facility day there is no
 *   such class and nothing is noted.
 *
 * Every part is optional and idempotent (by the hold's purpose, the offer's log and the standing
 * note). Names and wording are invented.
 */
export const DESK_RULES_DEMO = { holdPurpose: 'Chen party enquiry' } as const;

const MINUTE = 60_000;

export async function seedDeskRules(
  ctx: DemoContext,
  staff: DemoStaff,
  spaces: DemoSpaces,
  catalog: DemoCatalog,
): Promise<void> {
  await optional(ctx, 'a live slot hold on the schedule', () => holdSlot(ctx, staff, spaces));
  await optional(ctx, 'a logged call about the waitlist offer in flight', () =>
    logOfferCall(ctx, staff, catalog),
  );
  await optional(ctx, 'a child noted not coming in the next hour', () =>
    noteNotComing(ctx, staff, catalog),
  );
}

/** The first free hour among a few candidates: later today when there is one, else the days after. */
async function holdSlot(ctx: DemoContext, staff: DemoStaff, spaces: DemoSpaces): Promise<void> {
  const holds = service(ctx, SlotHoldsService);
  const desk = staff.desk.principal;
  const calendar = calendarOf(ctx);
  const live = await holds.list(desk, {
    facilityId: ctx.facilityId,
    start: calendar.iso(0, '00:00'),
    end: calendar.iso(8, '00:00'),
  });
  if (live.items.some((h) => h.purpose === DESK_RULES_DEMO.holdPurpose)) return;

  const now = ctx.clock.now().getTime();
  const candidates: Array<{ resourceId: string; start: Date; end: Date }> = [];
  // Tomorrow has the field repair closure (demo/staff-schedule.ts): today first, then later days.
  for (const day of [0, 2, 3, 4]) {
    for (const from of ['16:00', '18:00', '20:00', '13:00', '11:00']) {
      const start = calendar.at(day, from);
      if (start.getTime() < now + 30 * MINUTE) continue;
      const end = new Date(start.getTime() + 60 * MINUTE);
      for (const resourceId of [spaces.partyRoom, spaces.field1South, spaces.court]) {
        candidates.push({ resourceId, start, end });
      }
    }
  }
  let refusal: unknown = new Error('no candidate hour is left to hold');
  for (const slot of candidates) {
    try {
      await holds.place(
        desk,
        {
          facilityId: ctx.facilityId,
          resourceId: slot.resourceId,
          start: slot.start.toISOString(),
          end: slot.end.toISOString(),
          purpose: DESK_RULES_DEMO.holdPurpose,
          policyReferences: [],
        },
        null,
      );
      return;
    } catch (error) {
      // Taken, closed or outside opening hours on the day the seed runs: the next candidate.
      refusal = error;
    }
  }
  throw refusal;
}

/** The desk called the family holding the class's open offer and nobody answered. */
async function logOfferCall(
  ctx: DemoContext,
  staff: DemoStaff,
  catalog: DemoCatalog,
): Promise<void> {
  const manager = staff.manager.principal;
  const entries = await service(ctx, WaitlistService).list(manager, {
    offeringId: catalog.smallClass.id,
  });
  const offered = entries.find((e) => e.status === 'offered');
  const offer = offered?.offers.find((o) => o.status === 'offered');
  if (!offered || !offer) {
    // The staff schedule stage reports the offer it could not make; there is nothing to call about.
    ctx.log('  a logged call: no waitlist offer is in flight, skipped');
    return;
  }
  const log = service(ctx, ContactLogService);
  const about = await log.list(manager, {
    subjectType: 'waitlist_offer',
    subjectIds: [offer.id],
    limit: 100,
  });
  if (about.items.length > 0) return;
  await log.log(
    staff.desk.principal,
    {
      personId: offered.payerPersonId ?? offered.participantPersonId,
      channel: 'phone',
      outcome: 'no_answer',
      subject: { type: 'waitlist_offer', id: offer.id },
      facilityId: ctx.facilityId,
      policyReferences: [],
    },
    null,
  );
}

/** A guardian rang the desk: their child is ill and misses the class that starts soon. */
async function noteNotComing(
  ctx: DemoContext,
  staff: DemoStaff,
  catalog: DemoCatalog,
): Promise<void> {
  const manager = staff.manager.principal;
  const desk = staff.desk.principal;
  const offeringId = catalog.smallClass.id;
  const now = ctx.clock.now().getTime();
  const sessions = await service(ctx, SessionsService).list(manager, offeringId);
  const next = sessions
    .filter((s) => s.status !== 'canceled')
    .filter((s) => {
      const start = new Date(s.scheduledStart).getTime();
      return start > now && start <= now + 90 * MINUTE;
    })
    .sort((a, b) => a.scheduledStart.localeCompare(b.scheduledStart))[0];
  if (!next) {
    // Like the desk family's sessions (demo/front-desk.ts): at night there is no next hour.
    ctx.log('  a child noted not coming: no class starts in the next hour and a half, skipped');
    return;
  }
  const absences = service(ctx, ExpectedAbsencesService);
  const standing = await absences.list(desk, {
    activityType: 'session',
    activityId: next.id,
    offeringId,
  });
  if (standing.items.some((a) => a.withdrawnAt === null)) return;
  const enrolled = await service(ctx, EnrollmentsService).list(manager, { offeringId, limit: 50 });
  const child = enrolled.items
    .filter((e) => e.status === 'confirmed')
    .sort((a, b) => a.participantPersonId.localeCompare(b.participantPersonId))[0];
  if (!child) throw new Error('nobody is enrolled in the class that starts soon');
  await absences.record(
    desk,
    {
      personId: child.participantPersonId,
      activity: { type: 'session', offeringId, sessionId: next.id },
      reasonCode: 'illness',
      toldBy: 'guardian',
      policyReferences: [],
    },
    null,
  );
}
