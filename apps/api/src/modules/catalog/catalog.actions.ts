import type { StaffRole } from '@sportspark/contracts';
import { defineActions } from '../../kernel';

/** Roles that configure programs, offerings and sessions (§2.1 program manager, league manager). */
const CATALOG_MANAGERS: readonly StaffRole[] = [
  'program_manager',
  'league_manager',
  'general_manager',
  'system_administrator',
];
/** Roles that read the catalog including drafts and staff details. */
const CATALOG_READERS: readonly StaffRole[] = [
  'front_desk',
  'league_manager',
  'program_manager',
  'scheduler',
  'finance_operator',
  'facilities_operator',
  'general_manager',
  'system_administrator',
  'support_operator',
  'coach',
];
/**
 * Roles that read a person's waiver history (§4.14 least privilege): the ones that register, admit
 * or answer for people. A coach sees which forms their own session's children miss through the
 * assignment-scoped `GET /v1/attendance/care-flags`; field crew need none of it.
 */
const PERSON_WAIVER_READERS: readonly StaffRole[] = CATALOG_READERS.filter(
  (role) => role !== 'coach' && role !== 'facilities_operator',
);
/** Prices, taxes, discounts and rounding belong to finance (§6.6 "Prices, taxes, discounts, rounding"). */
const FINANCE: readonly StaffRole[] = [
  'finance_operator',
  'general_manager',
  'system_administrator',
];
/** Roles that may draft a policy version of any kind; approval is per kind (see policy actions). */
const POLICY_AUTHORS: readonly StaffRole[] = [
  'program_manager',
  'league_manager',
  'finance_operator',
  'general_manager',
  'system_administrator',
];
/**
 * Roles that approve and retire every policy kind besides the kind's own manager (§4.4, §6.6). A
 * pilot has few people, so the general manager and the system administrator may approve any
 * policy; each approval records who gave it (`approvals`, the audit trail). Proposed: an owner who
 * wants participation rules approved by program and league managers only, and money rules by
 * finance only, empties this list.
 */
export const EVERY_POLICY_APPROVERS: readonly StaffRole[] = [
  'general_manager',
  'system_administrator',
];
/** Staff who record assisted acknowledgments at the desk (SPK-REG-009); never as the signer. */
const ACKNOWLEDGMENT_STAFF: readonly StaffRole[] = [
  'front_desk',
  'program_manager',
  'league_manager',
  'system_administrator',
  'support_operator',
];
/**
 * Staff who may ever record a waiver override (SPK-REG-011, proposed). The approved waiver version
 * narrows this to the roles it names (`overrideRoles`); a role outside this list never overrides.
 */
const WAIVER_OVERRIDE_STAFF: readonly StaffRole[] = [
  'front_desk',
  'program_manager',
  'league_manager',
  'general_manager',
  'system_administrator',
  'support_operator',
];

/**
 * Catalog actions (specification §3.2, §3.15, §4.4, §4.14). Customer-side authority appears only
 * on acknowledgments: `allowSelf` (an adult acknowledging for themselves) or `subjectPermission`
 * (a guardian holding `complete_forms` over the participant).
 */
export const CatalogActions = defineActions({
  managePrograms: {
    id: 'catalog.manage_programs',
    description: 'Create and update reusable program definitions',
    staffRoles: CATALOG_MANAGERS,
    requirements: ['SPK-CAT-001', 'SPK-YOUTH-001'],
  },
  readCatalog: {
    id: 'catalog.read_catalog',
    description: 'Read programs, offerings in any state, sessions, policies and prices (staff)',
    staffRoles: CATALOG_READERS,
    requirements: ['SPK-CAT-001', '§4.14'],
  },
  manageOfferings: {
    id: 'catalog.manage_offerings',
    description: 'Create, update, copy and archive offerings',
    staffRoles: CATALOG_MANAGERS,
    requirements: ['SPK-CAT-001', 'SPK-CAT-002', 'SPK-CAT-003', 'SPK-YOUTH-002'],
  },
  publishOffering: {
    id: 'catalog.publish_offering',
    description: 'Publish an offering after validating its required configuration',
    staffRoles: CATALOG_MANAGERS,
    requirements: ['SPK-CAT-004'],
  },
  manageRegistrationWindow: {
    id: 'catalog.manage_registration_window',
    description: 'Open, pause, resume and close registration (distinct from publication)',
    staffRoles: CATALOG_MANAGERS,
    requirements: ['SPK-CAT-004'],
  },
  manageSessions: {
    id: 'catalog.manage_sessions',
    description: 'Add and cancel offering sessions',
    staffRoles: [...CATALOG_MANAGERS, 'scheduler'],
    requirements: ['SPK-CAT-001', 'SPK-CAT-002'],
  },
  manageEntitlementDefinitions: {
    id: 'catalog.manage_entitlement_definitions',
    description: 'Define what participation a purchase grants',
    staffRoles: CATALOG_MANAGERS,
    requirements: ['§4.4', '§4.7 invariant 2'],
  },
  createPolicyVersion: {
    id: 'catalog.create_policy_version',
    description: 'Draft a new policy version',
    staffRoles: POLICY_AUTHORS,
    requirements: ['SPK-REG-002', 'SPK-PAY-003', '§4.4'],
  },
  approveParticipationPolicy: {
    id: 'catalog.approve_participation_policy',
    description:
      'Approve or retire eligibility, waitlist, hold, approval, form and waiver policies',
    staffRoles: ['program_manager', 'league_manager', ...EVERY_POLICY_APPROVERS],
    requirements: ['SPK-REG-002', '§4.4', '§6.6'],
  },
  approveFinancialPolicy: {
    id: 'catalog.approve_financial_policy',
    description:
      'Approve or retire cancellation, refund, discount, overpayment, installment, booking terms and tax or fee policies',
    staffRoles: ['finance_operator', ...EVERY_POLICY_APPROVERS],
    requirements: ['SPK-PAY-003', 'SPK-COND-003', '§4.4', '§6.6'],
  },
  recordAcknowledgment: {
    id: 'catalog.record_acknowledgment',
    description:
      'Record a policy acknowledgment: the adult subject, a guardian holding complete_forms, or staff recording a named signer',
    staffRoles: ACKNOWLEDGMENT_STAFF,
    allowSelf: true,
    subjectPermission: 'complete_forms',
    requirements: ['SPK-REG-009', 'SPK-IAM-003', '§4.4'],
  },
  withdrawAcknowledgment: {
    id: 'catalog.withdraw_acknowledgment',
    description: 'Withdraw an acknowledgment (staff or the signer)',
    staffRoles: ACKNOWLEDGMENT_STAFF,
    allowSelf: true,
    requirements: ['SPK-REG-009'],
  },
  readAcknowledgments: {
    id: 'catalog.read_acknowledgments',
    description: 'Read the acknowledgments recorded for a participant',
    staffRoles: CATALOG_READERS,
    allowSelf: true,
    subjectPermission: 'view',
    requirements: ['SPK-IAM-003', '§4.14'],
  },
  // SPK-REG-011 (proposed amendment PA-01, DEC-095); every one behind `liability_waivers`.
  acceptWaiver: {
    id: 'catalog.accept_waiver',
    description:
      'Accept a liability waiver: the adult themselves, a guardian holding complete_forms, or staff recording a named signer (digitally at the desk, or from a signed paper with its date)',
    staffRoles: ACKNOWLEDGMENT_STAFF,
    allowSelf: true,
    subjectPermission: 'complete_forms',
    capability: 'liability_waivers',
    requirements: ['SPK-REG-011', 'SPK-REG-009', 'SPK-IAM-003'],
  },
  readPersonWaivers: {
    id: 'catalog.read_person_waivers',
    description:
      "Read a person's waivers: current, lapsed or missing, with the acceptance history (staff, the person, or a guardian holding complete_forms)",
    staffRoles: PERSON_WAIVER_READERS,
    allowSelf: true,
    subjectPermission: 'complete_forms',
    requirements: ['SPK-REG-011', 'SPK-IAM-003', '§4.14'],
  },
  overrideWaiver: {
    id: 'catalog.override_waiver',
    description:
      'Record an override of a blocking waiver rule for one person and one activity (only the roles the approved waiver version names)',
    staffRoles: WAIVER_OVERRIDE_STAFF,
    capability: 'liability_waivers',
    requirements: ['SPK-REG-011'],
  },
  manageRequiredWaivers: {
    id: 'catalog.manage_required_waivers',
    description: 'Set the waiver families an offering requires',
    staffRoles: CATALOG_MANAGERS,
    capability: 'liability_waivers',
    requirements: ['SPK-REG-011', 'SPK-CAT-001'],
  },
  managePriceRules: {
    id: 'catalog.manage_price_rules',
    description: 'Create price rule versions for an offering',
    staffRoles: FINANCE,
    requirements: ['SPK-PAY-001', 'SPK-PAY-002', '§4.5'],
  },
  manageOfferingAddons: {
    id: 'catalog.manage_offering_addons',
    description:
      'Create and retire the priced add-ons of an offering (proposed amendment PA-03; the roles are those of price rules, pending DEC-097)',
    staffRoles: FINANCE,
    capability: 'price_tiers_addons',
    requirements: ['SPK-PAY-014', 'SPK-PAY-002'],
  },
  manageOfferingUniforms: {
    id: 'catalog.manage_offering_uniforms',
    description:
      'Set and retire the uniform an offering requires or offers, with its sizes and price (proposed amendment PA-07; the roles are those of price rules, pending DEC-101)',
    staffRoles: FINANCE,
    capability: 'uniforms',
    requirements: ['SPK-REG-012', 'SPK-PAY-002'],
  },
  manageDiscounts: {
    id: 'catalog.manage_discounts',
    description: 'Create, update and retire discount definitions',
    staffRoles: FINANCE,
    requirements: ['SPK-PAY-003'],
  },
  evaluateDiscounts: {
    id: 'catalog.evaluate_discounts',
    description: 'Explain the discounts a basket would receive (no redemption)',
    staffRoles: CATALOG_READERS,
    allowSelf: true,
    // SPK-IAM-003, §4.10: a line's participant is someone the caller may register (as for a
    // basket line, enrollment.manage_basket); per-person redemption counts are theirs to see.
    subjectPermission: 'register',
    requirements: ['SPK-PAY-002', 'SPK-PAY-003', 'SPK-IAM-003'],
  },
});
