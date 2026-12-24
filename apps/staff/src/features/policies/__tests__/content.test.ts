/**
 * What staff type becomes the content the modules read (SPK-REG-002, SPK-REG-011, SPK-PAY-003):
 * the exact shapes `POLICY_CONTENT_SCHEMAS` accepts, and back again for a new version.
 */
import { describe, expect, it } from 'vitest';
import { NOW } from '../../registration-finance/__tests__/fixtures';
import {
  EMPTY_DRAFT,
  approvalActionOf,
  contentOf,
  draftOf,
  keyFromTitle,
  newPolicyKey,
  percentToBasisPoints,
  summaryOf,
  type PolicyDraft,
  type PolicyKind,
} from '../content';

const draft = (patch: Partial<PolicyDraft>): PolicyDraft => ({
  ...EMPTY_DRAFT,
  title: 'A policy',
  ...patch,
});
const content = (kind: PolicyKind, patch: Partial<PolicyDraft>) => {
  const result = contentOf(kind, draft(patch));
  if (!result.ok) throw new Error(JSON.stringify(result.errors));
  return result.content;
};
const errors = (kind: PolicyKind, patch: Partial<PolicyDraft>) => {
  const result = contentOf(kind, draft(patch));
  return result.ok ? {} : result.errors;
};
const version = (kind: PolicyKind, value: Record<string, unknown>) => ({
  id: 'p1',
  kind,
  key: 'a-policy',
  version: 1,
  title: 'A policy',
  content: value,
  effectiveFrom: NOW,
  effectiveTo: null,
  approvalStatus: 'approved' as const,
  approvedAt: NOW,
  retiredAt: null,
  retiredReason: null,
  revision: 2,
  createdAt: NOW,
  updatedAt: NOW,
});

describe('policy content', () => {
  it('SPK-REG-002: an eligibility rule states ages only when staff enter them', () => {
    expect(content('eligibility', { text: 'All welcome.' })).toEqual({
      text: 'All welcome.',
      requiresApproval: false,
    });
    expect(
      content('eligibility', {
        text: 'Under tens.',
        minAge: '6',
        maxAge: '9',
        participants: 'child',
        requiresApproval: true,
      }),
    ).toEqual({
      text: 'Under tens.',
      requiresApproval: true,
      minAgeYears: 6,
      maxAgeYears: 9,
      participantKinds: ['child'],
    });
    expect(errors('eligibility', { text: 'x', minAge: '12', maxAge: '6' })).toHaveProperty(
      'maxAge',
    );
  });

  it('SPK-PAY-003: cancellation terms carry exactly one share, or none when finance decides', () => {
    expect(content('cancellation', { text: 'T', percent: '87.5' })).toEqual({
      text: 'T',
      refundBasisPoints: 8750,
    });
    expect(content('cancellation', { text: 'T', returns: 'credit', percent: '100' })).toEqual({
      text: 'T',
      creditBasisPoints: 10_000,
    });
    expect(content('cancellation', { text: 'T', returns: 'review', percent: '50' })).toEqual({
      text: 'T',
    });
    expect(errors('cancellation', { text: 'T', percent: '120' })).toHaveProperty('percent');
    expect(percentToBasisPoints('0')).toBe(0);
    expect(percentToBasisPoints('8.379')).toBeNull();
  });

  it('SPK-REG-011: a waiver states every value; an empty period never lapses', () => {
    expect(content('waiver', { text: 'W' })).toEqual({
      text: 'W',
      renewal: { reacceptOnNewVersion: true, renewEveryMonths: 12 },
      enforcement: 'warn',
      overrideRoles: ['general_manager'],
    });
    expect(content('waiver', { text: 'W', renewMonths: '' })['renewal']).toEqual({
      reacceptOnNewVersion: true,
      renewEveryMonths: null,
    });
    expect(errors('waiver', { renewMonths: '0' })).toEqual({
      text: expect.any(String),
      renewMonths: expect.any(String),
    });
  });

  it('a tax or fee is a rate or an amount with its currency, never both', () => {
    const tax = { code: 'sales-tax', label: 'Sales tax' };
    expect(content('tax_fee', { ...tax, chargeValue: '8.38' })).toEqual({
      ...tax,
      kind: 'tax',
      rounding: 'half_up',
      rateBasisPoints: 838,
    });
    expect(
      content('tax_fee', { ...tax, chargeBasis: 'amount', chargeValue: '2.5', currency: 'usd' }),
    ).toEqual({ ...tax, kind: 'tax', rounding: 'half_up', amountMinor: 250, currency: 'USD' });
  });

  it('a new version starts from the values of the version it follows', () => {
    for (const [kind, value] of [
      ['eligibility', { text: 'a', requiresApproval: true, minAgeYears: 6 }],
      ['cancellation', { text: 'a', creditBasisPoints: 5000 }],
      ['cancellation', { text: 'a' }],
      [
        'waiver',
        {
          text: 'a',
          renewal: { reacceptOnNewVersion: false, renewEveryMonths: null },
          enforcement: 'block',
          overrideRoles: [],
        },
      ],
      ['refund', { text: 'a', compensation: 'manual' }],
      ['form', { text: 'a' }],
      ['installment', { enabled: true, installments: 3 }],
    ] as [PolicyKind, Record<string, unknown>][]) {
      const back = contentOf(kind, draftOf(version(kind, value)));
      expect(back).toEqual({ ok: true, title: 'A policy', content: value });
    }
  });

  it('a new policy never becomes a new version of another one', () => {
    expect(keyFromTitle('Adult league: Waiver (2027)')).toBe('adult-league-waiver-2027');
    expect(keyFromTitle('¡Política!')).toBe('politica');
    expect(keyFromTitle('***')).toBe('policy');
    const taken = new Set(['a-policy', 'a-policy-2']);
    expect(newPolicyKey('eligibility', draft({}), taken)).toBe('a-policy-3');
    // The money rule finance reads has one lasting name; another draft is its next version.
    expect(newPolicyKey('refund', draft({}), new Set(['finance']))).toBe('finance');
  });

  it('says in words what a version does, and who approves its kind', () => {
    expect(summaryOf(version('cancellation', { refundBasisPoints: 5000 }))).toEqual([
      '50% of the price is refunded.',
    ]);
    expect(summaryOf(version('eligibility', { minAgeYears: 6, maxAgeYears: 9 }))[0]).toBe(
      'Ages 6 to 9.',
    );
    expect(approvalActionOf('waiver')).toBe('catalog.approve_participation_policy');
    expect(approvalActionOf('cancellation')).toBe('catalog.approve_financial_policy');
  });
});
