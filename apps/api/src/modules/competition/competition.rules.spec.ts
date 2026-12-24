import {
  CreateRuleSetBody,
  RuleSetContentSchema,
  ruleSetFormatIssues,
  type SportFormat,
} from '@sportspark/contracts';
import { describe, expect, it } from 'vitest';
import { proposedRuleSetContent } from './competition.policy';
import {
  ageOn,
  isEffectiveAt,
  referenceDateFor,
  referenceDateZoneNote,
  summarizeAnswers,
} from './competition.shared';

const FORMATS: SportFormat[] = ['outdoor', 'indoor_boarded', 'futsal', 'small_sided_other'];

describe('rule sets per format (SPK-COMP-002)', () => {
  it('the proposed defaults for every format are complete and valid for that format', () => {
    for (const format of FORMATS) {
      const content = proposedRuleSetContent(format);
      expect(RuleSetContentSchema.safeParse(content).success).toBe(true);
      expect(ruleSetFormatIssues(format, content)).toEqual([]);
      const body = CreateRuleSetBody.safeParse({ name: `Default ${format}`, format, content });
      expect(body.success).toBe(true);
      // every field of the requirement is present
      for (const field of [
        'playersOnField',
        'rosterMin',
        'rosterMax',
        'matchLengthMinutes',
        'periods',
        'minimumPlayers',
        'substitutions',
        'eligibilityReferenceDate',
        'multiTeamRestrictions',
        'scoring',
        'drawsAllowed',
        'overtime',
        'shootout',
        'cards',
        'forfeit',
        'abandonment',
        'tiebreakers',
        'protestDeadlineHours',
        'resultApproval',
      ]) {
        expect(content).toHaveProperty(field);
      }
    }
  });

  it('irrelevant format sections must be null: outdoor rules are rejected under futsal and vice versa', () => {
    const futsal = proposedRuleSetContent('futsal');
    const wrongSection = { ...futsal, outdoor: { offside: true, throwIns: true } };
    const issues = ruleSetFormatIssues('futsal', wrongSection);
    expect(issues.map((i) => i.path.join('.'))).toContain('outdoor');
    const body = CreateRuleSetBody.safeParse({
      name: 'Bad futsal',
      format: 'futsal',
      content: wrongSection,
    });
    expect(body.success).toBe(false);
    if (!body.success) {
      expect(body.error.issues.map((i) => i.path.join('.'))).toContain('content.outdoor');
    }
    // the format's own section is required
    const missing = { ...futsal, futsal: null };
    expect(ruleSetFormatIssues('futsal', missing).map((i) => i.path.join('.'))).toContain('futsal');
    // sin bins are an indoor/small-sided device, never outdoor
    const outdoor = proposedRuleSetContent('outdoor');
    expect(
      ruleSetFormatIssues('outdoor', {
        ...outdoor,
        cards: { ...outdoor.cards, sinBinMinutes: 2 },
      }).map((i) => i.path.join('.')),
    ).toContain('cards.sinBinMinutes');
  });

  it('internal consistency: roster limits, minimum players and decided matches', () => {
    const base = proposedRuleSetContent('small_sided_other');
    expect(RuleSetContentSchema.safeParse({ ...base, rosterMin: 20, rosterMax: 16 }).success).toBe(
      false,
    );
    expect(
      RuleSetContentSchema.safeParse({ ...base, minimumPlayers: base.playersOnField + 1 }).success,
    ).toBe(false);
    expect(RuleSetContentSchema.safeParse({ ...base, drawsAllowed: false }).success).toBe(false);
    expect(
      RuleSetContentSchema.safeParse({
        ...base,
        drawsAllowed: false,
        shootout: { enabled: true, kicks: 5 },
      }).success,
    ).toBe(true);
    expect(
      RuleSetContentSchema.safeParse({ ...base, tiebreakers: ['points', 'points'] }).success,
    ).toBe(false);
    expect(
      RuleSetContentSchema.safeParse({
        ...base,
        substitutions: { unlimited: true, maxPerMatch: 5, rolling: true, reEntryAllowed: true },
      }).success,
    ).toBe(false);
  });
});

describe('eligibility reference dates and ages (§4.5: never a stored age)', () => {
  const season = { starts_on: '2027-01-10' };
  const at = new Date('2027-03-15T20:00:00Z');

  it('resolves the reference date from the rule', () => {
    for (const zone of [null, 'America/Los_Angeles']) {
      expect(referenceDateFor({ rule: 'season_start' }, season, at, zone)).toBe('2027-01-10');
      expect(referenceDateFor({ rule: 'calendar_year_start' }, season, at, zone)).toBe(
        '2027-01-01',
      );
      expect(referenceDateFor({ rule: 'match_date' }, season, at, zone)).toBe('2027-03-15');
      expect(referenceDateFor({ rule: 'fixed_date', date: '2026-08-01' }, season, at, zone)).toBe(
        '2026-08-01',
      );
    }
  });

  it('R3-TIME-MONEY-03 / SPK-SCHED-008: instant-based reference dates are the facility-local date, never the next UTC day', () => {
    const zone = 'America/Los_Angeles';
    // 17:30 PST on 4 November is 01:30 UTC on 5 November
    const eveningKickoff = new Date('2026-11-05T01:30:00Z');
    expect(referenceDateFor({ rule: 'match_date' }, season, eveningKickoff, zone)).toBe(
      '2026-11-04',
    );
    // a player born on 5 November 2014 is still 11 at that kickoff (U11 maximum 11)
    expect(
      ageOn('2014-11-05', referenceDateFor({ rule: 'match_date' }, season, eveningKickoff, zone)),
    ).toBe(11);
    // 18:00 PST on 31 December is 02:00 UTC on 1 January: the local year has not turned
    const newYearsEve = new Date('2027-01-01T02:00:00Z');
    expect(referenceDateFor({ rule: 'calendar_year_start' }, season, newYearsEve, zone)).toBe(
      '2026-01-01',
    );
    // without a known facility the UTC date is used, and the reason says so
    expect(referenceDateFor({ rule: 'match_date' }, season, eveningKickoff, null)).toBe(
      '2026-11-05',
    );
    expect(referenceDateZoneNote({ rule: 'match_date' }, null)).toContain('UTC');
    expect(referenceDateZoneNote({ rule: 'match_date' }, zone)).toBe('');
    expect(referenceDateZoneNote({ rule: 'season_start' }, null)).toBe('');
  });

  it('computes whole years at the reference date, birthday inclusive', () => {
    expect(ageOn('2014-01-10', '2027-01-10')).toBe(13);
    expect(ageOn('2014-01-11', '2027-01-10')).toBe(12);
    expect(ageOn('2015-06-01', '2027-01-10')).toBe(11);
    expect(ageOn('1985-04-12', '2027-01-10')).toBe(41);
  });

  it('effectivity is half-open [from, to)', () => {
    const row = { effective_from: '2026-10-01T00:00:00Z', effective_to: '2026-10-08T00:00:00Z' };
    expect(isEffectiveAt(row, new Date('2026-10-01T00:00:00Z'))).toBe(true);
    expect(isEffectiveAt(row, new Date('2026-10-07T23:59:59Z'))).toBe(true);
    expect(isEffectiveAt(row, new Date('2026-10-08T00:00:00Z'))).toBe(false);
    expect(isEffectiveAt({ ...row, effective_to: null }, new Date('2030-01-01T00:00:00Z'))).toBe(
      true,
    );
  });
});

describe('answers of one side (SPK-CAP-003, SPK-AT-013)', () => {
  const kickoff = '2026-11-14T18:00:00.000Z';
  const answer = (person_id: string, answeredFor: string) => ({
    person_id,
    state: 'available' as const,
    answered_for_start: new Date(answeredFor),
    answered_without_date: false,
  });

  it('a suspended player who answered counts as not available, one asked again as not answered', () => {
    const answers = [
      answer('plays', kickoff),
      answer('suspended', kickoff),
      answer('moved', '2026-11-07T18:00:00.000Z'),
      answer('suspended-and-moved', '2026-11-07T18:00:00.000Z'),
    ];
    const suspended = new Set(['suspended', 'suspended-and-moved']);
    const { summary, mine } = summarizeAnswers(answers, kickoff, 5, 'suspended', suspended);
    expect(summary).toEqual({
      available: 1,
      unavailable: 1,
      tentative: 0,
      noResponse: 3,
      outdated: 2,
    });
    // The player keeps their own answer; only the count leaves it out.
    expect(mine).toBe('available');
  });
});
