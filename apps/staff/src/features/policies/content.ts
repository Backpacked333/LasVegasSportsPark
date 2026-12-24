/**
 * What staff type into a policy, and what the API keeps (SPK-REG-002, SPK-REG-011, SPK-PAY-003;
 * §4.4 PolicyVersion). One draft shape per kind the pilot needs, with the checks a person can act
 * on; `contentOf` turns it into the version's `content`, `draftOf` reads a version back so a new
 * version starts from the one in force, and `summaryOf` says in words what a version does.
 *
 * The keys are the ones the modules read: eligibility (`minAgeYears`, `maxAgeYears`,
 * `participantKinds`, `requiresApproval`), cancellation (`refundBasisPoints` or
 * `creditBasisPoints`, neither: finance reviews each one), refund (`compensation`), waiver
 * (`WaiverContent`, every value stated) and tax or fee (`TaxFeeContent`). Every other kind is
 * written as structured content, checked by the API.
 */
import type { Schema } from '@sportspark/api-client';
import { minorDigits, parseMoneyInput, formatMoney } from '../registration-finance/format';

export type PolicyKind = Schema<'PolicyKind'>;
export type StaffRole = Schema<'StaffMembership'>['roles'][number];

/** Kinds with their own form, in the order a new organization needs them. */
export const TYPED_KINDS = [
  'eligibility',
  'cancellation',
  'waiver',
  'form',
  'refund',
  'tax_fee',
] as const satisfies readonly PolicyKind[];
export type TypedKind = (typeof TYPED_KINDS)[number];
export const isTypedKind = (kind: PolicyKind): kind is TypedKind =>
  (TYPED_KINDS as readonly string[]).includes(kind);

export const POLICY_KIND_CHOICE: Record<PolicyKind, string> = {
  eligibility: 'Who may register',
  cancellation: 'Cancellation terms',
  waiver: 'Liability waiver',
  form: 'Form or statement to accept',
  refund: 'Payments that cannot be completed',
  tax_fee: 'Tax or fee at the register',
  discount: 'Discount rules',
  waitlist: 'Waitlist rules',
  hold: 'Hold rules',
  approval: 'Approval rules',
  overpayment: 'Overpayments',
  installment: 'Installment plans',
  booking_terms: 'Field rental and party terms',
};

/** Money rules are approved by finance; the rest by the program or league manager (§6.6). */
export const MONEY_KINDS: readonly PolicyKind[] = [
  'cancellation',
  'refund',
  'discount',
  'overpayment',
  'installment',
  'booking_terms',
  'tax_fee',
];
export const APPROVE_PARTICIPATION = 'catalog.approve_participation_policy';
export const APPROVE_MONEY = 'catalog.approve_financial_policy';
export const approvalActionOf = (kind: PolicyKind): string =>
  MONEY_KINDS.includes(kind) ? APPROVE_MONEY : APPROVE_PARTICIPATION;
/** Who may approve the kind (with a role that covers every facility), to finish "… approves this." */
export const approversOf = (kind: PolicyKind): string =>
  MONEY_KINDS.includes(kind)
    ? 'a finance operator, a general manager or a system administrator'
    : 'a program manager, a league manager, a general manager or a system administrator';

/** Rules the organization has once: finance and registration read them under a fixed name. */
const FIXED_KEYS: Partial<Record<PolicyKind, string>> = {
  refund: 'finance',
  installment: 'finance',
  approval: 'registration',
};

export interface PolicyDraft {
  title: string;
  text: string;
  /** Eligibility. */
  minAge: string;
  maxAge: string;
  participants: '' | 'adult' | 'child';
  requiresApproval: boolean;
  /** Cancellation: what the family gets back. */
  returns: 'refund' | 'credit' | 'review';
  percent: string;
  /** Refund: what happens to a payment whose registration cannot be completed. */
  compensation: 'refund' | 'credit' | 'manual';
  /** Waiver. */
  renewMonths: string;
  reacceptOnNewVersion: boolean;
  enforcement: 'warn' | 'block';
  overrideRoles: StaffRole[];
  /** Tax or fee. */
  code: string;
  label: string;
  chargeKind: 'tax' | 'fee';
  chargeBasis: 'rate' | 'amount';
  chargeValue: string;
  currency: string;
  rounding: 'half_up' | 'half_even' | 'down';
  /** Every other kind: structured content. */
  json: string;
  key: string;
}

/**
 * What a new policy starts from. The waiver values are the proposed defaults while the owner
 * decides (renewed every 12 months, a missing one warns): staff see and can change each one.
 */
export const EMPTY_DRAFT: PolicyDraft = {
  title: '',
  text: '',
  minAge: '',
  maxAge: '',
  participants: '',
  requiresApproval: false,
  returns: 'refund',
  percent: '',
  compensation: 'refund',
  renewMonths: '12',
  reacceptOnNewVersion: true,
  enforcement: 'warn',
  overrideRoles: ['general_manager'],
  code: '',
  label: '',
  chargeKind: 'tax',
  chargeBasis: 'rate',
  chargeValue: '',
  currency: '',
  rounding: 'half_up',
  json: '{}',
  key: '',
};

const whole = (text: string): number | null => (/^\d+$/.test(text.trim()) ? Number(text) : null);

/** "87.5" -> 8750 basis points; null when it is not a share of 0 to 100 with two decimals. */
export function percentToBasisPoints(text: string): number | null {
  const match = /^(\d{1,3})(?:\.(\d{1,2}))?$/.exec(text.trim().replace(/%$/, '').trim());
  if (!match) return null;
  const points = Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0'));
  return points <= 10_000 ? points : null;
}
const percentText = (points: number): string => String(points / 100);

/** A policy's lasting name from its title: "Adult league waiver" -> "adult-league-waiver". */
export function keyFromTitle(title: string): string {
  const slug = title
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return slug.replace(/-+$/, '') || 'policy';
}

/**
 * The key a brand-new policy is stored under. A title used before gets the next free number, so a
 * new policy never turns into a new version of another one.
 */
export function newPolicyKey(
  kind: PolicyKind,
  draft: PolicyDraft,
  taken: ReadonlySet<string>,
): string {
  const fixed = FIXED_KEYS[kind];
  if (fixed) return fixed;
  const wanted = draft.key.trim() || keyFromTitle(kind === 'tax_fee' ? draft.code : draft.title);
  if (!taken.has(wanted)) return wanted;
  let n = 2;
  while (taken.has(`${wanted}-${n}`)) n += 1;
  return `${wanted}-${n}`;
}

export type DraftResult =
  | { ok: true; title: string; content: Record<string, unknown> }
  | { ok: false; errors: Record<string, string> };

export function contentOf(kind: PolicyKind, draft: PolicyDraft): DraftResult {
  const errors: Record<string, string> = {};
  const title = draft.title.trim();
  const text = draft.text.trim();
  if (title === '') errors['title'] = 'Enter a name.';
  let content: Record<string, unknown> = {};
  switch (kind) {
    case 'eligibility': {
      const min = whole(draft.minAge);
      const max = whole(draft.maxAge);
      if (text === '') errors['text'] = 'Say in a sentence who may register.';
      if (draft.minAge.trim() && min === null) errors['minAge'] = 'Enter a whole number of years.';
      if (draft.maxAge.trim() && max === null) errors['maxAge'] = 'Enter a whole number of years.';
      if (min !== null && max !== null && min > max) {
        errors['maxAge'] = 'The oldest age must not be below the youngest.';
      }
      content = {
        text,
        requiresApproval: draft.requiresApproval,
        ...(min !== null ? { minAgeYears: min } : {}),
        ...(max !== null ? { maxAgeYears: max } : {}),
        ...(draft.participants ? { participantKinds: [draft.participants] } : {}),
      };
      break;
    }
    case 'cancellation': {
      if (text === '') errors['text'] = 'Write the terms families read before they pay.';
      const points = percentToBasisPoints(draft.percent);
      if (draft.returns !== 'review' && points === null) {
        errors['percent'] = 'Enter a share from 0 to 100, for example 50.';
      }
      content = {
        text,
        ...(draft.returns === 'refund' ? { refundBasisPoints: points } : {}),
        ...(draft.returns === 'credit' ? { creditBasisPoints: points } : {}),
      };
      break;
    }
    case 'waiver': {
      if (text === '') errors['text'] = 'Paste the wording your lawyer or insurer approved.';
      const months = whole(draft.renewMonths);
      if (draft.renewMonths.trim() && (months === null || months < 1 || months > 240)) {
        errors['renewMonths'] = 'Enter 1 to 240 months, or leave empty.';
      }
      content = {
        text,
        renewal: {
          reacceptOnNewVersion: draft.reacceptOnNewVersion,
          renewEveryMonths: draft.renewMonths.trim() ? months : null,
        },
        enforcement: draft.enforcement,
        overrideRoles: draft.overrideRoles,
      };
      break;
    }
    case 'form':
      if (text === '') errors['text'] = 'Write the text people accept.';
      content = { text };
      break;
    case 'refund':
      if (text === '') errors['text'] = 'Say in a sentence what happens.';
      content = { text, compensation: draft.compensation };
      break;
    case 'tax_fee': {
      const code = draft.code.trim();
      const label = draft.label.trim();
      if (code === '') errors['code'] = 'Enter a short code, for example sales-tax.';
      if (label === '') errors['label'] = 'Enter what the receipt says.';
      const base = { code, label, kind: draft.chargeKind, rounding: draft.rounding };
      if (draft.chargeBasis === 'rate') {
        const points = percentToBasisPoints(draft.chargeValue);
        if (points === null)
          errors['chargeValue'] = 'Enter a rate from 0 to 100, for example 8.38.';
        content = { ...base, rateBasisPoints: points };
      } else {
        const currency = draft.currency.trim().toUpperCase();
        const valid = /^[A-Z]{3}$/.test(currency);
        if (!valid) errors['currency'] = 'Enter a three-letter currency code.';
        const amount = valid ? parseMoneyInput(draft.chargeValue, currency, true) : null;
        if (amount === null) errors['chargeValue'] = 'Enter the amount, for example 2.50.';
        content = { ...base, amountMinor: amount, currency };
      }
      break;
    }
    default: {
      try {
        const parsed: unknown = JSON.parse(draft.json);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          content = parsed as Record<string, unknown>;
        } else {
          errors['json'] = 'Enter an object: {"name": value}.';
        }
      } catch {
        errors['json'] = 'This is not valid JSON.';
      }
    }
  }
  return Object.keys(errors).length > 0 ? { ok: false, errors } : { ok: true, title, content };
}

const str = (value: unknown): string => (typeof value === 'string' ? value : '');
const num = (value: unknown): number | null => (typeof value === 'number' ? value : null);

/** A new version starts from the wording and values of the version it follows. */
export function draftOf(policy: Schema<'PolicyVersion'>): PolicyDraft {
  const c = policy.content as Record<string, unknown>;
  const renewal = (c['renewal'] ?? {}) as Record<string, unknown>;
  const refund = num(c['refundBasisPoints']);
  const credit = num(c['creditBasisPoints']);
  const amount = num(c['amountMinor']);
  const rate = num(c['rateBasisPoints']);
  const currency = str(c['currency']);
  const kinds = Array.isArray(c['participantKinds']) ? (c['participantKinds'] as unknown[]) : [];
  const months = num(renewal['renewEveryMonths']);
  return {
    ...EMPTY_DRAFT,
    title: policy.title,
    key: policy.key,
    text: str(c['text']),
    minAge: num(c['minAgeYears'])?.toString() ?? '',
    maxAge: num(c['maxAgeYears'])?.toString() ?? '',
    participants:
      kinds.length === 1 && (kinds[0] === 'adult' || kinds[0] === 'child') ? kinds[0] : '',
    requiresApproval: c['requiresApproval'] === true,
    returns: refund !== null ? 'refund' : credit !== null ? 'credit' : 'review',
    percent: refund !== null ? percentText(refund) : credit !== null ? percentText(credit) : '',
    compensation:
      c['compensation'] === 'credit' || c['compensation'] === 'manual'
        ? c['compensation']
        : 'refund',
    renewMonths: months?.toString() ?? '',
    reacceptOnNewVersion: renewal['reacceptOnNewVersion'] === true,
    enforcement: c['enforcement'] === 'block' ? 'block' : 'warn',
    overrideRoles: Array.isArray(c['overrideRoles']) ? (c['overrideRoles'] as StaffRole[]) : [],
    code: str(c['code']),
    label: str(c['label']),
    chargeKind: c['kind'] === 'fee' ? 'fee' : 'tax',
    chargeBasis: amount !== null ? 'amount' : 'rate',
    chargeValue:
      amount !== null && currency
        ? (amount / 10 ** minorDigits(currency)).toFixed(minorDigits(currency))
        : rate !== null
          ? percentText(rate)
          : '',
    currency,
    rounding: c['rounding'] === 'half_even' || c['rounding'] === 'down' ? c['rounding'] : 'half_up',
    json: JSON.stringify(c, null, 2),
  };
}

/** What a version does, in short sentences; empty for a kind without its own form. */
export function summaryOf(policy: Schema<'PolicyVersion'>): string[] {
  const c = policy.content as Record<string, unknown>;
  const d = draftOf(policy);
  switch (policy.kind) {
    case 'eligibility': {
      const ages =
        d.minAge && d.maxAge
          ? `Ages ${d.minAge} to ${d.maxAge}.`
          : d.minAge
            ? `Ages ${d.minAge} and over.`
            : d.maxAge
              ? `Ages up to ${d.maxAge}.`
              : "The program's age band applies.";
      return [
        ages,
        ...(d.participants ? [d.participants === 'adult' ? 'Adults only.' : 'Children only.'] : []),
        d.requiresApproval ? 'Staff approve each registration.' : 'No approval needed.',
      ];
    }
    case 'cancellation':
      return [
        d.returns === 'review'
          ? 'Finance decides the money for each cancellation.'
          : d.returns === 'refund'
            ? `${d.percent}% of the price is refunded.`
            : `${d.percent}% of the price is returned as credit.`,
      ];
    case 'waiver':
      return [
        d.enforcement === 'block'
          ? 'A missing waiver blocks registration and check-in.'
          : 'A missing waiver warns; it does not block.',
        d.renewMonths ? `Signed again every ${d.renewMonths} months.` : 'Does not lapse with time.',
        ...(d.reacceptOnNewVersion ? ['Signed again when the wording changes.'] : []),
      ];
    case 'refund':
      return [
        d.compensation === 'refund'
          ? 'The payment is refunded.'
          : d.compensation === 'credit'
            ? 'The payment is kept as credit.'
            : 'Finance settles each one by hand.',
      ];
    case 'tax_fee':
      return [
        `${d.label || d.code}: ${
          num(c['amountMinor']) !== null
            ? formatMoney(num(c['amountMinor']), d.currency)
            : `${d.chargeValue}%`
        }`,
      ];
    default:
      return [];
  }
}
