/**
 * What counts as a person having been told (SPK-COMMS-004, §4.5 "actual delivery states"). One rule
 * for fixture readiness and for the list of people to call about a notice.
 */

/** Push/email/SMS states that are evidence the notice reached the person's channel (§4.5). */
const EXTERNAL_REACHED = ['provider_accepted', 'delivered', 'read', 'acknowledged'];
/**
 * In-app: dispatch delivers every authorized recipient's inbox copy at once, so `delivered` says
 * nothing about the person being told; only their opening it does (R4-COMMS-AUTOMATION-06).
 */
const IN_APP_REACHED = ['read', 'acknowledged'];

export interface AttemptEvidence {
  recipient_id: string;
  channel: string;
  status: string;
  failure_code: string | null;
}

export const reachedBy = (attempt: AttemptEvidence): boolean =>
  attempt.channel === 'in_app'
    ? IN_APP_REACHED.includes(attempt.status)
    : EXTERNAL_REACHED.includes(attempt.status);

/**
 * A push/email/SMS attempt that never was a way to reach the person, not a delivery that failed
 * (the worker raises none of these as a failed delivery either): the person switched the channel
 * off before the hand-off (CHANNEL_DISABLED; switching it off before dispatch creates no attempt
 * at all, so the person's state does not depend on when they chose), has no registered push
 * device (push NO_ADDRESS, COM-01), the attempt was withdrawn for a newer notice (SUPERSEDED), or
 * the recipient lost authority (RECIPIENT_REVOKED).
 */
export const notAChannel = (attempt: AttemptEvidence): boolean =>
  attempt.status === 'failed' &&
  (attempt.failure_code === 'CHANNEL_DISABLED' ||
    attempt.failure_code === 'SUPERSEDED' ||
    attempt.failure_code === 'RECIPIENT_REVOKED' ||
    (attempt.channel === 'push' && attempt.failure_code === 'NO_ADDRESS'));
