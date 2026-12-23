import { Inject, Injectable } from '@nestjs/common';
import {
  errors,
  type AssignmentKind,
  type AssignmentTargetType,
  type AssignmentWarning,
  type Principal,
  type SafeguardingCheck,
  type SafeguardingCheckQuery,
} from '@sportspark/contracts';
import type { Db } from '@sportspark/db';
import { AuthorizationService, DATABASE, type Trx } from '../../../kernel';
import { WorkforceActions } from '../workforce.actions';
import {
  DEFAULT_SAFEGUARDING,
  type SafeguardingPolicy,
  WORKFORCE_POLICY,
  type WorkforcePolicy,
} from '../workforce.policy';
import { iso, organizationOf } from '../workforce.shared';
import { QualificationsService } from './qualifications.service';
import { TargetResolver } from './target-resolver';

/** An activity of an offering, as an assignment row or a resolved target names it. */
export interface SafeguardedActivity {
  kind: AssignmentKind;
  targetType: AssignmentTargetType;
  offeringId: string | null;
  schedulingEventId: string | null;
}

const WORDS: Record<'missing' | 'unverified' | 'expired', { code: string; message: string }> = {
  missing: {
    code: 'safeguarding_missing',
    message: 'No background check is on file for this person.',
  },
  unverified: {
    code: 'safeguarding_unverified',
    message: "This person's background check has not been verified yet.",
  },
  expired: {
    code: 'safeguarding_expired',
    message: "This person's background check is not valid on the day of the session.",
  },
};

/**
 * SPK-STAFF-001, SPK-YOUTH-002: whether the coach of a children's session has a verified background
 * check that is valid on the day. It covers coaches of an offering's sessions (named directly, or
 * by the scheduling event that holds their space) unless the program admits adults only; officials
 * and team games are not asked about. The qualification kind and whether a missing check only
 * warns (the default) or refuses the assignment are settings (`workforce.settings.ts`).
 */
@Injectable()
export class SafeguardingService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(WORKFORCE_POLICY) private readonly policy: WorkforcePolicy,
    private readonly authorization: AuthorizationService,
    private readonly qualifications: QualificationsService,
    private readonly targets: TargetResolver,
  ) {}

  private get settings(): SafeguardingPolicy {
    return this.policy.safeguarding ?? DEFAULT_SAFEGUARDING;
  }

  /** Whether the work puts the person in charge of children. */
  private async applies(
    db: Db | Trx,
    organizationId: string,
    activity: SafeguardedActivity,
  ): Promise<boolean> {
    if (activity.kind !== 'coach' || activity.targetType === 'fixture') return false;
    return this.targets.admitsChildren(db, organizationId, activity);
  }

  /** The setting that applies to the work, or null when it is not work with children. */
  async askedOf(
    db: Db | Trx,
    organizationId: string,
    activity: SafeguardedActivity,
  ): Promise<SafeguardingPolicy | null> {
    return (await this.applies(db, organizationId, activity)) ? this.settings : null;
  }

  /** The person's background check at the instant, or null when the work does not need one. */
  async statusOf(
    db: Db | Trx,
    organizationId: string,
    personId: string,
    activity: SafeguardedActivity,
    at: Date,
  ): Promise<{
    kind: string;
    status: 'held' | 'missing' | 'unverified' | 'expired';
    validTo: string | null;
    qualificationIds: string[];
  } | null> {
    if (!(await this.applies(db, organizationId, activity))) return null;
    const { kind } = this.settings;
    const held = await this.qualifications.describe(db, organizationId, personId, kind, at);
    return {
      kind,
      status: held.status,
      validTo: held.validTo ? iso(held.validTo) : null,
      qualificationIds: held.qualificationIds,
    };
  }

  /**
   * Called by every assignment command after the person's party lock (AssignmentsService
   * .assertAssignable): the warnings to return and record, or ELIGIBILITY_FAILED when the
   * organization chose to refuse unchecked coaches.
   */
  async warningsFor(
    trx: Trx,
    organizationId: string,
    personId: string,
    activity: SafeguardedActivity,
    at: Date,
  ): Promise<AssignmentWarning[]> {
    const held = await this.statusOf(trx, organizationId, personId, activity, at);
    if (!held || held.status === 'held') return [];
    const { code, message } = WORDS[held.status];
    if (this.settings.enforcement === 'block') {
      throw errors.eligibility(message, {
        reasons: [
          {
            code,
            kind: held.kind,
            message,
            severity: 'block',
            qualificationIds: held.qualificationIds,
          },
        ],
      });
    }
    return [{ code, message, qualificationKind: held.kind }];
  }

  /** `GET /assignment-safeguarding`: what an assignment would warn of, before it is sent. */
  async check(principal: Principal, query: SafeguardingCheckQuery): Promise<SafeguardingCheck> {
    const organizationId = organizationOf(principal);
    const target = await this.targets.resolve(organizationId, query);
    await this.authorization.require(principal, WorkforceActions.proposeAssignment, {
      type: 'assignment',
      organizationId,
      facilityId: target.facilityId,
    });
    const held = await this.statusOf(
      this.db,
      organizationId,
      query.personId,
      { ...target, kind: query.kind },
      target.scheduledStart,
    );
    return {
      required: held !== null,
      enforcement: this.settings.enforcement,
      status: held?.status ?? null,
      validTo: held?.validTo ?? null,
      message: held && held.status !== 'held' ? WORDS[held.status].message : null,
    };
  }
}
