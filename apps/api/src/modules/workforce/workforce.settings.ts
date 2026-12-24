import { z } from '@sportspark/contracts';
import { defineModuleSettings, policySetting, type ModuleSettingsOf } from '../../kernel';

/**
 * Workforce policy settings (WRK-06; K-15, IF-43; rule K-00 (i)). Each is read from
 * `WORKFORCE_<KEY>` and validated at boot (a malformed value refuses boot). None has a default:
 * the values are pending operator decision DEC-011 / POL-033 ("official qualifications and fees:
 * required qualification evidence, permitted assignments, turnaround, rate basis, approver and
 * export"), and an absent value means the conservative behaviour named on each key.
 */
export const WorkforceSettings = defineModuleSettings('workforce', {
  /**
   * Minutes an official is still held after an assignment ends before the next may start
   * (SPK-STAFF-003). Absent: no turnaround is required; only overlapping assignments are refused
   * (by the `assignments_no_overlap` exclusion constraint).
   */
  OFFICIAL_TURNAROUND_MINUTES: policySetting(
    z.coerce.number().int().min(0).max(720),
    'A referee can be given games back to back, with no break between them.',
  ),
  /** The same for coaches. Absent: no turnaround; only overlaps are refused. */
  COACH_TURNAROUND_MINUTES: policySetting(
    z.coerce.number().int().min(0).max(720),
    'A coach can be given sessions back to back, with no break between them.',
  ),
  /**
   * A required slot left uncovered by a decline or withdrawal raises
   * `workforce.uncovered_assignment` only when the activity starts within this many hours
   * (SPK-STAFF-003, SPK-AT-012). Absent: an uncovered required slot raises its exception at once.
   */
  UNCOVERED_ESCALATION_HOURS: policySetting(
    z.coerce.number().min(0).max(8760),
    'Staff are alerted to every declined assignment at once, however far away it is.',
  ),
  /**
   * Hours time-bounded access (temporary or substitute work, SPK-STAFF-004) lasts after the
   * activity ends (match report, attendance corrections). Absent: access ends with the activity.
   */
  ACCESS_TRAILING_HOURS: policySetting(
    z.coerce.number().min(0).max(720),
    'Temporary access ends when the activity ends.',
  ),
  /**
   * Accepted (or completed) official assignments one person may hold per facility-local day.
   * Absent: unchecked. Set: a further acceptance that day answers VALIDATION_FAILED with
   * `OFFICIAL_DAILY_LIMIT`.
   */
  OFFICIAL_MAX_ASSIGNMENTS_PER_DAY: policySetting(
    z.coerce.number().int().min(1).max(50),
    'There is no limit on the games a referee takes in one day.',
  ),
  /**
   * The qualification kind whose `level` is an official's grade (SPK-STAFF-001 qualification
   * evidence), shown in replacement candidate reasons. Absent: candidates name no grade.
   */
  OFFICIAL_GRADE_QUALIFICATION_KIND: policySetting(
    z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
    'Suggested replacements do not show a referee grade.',
  ),
  /**
   * The qualification kind that records a safeguarding certification with its expiry
   * (SPK-STAFF-001), shown in replacement candidate reasons: current is a positive reason,
   * missing, unverified or expired a warning (a requirement that names the kind still blocks).
   * Absent: candidates for games name no safeguarding status; whoever works at a children's
   * session is asked for a `background_check` (`DEFAULT_SAFEGUARDING`).
   */
  SAFEGUARDING_QUALIFICATION_KIND: policySetting(
    z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
    'Suggested replacements do not show whether a safeguarding certificate is current.',
  ),
  /**
   * What work with children without a verified, current safeguarding qualification means
   * (SPK-STAFF-001, SPK-YOUTH-002). `warn`: the assignment is made and says so to staff. `block`:
   * proposing, offering, replacing and accepting answer ELIGIBILITY_FAILED. Absent: `warn`.
   */
  SAFEGUARDING_ENFORCEMENT: policySetting(
    z.enum(['warn', 'block']),
    'A person without a current safeguarding qualification is assigned to a children’s session with a warning, never refused.',
  ),
});
export type WorkforceSettingsValue = ModuleSettingsOf<typeof WorkforceSettings>;
