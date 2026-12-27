/**
 * SCR-C-28 Standings and results (SPK-RESULT-001, SPK-RESULT-002, SPK-RESULT-003,
 * SPK-RESULT-004, SPK-DISC-004, POL-025, POL-027). Official standings from official results only
 * (`GET /v1/seasons/{id}/standings`), with the versioned rule set they were calculated with and
 * the explanation of every tiebreak; this team's games (`GET /v1/seasons/{id}/fixtures`, each
 * dated in its venue's zone from `GET /v1/fixtures/{id}`, SPK-SCHED-008) open their result
 * revisions (FixtureResultsScreen: "Official", "Corrected on <date>"); the published
 * bracket where the season has one (`GET /v1/seasons/{id}/bracket-nodes`). Restricted incident
 * narratives are never requested or shown (SPK-DISC-004). Sharing standings publicly depends on
 * the public information policy (DEC-012, pending) and is not offered.
 *
 * Tournament pools (CMP-15, §3.16, capability `tournaments`, DEC-078): where the organization has
 * tournaments turned on, the division's pools (`GET /v1/divisions/{id}/pools`) are listed, the
 * team's own first and named so, and each opens its table (PoolStandingsScreen); this is the way
 * into that screen (family walkthrough issue 4: it was reachable only by typing its route). With
 * tournaments off nothing is shown.
 *
 * The table (ADR-008): figures in tabular digits so columns line up; the person's own team is
 * highlighted with a tonal fill and an accent bar, and named "(your team)", so the highlight is
 * never colour alone (SPK-UX-009).
 *
 * States: loading; empty (no official results yet); ready; permission restriction (not
 * available); stale version (the standings revision changed: "Calculated <time>" and refetch on
 * focus); offline (cached with its calculation time and age); processing and success: not
 * applicable.
 */
import type { Schema } from '@sportspark/api-client';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { View } from 'react-native';
import { usePermissions } from '../../api/permissions';
import { useApiQuery } from '../../api/useApiQuery';
import { formatDay, formatInstant, plural } from '../../features/teams/format';
import type { Workspace } from '../../features/teams/queries';
import { idParam, teamRoutes } from '../../features/teams/routes';
import { fixtureStatus, hasTable, needsDivision } from '../../features/teams/status';
import { TeamFrame } from '../../features/teams/TeamFrame';
import { AppHeader } from '../../ui/AppHeader';
import { Section } from '../../ui/Section';
import { Text } from '../../ui/Text';
import { ListRow } from '../../ui/ListRow';
import { QueryBoundary, QueryErrorView } from '../../ui/QueryBoundary';
import { StateView } from '../../ui/StateView';
import { makeStyles, spacing } from '../../ui/theme';
import { useStandings } from './WorkspaceExtras';
import { StandingsTable, TiebreakList } from './StandingsTable';
type Fixture = Schema<'Fixture'>;
type BracketNode = Schema<'BracketNode'>;

const PLAYED: ReadonlySet<Fixture['status']> = new Set([
  'played',
  'forfeit',
  'abandoned',
  'canceled',
  'postponed',
]);

function opponentName(fixture: Fixture, entryId: string, names: Map<string, string>): string {
  const other = fixture.homeEntryId === entryId ? fixture.awayEntryId : fixture.homeEntryId;
  if (!other) return 'Bye';
  return `vs ${names.get(other) ?? 'Opponent'}`;
}

/**
 * One played game. Its day is the facility's (SPK-SCHED-008): `GET /v1/fixtures/{id}` gives
 * `venue.timezone` (the read SCR-C-28's result screen makes too, so it is shared); while it loads
 * or if it fails the device's zone is used.
 */
function ResultRow({
  fixture,
  entryId,
  names,
}: {
  fixture: Fixture;
  entryId: string;
  names: Map<string, string>;
}) {
  const router = useRouter();
  const detail = useApiQuery({ path: '/fixtures/{id}', request: { path: { id: fixture.id } } });
  const timeZone = detail.data?.venue?.timezone;
  return (
    <ListRow
      title={opponentName(fixture, entryId, names)}
      detail={fixture.scheduledStart ? formatDay(fixture.scheduledStart, timeZone) : undefined}
      status={fixtureStatus(fixture, timeZone)}
      onPress={() => router.push(teamRoutes.result(entryId, fixture.id))}
      accessibilityHint="Opens the official result and its history"
      testID={`result-${fixture.id}`}
    />
  );
}

function Results({ workspace, names }: { workspace: Workspace; names: Map<string, string> }) {
  const entryId = workspace.entry.id;
  const fixtures = useApiQuery({
    path: '/seasons/{id}/fixtures',
    request: { path: { id: workspace.season.id }, query: { teamEntryId: entryId, limit: 100 } },
  });
  return (
    <Section title="Results">
      <QueryBoundary
        query={fixtures}
        label="this team's games"
        isEmpty={(page) => page.items.filter((f) => PLAYED.has(f.status)).length === 0}
        empty={{ title: 'No results yet', description: 'Games appear here once they are played.' }}
      >
        {(page) => (
          <View accessibilityRole="list">
            {page.items
              .filter((f) => PLAYED.has(f.status))
              .map((f) => (
                <ResultRow key={f.id} fixture={f} entryId={entryId} names={names} />
              ))}
          </View>
        )}
      </QueryBoundary>
    </Section>
  );
}

function bracketText(node: BracketNode, names: Map<string, string>): string {
  const side = (id: string | null) => (id ? (names.get(id) ?? 'Team') : 'To be decided');
  const head = `Round ${node.round}, game ${node.slot}${node.name ? ` (${node.name})` : ''}`;
  const winner = node.winnerEntryId ? `. Winner: ${side(node.winnerEntryId)}` : '';
  return `${head}: ${side(node.homeEntryId)} vs ${side(node.awayEntryId)}${winner}`;
}

function Bracket({ workspace, names }: { workspace: Workspace; names: Map<string, string> }) {
  const nodes = useApiQuery({
    path: '/seasons/{id}/bracket-nodes',
    request: {
      path: { id: workspace.season.id },
      query: workspace.division ? { divisionId: workspace.division.id } : {},
    },
  });
  if (nodes.data === undefined) {
    // A failed bracket read says so with its code (SPK-UX-008); loading shows nothing yet.
    return nodes.error ? (
      <Section title="Bracket" testID="bracket">
        <QueryErrorView error={nodes.error} onRetry={() => void nodes.refetch()} />
      </Section>
    ) : null;
  }
  const list = nodes.data;
  if (list.length === 0) return null;
  return (
    <Section title="Bracket" testID="bracket">
      <View accessibilityRole="list">
        {list.map((node) => (
          <ListRow key={node.id} title={bracketText(node, names)} />
        ))}
      </View>
    </Section>
  );
}

function StandingsContent({ workspace }: { workspace: Workspace }) {
  const styles = useStyles();
  const entryId = workspace.entry.id;
  const standings = useStandings(workspace);
  const placed = hasTable(workspace.entry) && !needsDivision(standings.error);
  const names = new Map<string, string>([[entryId, workspace.team.name]]);
  for (const game of workspace.upcomingFixtures) {
    if (game.opponent) names.set(game.opponent.entryId, game.opponent.teamName);
  }
  for (const row of standings.data?.rows ?? []) names.set(row.teamEntryId, row.teamName);
  const ruleSetName =
    standings.data && standings.data.ruleSetId === workspace.ruleSet.id
      ? workspace.ruleSet.name
      : 'the season rule set';
  return (
    <View>
      <AppHeader
        title={`${workspace.season.name}${workspace.division ? `: ${workspace.division.name}` : ''}`}
      />
      <Section title="Standings">
        {!placed ? (
          <StateView
            variant="empty"
            title="No table yet"
            description="The table shows here once the league has approved the team and placed it in a division."
          />
        ) : (
          <QueryBoundary
            query={standings}
            label="the standings"
            isEmpty={(s) => !s || s.rows.length === 0 || s.sourceResultIds.length === 0}
            empty={{
              title: 'No official results yet',
              description:
                'Standings appear once the league publishes official results. Provisional results are never counted.',
            }}
          >
            {(s) =>
              s ? (
                <View style={styles.group}>
                  <StandingsTable standings={s} entryId={entryId} />
                  <Text variant="caption" tone="muted">
                    {`Calculated ${formatInstant(s.computedAt)} from ${plural(s.sourceResultIds.length, 'official result')} with ${ruleSetName}, version ${s.ruleSetVersion}. Provisional results are never counted.`}
                  </Text>
                </View>
              ) : null
            }
          </QueryBoundary>
        )}
      </Section>
      {standings.data ? (
        <TiebreakList explanations={standings.data.tiebreakExplanations} names={names} />
      ) : null}
      <Results workspace={workspace} names={names} />
      <Bracket workspace={workspace} names={names} />
      <TournamentPools workspace={workspace} />
    </View>
  );
}

/** Shown only while the organization has tournaments on (DEC-016, DEC-078). */
function TournamentPools({ workspace }: { workspace: Workspace }) {
  const router = useRouter();
  const tournaments = usePermissions().isCapabilityEnabled('tournaments');
  const divisionId = workspace.division?.id ?? null;
  const pools = useApiQuery({
    path: '/divisions/{id}/pools',
    request: { path: { id: divisionId ?? '' } },
    enabled: tournaments === true && divisionId !== null,
  });
  if (tournaments !== true) return null;
  const mine = (pool: Schema<'Pool'>) =>
    pool.entries.some((e) => e.teamEntryId === workspace.entry.id);
  const list = [...(pools.data ?? [])].sort((a, b) => Number(mine(b)) - Number(mine(a)));
  return (
    <Section title="Tournament pools" testID="tournament-pools">
      {divisionId === null ? (
        <StateView
          variant="empty"
          title="No pools yet"
          description="Pools are listed once the league places the team in a division."
        />
      ) : pools.data === undefined ? (
        pools.error ? (
          <QueryErrorView error={pools.error} onRetry={() => void pools.refetch()} />
        ) : null
      ) : list.length === 0 ? (
        <StateView
          variant="empty"
          title="No pools yet"
          description="The league has not set up pools in this division."
        />
      ) : (
        <View accessibilityRole="list">
          {list.map((pool) => (
            <ListRow
              key={pool.id}
              title={pool.name}
              subtitle={
                mine(pool)
                  ? `Your team's pool · ${plural(pool.entries.length, 'team')}`
                  : plural(pool.entries.length, 'team')
              }
              onPress={() => router.push(teamRoutes.pool(workspace.entry.id, pool.id))}
              accessibilityHint="Opens the pool's table"
              testID={`pool-${pool.id}`}
            />
          ))}
        </View>
      )}
    </Section>
  );
}

export function StandingsScreen({ entryId }: { entryId: string | null }) {
  return (
    <TeamFrame entryId={entryId} what="the standings">
      {(ws) => <StandingsContent workspace={ws} />}
    </TeamFrame>
  );
}

/** Route component for app/team/[entryId]/standings.tsx. */
export function StandingsRoute() {
  const entryId = idParam(useLocalSearchParams<{ entryId: string }>().entryId);
  return (
    <>
      <Stack.Screen options={{ title: 'Standings and results' }} />
      <StandingsScreen entryId={entryId} />
    </>
  );
}

const useStyles = makeStyles(() => ({
  group: { gap: spacing.sm },
}));
