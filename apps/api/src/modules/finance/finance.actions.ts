import type { StaffRole } from '@sportspark/contracts';
import { defineActions } from '../../kernel';

/** Staff who take payments with the customer at the desk (§2.1). */
const DESK: readonly StaffRole[] = [
  'front_desk',
  'finance_operator',
  'general_manager',
  'system_administrator',
  'support_operator',
];
/** Financial corrections and money movements (DEC-009): refunds, credits, recovery, reconciliation. */
const FINANCE: readonly StaffRole[] = [
  'finance_operator',
  'general_manager',
  'system_administrator',
];
/** Staff who read financial records (never coaches or officials). */
const READERS: readonly StaffRole[] = [
  'front_desk',
  'finance_operator',
  'general_manager',
  'system_administrator',
  'support_operator',
  'league_manager',
  'program_manager',
];
/**
 * Household money is customer-private (§4.10): the desk and finance staff who take or correct
 * payments, and support; not league or program managers, coaches or officials.
 */
const HOUSEHOLD_MONEY_READERS: readonly StaffRole[] = [
  'front_desk',
  'finance_operator',
  'general_manager',
  'system_administrator',
  'support_operator',
];

/**
 * Finance actions (specification §3.15, §4.11, §4.14). Customer authority is the `pay`
 * permission over every participant or debtor (SPK-IAM-003); an adult pays for themselves
 * (`allowSelf`), a child never holds `pay` over themselves. Team obligations add the captain role
 * on the team entry (SPK-PAY-004). Contribution requests grant no authority over anyone's account.
 */
export const FinanceActions = defineActions({
  createQuote: {
    id: 'finance.create_quote',
    description:
      'Price an authorized basket from server-side price rules (payer with pay authority or desk staff)',
    staffRoles: DESK,
    allowSelf: true,
    subjectPermission: 'pay',
    requirements: ['SPK-PAY-001', 'SPK-PAY-002', 'SPK-PAY-003', '§4.8'],
  },
  readQuote: {
    id: 'finance.read_quote',
    description: 'Read a quote (its payer or finance readers)',
    staffRoles: READERS,
    allowSelf: true,
    subjectPermission: 'pay',
    requirements: ['SPK-PAY-002'],
  },
  checkout: {
    id: 'finance.checkout',
    description:
      'Check out a stored quote: holds, order, payment and fulfillment (payer with pay over every participant, or desk staff)',
    staffRoles: DESK,
    allowSelf: true,
    subjectPermission: 'pay',
    requirements: ['§4.11', 'SPK-PAY-007', 'SPK-PAY-012', 'SPK-AT-006'],
  },
  readCheckout: {
    id: 'finance.read_checkout',
    description: 'Read a checkout, order or payment (its payer or finance readers)',
    staffRoles: READERS,
    allowSelf: true,
    subjectPermission: 'pay',
    requirements: ['§4.11', '§4.10'],
  },
  recoverCheckout: {
    id: 'finance.recover_checkout',
    description: 'Retry or compensate a checkout whose money was received but fulfillment failed',
    staffRoles: FINANCE,
    requirements: ['§4.11', 'SPK-AT-006'],
  },
  refund: {
    id: 'finance.refund',
    description: 'Reserve and request a refund of captured funds',
    staffRoles: FINANCE,
    requirements: ['SPK-PAY-008', 'SPK-AT-007'],
  },
  reconcilePayment: {
    id: 'finance.reconcile_payment',
    description:
      'Resolve an unknown payment or refund outcome from authoritative provider evidence',
    staffRoles: FINANCE,
    requirements: ['SPK-PAY-007', 'SPK-PAY-008'],
  },
  checkPayment: {
    id: 'finance.check_payment',
    description:
      "Ask the payment provider what became of one's own payment (the payer, after its card page or their bank)",
    staffRoles: [],
    allowSelf: true,
    subjectPermission: 'pay',
    requirements: ['SPK-PAY-007', '§4.11'],
  },
  closeCardPage: {
    id: 'finance.close_card_page',
    description:
      'Close an open card page so the payment can be made another way (its payer, or desk staff who take payments)',
    staffRoles: ['front_desk', 'finance_operator', 'general_manager', 'system_administrator'],
    allowSelf: true,
    subjectPermission: 'pay',
    requirements: ['SPK-PAY-007', 'SPK-PAY-012'],
  },
  readDisputes: {
    id: 'finance.read_disputes',
    description:
      "Read card payments a customer's bank questioned (desk, finance and support staff)",
    staffRoles: HOUSEHOLD_MONEY_READERS,
    requirements: ['SPK-PAY-008', 'SPK-PAY-011'],
  },
  manageObligations: {
    id: 'finance.manage_obligations',
    description: 'Create individual or team obligations (team fees, manual charges)',
    staffRoles: ['finance_operator', 'league_manager', 'general_manager', 'system_administrator'],
    requirements: ['SPK-PAY-004'],
  },
  readObligation: {
    id: 'finance.read_obligation',
    description:
      'Read an obligation: the debtor (view authority), the team captain, the responsible payer or finance readers',
    staffRoles: READERS,
    allowSelf: true,
    subjectPermission: 'view',
    teamRole: 'captain',
    requirements: ['SPK-PAY-004'],
  },
  payObligation: {
    id: 'finance.pay_obligation',
    description: 'Pay toward an obligation (the debtor with pay authority, or the team captain)',
    staffRoles: [],
    allowSelf: true,
    subjectPermission: 'pay',
    teamRole: 'captain',
    requirements: ['SPK-PAY-004', 'SPK-PAY-005'],
  },
  requestContribution: {
    id: 'finance.request_contribution',
    description:
      'Request a player contribution toward the team obligation (captain or finance staff)',
    staffRoles: ['finance_operator', 'league_manager', 'general_manager', 'system_administrator'],
    teamRole: 'captain',
    requirements: ['SPK-PAY-004'],
  },
  payContribution: {
    id: 'finance.pay_contribution',
    description:
      'Pay a requested contribution (the requested player, or someone with pay over them)',
    staffRoles: [],
    allowSelf: true,
    subjectPermission: 'pay',
    requirements: ['SPK-PAY-004', 'SPK-AT-022'],
  },
  issueCredit: {
    id: 'finance.issue_credit',
    description: 'Issue a goodwill or adjustment credit',
    staffRoles: FINANCE,
    requirements: ['SPK-PAY-009'],
  },
  approveCredit: {
    id: 'finance.approve_credit',
    description: 'Approve an overpayment credit held pending approval (POL-015)',
    staffRoles: FINANCE,
    requirements: ['SPK-PAY-005', 'SPK-PAY-009', 'SPK-AT-022'],
  },
  redeemCredit: {
    id: 'finance.redeem_credit',
    description:
      'Redeem a credit against an obligation (the owner with pay authority, or desk staff)',
    staffRoles: DESK,
    allowSelf: true,
    subjectPermission: 'pay',
    requirements: ['SPK-PAY-009', '§4.7 invariant 7'],
  },
  readCredit: {
    id: 'finance.read_credit',
    description: "Read a person's credits and their redemption history",
    staffRoles: READERS,
    allowSelf: true,
    subjectPermission: 'pay',
    requirements: ['SPK-PAY-009'],
  },
  sendPaymentReminder: {
    id: 'finance.send_payment_reminder',
    description:
      'Remind the debtor of a past-due obligation (an essential payment notice through communications)',
    staffRoles: FINANCE,
    requirements: ['SPK-COMMS-002', 'SPK-PAY-004', 'SPK-PAY-006'],
  },
  readPersonMoney: {
    id: 'finance.read_person_money',
    description:
      "Read a person's money summary: account balance, credits and paid this year (protected household money)",
    staffRoles: HOUSEHOLD_MONEY_READERS,
    allowSelf: true,
    subjectPermission: 'pay',
    requirements: ['SPK-PAY-004', 'SPK-PAY-009', 'SPK-PAY-011', '§4.10'],
  },
  manageInstallments: {
    id: 'finance.manage_installments',
    description: 'Collect or extend installments',
    staffRoles: FINANCE,
    requirements: ['SPK-PAY-006'],
  },
  // SPK-PAY-017 (proposed amendment PA-16; capability saved_payment_methods, DEC-116 pending). A
  // saved method is its owner's alone: the adult themselves, never a guardian, never staff (a card
  // on file charged from the desk is not built). Listing, removing and choosing the default never
  // check the capability; saving a method and paying with one do.
  savePaymentMethod: {
    id: 'finance.save_payment_method',
    description:
      "Save one's own payment method with the payment provider (the adult themselves; a provider reference and display facts only)",
    staffRoles: [],
    allowSelf: true,
    subjectPermission: 'pay',
    capability: 'saved_payment_methods',
    requirements: ['SPK-PAY-017', '§4.14'],
  },
  manageOwnPaymentMethods: {
    id: 'finance.manage_own_payment_methods',
    description:
      "List, remove and choose the default of one's own saved payment methods (the adult themselves)",
    staffRoles: [],
    allowSelf: true,
    subjectPermission: 'pay',
    requirements: ['SPK-PAY-017', '§4.10'],
  },
  chooseInstallmentPlan: {
    id: 'finance.choose_installment_plan',
    description:
      "Replace an open fee one may pay by an installment plan on one's own saved payment method, paying the first installment (the payer themselves)",
    staffRoles: [],
    allowSelf: true,
    subjectPermission: 'pay',
    capability: 'pay_time_installments',
    requirements: ['SPK-PAY-018', 'SPK-PAY-002', 'SPK-PAY-004'],
  },
  manageOwnInstallmentPlan: {
    id: 'finance.manage_own_installment_plan',
    description:
      "List one's own installment plans and choose which of one's saved payment methods a plan charges (the plan's payer)",
    staffRoles: [],
    allowSelf: true,
    subjectPermission: 'pay',
    requirements: ['SPK-PAY-018', '§4.10'],
  },
  openReceiptDocument: {
    id: 'finance.open_receipt_document',
    description:
      'Make a short-lived link to the receipt of a payment as a PDF (whoever may read the payment)',
    // The same people as `finance.read_checkout`, which the command also passes (SPK-PAY-019).
    staffRoles: READERS,
    allowSelf: true,
    subjectPermission: 'pay',
    capability: 'money_documents',
    requirements: ['SPK-PAY-019', 'SPK-PAY-005', '§4.10', '§4.14'],
  },
  openPaymentSummaryDocument: {
    id: 'finance.open_payment_summary_document',
    description:
      "Make a short-lived link to a person's payments of one calendar year as a PDF (whoever may read the person's money summary)",
    // The same people as `finance.read_person_money`, which the command also passes.
    staffRoles: HOUSEHOLD_MONEY_READERS,
    allowSelf: true,
    subjectPermission: 'pay',
    capability: 'money_documents',
    requirements: ['SPK-PAY-019', 'SPK-PAY-005', '§4.10', '§4.14'],
  },
  recordTender: {
    id: 'finance.record_tender',
    description: 'Record cash or an externally recorded tender with evidence',
    staffRoles: ['front_desk', 'finance_operator', 'general_manager', 'system_administrator'],
    requirements: ['SPK-PAY-012'],
  },
  voidTender: {
    id: 'finance.void_tender',
    description:
      'Take back a desk payment recorded by mistake, or a returned check: the balance is owed again',
    staffRoles: FINANCE,
    requirements: ['SPK-PAY-010', 'SPK-PAY-012'],
  },
  readTenders: {
    id: 'finance.read_tenders',
    description:
      'Read the payments taken at the desk, with their references and what was taken back',
    staffRoles: HOUSEHOLD_MONEY_READERS,
    requirements: ['SPK-PAY-012', '§4.10', '§4.14'],
  },
  reconcile: {
    id: 'finance.reconcile',
    description:
      'Reconcile processor settlements and cash drawers; read reconciliation reports and balances',
    staffRoles: FINANCE,
    requirements: ['SPK-PAY-010', 'SPK-PAY-011'],
  },

  // -------------------------------------------------------------------------------------------
  // Point of sale (FIN-06; capability point_of_sale, DEC-016, DEC-079). Returns, voids, closing a
  // session and reads never check the capability; the commands that start a commitment do.
  // -------------------------------------------------------------------------------------------
  managePosProducts: {
    id: 'finance.manage_pos_products',
    description: 'Create, change and retire point-of-sale products and their approved charges',
    staffRoles: ['finance_operator', 'general_manager'],
    capability: 'point_of_sale',
    requirements: ['§3.16 POS', 'SPK-PAY-002', 'SPK-PAY-012'],
  },
  managePosRegisters: {
    id: 'finance.manage_pos_registers',
    description: 'Create and retire point-of-sale registers at a facility',
    staffRoles: ['finance_operator', 'general_manager'],
    capability: 'point_of_sale',
    requirements: ['§3.16 POS'],
  },
  operateRegister: {
    id: 'finance.operate_register',
    description:
      'Open and close register sessions, sell, take tenders and void open sales at the facility',
    staffRoles: ['front_desk', 'finance_operator'],
    capability: 'point_of_sale',
    requirements: ['§3.16 POS', 'SPK-PAY-012', 'POL-018'],
  },
  approvePosReturn: {
    id: 'finance.approve_pos_return',
    description: 'Approve and record a point-of-sale return (refund by the tender kind)',
    staffRoles: ['finance_operator', 'general_manager'],
    requirements: ['§3.16 POS', 'SPK-PAY-008', 'SPK-PAY-010'],
  },
  // SPK-PAY-016 (proposed amendment PA-08; capability open_amount_lines, DEC-102 pending): who may
  // enter an open-amount line and who may give the second approval are Proposed role assignments.
  enterOpenAmountLine: {
    id: 'finance.enter_open_amount_line',
    description:
      'Add an open-amount line (a typed description, an amount and a reason category) to a register sale, within the ceiling of the role or pending a second approval',
    staffRoles: ['front_desk', 'finance_operator'],
    capability: 'open_amount_lines',
    requirements: ['SPK-PAY-016', '§3.16 POS'],
  },
  approveOpenAmountLine: {
    id: 'finance.approve_open_amount_line',
    description:
      'Approve an open-amount register line above the ceiling of the person who entered it (a second person, never that person)',
    staffRoles: ['finance_operator', 'general_manager'],
    capability: 'open_amount_lines',
    requirements: ['SPK-PAY-016', '§3.16 POS'],
  },
  // Reads: desk staff read through operateRegister at their facility (services/pos/pos-access.ts),
  // so the front desk holds no finance-area read (SPK-UX-005).
  readPos: {
    id: 'finance.read_pos',
    description:
      'Read point-of-sale products, registers, sessions and sales (desk staff read through operate_register)',
    staffRoles: ['finance_operator', 'general_manager', 'system_administrator', 'support_operator'],
    requirements: ['§3.16 POS'],
  },
  readPosReceipt: {
    id: 'finance.read_pos_receipt',
    description: 'Read a point-of-sale receipt (facility staff, or the customer it names)',
    staffRoles: ['finance_operator', 'general_manager', 'system_administrator', 'support_operator'],
    allowSelf: true,
    requirements: ['§3.16 POS', '§4.10'],
  },

  // -------------------------------------------------------------------------------------------
  // Accounting export (FIN-07; capability accounting, DEC-016, DEC-081; connection DEC-022)
  // -------------------------------------------------------------------------------------------
  manageAccountingMappings: {
    id: 'finance.manage_accounting_mappings',
    description: 'Propose, withdraw and retire accounting mappings of ledger accounts',
    staffRoles: ['finance_operator'],
    capability: 'accounting',
    requirements: ['§3.16 Accounting', 'SPK-PAY-011'],
  },
  approveAccountingMapping: {
    id: 'finance.approve_accounting_mapping',
    description: 'Approve an accounting mapping proposed by someone else (four eyes)',
    staffRoles: ['finance_operator', 'general_manager'],
    capability: 'accounting',
    requirements: ['§3.16 Accounting', 'SPK-PAY-011'],
  },
  exportAccounting: {
    id: 'finance.export_accounting',
    description: 'Prepare, submit and cancel accounting export batches',
    staffRoles: ['finance_operator'],
    capability: 'accounting',
    requirements: ['§3.16 Accounting', 'SPK-PAY-010', 'SPK-PAY-011'],
  },
  readAccounting: {
    id: 'finance.read_accounting',
    description: 'Read accounting mappings and export batches',
    staffRoles: ['finance_operator', 'general_manager', 'system_administrator'],
    requirements: ['§3.16 Accounting'],
  },
});
