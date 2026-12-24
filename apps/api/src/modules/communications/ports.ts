import type {
  DeliveryChannelValue,
  DeliveryReceipt,
  NotificationCategoryValue,
  NotificationKindValue,
} from '@sportspark/contracts';
import type { Db } from '@sportspark/db';
import type { Trx } from '../../kernel';

/**
 * Ports of the communications module. Channel providers are a provider-selection gate (§5.2): the
 * module ships deterministic fakes and, over plain HTTPS without a vendor SDK, one email and one
 * push adapter that run only when the configuration selects them (DEC-020, `channel-providers.ts`).
 * Team membership is read through the competition module's exported ports
 * (`services/competition-team-membership.ts`), never its tables.
 */

export type ExternalChannel = Exclude<DeliveryChannelValue, 'in_app'>;

export interface ChannelSendRequest {
  /** Also the idempotency key: the same attempt handed over again is the same message. */
  attemptId: string;
  organizationId: string;
  notificationId: string;
  channel: ExternalChannel;
  personId: string;
  /**
   * The first of `addresses`: the email address or phone number, or the first active push token,
   * resolved immediately before the call.
   */
  address: string;
  /**
   * Every address the hand-off goes to (COM-01): one email address or phone number, or each active
   * push device token of the person (the push provider fans out per device). Never empty.
   */
  addresses: string[];
  title: string;
  body: string;
  category: NotificationCategoryValue;
  correlationId: string | null;
  /**
   * What the notice is about, so an adapter can sort or label it. `account_code` is no notice: an
   * email with an invitation or claim code (`services/code-mail-sender.ts`).
   */
  kind: NotificationKindValue | 'account_code';
  /** Who the message is from, in the words people know: the facility, else the organization. */
  senderName: string;
  /** The inbox an answer goes to; null when none is configured. */
  replyTo: string | null;
  /** An https address that opens the notice's subject; null when no public address is set. */
  link: string | null;
  /**
   * The page of the staff site where the person answers or reads the notice, for a notice about
   * their own work; it then has no `link`. Absent or null for everything else.
   */
  staffLink?: string | null;
  /** The same place inside the customer app, for a tapped push notice. */
  appLink: string | null;
  /**
   * Promotional messages only (SPK-COMMS-007): the address that switches them off without signing
   * in, and the sender's postal address. An essential notice carries neither.
   */
  unsubscribeUrl: string | null;
  postalAddress: string | null;
}

/** What every outcome may add: the provider's own words, and addresses found to be dead. */
interface ChannelSendFacts {
  response?: Record<string, unknown>;
  /** Of `addresses`: device tokens the provider says no longer exist. They are never used again. */
  invalidAddresses?: string[];
}

/**
 * What the provider told us, and nothing more (SPK-COMMS-004):
 * - `accepted` is not delivery;
 * - `failed` is final: the provider refused the message (`reason` says whether the address, the
 *   message or our own access to the provider was the problem);
 * - `retry_later`: the provider took nothing and said to come back (a rate limit, an outage). The
 *   same attempt is handed over again after a wait, a bounded number of times;
 * - `unknown` means the call did not yield a trustworthy outcome (timeout, connection lost after
 *   the request went out) and stays unknown until a receipt arrives. It is never sent again blindly.
 */
export type ChannelSendResult = ChannelSendFacts &
  (
    | {
        outcome: 'accepted';
        providerMessageId: string;
        /** Push: the provider answers later about each device; `ChannelProviderPort.readReceipts`. */
        receiptIds?: Array<{ address: string; receiptId: string }>;
      }
    | { outcome: 'failed'; error: string; reason?: 'address' | 'message' | 'access' }
    | { outcome: 'retry_later'; error: string; retryAfterSeconds?: number | null }
    | { outcome: 'unknown'; error: string }
  );

/** A webhook request exactly as it arrived: signatures cover the raw bytes (§4.11). */
export interface ProviderWebhookRequest {
  headers: Readonly<Record<string, string | string[] | undefined>>;
  rawBody: Buffer;
  now: Date;
}

/**
 * A webhook read by the adapter that owns its format. `verified: false`: the signature is missing,
 * wrong or too old, and nothing in the request may be believed. A verified event that says nothing
 * about one of our attempts has no receipt and is only acknowledged.
 */
export type ProviderWebhookEvent =
  | { verified: false }
  | { verified: true; eventId: string; eventType: string; receipt: DeliveryReceipt | null };

/** The push service's later answer about one device. */
export interface PushReceiptAnswer {
  receiptId: string;
  /** `accepted`: Apple or Google took the message (still not proof the phone showed it). */
  status: 'accepted' | 'rejected';
  problem?: string;
  /** The device no longer exists for this app. */
  deadAddress?: boolean;
}

export type PushReceiptsResult =
  | { outcome: 'answered'; receipts: PushReceiptAnswer[] }
  | { outcome: 'retry_later'; error: string };

export interface ChannelProviderPort {
  readonly name: string;
  readonly channel: ExternalChannel;
  /**
   * Called OUTSIDE any database transaction (§4.11). Must never throw for a provider outcome.
   * `signal` aborts when the time for the call is up; the worker records `unknown` then, whatever
   * the adapter still does.
   */
  send(request: ChannelSendRequest, signal: AbortSignal): Promise<ChannelSendResult>;
  /**
   * Verifies and reads one delivery webhook. Throws a validation error for a correctly signed
   * body it cannot read. An adapter without webhooks leaves it out.
   */
  readWebhook?(request: ProviderWebhookRequest): ProviderWebhookEvent;
  /** Asks for the later answers of a push service; ids it has no answer for yet are left out. */
  readReceipts?(receiptIds: string[], signal: AbortSignal): Promise<PushReceiptsResult>;
}
/** `ChannelProviderPort[]`, one per external channel. */
export const CHANNEL_PROVIDERS = Symbol('CHANNEL_PROVIDERS');

/**
 * Who is on a team right now (SPK-COMMS-003 "current permissions" for team audiences). Evaluated
 * at the clock on every call so a player removed from the roster stops being a recipient at once.
 */
export interface TeamMembershipPort {
  /** Current effective roster members (person ids) of a season team entry. */
  membersOf(organizationId: string, teamEntryId: string, trx?: Trx): Promise<string[]>;
  isMember(
    organizationId: string,
    teamEntryId: string,
    personId: string,
    trx?: Trx,
  ): Promise<boolean>;
  /** Team entries the person is currently on (roster row or team role), for calendar feeds. */
  teamEntriesOf(organizationId: string, personId: string, trx?: Trx): Promise<string[]>;
}
export const TEAM_MEMBERSHIP_PORT = Symbol('TEAM_MEMBERSHIP_PORT');

/** Unit-test stand-in: nobody is on any team. */
export const noTeamMembership: TeamMembershipPort = {
  membersOf: async () => [],
  isMember: async () => false,
  teamEntriesOf: async () => [],
};

/**
 * Participants of the catalog sessions behind a scheduling event (SPK-AT-009, SPK-COMMS-002): a
 * youth session event commits no person or team, yet its enrolled participants (their guardians)
 * must hear that it was canceled or changed. Implemented by enrollment (SESSION_AUDIENCE_IMPL),
 * resolved lazily so communications does not import it; without it nobody is added.
 */
export interface SessionAudiencePort {
  participantsOfSchedulingEvent(
    trx: Trx,
    organizationId: string,
    eventId: string,
    options?: {
      /**
       * SPK-COMMS-002: the notice says the event is canceled. Enrollment cancels the session's own
       * bookings (a pickup, trial or makeup) with it and tells each booked family, with what
       * happens to its credit, so those bookings are left out and nobody hears it twice.
       */
      canceled?: boolean;
    },
  ): Promise<string[]>;
  /**
   * SPK-COMMS-009 (proposed amendment PA-05): the participants of the offering's live enrollments
   * right now, for the audience of an offering's scheduled message (resolved when it is previewed
   * and again when it is sent, never stored).
   */
  participantsOfOffering(
    db: Db | Trx,
    organizationId: string,
    offeringId: string,
  ): Promise<string[]>;
}
export const SESSION_AUDIENCE_PORT = Symbol('SESSION_AUDIENCE_PORT');
export const SESSION_AUDIENCE_IMPL = Symbol('SESSION_AUDIENCE_IMPL');

export const noSessionAudience: SessionAudiencePort = {
  participantsOfSchedulingEvent: async () => [],
  participantsOfOffering: async () => [],
};

/**
 * Whether a place reserved to be paid at the front desk still waits for its money (SPK-REG-006),
 * asked when the reminder is written: a family that paid or gave the place up since is not
 * reminded. Implemented by enrollment (DESK_RESERVATION_STATE_IMPL), resolved lazily so
 * communications does not import it; without it the event that asked for the reminder decides.
 */
export interface DeskReservationStatePort {
  isWaiting(trx: Trx, organizationId: string, reservationId: string): Promise<boolean>;
}
export const DESK_RESERVATION_STATE_PORT = Symbol('DESK_RESERVATION_STATE_PORT');
export const DESK_RESERVATION_STATE_IMPL = Symbol('DESK_RESERVATION_STATE_IMPL');

export const asTheEventSays: DeskReservationStatePort = { isWaiting: async () => true };
