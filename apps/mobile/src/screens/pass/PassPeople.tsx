/**
 * Whose pass is shown (redesign handoff 1j; INTERACTIONS 1j rows 2 and 3; SPK-ENTRY-002,
 * SPK-ENTRY-003, SPK-REG-011, §4.14, §4.15).
 *
 * - A switch on the night surface with each household member the account may act for (the account
 *   holder, and each person `GET /v1/me` lists with `view`), and "All" with two or more. It opens
 *   on the person the screen was asked for (Home's "Show Leo's pass": the `person` route param, an
 *   opaque id), else the account holder.
 * - Under it: the person's given name, what they have today (from the family calendar and the
 *   team games the app has read) and their arrival status from their waivers
 *   (`GET /v1/people/{id}/waivers`): "✓ Cleared to play" when no waiver is due,
 *   "▲ Waiver needed first" otherwise, and "▲ Form needed first · Junior Skills" while a form
 *   today's activity asks for is not signed. Offline, the last known status with "as of 8:41".
 * - The code below stays the holder's own opaque reference (SPK-ENTRY-002): one pass for the
 *   family; the desk's scan opens the household and staff choose who arrived (SPK-ENTRY-003). A
 *   separate code per person, the scannable symbol and Wallet are **Pending decision** DEC-023.
 */
import { formatAge, type Schema } from '@sportspark/api-client';
import { useState, type ReactNode } from 'react';
import { Pressable, View } from 'react-native';
import { useApiQuery } from '../../api/useApiQuery';
import { useActivityForms, type ActivityForm } from '../../features/home/activity-forms';
import { useHousehold, type HouseholdPerson } from '../../features/home/household';
import { calendarWindowQuery } from '../../features/today/calendar';
import { entryPersonIds, isCanceled, mergeEntries } from '../../features/today/entries';
import { fixtureTitle } from '../../features/today/fixture-model';
import { useKnownFacilityZone } from '../../features/today/known-zone';
import { useCalendarWindow, useMyFixtures, useMyTeams } from '../../features/today/queries';
import { formatTime, localDayKey } from '../../features/today/time';
import { waiverIsDue } from '../../features/waivers/waivers';
import { useConnectivity, useNow } from '../../providers/AppProviders';
import { Text } from '../../ui/Text';
import { fonts, layout, makeStyles, radius, spacing } from '../../ui/theme';

type PersonWaivers = Schema<'PersonWaivers'>;

export type Readiness = 'cleared' | 'unsigned' | 'waiver' | 'form' | 'unknown';

/**
 * The arrival status from a person's waivers (SPK-REG-011), judged as the desk's arrival check
 * judges it: an unsigned waiver whose approved rule blocks is "needed first"; one that only warns
 * still clears the person, and says it is not signed (tour issue 7). A form today's activity asks
 * for and the person has not signed (`formsToday`, SPK-REG-009) always holds them at the desk, so
 * the pass never says "Cleared" then, even with every waiver accepted (tour issue 4-1).
 */
export function readinessOf(
  waivers: PersonWaivers | undefined,
  formsToday: readonly ActivityForm[] = [],
): Readiness {
  if (formsToday.length > 0) return 'form';
  if (!waivers) return 'unknown';
  const open = waivers.waivers.filter(waiverIsDue);
  if (open.some((w) => w.rule?.enforcement === 'block')) return 'waiver';
  if (open.length > 0) return 'unsigned';
  return 'cleared';
}

export const READINESS_WORDS: Readonly<Record<Readiness, string>> = {
  cleared: '✓ Cleared to play',
  unsigned: '✓ Cleared · ▲ waiver not signed yet',
  waiver: '▲ Waiver needed first',
  form: '▲ Form needed first',
  unknown: '● Status not checked',
};

/** "▲ Form needed first · Junior Skills": the words, with the activity whose form it is. */
export function readinessWords(state: Readiness, formsToday: readonly ActivityForm[] = []): string {
  if (state !== 'form') return READINESS_WORDS[state];
  const activities = [...new Set(formsToday.map((f) => f.offeringName))];
  return `${READINESS_WORDS.form} · ${activities.join(', ')}`;
}

function Readiness({
  person,
  now,
  formsToday,
}: {
  person: HouseholdPerson;
  now: Date;
  formsToday: readonly ActivityForm[];
}) {
  const styles = useStyles();
  const offline = useConnectivity().reachable === false;
  const waivers = useApiQuery({
    path: '/people/{id}/waivers',
    request: { path: { id: person.id } },
  });
  const state = readinessOf(waivers.data, formsToday);
  const words = readinessWords(state, formsToday);
  const asOf = offline && waivers.updatedAt ? ` · as of ${formatAge(waivers.updatedAt, now)}` : '';
  return (
    <View
      style={[
        styles.status,
        state === 'cleared' || state === 'unsigned'
          ? styles.cleared
          : state === 'waiver' || state === 'form'
            ? styles.warn
            : styles.neutral,
      ]}
      accessible
      accessibilityLabel={`${words.slice(2)}${asOf}`}
      testID="pass-readiness"
    >
      <Text
        style={[
          styles.statusText,
          state === 'cleared' || state === 'unsigned'
            ? styles.clearedText
            : state === 'waiver' || state === 'form'
              ? styles.warnText
              : styles.neutralText,
        ]}
      >
        {`${words}${asOf}`}
      </Text>
    </View>
  );
}

/**
 * The switch (drawn only for a household: one person alone needs none) and, through `card`, the
 * person's name, today's activity and status inside the pass card (1j).
 */
export function PassPeople({
  initialPersonId,
  card,
}: {
  initialPersonId: string | null;
  card: (who: ReactNode) => ReactNode;
}) {
  const { people, selfId } = useHousehold();
  return (
    <PassPeopleSwitch
      people={people}
      selfId={selfId}
      initialPersonId={initialPersonId}
      card={card}
    />
  );
}

function PassPeopleSwitch({
  people,
  selfId,
  initialPersonId,
  card,
}: {
  people: readonly HouseholdPerson[];
  selfId: string | null;
  initialPersonId: string | null;
  card: (who: ReactNode) => ReactNode;
}) {
  const styles = useStyles();
  const now = useNow();
  const zone = useKnownFacilityZone().zone;
  const calendar = useCalendarWindow(now, 1, zone);
  const fixtures = useMyFixtures(calendarWindowQuery(now, 0, 1, zone));
  const teams = useMyTeams();
  const ordered = [...people.filter((p) => p.self), ...people.filter((p) => !p.self)];
  const [chosen, setChosen] = useState<string | 'all' | null>(initialPersonId);
  const current =
    chosen === 'all'
      ? 'all'
      : (ordered.find((p) => p.id === chosen)?.id ?? selfId ?? ordered[0]?.id ?? null);
  const options = [
    ...ordered.map((p) => ({ id: p.id, label: p.givenName })),
    ...(ordered.length > 1 ? [{ id: 'all', label: 'All' }] : []),
  ];
  const today = localDayKey(now, zone);
  const entries = mergeEntries(calendar.data?.items ?? [], fixtures.data ?? []).filter(
    (e) =>
      !isCanceled(e) &&
      localDayKey(e.start, e.zone.zone) === today &&
      Date.parse(e.end) > now.getTime(),
  );
  const lineFor = (personId: string): string => {
    const entry = entries.find((e) => entryPersonIds(e, teams.data).includes(personId));
    if (!entry) return 'Nothing booked today';
    const title = entry.type === 'fixture' ? fixtureTitle(entry.fixture) : entry.item.title;
    return `${title} · today ${formatTime(entry.start, entry.zone.zone)}`;
  };
  const shown = current === 'all' ? ordered : ordered.filter((p) => p.id === current);
  // Forms today's activities ask for and nobody has signed (tour issue 4-1).
  const todayItems = (calendar.data?.items ?? []).filter(
    (i) => localDayKey(i.start, i.timezone ?? zone) === today,
  );
  const { forms } = useActivityForms(people, todayItems, now);
  // One person alone: no switch and no name on the card (SPK-ENTRY-002), as before.
  if (ordered.length <= 1) return <View>{card(null)}</View>;
  const who = (
    <View style={styles.who} testID="pass-people">
      {shown.map((p) => (
        <View key={p.id} style={styles.person} testID={`pass-for-${p.id}`}>
          <Text style={[styles.name, shown.length > 1 ? styles.nameSmall : null]}>
            {p.givenName}
          </Text>
          <Text style={styles.line}>{lineFor(p.id)}</Text>
          <Readiness person={p} now={now} formsToday={forms.filter((f) => f.personId === p.id)} />
        </View>
      ))}
      {current === 'all' ? (
        <Text style={styles.line}>
          One pass for the family: the front desk chooses who is checking in.
        </Text>
      ) : null}
    </View>
  );
  return (
    <View>
      {options.length > 2 ? (
        <View style={styles.switch} accessibilityRole="radiogroup" accessibilityLabel="Whose pass">
          {options.map((o) => {
            const on = o.id === current;
            return (
              <Pressable
                key={o.id}
                accessibilityRole="radio"
                accessibilityLabel={o.label}
                accessibilityState={{ checked: on, selected: on }}
                onPress={() => setChosen(o.id)}
                style={[styles.option, on ? styles.optionOn : null]}
                testID={`pass-person-${o.label}`}
              >
                <Text style={[styles.optionText, on ? styles.optionTextOn : null]}>{o.label}</Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}
      {card(who)}
    </View>
  );
}

const useStyles = makeStyles(({ colors }) => ({
  who: { gap: spacing.md },
  switch: {
    marginHorizontal: layout.gutter,
    flexDirection: 'row',
    padding: spacing.xs,
    gap: spacing.xs,
    borderRadius: radius.pill,
    backgroundColor: colors.nightRaised,
    borderWidth: 1,
    borderColor: colors.nightLine,
  },
  option: {
    flex: 1,
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.pill,
  },
  optionOn: { backgroundColor: colors.floodlight },
  optionText: { ...fonts.semibold, fontSize: 15, color: colors.nightText },
  optionTextOn: { color: colors.onFloodlight },
  person: { alignItems: 'center', gap: spacing.xs },
  name: { ...fonts.bold, fontSize: 26, lineHeight: 32, color: colors.onNight },
  nameSmall: { fontSize: 19, lineHeight: 24 },
  line: {
    ...fonts.regular,
    fontSize: 14,
    lineHeight: 20,
    color: colors.nightText,
    textAlign: 'center',
  },
  status: { paddingHorizontal: spacing.md, paddingVertical: 4, borderRadius: radius.pill },
  cleared: { backgroundColor: colors.floodlight },
  warn: { backgroundColor: colors.nightRaised, borderWidth: 1, borderColor: colors.nightLine },
  neutral: { backgroundColor: colors.nightRaised },
  statusText: { ...fonts.bold, fontSize: 13, lineHeight: 18 },
  clearedText: { color: colors.onFloodlight },
  warnText: { color: colors.floodlight },
  neutralText: { color: colors.nightText },
}));
