/**
 * People and account, for the demo parent (handoff M 3e, M 3h, M 4c, M 5c, M 1j; staff S 2a,
 * S 2d; proposed amendments PA-20 to PA-22; ADR-007: synthetic data only, written through the
 * identity and communications modules' own commands as the parent herself).
 *
 * - **A chosen colour**: Dana chose pink for Maya (SPK-IAM-008). Leo has none, so the apps derive
 *   his (the first colour nobody chose).
 * - **A care note that does not flag at check-in**: Maya's "Asthma when it's very hot" is left off
 *   the flags (SPK-IAM-009); her allergy note (the desk's) and "If it happens" (Dana's) still
 *   flag. The arrival scan and the attendance tile show the two that flag; the audited read shows
 *   all three.
 * - **Notification settings**: results switched off, Leo muted, quiet hours on with the
 *   organization's default window on the facility's clock (SPK-COMMS-011).
 * - **The pass symbol** needs no data: the capability is on, and the app draws the symbol from
 *   the reference the phone already holds (SPK-ENTRY-010).
 *
 * Idempotent without reading care notes (every read of them is audited, §4.14): the note is
 * recorded in the same step that chooses Maya's colour, and a person who has a colour is done.
 */
import type { Principal } from '@sportspark/contracts';
import { NotificationSettingsService } from '../../modules/communications';
import { CareNotesService, PeopleService } from '../../modules/identity';
import { optional, requirePrincipal, service, settle, type DemoContext } from './context';

const MAYA_COLOUR = 'pink' as const;
const MUTED_CHILD = 'Leo';

export async function seedPeopleAndAccount(ctx: DemoContext, mayaPersonId: string): Promise<void> {
  const dana = await optional(ctx, 'the demo parent for people and account', () =>
    requirePrincipal(ctx, 'dev-parent'),
  );
  if (!dana?.personId) return;
  await optional(ctx, "Maya's colour and the note left off her check-in flags", () =>
    colourAndQuietNote(ctx, dana, mayaPersonId),
  );
  await optional(ctx, "Dana's notification settings", () =>
    notificationSettings(ctx, dana, mayaPersonId),
  );
  await settle(ctx);
}

async function colourAndQuietNote(
  ctx: DemoContext,
  dana: Principal,
  mayaPersonId: string,
): Promise<void> {
  const people = service(ctx, PeopleService);
  const maya = await people.getPerson(dana, mayaPersonId);
  if (maya.colour !== null) return;
  await service(ctx, CareNotesService).record(
    dana,
    mayaPersonId,
    {
      kind: 'care_instruction',
      body: "Asthma when it's very hot. Inhaler in the bag too.",
      flagAtCheckIn: false,
      policyReferences: [],
    },
    null,
  );
  await people.updatePerson(
    dana,
    mayaPersonId,
    { colour: MAYA_COLOUR, expectedRevision: maya.revision, policyReferences: [] },
    null,
  );
}

async function notificationSettings(
  ctx: DemoContext,
  dana: Principal,
  mayaPersonId: string,
): Promise<void> {
  const settings = service(ctx, NotificationSettingsService);
  const current = await settings.getMine(dana);
  const others = current.participants.filter((p) => p.personId !== mayaPersonId && p.canMute);
  const names = await service(ctx, PeopleService).personNames(
    dana,
    others.map((p) => p.personId),
  );
  const leo = names.find((n) => n.givenName === MUTED_CHILD);
  const resultsOff = current.topics.find((t) => t.topic === 'results')?.enabled === false;
  const leoMuted = leo
    ? current.participants.find((p) => p.personId === leo.personId)?.muted === true
    : true;
  if (resultsOff && leoMuted && current.quietHours.stored) return;
  await settings.updateMine(
    dana,
    {
      topics: [{ topic: 'results', enabled: false }],
      ...(leo ? { participants: [{ personId: leo.personId, muted: true }] } : {}),
      quietHours: { enabled: true, facilityId: ctx.facilityId },
      policyReferences: [],
    },
    null,
  );
}
