import { Inject, Injectable } from '@nestjs/common';
import type { Principal, StaffRole } from '@sportspark/contracts';
import type { Db } from '@sportspark/db';
import {
  APP_CONFIG,
  carriedMemberships,
  CLOCK,
  DATABASE,
  hasSecondStep,
  type AppConfig,
  type Clock,
  type PrincipalResolverPort,
  type VerifiedIdentity,
} from '../../../kernel';

/** Throttle for the `last_login_at` touch so the auth path does not write on every request. */
const LAST_LOGIN_TOUCH_MS = 60 * 60_000;

export interface ResolvedAccount {
  id: string;
  organizationId: string;
  personId: string | null;
}

export interface EffectiveStaffMembership {
  roles: readonly string[];
  facilityIds: readonly string[];
}

/**
 * Pure mapping from account + person + staff memberships in effect to a Principal (unit-tested).
 * The actor label never carries names or other child data (§4.14): it is built from ids only.
 *
 * Each role keeps the facility scope of the memberships that hold it (§2.1 staff assignment
 * scope, §4.3, §4.14 least privilege): a role is organization-wide only when one of its own
 * memberships is unscoped, so front_desk at F1 plus an organization-wide coach membership is
 * still front_desk at F1 only. `facilityIds` stays the union over every role, for display.
 */
export function buildPrincipal(
  account: ResolvedAccount,
  memberships: readonly EffectiveStaffMembership[],
  sessionId: string | null,
): Principal {
  const roles = new Set<StaffRole>();
  let allFacilities = false;
  const facilities = new Set<string>();
  const byRole = new Map<StaffRole, { all: boolean; facilities: Set<string> }>();
  for (const membership of memberships) {
    if (membership.roles.length === 0) continue;
    if (membership.facilityIds.length === 0) allFacilities = true;
    for (const facility of membership.facilityIds) facilities.add(facility);
    for (const name of membership.roles) {
      const role = name as StaffRole;
      roles.add(role);
      const scope = byRole.get(role) ?? { all: false, facilities: new Set<string>() };
      if (membership.facilityIds.length === 0) scope.all = true;
      for (const facility of membership.facilityIds) scope.facilities.add(facility);
      byRole.set(role, scope);
    }
  }
  const staffRoles = [...roles].sort();
  const isStaff = staffRoles.length > 0;
  return {
    kind: isStaff ? 'staff' : 'customer',
    organizationId: account.organizationId,
    accountId: account.id,
    personId: account.personId,
    staffRoles,
    facilityIds: isStaff && !allFacilities ? [...facilities].sort() : [],
    ...(isStaff
      ? {
          staffScopes: staffRoles.map((role) => {
            const scope = byRole.get(role)!;
            return { role, facilityIds: scope.all ? [] : [...scope.facilities].sort() };
          }),
        }
      : {}),
    sessionId,
    actorLabel: isStaff
      ? `staff:${staffRoles.join('+')}:${account.id.slice(0, 8)}`
      : `customer:${account.id.slice(0, 8)}`,
  };
}

/**
 * PRINCIPAL_RESOLVER_IMPL: verified identity (issuer, subject) → active account → active person →
 * staff memberships in effect at the clock → Principal. Anything missing or disabled resolves to
 * null, which the kernel guard reports as unauthenticated. The organization comes from the account
 * row, never from the token or the request (§4.8).
 *
 * §4.14, DEC-091: a membership with a role that needs the second sign-in step counts only when the
 * token proves that step (`AUTH_SECOND_STEP_ROLES`, `AUTH_SECOND_STEP_CLAIMS`). This is the one
 * place every request passes, so a token refreshed, obtained through a redirect or from the mobile
 * app is held to the same rule: the claims decide, never how the token was obtained.
 */
@Injectable()
export class PrincipalResolver implements PrincipalResolverPort {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async resolve(identity: VerifiedIdentity): Promise<Principal | null> {
    const now = this.clock.now();
    const account = await this.db
      .selectFrom('accounts')
      .select(['id', 'organization_id', 'person_id', 'last_login_at'])
      .where('issuer', '=', identity.issuer)
      .where('subject', '=', identity.subject)
      .where('status', '=', 'active')
      .executeTakeFirst();
    if (!account) return null;

    let memberships: EffectiveStaffMembership[] = [];
    if (account.person_id) {
      const person = await this.db
        .selectFrom('persons')
        .select(['status'])
        .where('organization_id', '=', account.organization_id)
        .where('id', '=', account.person_id)
        .executeTakeFirst();
      // An inactive or merged person cannot act; merges re-point accounts, so this only guards drift.
      if (!person || person.status !== 'active') return null;
      memberships = await this.db
        .selectFrom('staff_memberships')
        .select(['roles', 'facility_ids'])
        .where('organization_id', '=', account.organization_id)
        .where('person_id', '=', account.person_id)
        .where('status', '=', 'active')
        .where('effective_from', '<=', now)
        .where((eb) => eb.or([eb('effective_to', 'is', null), eb('effective_to', '>', now)]))
        .execute()
        .then((rows) => rows.map((r) => ({ roles: r.roles, facilityIds: r.facility_ids })));
    }

    const lastLogin = account.last_login_at ? new Date(account.last_login_at).getTime() : null;
    if (lastLogin === null || now.getTime() - lastLogin >= LAST_LOGIN_TOUCH_MS) {
      await this.db
        .updateTable('accounts')
        .set({ last_login_at: now })
        .where('id', '=', account.id)
        .execute();
    }

    const proofs = this.config.AUTH_SECOND_STEP_CLAIMS;
    const { carried, withheld } = carriedMemberships(
      memberships,
      // Without a way to tell, nobody is asked: only a developer's machine runs like that.
      proofs.length === 0 || hasSecondStep(identity.claims, proofs),
      this.config.AUTH_SECOND_STEP_ROLES,
    );
    const principal = buildPrincipal(
      { id: account.id, organizationId: account.organization_id, personId: account.person_id },
      carried,
      identity.sessionId,
    );
    if (withheld.length === 0) return principal;
    return {
      ...principal,
      withheldStaffRoles: [...new Set(withheld.flatMap((m) => m.roles))].sort() as StaffRole[],
    };
  }
}
