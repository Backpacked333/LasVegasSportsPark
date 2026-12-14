export const MESSAGING_POLICY = Symbol('MESSAGING_POLICY');

/** At most `limit` of something per author in the last `windowSeconds` (a sliding window). */
export interface MessagingRateRule {
  limit: number;
  windowSeconds: number;
}

/**
 * The values of messages with coaches (SPK-COMMS-010, proposed amendment PA-12) that the operator
 * and the privacy owner still have to settle (DEC-109 retention and review, DEC-110 limits). The
 * mechanism is implemented; the numbers below are proposed defaults and are configuration, never
 * constants in a service.
 */
export interface MessagingPolicy {
  /**
   * The longest message accepted, in characters. Never above the contract's and the database's
   * ceiling (`THREAD_MESSAGE_BODY_CEILING`).
   */
  maxBodyLength: number;
  /** Every rule must hold for a message to be accepted; a refusal names the shortest wait. */
  messageRates: readonly MessagingRateRule[];
  /** New direct threads one adult may open (flooding many coaches). */
  threadOpenRate: MessagingRateRule;
  /**
   * How long after writing a message its author may withdraw it, in minutes; null: at any time.
   * A withdrawn message stays stored for the safeguarding review either way.
   */
  withdrawWindowMinutes: number | null;
  /** Characters of the latest message shown on a thread row. */
  previewLength: number;
}

export const DEFAULT_MESSAGING_POLICY: MessagingPolicy = {
  maxBodyLength: 1000,
  messageRates: [
    { limit: 10, windowSeconds: 60 },
    { limit: 200, windowSeconds: 24 * 60 * 60 },
  ],
  threadOpenRate: { limit: 20, windowSeconds: 24 * 60 * 60 },
  withdrawWindowMinutes: null,
  previewLength: 140,
};
