import { defineStateMachine } from './state-machines';
import { z } from './zod';

/**
 * Conditional capabilities (§1.6, §6.5 Package G; K-12, IF-30). Whether the complex uses each one
 * is pending: DEC-016 decides applicability for all of them, and most have their own Register E
 * record (DEC-072 to DEC-082; DEC-095 to DEC-104 for the proposed amendments PA-01 to PA-10;
 * DEC-108 for PA-12; DEC-064 and DEC-112 for PA-14 and PA-15; DEC-116 to DEC-118 for PA-16 and
 * PA-17; DEC-120 to DEC-123 for PA-18 and PA-19; DEC-124 to DEC-127 for PA-20 to PA-22). A
 * capability is a per-organization switch that defaults to off; only
 * a system administrator changes it, naming one of its applicability references, and every change
 * is audited and kept in an append-only history (migration 0011).
 *
 * - `commands`: commands that create a new commitment of the capability call
 *   `CapabilityService.require`; reads, cancellations, declines, refunds, reversals, settlements,
 *   retirements, ends, reconciliations, expiry jobs and provider outcomes never do (overview.md,
 *   Proposed).
 * - `recorded_only`: the switch and its history only; nothing checks it (shipped behaviour whose
 *   enforcement is itself a DEC-016 question, or a capability whose commands wait for a decision).
 */
export const CAPABILITY_IDS = [
  'memberships',
  'session_packages',
  'rentals',
  'parties',
  'tournaments',
  'point_of_sale',
  'access_hardware',
  'accounting',
  'youth_progression',
  'pickup_sessions',
  'assistant',
  'installments',
  'supervised_pickup',
  'advanced_fairness',
  'retention_tools',
  'liability_waivers',
  'per_session_pricing',
  'price_tiers_addons',
  'member_pricing',
  'message_sequences',
  'public_schedule',
  'uniforms',
  'open_amount_lines',
  'rental_rosters',
  'team_waitlist',
  'coach_messaging',
  'tentative_rsvp',
  'enough_to_play',
  'saved_payment_methods',
  'pay_time_installments',
  'money_documents',
  'slot_holds',
  'waitlist_offer_rules',
  'contact_log',
  'expected_absence',
  'notification_topics',
  'person_colours',
  'care_note_flags',
  'pass_symbol',
] as const;

export const CapabilityIdSchema = z.enum(CAPABILITY_IDS).openapi('CapabilityId');
export type CapabilityId = z.infer<typeof CapabilityIdSchema>;

export const CapabilityEnforcementSchema = z
  .enum(['commands', 'recorded_only'])
  .openapi('CapabilityEnforcement');
export type CapabilityEnforcement = z.infer<typeof CapabilityEnforcementSchema>;

export interface CapabilityDefinition {
  /** The decisions whose answer may enable or disable it: DEC-016 and its own Register E record. */
  applicabilityReferences: readonly string[];
  /** Decisions that shape it but never enable it (shown only). */
  relatedDecisions: readonly string[];
  enforcement: CapabilityEnforcement;
  /** The modules whose commands check it. */
  owningModules: readonly string[];
  description: string;
}

export const CAPABILITIES: Readonly<Record<CapabilityId, CapabilityDefinition>> = {
  memberships: {
    applicabilityReferences: ['DEC-016', 'DEC-072'],
    relatedDecisions: ['POL-038'],
    enforcement: 'commands',
    owningModules: ['catalog', 'enrollment'],
    description:
      'Memberships with included sessions, terms and renewal notices (§3.16, SPK-COND-001)',
  },
  session_packages: {
    applicabilityReferences: ['DEC-016', 'DEC-074'],
    relatedDecisions: ['POL-039', 'POL-007'],
    enforcement: 'commands',
    owningModules: ['catalog', 'enrollment'],
    description: 'Session packages: purchased credits redeemed against sessions (SPK-COND-002)',
  },
  rentals: {
    applicabilityReferences: ['DEC-016', 'DEC-076'],
    relatedDecisions: [],
    enforcement: 'commands',
    owningModules: ['catalog', 'enrollment'],
    description: 'Field and resource rentals with booking terms (§3.16)',
  },
  parties: {
    applicabilityReferences: ['DEC-016', 'DEC-077'],
    relatedDecisions: ['POL-040'],
    enforcement: 'commands',
    owningModules: ['catalog', 'enrollment'],
    description: 'Party packages: resources, equipment, host staffing and terms (SPK-COND-003)',
  },
  tournaments: {
    applicabilityReferences: ['DEC-016', 'DEC-078'],
    relatedDecisions: [],
    enforcement: 'commands',
    owningModules: ['competition'],
    description: 'Tournament competitions (§3.16)',
  },
  point_of_sale: {
    applicabilityReferences: ['DEC-016', 'DEC-079'],
    relatedDecisions: ['DEC-057', 'DEC-019', 'POL-018'],
    enforcement: 'commands',
    owningModules: ['finance'],
    description: 'Point of sale: products, registers, sales and tenders (§3.16)',
  },
  access_hardware: {
    applicabilityReferences: ['DEC-016', 'DEC-080'],
    relatedDecisions: ['DEC-023', 'DEC-032'],
    enforcement: 'commands',
    owningModules: ['entry'],
    description: 'Access devices and their policies (§3.16, SPK-COND-004)',
  },
  accounting: {
    applicabilityReferences: ['DEC-016', 'DEC-081'],
    relatedDecisions: ['DEC-022'],
    enforcement: 'commands',
    owningModules: ['finance'],
    description: 'Accounting mappings and export batches (§3.16, SPK-PAY-010, SPK-PAY-011)',
  },
  youth_progression: {
    applicabilityReferences: ['DEC-016'],
    relatedDecisions: ['DEC-003', 'DEC-054', 'DEC-055'],
    enforcement: 'commands',
    owningModules: ['enrollment'],
    description: 'Youth assessments and progression recommendations (SPK-YOUTH-005, SPK-YOUTH-006)',
  },
  pickup_sessions: {
    applicabilityReferences: ['DEC-016', 'DEC-082'],
    relatedDecisions: [],
    enforcement: 'commands',
    owningModules: ['enrollment'],
    description: 'Pickup sessions booked individually (SPK-PLACE-004, §6.5 Package G "Pickup")',
  },
  assistant: {
    applicabilityReferences: ['DEC-016'],
    relatedDecisions: ['DEC-013'],
    enforcement: 'commands',
    owningModules: ['automation'],
    description: 'Reviewable operational assistance (SPK-AUTO-001 to SPK-AUTO-005)',
  },
  installments: {
    applicabilityReferences: ['DEC-016', 'DEC-073'],
    relatedDecisions: ['DEC-008'],
    enforcement: 'recorded_only',
    owningModules: ['finance'],
    description:
      'Installment plans (shipped in Package D; whether the switch is enforced is a DEC-016 question)',
  },
  supervised_pickup: {
    applicabilityReferences: ['DEC-016', 'DEC-075'],
    relatedDecisions: ['DEC-005'],
    enforcement: 'commands',
    owningModules: ['entry'],
    description:
      'Supervised pickup and release: staff check who collects each child (SPK-ENTRY-007). While off, a child leaves by a plain departure and no release is recorded',
  },
  advanced_fairness: {
    applicabilityReferences: ['DEC-016'],
    relatedDecisions: ['DEC-049', 'POL-042'],
    enforcement: 'recorded_only',
    owningModules: ['competition'],
    description:
      'Advanced fixture fairness preferences (SPK-FIX-003; no command until DEC-049 is answered)',
  },
  retention_tools: {
    applicabilityReferences: ['DEC-016'],
    relatedDecisions: [],
    enforcement: 'recorded_only',
    owningModules: ['reporting'],
    description: 'Retention reads and tools (SPK-REPORT-005)',
  },
  // The ten proposed amendments of the legacy-parity review (PA-01 to PA-10). Each is built as a
  // proposal and stays off until its own decision record is answered.
  liability_waivers: {
    applicabilityReferences: ['DEC-016', 'DEC-095'],
    relatedDecisions: [],
    enforcement: 'commands',
    owningModules: ['catalog', 'enrollment', 'entry'],
    description:
      'Liability waivers: versioned acceptance, digital or recorded from paper, judged current, lapsed or missing (SPK-REG-011, proposed amendment PA-01)',
  },
  per_session_pricing: {
    applicabilityReferences: ['DEC-016', 'DEC-096'],
    relatedDecisions: [],
    enforcement: 'commands',
    owningModules: ['catalog', 'finance'],
    description:
      'An offering priced per session, charged for the sessions still to come (SPK-PAY-013, proposed amendment PA-02)',
  },
  price_tiers_addons: {
    applicabilityReferences: ['DEC-016', 'DEC-097'],
    relatedDecisions: [],
    enforcement: 'commands',
    owningModules: ['catalog', 'enrollment', 'finance'],
    description:
      'Price tiers and optional add-ons on an offering (SPK-PAY-014, proposed amendment PA-03)',
  },
  member_pricing: {
    applicabilityReferences: ['DEC-016', 'DEC-098'],
    relatedDecisions: [],
    enforcement: 'commands',
    owningModules: ['catalog', 'enrollment', 'finance'],
    description:
      'A price for holders of a named membership on the same offering (SPK-PAY-015, proposed amendment PA-04)',
  },
  message_sequences: {
    applicabilityReferences: ['DEC-016', 'DEC-099'],
    relatedDecisions: [],
    enforcement: 'commands',
    owningModules: ['communications'],
    description:
      'Reusable message templates and dated sequences per season or offering (SPK-COMMS-009, proposed amendment PA-05)',
  },
  public_schedule: {
    applicabilityReferences: ['DEC-016', 'DEC-100'],
    relatedDecisions: [],
    enforcement: 'commands',
    owningModules: ['scheduling', 'competition'],
    description:
      'Schedule, fixtures, results, standings and brackets readable without sign-in, and the lobby display (SPK-SCHED-010, proposed amendment PA-06)',
  },
  uniforms: {
    applicabilityReferences: ['DEC-016', 'DEC-101'],
    relatedDecisions: [],
    enforcement: 'commands',
    owningModules: ['catalog', 'enrollment', 'finance'],
    description:
      'Uniform choice and purchase during registration, with hand-over records (SPK-REG-012, proposed amendment PA-07)',
  },
  open_amount_lines: {
    applicabilityReferences: ['DEC-016', 'DEC-102'],
    relatedDecisions: [],
    enforcement: 'commands',
    owningModules: ['finance'],
    description:
      'A register line with a staff-entered amount, a category and a ceiling (SPK-PAY-016, proposed amendment PA-08)',
  },
  rental_rosters: {
    applicabilityReferences: ['DEC-016', 'DEC-103'],
    relatedDecisions: [],
    enforcement: 'commands',
    owningModules: ['enrollment'],
    description:
      'A roster of the people a renter brings, with their waivers (SPK-COND-005, proposed amendment PA-09)',
  },
  team_waitlist: {
    applicabilityReferences: ['DEC-016', 'DEC-104'],
    relatedDecisions: [],
    enforcement: 'commands',
    owningModules: ['competition'],
    description:
      'A waiting list for team entries when a division or season is full (SPK-COMP-006, proposed amendment PA-10)',
  },
  // Park redesign, second pass (ADR-009): one switch per proposed amendment, each lane its own.
  coach_messaging: {
    applicabilityReferences: ['DEC-016', 'DEC-108'],
    relatedDecisions: ['DEC-109', 'DEC-110', 'DEC-012', 'DEC-020', 'DEC-062'],
    enforcement: 'commands',
    owningModules: ['communications'],
    description:
      'Messages between a family and the coach of their team through the park, and the team thread (SPK-COMMS-010, proposed amendment PA-12)',
  },
  // The second redesign's game-answer rules (ADR-009; PA-14, PA-15). Off until decided.
  tentative_rsvp: {
    applicabilityReferences: ['DEC-016', 'DEC-064'],
    relatedDecisions: ['DEC-090'],
    enforcement: 'commands',
    owningModules: ['competition'],
    description:
      'The tentative ("Maybe") availability answer; off, a new answer is available or unavailable only (SPK-CAP-003 "Tentative, if enabled", proposed amendment PA-14)',
  },
  enough_to_play: {
    applicabilityReferences: ['DEC-016', 'DEC-112'],
    relatedDecisions: ['DEC-002'],
    enforcement: 'commands',
    owningModules: ['competition'],
    description:
      'Availability answers compared with the players the rule set needs to start a game, shown to the team and its coach; checked on the fixture reads, which carry no number while it is off (SPK-CAP-006, proposed amendment PA-15)',
  },
  // The second redesign's rules at the point of paying (ADR-009; PA-16, PA-17). Off until decided.
  saved_payment_methods: {
    applicabilityReferences: ['DEC-016', 'DEC-116'],
    relatedDecisions: ['DEC-019'],
    enforcement: 'commands',
    owningModules: ['finance'],
    description:
      'Payment methods a customer saves with the payment provider and pays with: a provider reference and display facts only, never a card number (SPK-PAY-017, proposed amendment PA-16)',
  },
  pay_time_installments: {
    applicabilityReferences: ['DEC-016', 'DEC-117'],
    relatedDecisions: ['DEC-008', 'DEC-073', 'POL-016'],
    enforcement: 'commands',
    owningModules: ['finance'],
    description:
      'A customer chooses the installment plan the installment policy offers for a fee of their own when paying it (SPK-PAY-018, proposed amendment PA-16)',
  },
  money_documents: {
    applicabilityReferences: ['DEC-016', 'DEC-118'],
    relatedDecisions: ['DEC-057'],
    enforcement: 'commands',
    owningModules: ['finance'],
    description:
      'A receipt and a yearly payment summary as documents, rendered from recorded payments and refunds (SPK-PAY-019, proposed amendment PA-17)',
  },
  // The second redesign's desk and schedule rules (ADR-009; PA-18, PA-19). Off until decided.
  slot_holds: {
    applicabilityReferences: ['DEC-016', 'DEC-120'],
    relatedDecisions: ['DEC-076', 'DEC-077'],
    enforcement: 'commands',
    owningModules: ['scheduling', 'enrollment'],
    description:
      'A staff member holds a space and time for a short, server-kept period while a booking is taken; the hold blocks other bookings and ends by itself (SPK-SCHED-011, proposed amendment PA-18)',
  },
  waitlist_offer_rules: {
    applicabilityReferences: ['DEC-016', 'DEC-121'],
    relatedDecisions: ['DEC-006'],
    enforcement: 'commands',
    owningModules: ['enrollment'],
    description:
      'More time on a live waitlist offer, with its notice, and the organization setting that pauses offering a freed place to the next family by itself (SPK-REG-013, proposed amendment PA-19)',
  },
  contact_log: {
    applicabilityReferences: ['DEC-016', 'DEC-122'],
    relatedDecisions: ['DEC-012'],
    enforcement: 'commands',
    owningModules: ['support'],
    description:
      'An append-only staff record of a contact with a person or household about a named subject (SPK-SUPPORT-004, proposed amendment PA-19)',
  },
  expected_absence: {
    applicabilityReferences: ['DEC-016', 'DEC-123'],
    relatedDecisions: ['DEC-005'],
    enforcement: 'commands',
    owningModules: ['entry'],
    description:
      'A staff-recorded note that an expected participant is not coming to a session, with who said so; distinct from an absence observed at the session (SPK-ENTRY-009, proposed amendment PA-19)',
  },
  // The second redesign's people and account rules (ADR-009; PA-20 to PA-22). Off until decided.
  notification_topics: {
    applicabilityReferences: ['DEC-016', 'DEC-124'],
    relatedDecisions: ['DEC-062', 'DEC-012', 'DEC-020'],
    enforcement: 'commands',
    owningModules: ['communications'],
    description:
      'Notice topics a person switches, a mute per participant they receive notices for, and quiet hours on the facility clock, honoured by delivery; changes and cancellations are never switched off or held (SPK-COMMS-011, proposed amendment PA-20)',
  },
  person_colours: {
    applicabilityReferences: ['DEC-016', 'DEC-125'],
    relatedDecisions: [],
    enforcement: 'commands',
    owningModules: ['identity'],
    description:
      "A person's colour chosen by the family from a closed list and kept with the person; off, the apps derive one as before (SPK-IAM-008, proposed amendment PA-21)",
  },
  care_note_flags: {
    applicabilityReferences: ['DEC-016', 'DEC-126'],
    relatedDecisions: ['DEC-005'],
    enforcement: 'commands',
    owningModules: ['identity', 'entry'],
    description:
      'Whether each care note shows as a flag at check-in and on attendance; off, every active note does, as before. The full notes stay behind the audited read (SPK-IAM-009, proposed amendment PA-21)',
  },
  pass_symbol: {
    applicabilityReferences: ['DEC-016', 'DEC-127'],
    relatedDecisions: ['DEC-023'],
    enforcement: 'commands',
    owningModules: ['entry'],
    description:
      "The facility pass drawn on the phone as a QR symbol of the pass's own reference and nothing else; checked by the parent app, which shows the reference alone while it is off. No command or stored record changes (SPK-ENTRY-010, proposed amendment PA-22)",
  },
};

/** A decision reference as recorded on a change: `DEC-` and three digits. */
export const DecisionReferenceSchema = z
  .string()
  .regex(/^DEC-[0-9]{3}$/, 'a decision reference such as DEC-016')
  .openapi('DecisionReference');

/**
 * The switch's lifecycle (kernel-local machine, Proposed beside §4.6, DEC-093): `disabled` (no
 * row, or the last change disabled it) and `enabled`. Enabling an enabled switch, or disabling a
 * disabled one, is INVALID_TRANSITION, so every recorded change is a real change.
 */
export type CapabilitySwitchState = 'disabled' | 'enabled';
export type CapabilitySwitchEvent = 'enable' | 'disable';
export const CapabilitySwitchMachine = defineStateMachine<
  CapabilitySwitchState,
  CapabilitySwitchEvent
>({
  name: 'CapabilitySwitch',
  initial: 'disabled',
  states: ['disabled', 'enabled'],
  terminal: [],
  transitions: {
    disabled: { enable: 'enabled' },
    enabled: { disable: 'disabled' },
  },
});
