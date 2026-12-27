import type { StaffRole } from '@sportspark/contracts';
import { defineActions } from '../../kernel';

/** Staff who look after a family at the park when somebody is hurt. */
const INJURY_DESK: readonly StaffRole[] = [
  'front_desk',
  'program_manager',
  'league_manager',
  'general_manager',
];

/**
 * Injuries in the limited form the family's helpers need (SPK-DISC-001, SPK-DISC-004, §4.14). The
 * restricted record itself (narrative, evidence, other kinds of incident) stays with
 * `competition.read_discipline`.
 */
export const InjuryActions = defineActions({
  readInjuryNotices: {
    id: 'competition.read_injury_notices',
    description:
      'Read reported injuries of a facility in the limited form: who, when, how serious and who phoned the family (no narrative)',
    staffRoles: INJURY_DESK,
    requirements: ['SPK-DISC-001', 'SPK-DISC-004', '§4.14'],
  },
  recordFamilyContact: {
    id: 'competition.record_injury_family_contact',
    description: "Record a phone call to a hurt person's family",
    staffRoles: INJURY_DESK,
    requirements: ['SPK-DISC-001', 'SPK-COMMS-004', '§4.14'],
  },
  followUpOwnInjury: {
    id: 'competition.follow_up_own_injury_report',
    description:
      'Read the limited form of an injury one reported oneself and record the phone calls made about it',
    staffRoles: ['coach', 'official'],
    requirements: ['SPK-DISC-001', 'SPK-COMMS-004', 'SPK-UX-007', '§4.14'],
  },
});
