import type { Schema } from '@sportspark/api-client';

/** The rule set's score of a forfeit, winner first; undefined until the game is read. */
export type ForfeitScore = Schema<'FixtureDetail'>['forfeitScore'];

/**
 * SPK-RESULT-002: a forfeit asks for no score. The league's rules decide it, against the team that
 * forfeited, so the form says what will be recorded instead of asking for something it may refuse.
 */
export function ForfeitScoreNote({
  score,
  winner,
}: {
  score: ForfeitScore;
  /** The team that did not forfeit; null until the forfeiting team is chosen. */
  winner: string | null;
}) {
  if (!winner) {
    return (
      <p className="caption" data-testid="forfeit-score">
        The league&apos;s rules decide the score. Choose the team that forfeited.
      </p>
    );
  }
  return (
    <p data-testid="forfeit-score">
      {score
        ? `Recorded as ${score.scoreFor}–${score.scoreAgainst} to ${winner}.`
        : `Recorded as a win for ${winner}, with the score the league's rules set.`}
    </p>
  );
}
