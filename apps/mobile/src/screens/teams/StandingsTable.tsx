/**
 * The standings table and how ties are broken; shared by a team’s standings and a pool’s.
 */
import { StyleSheet, useWindowDimensions, View } from 'react-native';
import { Section } from '../../ui/Section';
import { Text } from '../../ui/Text';
import { ListRow } from '../../ui/ListRow';
import { fonts, makeStyles, spacing, tabular, type, useTheme } from '../../ui/theme';
import type { Schema } from '@sportspark/api-client';
import { ordinal, plural } from '../../features/teams/format';

/** The published component is nullable (reported); a null answer reads as "no official results". */
type Standings = NonNullable<Schema<'Standings'>>;

type StandingsRow = Schema<'StandingsRow'>;

type Tiebreak = Schema<'TiebreakExplanation'>;

type Step = Tiebreak['steps'][number];

export const TIEBREAKER_LABELS: Record<Step['tiebreaker'], string> = {
  points: 'Points',
  head_to_head: 'Head-to-head',
  goal_difference: 'Goal difference',
  goals_for: 'Goals scored',
  goals_against: 'Goals conceded',
  wins: 'Wins',
  fair_play: 'Fair play',
  draw_of_lots: 'Drawing of lots',
  play_off: 'Play-off',
  exhausted: 'No further tiebreaker in the rule set',
};

const OUTCOME_WORDS: Record<Step['outcome'], string> = {
  resolved: 'separated the teams',
  partially_resolved: 'separated some of the teams',
  not_separating: 'did not separate the teams',
  unresolved: 'left the tie unresolved',
};

export function standingsRowLabel(row: StandingsRow, ours: boolean): string {
  return `${ordinal(row.position)}: ${row.teamName}${ours ? ' (your team)' : ''}, ${plural(row.points, 'point')}, played ${row.played}, won ${row.won}, drawn ${row.drawn}, lost ${row.lost}, goals ${row.goalsFor} for and ${row.goalsAgainst} against, difference ${row.goalDifference}`;
}

/** Above this text scale the table's fixed columns no longer fit: rows are stacked instead. */
export const LARGE_TEXT_SCALE = 1.3;

/** The table of a division or a pool (SPK-RESULT-003): the rows as the API ordered them. */
export function StandingsTable({
  standings,
  entryId,
}: {
  standings: Pick<Standings, 'rows'>;
  entryId: string;
}) {
  const styles = useStyles();
  const { colors } = useTheme();
  const { fontScale } = useWindowDimensions();
  if (fontScale > LARGE_TEXT_SCALE) {
    // SPK-UX-009 large text: one readable row per team instead of clipped numeric cells.
    return (
      <View accessibilityRole="list" testID="standings-stacked">
        {standings.rows.map((row) => {
          const ours = row.teamEntryId === entryId;
          return (
            <ListRow
              key={row.teamEntryId}
              title={standingsRowLabel(row, ours)}
              accent={ours ? colors.primary : undefined}
              testID={`standings-row-${row.teamEntryId}`}
            />
          );
        })}
      </View>
    );
  }
  return (
    <View style={styles.table}>
      <View
        style={styles.tableRow}
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
      >
        <Text style={[styles.cellPos, styles.head]}>#</Text>
        <Text style={[styles.cellTeam, styles.head]}>Team</Text>
        {['P', 'W', 'D', 'L', 'GD', 'Pts'].map((h) => (
          <Text key={h} style={[styles.cell, styles.head]}>
            {h}
          </Text>
        ))}
      </View>
      {standings.rows.map((row) => {
        const ours = row.teamEntryId === entryId;
        return (
          <View
            key={row.teamEntryId}
            style={[styles.tableRow, ours && styles.ours]}
            accessible
            accessibilityLabel={standingsRowLabel(row, ours)}
            testID={`standings-row-${row.teamEntryId}`}
          >
            <Text style={[styles.cellPos, ours && styles.oursText]}>{row.position}</Text>
            <Text style={[styles.cellTeam, ours && styles.oursText]}>
              {ours ? `${row.teamName} (your team)` : row.teamName}
            </Text>
            {[row.played, row.won, row.drawn, row.lost, row.goalDifference, row.points].map(
              (v, i) => (
                <Text key={i} style={[styles.cell, ours && styles.oursText]}>
                  {String(v)}
                </Text>
              ),
            )}
          </View>
        );
      })}
    </View>
  );
}

export function TiebreakList({
  explanations,
  names,
}: {
  explanations: Tiebreak[];
  names: Map<string, string>;
}) {
  const styles = useStyles();
  if (explanations.length === 0) return null;
  const name = (id: string) => names.get(id) ?? 'Team';
  return (
    <Section title="How ties were decided" testID="tiebreaks">
      {explanations.map((tie, index) => (
        <View key={index} style={styles.tie}>
          <Text variant="body">{`Tied on ${plural(tie.points, 'point')}: ${tie.teamEntryIds.map(name).join(' and ')}`}</Text>
          {tie.steps.map((step, i) => (
            <View
              key={i}
              accessible
              accessibilityLabel={`${TIEBREAKER_LABELS[step.tiebreaker]} ${OUTCOME_WORDS[step.outcome]}. ${step.explanation}`}
              style={styles.step}
            >
              <Text style={styles.stepTitle}>
                {`${i + 1}. ${TIEBREAKER_LABELS[step.tiebreaker]} ${OUTCOME_WORDS[step.outcome]}`}
              </Text>
              <Text style={styles.body}>{step.explanation}</Text>
              {step.values.length > 0 ? (
                <Text style={styles.caption}>
                  {step.values.map((v) => `${name(v.teamEntryId)} ${v.value}`).join(', ')}
                </Text>
              ) : null}
            </View>
          ))}
          {!tie.resolved ? (
            <Text variant="body">Still tied after every tiebreaker in the rule set.</Text>
          ) : null}
        </View>
      ))}
    </Section>
  );
}

const useStyles = makeStyles(({ colors }) => ({
  table: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border },
  tableRow: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 44,
    paddingVertical: spacing.xs,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
    gap: spacing.xs,
  },
  // The own row: a tonal fill and an accent bar, with its words in the tonal text colour.
  ours: {
    backgroundColor: colors.tonal,
    borderLeftWidth: 4,
    borderLeftColor: colors.primary,
    paddingLeft: spacing.xs,
  },
  oursText: { ...fonts.bold, color: colors.onTonal },
  head: { ...fonts.bold, color: colors.textMuted },
  cellPos: { ...tabular(type.body), minWidth: 28, flexShrink: 0, color: colors.text },
  cellTeam: { ...type.body, flex: 1, color: colors.text },
  cell: {
    ...tabular(type.body),
    minWidth: 34,
    flexShrink: 0,
    textAlign: 'right',
    color: colors.text,
  },
  tie: { gap: spacing.xs, paddingVertical: spacing.xs },
  step: { gap: 2, paddingLeft: spacing.sm },
  stepTitle: { ...type.body, ...fonts.semibold, color: colors.text },
  body: { ...type.body, color: colors.text },
  caption: { ...type.caption, color: colors.textMuted },
}));
