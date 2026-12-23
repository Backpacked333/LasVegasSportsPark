import type { RuleSetContent } from '@sportspark/contracts';

/**
 * SPK-RESULT-002: the score a forfeit is recorded and counted with. The rule set decides it
 * (`forfeit.scoreFor` for the side that showed up, `forfeit.scoreAgainst` for the side that
 * forfeited), so the published score, the standings and a suggested forfeit always name the same
 * winner.
 */
export function forfeitScore(
  forfeit: Pick<RuleSetContent['forfeit'], 'scoreFor' | 'scoreAgainst'>,
  homeForfeits: boolean,
): { homeScore: number; awayScore: number } {
  return homeForfeits
    ? { homeScore: forfeit.scoreAgainst, awayScore: forfeit.scoreFor }
    : { homeScore: forfeit.scoreFor, awayScore: forfeit.scoreAgainst };
}
