/**
 * Conditional capabilities as the clients present them (§1.6, §6.5 Package G; DEC-016,
 * DEC-072 to DEC-082). Whether an organization uses a capability is a per-organization switch that
 * starts off; `GET /v1/me/permissions` reports each switch and a gated command answers
 * ACCESS_DENIED with `details.code: 'CAPABILITY_DISABLED'` while it is off (K-12). The clients
 * never decide the switch: they show what the API reports.
 *
 * `CAPABILITY_PRESENTATION` names, for each capability, the decisions that may turn it on (its
 * applicability references: DEC-016 and its own Register E record). It mirrors `CAPABILITIES` in
 * packages/contracts; `contract-drift.spec.ts` fails when the two drift. The owner is the
 * decision register's (Product owner for DEC-016 and DEC-072 to DEC-082).
 */
import { ApiError } from './errors';
import type { Schema } from './types';

export type CapabilityId = Schema<'CapabilityId'>;

/** `details.code` of an ACCESS_DENIED answer for a capability that is turned off (K-12, DEC-092). */
export const CAPABILITY_DISABLED_CODE = 'CAPABILITY_DISABLED';

/** Query key prefix of `GET /v1/me/permissions` in both apps' caches (`apiQueryKey` shape). */
export const PERMISSIONS_QUERY_PREFIX = ['api', '/me/permissions'] as const;

export interface CapabilityPresentation {
  /** What is turned off, as a heading: "Rentals". */
  label: string;
  /**
   * The customer app's word, where it differs from the staff one (PA-11 customer words, proposed):
   * "Class packs" for session packages. `capabilityCustomerLabel` falls back to `label`.
   */
  customerLabel?: string;
  /** The decisions whose answer may turn it on (DEC-016 and its own record). */
  decisions: readonly string[];
  /** The decision register's owner of those decisions. */
  owner: string;
}

const PRODUCT_OWNER = 'Product owner';

export const CAPABILITY_PRESENTATION: Readonly<Record<CapabilityId, CapabilityPresentation>> = {
  memberships: { label: 'Memberships', decisions: ['DEC-016', 'DEC-072'], owner: PRODUCT_OWNER },
  session_packages: {
    label: 'Session packages',
    customerLabel: 'Class packs',
    decisions: ['DEC-016', 'DEC-074'],
    owner: PRODUCT_OWNER,
  },
  rentals: { label: 'Rentals', decisions: ['DEC-016', 'DEC-076'], owner: PRODUCT_OWNER },
  parties: { label: 'Parties', decisions: ['DEC-016', 'DEC-077'], owner: PRODUCT_OWNER },
  tournaments: { label: 'Tournaments', decisions: ['DEC-016', 'DEC-078'], owner: PRODUCT_OWNER },
  point_of_sale: {
    label: 'Point of sale',
    customerLabel: 'In-person purchases',
    decisions: ['DEC-016', 'DEC-079'],
    owner: PRODUCT_OWNER,
  },
  access_hardware: {
    label: 'Access hardware',
    decisions: ['DEC-016', 'DEC-080'],
    owner: PRODUCT_OWNER,
  },
  accounting: {
    label: 'Accounting export',
    decisions: ['DEC-016', 'DEC-081'],
    owner: PRODUCT_OWNER,
  },
  youth_progression: {
    label: 'Youth assessments and progression',
    decisions: ['DEC-016'],
    owner: PRODUCT_OWNER,
  },
  pickup_sessions: {
    label: 'Pickup sessions',
    decisions: ['DEC-016', 'DEC-082'],
    owner: PRODUCT_OWNER,
  },
  assistant: { label: 'Assistant', decisions: ['DEC-016'], owner: PRODUCT_OWNER },
  installments: {
    label: 'Installment plans',
    decisions: ['DEC-016', 'DEC-073'],
    owner: PRODUCT_OWNER,
  },
  supervised_pickup: {
    label: 'Supervised pickup',
    decisions: ['DEC-016', 'DEC-075'],
    owner: PRODUCT_OWNER,
  },
  advanced_fairness: {
    label: 'Advanced fixture fairness',
    decisions: ['DEC-016'],
    owner: PRODUCT_OWNER,
  },
  retention_tools: { label: 'Retention tools', decisions: ['DEC-016'], owner: PRODUCT_OWNER },
  liability_waivers: {
    label: 'Liability waivers',
    decisions: ['DEC-016', 'DEC-095'],
    owner: PRODUCT_OWNER,
  },
  per_session_pricing: {
    label: 'Per-session pricing',
    decisions: ['DEC-016', 'DEC-096'],
    owner: PRODUCT_OWNER,
  },
  price_tiers_addons: {
    label: 'Price tiers and add-ons',
    decisions: ['DEC-016', 'DEC-097'],
    owner: PRODUCT_OWNER,
  },
  member_pricing: {
    label: 'Member pricing',
    decisions: ['DEC-016', 'DEC-098'],
    owner: PRODUCT_OWNER,
  },
  message_sequences: {
    label: 'Message templates and sequences',
    decisions: ['DEC-016', 'DEC-099'],
    owner: PRODUCT_OWNER,
  },
  public_schedule: {
    label: 'Public and lobby schedule',
    decisions: ['DEC-016', 'DEC-100'],
    owner: PRODUCT_OWNER,
  },
  uniforms: { label: 'Uniforms', decisions: ['DEC-016', 'DEC-101'], owner: PRODUCT_OWNER },
  open_amount_lines: {
    label: 'Open-amount register lines',
    decisions: ['DEC-016', 'DEC-102'],
    owner: PRODUCT_OWNER,
  },
  rental_rosters: {
    label: 'Rental rosters',
    decisions: ['DEC-016', 'DEC-103'],
    owner: PRODUCT_OWNER,
  },
  team_waitlist: {
    label: 'Team waiting list',
    decisions: ['DEC-016', 'DEC-104'],
    owner: PRODUCT_OWNER,
  },
  coach_messaging: {
    label: 'Messages with coaches',
    customerLabel: 'Messages with the coach',
    decisions: ['DEC-016', 'DEC-108'],
    owner: PRODUCT_OWNER,
  },
  tentative_rsvp: {
    label: 'Tentative game answers',
    customerLabel: '"Maybe" as a game answer',
    decisions: ['DEC-016', 'DEC-064'],
    owner: PRODUCT_OWNER,
  },
  enough_to_play: {
    label: 'Players needed against answers',
    customerLabel: '"Enough to play"',
    decisions: ['DEC-016', 'DEC-112'],
    owner: PRODUCT_OWNER,
  },
  saved_payment_methods: {
    label: 'Saved payment methods',
    customerLabel: 'Saved cards',
    decisions: ['DEC-016', 'DEC-116'],
    owner: PRODUCT_OWNER,
  },
  pay_time_installments: {
    label: 'Installment plan chosen when paying',
    customerLabel: 'Paying in instalments',
    decisions: ['DEC-016', 'DEC-117'],
    owner: PRODUCT_OWNER,
  },
  money_documents: {
    label: 'Receipt and yearly summary documents',
    customerLabel: 'Receipts to download',
    decisions: ['DEC-016', 'DEC-118'],
    owner: PRODUCT_OWNER,
  },
  slot_holds: {
    label: 'Slot holds',
    decisions: ['DEC-016', 'DEC-120'],
    owner: PRODUCT_OWNER,
  },
  waitlist_offer_rules: {
    label: 'Waitlist offer extension and automatic offers',
    customerLabel: 'More time on a waitlist offer',
    decisions: ['DEC-016', 'DEC-121'],
    owner: PRODUCT_OWNER,
  },
  contact_log: {
    label: 'Contact log',
    decisions: ['DEC-016', 'DEC-122'],
    owner: PRODUCT_OWNER,
  },
  expected_absence: {
    label: '"Not coming" recorded by the desk',
    decisions: ['DEC-016', 'DEC-123'],
    owner: PRODUCT_OWNER,
  },
  notification_topics: {
    label: 'Notice topics, muted participants and quiet hours',
    customerLabel: 'Notification choices and quiet hours',
    decisions: ['DEC-016', 'DEC-124'],
    owner: PRODUCT_OWNER,
  },
  person_colours: {
    label: 'Person colours chosen by the family',
    customerLabel: 'Choosing a colour',
    decisions: ['DEC-016', 'DEC-125'],
    owner: PRODUCT_OWNER,
  },
  care_note_flags: {
    label: 'Care notes flagged for check-in',
    customerLabel: 'Choosing what shows at check-in',
    decisions: ['DEC-016', 'DEC-126'],
    owner: PRODUCT_OWNER,
  },
  pass_symbol: {
    label: 'Scannable symbol on the facility pass',
    customerLabel: 'A code to scan on your pass',
    decisions: ['DEC-016', 'DEC-127'],
    owner: PRODUCT_OWNER,
  },
};

export const CAPABILITY_IDS = Object.keys(CAPABILITY_PRESENTATION) as readonly CapabilityId[];

export function isCapabilityId(value: unknown): value is CapabilityId {
  return (
    typeof value === 'string' &&
    Object.prototype.hasOwnProperty.call(CAPABILITY_PRESENTATION, value)
  );
}

/**
 * True for the API's answer to a gated command of a capability the organization has turned off:
 * ACCESS_DENIED with `details.code: 'CAPABILITY_DISABLED'` (K-12). Not a restriction of the
 * principal, so it is shown as "turned off", never as "not available to you".
 */
export function isCapabilityDisabledError(error: unknown): error is ApiError {
  return error instanceof ApiError && error.isCapabilityDisabled;
}

export interface TurnedOff {
  /** The capability the API named, when it is one the client knows. */
  capability: CapabilityId | null;
  label: string;
  /** The decisions that may turn it on: the API's `applicabilityReferences`, else the catalogue's. */
  decisions: readonly string[];
  owner: string;
}

function stringList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const list = value.filter((v): v is string => typeof v === 'string' && v.length > 0);
  return list.length > 0 ? list : null;
}

/** What a turned-off state names for a capability (from the catalogue). */
export function turnedOffFor(capability: CapabilityId): TurnedOff {
  const known = CAPABILITY_PRESENTATION[capability];
  return { capability, label: known.label, decisions: known.decisions, owner: known.owner };
}

/**
 * What a turned-off state names for a CAPABILITY_DISABLED answer: the capability and the decisions
 * the API sent (`details.capability`, `details.applicabilityReferences`), completed from the
 * catalogue. Null for any other error.
 */
export function turnedOffFromError(error: unknown): TurnedOff | null {
  if (!isCapabilityDisabledError(error)) return null;
  const details = (error.details ?? {}) as {
    capability?: unknown;
    applicabilityReferences?: unknown;
  };
  const capability = isCapabilityId(details.capability) ? details.capability : null;
  const known = capability ? CAPABILITY_PRESENTATION[capability] : null;
  return {
    capability,
    label: known?.label ?? 'This capability',
    decisions: stringList(details.applicabilityReferences) ?? known?.decisions ?? ['DEC-016'],
    owner: known?.owner ?? PRODUCT_OWNER,
  };
}

/** What the customer app calls a capability: its customer word, else its label ("Class packs"). */
export function capabilityCustomerLabel(capability: CapabilityId): string {
  const presentation = CAPABILITY_PRESENTATION[capability];
  return presentation.customerLabel ?? presentation.label;
}

/** The turned-off badge, e.g. "Rentals turned off" (as the assistant panel's "Assistant turned off"). */
export function turnedOffLabel(subject: string): string {
  return `${subject} turned off`;
}

/**
 * The turned-off explanation both apps show (SPK-UX-008, SPK-UX-010): what it means, who decides,
 * the decisions that may turn it on, and that everything else keeps working (§1.6).
 */
export function turnedOffMessage(decisions: readonly string[], owner = PRODUCT_OWNER): string {
  const which = decisions.length === 1 ? 'that decision' : 'one of these decisions';
  return (
    `This is turned off for this organization. Whether it is used is decided by the ` +
    `${owner.toLowerCase()} (${decisions.join(', ')}); a system administrator turns it on by ` +
    `naming ${which}. Everything else works without it.`
  );
}
