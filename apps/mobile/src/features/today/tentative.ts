/**
 * Whether the "Maybe" (tentative) game answer is offered (SPK-CAP-003 "Tentative, if enabled";
 * proposed amendment PA-14, DEC-064). It is the organization's `tentative_rsvp` capability from
 * `GET /v1/me/permissions`: the client never decides it. Until that read answers, and while the
 * switch is off, only Going and Not going are offered; an answer already recorded as tentative is
 * still shown as such by every control (the API keeps reading it), and the API refuses a new one
 * as "turned off" (CAPABILITY_DISABLED).
 */
import { usePermissions } from '../../api/permissions';

export const TENTATIVE_CAPABILITY = 'tentative_rsvp' as const;

export function useTentativeOffered(): boolean {
  return usePermissions().isCapabilityEnabled(TENTATIVE_CAPABILITY) === true;
}
