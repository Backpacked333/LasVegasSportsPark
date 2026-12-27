/**
 * Team invitations put off for now.
 */

/** How long "Not now" hides an invitation (handoff 3c). */
export const NOT_NOW_DAYS = 7;

const snoozed = new Map<string, number>();

/** Invitations hidden with "Not now": id → until (ms). */
export function snoozedInvitations(): ReadonlyMap<string, number> {
  return snoozed;
}

export function snoozeInvitation(id: string, now: Date): void {
  snoozed.set(id, now.getTime() + NOT_NOW_DAYS * 86_400_000);
}
