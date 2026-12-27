import type { Schema } from '@sportspark/api-client';
import { describe, expect, it } from 'vitest';
import { exceptionCategoryLabel } from '../../../ui/codes';
import { staffScreenFor } from '../exception-actions';

const ID = '01890a5d-ac96-774b-bcce-b302099a8057';
const ENTRY = '01890a5d-ac96-774b-bcce-b302099a8058';

const action = (href: string): Schema<'NextAction'> => ({
  action: 'x.y',
  verb: 'view',
  label: 'Open',
  method: 'GET',
  href,
});

describe('SPK-UX-006: a task on Today opens the staff screen that does the work', () => {
  it.each([
    // SPK-RESULT-005: a dispute is decided on its game's disputes, a replay starts at the game.
    [`/v1/fixtures/${ID}/disputes`, `/leagues/fixtures/${ID}/disputes`],
    [`/v1/fixtures/${ID}`, `/leagues/fixtures/${ID}`],
    // SPK-ENTRY-007: a child still here is released; SPK-DISC-001: the family of a hurt child is
    // phoned; SPK-IAM-005: a dispute is decided on its review.
    ['/v1/releases', '/arrival/release'],
    [`/v1/injury-notices/${ID}`, `/arrival/injuries?injury=${ID}`],
    [`/v1/access-reviews/${ID}`, `/people/access-reviews/${ID}`],
    // SPK-COMMS-004: whom a notice cannot reach is listed on the notice.
    [`/v1/notifications/${ID}/not-seen`, `/communications/notifications/${ID}`],
    // §4.14: a request to delete or copy data has its own page.
    [`/v1/privacy-requests/${ID}`, `/people/privacy-requests/${ID}`],
    // SPK-IAM-005: what a parent asked staff to look at is decided on its review.
    [`/v1/access-reviews/${ID}`, `/people/access-reviews/${ID}`],
    // SPK-SCHED-009: the events a closure displaced; SPK-PAY-004: the fee of a team that left.
    [`/v1/closures/${ID}`, `/schedule/closures/${ID}`],
    [`/v1/obligations/${ID}`, `/finance/obligations/${ID}`],
    // SPK-COMP-004, SPK-SCHED-009: the games of a team that left are decided from its list.
    [
      `/v1/seasons/${ID}/fixtures?teamEntryId=${ENTRY}`,
      `/leagues/seasons/${ID}/fixtures?team=${ENTRY}`,
    ],
    // SPK-FIX-002: a season's games without a date.
    [
      `/v1/seasons/${ID}/fixtures?needsDate=true`,
      `/leagues/seasons/${ID}/fixtures?show=needs-date`,
    ],
    // SPK-COMP-004: a team that applied is decided among the season's applications.
    [`/v1/team-entries?seasonId=${ID}&status=applied`, `/teams/seasons/${ID}/entries?show=applied`],
    [`/v1/team-entries/${ID}`, `/teams/entries/${ID}/roster`],
  ])('%s opens %s', (href, screen) => {
    expect(staffScreenFor(action(href))).toBe(screen);
  });

  it('names what no staff screen serves as text', () => {
    expect(staffScreenFor(action(`/v1/fixtures/${ID}/something-else`))).toBeNull();
  });

  it('SPK-UX-006: the tasks about a child read as work, not as codes', () => {
    expect(exceptionCategoryLabel('entry.child_still_on_site')).toBe('Child still here');
    expect(exceptionCategoryLabel('competition.incident_family_contact')).toBe(
      'Injury: phone the family',
    );
    expect(exceptionCategoryLabel('identity.access_review_opened')).toBe(
      'Access dispute to decide',
    );
  });

  it('SPK-RESULT-005: the dispute and replay tasks read as work, not as codes', () => {
    expect(exceptionCategoryLabel('competition.dispute_open')).toBe('Dispute to decide');
    expect(exceptionCategoryLabel('competition.replay_to_schedule')).toBe('Replay to add');
    expect(exceptionCategoryLabel('competition.team_application_waiting')).toBe(
      'Team application to decide',
    );
    expect(exceptionCategoryLabel('competition.withdrawn_team_games')).toBe(
      'Games of a team that left',
    );
  });

  it('SPK-SUPPORT-002: a customer request opens its case and reads as work', () => {
    expect(staffScreenFor(action(`/v1/cases/${ID}`))).toBe(`/support/cases/${ID}`);
    expect(exceptionCategoryLabel('support.customer_request_waiting')).toBe(
      'Customer waiting for an answer',
    );
  });

  it('§4.14: the privacy tasks read as work, not as codes', () => {
    expect(exceptionCategoryLabel('identity.privacy_request')).toBe('Privacy request to answer');
    expect(exceptionCategoryLabel('identity.privacy_erasure_due')).toBe('Deletion to carry out');
  });
});
