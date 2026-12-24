import { z } from '@sportspark/contracts';
import {
  defineModuleSettings,
  policySetting,
  technicalSetting,
  type ModuleSettingsOf,
} from '../../kernel';

/**
 * Enrollment's settings section (K-15, IF-43): environment variables `ENROLLMENT_<KEY>`, validated
 * at boot. A policy setting has no default here: absent, the value of
 * `DEFAULT_ENROLLMENT_POLICY` applies (enrollment.policy.ts, `enrollmentPolicyWith`), so an owner
 * changes how long an unpaid place is kept without a release (SPK-REG-006).
 */
export const EnrollmentSettings = defineModuleSettings('enrollment', {
  /**
   * ENR-08 (§4.12, SPK-AT-023): how long a placement assignment's operation may stay `running`
   * before the reconciler resumes it (an assignment commits in one transaction within seconds).
   */
  PLACEMENT_RECONCILE_AFTER_SECONDS: technicalSetting(
    z.coerce.number().int().min(30).max(86_400),
    300,
  ),
  /** `off` stops families reserving a place without paying; existing reservations run out. */
  DESK_RESERVATIONS: policySetting(z.enum(['on', 'off'])),
  /** Facility-local closing time (HH:MM) of a facility with no opening hours recorded. */
  DESK_CLOSING_TIME: policySetting(z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/)),
  /** A place is released at the latest this many hours before its first session. */
  DESK_RELEASE_HOURS_BEFORE_SESSION: policySetting(z.coerce.number().int().min(0).max(720)),
  /** The shortest time an unpaid place is kept when the first session is sooner than that. */
  DESK_MINIMUM_MINUTES: policySetting(z.coerce.number().int().min(10).max(1_440)),
  /** The most places one account has reserved and not paid at once. */
  DESK_MAX_PLACES: policySetting(z.coerce.number().int().min(1).max(100)),
  /** Hours before the deadline at which the family is reminded once; 0 sends no reminder. */
  DESK_REMINDER_HOURS_BEFORE: policySetting(z.coerce.number().int().min(0).max(168)),
  /** The same for a reservation whose whole time is shorter than that. */
  DESK_SHORT_REMINDER_HOURS_BEFORE: policySetting(z.coerce.number().int().min(0).max(24)),
  /** The most places one account holds without having paid, over all its baskets. */
  MAX_UNPAID_PLACES: policySetting(z.coerce.number().int().min(1).max(200)),
});
export type EnrollmentSettingsValue = ModuleSettingsOf<typeof EnrollmentSettings>;
