import type { StaffRole } from '@sportspark/contracts';

/**
 * What a token must carry to prove the second step of sign-in (§4.14 multifactor authentication for
 * privileged staff, DEC-091), whichever provider issued it: any one of the pairs in
 * `AUTH_SECOND_STEP_CLAIMS`, `aal=aal2` or `amr=mfa` for example. Only top-level claims count: what
 * a provider lets people write about themselves (a metadata object) is never read.
 */
export interface SecondStepClaim {
  name: string;
  value: string;
}

/** The roles of `AUTH_SECOND_STEP_ROLES` unless it says otherwise (**Proposed**, DEC-091). */
export const SECOND_STEP_ROLES_DEFAULT: readonly StaffRole[] = [
  'system_administrator',
  'finance_operator',
  'general_manager',
];

/** Whether a claim says the value: as itself, in a list, or as a list entry's `method`. */
function says(claim: unknown, value: string): boolean {
  if (typeof claim === 'string') return claim === value;
  if (!Array.isArray(claim)) return false;
  return claim.some(
    (entry: unknown) =>
      entry === value ||
      (typeof entry === 'object' &&
        entry !== null &&
        (entry as { method?: unknown }).method === value),
  );
}

export function hasSecondStep(
  claims: Readonly<Record<string, unknown>>,
  proofs: readonly SecondStepClaim[],
): boolean {
  return proofs.some((proof) => says(claims[proof.name], proof.value));
}

/**
 * Splits staff memberships into the ones this sign-in carries and the ones it does not. A
 * membership holding one of `privileged` is carried only with the second step, and then whole: an
 * administrator who is also at the front desk through the same membership gets neither without it.
 */
export function carriedMemberships<M extends { roles: readonly string[] }>(
  memberships: readonly M[],
  secondStep: boolean,
  privileged: readonly StaffRole[],
): { carried: M[]; withheld: M[] } {
  const needsIt = (membership: M) =>
    !secondStep &&
    membership.roles.some((role) => (privileged as readonly string[]).includes(role));
  return {
    carried: memberships.filter((membership) => !needsIt(membership)),
    withheld: memberships.filter(needsIt),
  };
}
