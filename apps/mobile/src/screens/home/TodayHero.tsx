/**
 * Home's hero card (redesign handoff 1b, 3a, 3f, 3g; INTERACTIONS 1b rows 1 to 5; SCR-C-04,
 * SPK-UX-004, SPK-CAP-003, SPK-SCHED-008, SPK-UX-009): the next activity of the people shown.
 *
 * - The picture (activity artwork) carries a live pill: "Today · in 2 h 15 min", minutes under an
 *   hour, "Now" from the start time, "Next up · Sat · 9:00 AM" when nothing is on today; it is the
 *   card's one button, named with participant, activity, time with zone, place and status
 *   (`heroLabel`), and opens Game day (`/fixtures/{id}`) or the activity (`/sessions/{id}`).
 * - Under it: Kickoff / Starts with the end time, Where (field, then facility), the latest change
 *   (old and new, SPK-COMMS-005) and the required action; for a game, "Is Maya going?" with the
 *   answer control (`GameAnswer`); for a class whose participant has a waiver to sign, "▲ Leo
 *   can't check in yet" with Sign on the warning tint (the prototype's Leo hero) when the
 *   waiver's approved rule blocks check-in, else "▲ Leo's waiver isn't signed" with Sign: the
 *   desk clears a "warn" waiver, so the app never says check-in is refused (tour issue 7).
 * - The current status of a class or camp (SPK-UX-004: "Confirmed", "Payment processing" and
 *   the rest never look alike) is a badge on the picture's top right corner, under the time when
 *   both do not fit side by side, so the first screen keeps room for To do; it is also part of the
 *   card's spoken name.
 * - Where: the space, then the facility and the gate the space is reached through when one is
 *   recorded ("North Complex · Gate B"). Directions opens the device's maps app at that gate's
 *   pin; with no gate recorded it opens the facility's address (the handoff's stated fallback).
 *   Show pass opens the pass for that person.
 * - "Arrive by" (handoff) is arrival guidance, **Pending decision** POL-046: not shown.
 * - `CancelledHero` (3g): a game of today the league cancelled: a red header, the game struck
 *   through, the reason from its notice, what happens next, and "See what's next".
 */
import type { Schema } from '@sportspark/api-client';
import { useRouter, type Href } from 'expo-router';
import { Pressable, View } from 'react-native';
import { artworkFor } from '../../artwork/artworkFor';
import type { ActivityForm } from '../../features/home/activity-forms';
import { GameAnswer } from '../../features/home/GameAnswer';
import { holds, type HouseholdPerson } from '../../features/home/household';
import { PROPOSED } from '../../features/home/proposed';
import { countdown, shortTime } from '../../features/home/when';
import { ChangeDetails } from '../../features/today/ChangeDetails';
import type { TodayEntry } from '../../features/today/entries';
import {
  AVAILABILITY_REQUEST_ACTION,
  fixtureCardModel,
  fixtureRequiredAction,
  joinNames,
  mySide,
  venueOf,
} from '../../features/today/fixture-model';
import { whenText, type ActivityCardModel } from '../../features/today/NextActivityCard';
import { latestChangeForEvent, openAvailabilityRequest } from '../../features/today/notices';
import { useFacility } from '../../features/today/queries';
import { sessionHref, useSessionActivity } from '../../features/today/session-activity';
import { formatTime, zoneNotice } from '../../features/today/time';
import {
  mapsHint,
  mapsTarget,
  openMaps,
  siteWithGate,
  useGate,
  type SpaceRef,
} from '../../features/today/wayfinding';
import { Artwork, type ArtworkSource } from '../../ui/Artwork';
import { Avatar } from '../../ui/Avatar';
import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { InfoCard } from '../../ui/InfoCard';
import type { personColorOf } from '../../ui/person-colors';
import { StatusBadge, type StatusBadgeProps } from '../../ui/StatusBadge';
import { Text } from '../../ui/Text';
import {
  continuousCorners,
  elevation,
  fonts,
  layout,
  makeStyles,
  radius,
  spacing,
  tabular,
  type,
  useTheme,
} from '../../ui/theme';

type FixtureDetail = Schema<'FixtureDetail'>;
type MyTeamEntry = Schema<'MyTeamEntry'>;
type InboxItem = Schema<'InboxItem'>;
type FamilyCalendarItem = Schema<'FamilyCalendarItem'>;

export const PLACE_NOT_SHOWN = 'Place not shown yet';

/** The hero card's one name, in reading order (SPK-UX-009). */
export function heroLabel(model: ActivityCardModel): string {
  return [
    model.title,
    `For: ${model.participant}`,
    model.opponent ? `Against: ${model.opponent}` : null,
    `When: ${whenText(model)}`,
    `Where: ${model.location ?? PLACE_NOT_SHOWN}`,
    model.status.label,
  ]
    .filter((part): part is string => !!part)
    .map((part) => part.replace(/\.$/, ''))
    .join('. ');
}

/** The required action in customer words (the shared constant names a "fixture"). */
export function requiredActionText(action: string): string {
  return action === AVAILABILITY_REQUEST_ACTION
    ? 'Answer the availability request for this game.'
    : action;
}

/** "Main Park, Pitch 2" → field "Pitch 2", site "Main Park". */
export function splitPlace(location: string | null | undefined): { field: string; site: string } {
  if (!location) return { field: PLACE_NOT_SHOWN, site: '' };
  const parts = location.split(', ');
  if (parts.length === 1) return { field: parts[0] as string, site: '' };
  return { field: parts.slice(1).join(', '), site: parts[0] as string };
}

/** The maps address for a facility: its address lines, else its name. */
export function mapsQuery(
  facility: { name: string; address: Record<string, unknown> | null } | undefined,
  fallback: string | null,
): string | null {
  const address = facility?.address ?? null;
  const lines = address
    ? Object.values(address).filter((v): v is string => typeof v === 'string' && v.trim() !== '')
    : [];
  const text = lines.length > 0 ? lines.join(', ') : (facility?.name ?? fallback);
  return text ? text : null;
}

interface HeroShellProps {
  source: ArtworkSource;
  pill: string | null;
  live: boolean;
  eyebrow: string;
  title: string;
  label: string;
  hint: string;
  onOpen?: () => void;
  /** The current status, drawn on the picture's top right corner (SPK-UX-004). */
  status?: StatusBadgeProps | null;
  children: React.ReactNode;
}

function HeroShell({
  source,
  pill,
  live,
  eyebrow,
  title,
  label,
  hint,
  onOpen,
  status,
  children,
}: HeroShellProps) {
  const styles = useStyles();
  const theme = useTheme();
  return (
    <View style={[elevation(theme, 'raised'), styles.card]} testID="next-activity-card">
      <Pressable
        onPress={onOpen}
        disabled={!onOpen}
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityHint={hint}
        style={styles.photo}
        testID="hero-photo"
      >
        <Artwork source={source} rounded={false} aspectRatio={390 / 196} style={styles.art} />
        <View style={styles.tags} testID="hero-tags">
          {pill ? (
            <View style={[styles.pill, live ? styles.pillLive : null]} testID="hero-countdown">
              <View style={styles.pillDot} />
              <Text style={styles.pillText}>{pill}</Text>
            </View>
          ) : null}
          {status ? <StatusBadge {...status} testID="next-activity-card-status" /> : null}
        </View>
        <View style={styles.scrim}>
          <Text style={styles.eyebrow} numberOfLines={1}>
            {eyebrow}
          </Text>
          <Text style={styles.title} numberOfLines={2}>
            {title}
          </Text>
        </View>
      </Pressable>
      <View style={styles.body}>{children}</View>
    </View>
  );
}

function Facts({
  timeLabel,
  start,
  end,
  zone,
  location,
  space,
}: {
  timeLabel: string;
  start: string | null;
  end: string | null;
  zone: string;
  location: string | null;
  space: SpaceRef;
}) {
  const styles = useStyles();
  const place = splitPlace(location);
  const site = siteWithGate(place.site, useGate(space));
  return (
    <View style={styles.facts}>
      <View style={styles.fact}>
        <Text style={styles.factLabel}>{timeLabel}</Text>
        <Text style={styles.factValue}>{start ? formatTime(start, zone) : 'Not set yet'}</Text>
        {end ? <Text style={styles.factSub}>{`Ends ${shortTime(end, zone)}`}</Text> : null}
      </View>
      <View style={styles.fact}>
        <Text style={styles.factLabel}>Where</Text>
        <Text style={styles.factValue}>{place.field}</Text>
        {site ? (
          <Text style={styles.factSub} testID="hero-site">
            {site}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

function Actions({
  space,
  location,
  passLabel,
  onPass,
}: {
  space: SpaceRef;
  location: string | null;
  /** The pass button's spoken name ("Show Leo's pass"); the button itself reads "Show pass". */
  passLabel: string;
  onPass: () => void;
}) {
  const styles = useStyles();
  const facility = useFacility(space.facilityId);
  const target = mapsTarget(
    useGate(space),
    facility.data?.name ?? splitPlace(location).site,
    mapsQuery(facility.data, location),
  );
  return (
    <View style={styles.actions}>
      <View style={styles.action}>
        <Button
          label="Directions"
          icon="directions"
          variant="secondary"
          block
          disabled={!target}
          onPress={() => target && openMaps(target)}
          accessibilityHint={mapsHint(target)}
          testID="hero-directions"
        />
      </View>
      <View style={styles.action}>
        <Button
          label="Show pass"
          accessibilityLabel={passLabel}
          icon="qr_code_2"
          block
          onPress={onPass}
          testID="hero-pass"
        />
      </View>
    </View>
  );
}

export interface TodayHeroProps {
  entry: TodayEntry;
  /**
   * Everyone in the household at the same happening (two children in one class each have their
   * own calendar item): a session's hero names them all, its pass and waiver stay its own child's.
   */
  companions?: readonly string[];
  people: readonly HouseholdPerson[];
  selfId: string | null;
  teams: readonly MyTeamEntry[] | undefined;
  names: Map<string, string>;
  inbox: readonly InboxItem[];
  now: Date;
  /** People with a waiver to sign (Sign opens the sheet for them). */
  needsWaiver: ReadonlySet<string>;
  /**
   * Of those, the people whose unsigned waiver blocks check-in by its approved rule
   * (`enforcement: 'block'`); the others may check in and are asked to sign (tour issue 7).
   */
  blocksCheckIn?: ReadonlySet<string>;
  onSign: (personId: string) => void;
  /**
   * Forms coming activities ask for, not signed yet (tour issue 4-1): the hero names the one its
   * activity asks for, and `onSignForm` opens it. Absent: none is shown.
   */
  missingForms?: readonly ActivityForm[];
  onSignForm?: (form: ActivityForm) => void;
  onPass: (personId: string | null) => void;
}

export function TodayHero(props: TodayHeroProps) {
  return props.entry.type === 'fixture' ? (
    <FixtureHero {...props} fixture={props.entry.fixture} />
  ) : (
    <SessionHero {...props} item={props.entry.item} />
  );
}

function pillFor(start: string | null, end: string | null, now: Date, zone: string) {
  if (!start || !end) return { text: null, live: false };
  const c = countdown(start, end, now, zone);
  if (c.state === 'upcoming') return { text: `Next up · ${c.label}`, live: false };
  return { text: c.label, live: c.state === 'now' };
}

function FixtureHero({
  fixture,
  people,
  selfId,
  teams,
  names,
  inbox,
  now,
  onPass,
}: TodayHeroProps & { fixture: FixtureDetail }) {
  const router = useRouter();
  const latest = latestChangeForEvent(inbox, fixture.schedulingEventId);
  const requiredAction = fixtureRequiredAction(
    fixture,
    selfId,
    openAvailabilityRequest(inbox, fixture.id),
  );
  const model = fixtureCardModel({
    fixture,
    teams,
    names,
    change: latest?.change ?? null,
    requiredAction,
  });
  const mine = mySide(fixture, teams);
  const members = new Set(mine?.team.members.map((m) => m.personId) ?? []);
  // The household member who plays: a child first (the parent answers for them), else oneself.
  const player =
    people.find((p) => !p.self && members.has(p.id)) ?? people.find((p) => members.has(p.id));
  const side = mine ? (mine.side === 'home' ? fixture.home : fixture.away) : null;
  const zone = model.zone.zone;
  const pill = pillFor(model.start, model.end, now, zone);
  const notice = zoneNotice(model.zone, model.start ?? fixture.createdAt);
  const eyebrow = [player?.self ? 'You' : player?.givenName, mine?.team.teamName]
    .filter(Boolean)
    .join(' · ');
  const art = artworkFor({ kind: 'game', title: model.title }, 'wide');
  const venue = venueOf(fixture);
  const space: SpaceRef = {
    facilityId: venue?.facilityId ?? null,
    resourceId: venue?.resources[0]?.id ?? null,
  };
  return (
    <HeroShell
      source={art.source}
      pill={pill.text}
      live={pill.live}
      eyebrow={eyebrow || model.participant}
      title={model.opponent ? `vs ${model.opponent}` : model.title}
      label={heroLabel(model)}
      hint="Opens the game"
      onOpen={() => router.push({ pathname: '/fixtures/[id]', params: { id: fixture.id } } as Href)}
    >
      <Facts
        timeLabel="Kickoff"
        start={model.start}
        end={model.end}
        zone={zone}
        location={model.location ?? null}
        space={space}
      />
      {notice ? (
        <Text variant="footnote" tone="muted">
          {notice}
        </Text>
      ) : null}
      {model.change && model.change.kind !== 'published' ? (
        <ChangeDetails change={model.change} testID="next-activity-card-change" />
      ) : null}
      {model.requiredAction ? (
        <InfoCard
          tone="warning"
          title="Action needed"
          message={requiredActionText(model.requiredAction)}
          testID="next-activity-card-action"
        />
      ) : null}
      {player ? (
        <GameAnswer
          key={`${fixture.id}:${player.id}`}
          fixture={fixture}
          side={side ?? null}
          personId={player.id}
          personName={player.givenName}
          self={player.self}
          selfId={selfId}
          mayAnswer={player.self || (PROPOSED.guardianAnswers && holds(player, 'register'))}
          now={now}
        />
      ) : (
        <StatusBadge {...model.status} />
      )}
      <Actions
        space={space}
        location={model.location ?? null}
        passLabel="Show pass"
        onPass={() => onPass(player?.id ?? null)}
      />
    </HeroShell>
  );
}

function SessionHero({
  item,
  companions,
  people,
  names,
  now,
  needsWaiver,
  blocksCheckIn,
  onSign,
  missingForms,
  onSignForm,
  onPass,
}: TodayHeroProps & { item: FamilyCalendarItem }) {
  const router = useRouter();
  const styles = useStyles();
  const person = people.find((p) => p.id === item.personId);
  const participant = person?.self ? 'You' : (names.get(item.personId) ?? person?.givenName ?? '');
  const { model, offering } = useSessionActivity(item, participant);
  if (!model) return null;
  const href = sessionHref(item);
  const zone = model.zone.zone;
  const pill = pillFor(model.start, model.end, now, zone);
  const notice = zoneNotice(model.zone, model.start ?? item.start);
  const art = artworkFor(offering ?? { title: model.title }, 'wide');
  const unsigned = needsWaiver.has(item.personId);
  const blocked = unsigned && (blocksCheckIn?.has(item.personId) ?? false);
  // The activity's own form (SPK-REG-009): always holds the child at the desk until signed.
  const form =
    missingForms?.find((f) => f.personId === item.personId && f.offeringId === item.offeringId) ??
    null;
  const name = person?.self ? 'You' : (person?.givenName ?? participant);
  // A session names its space by id when its place is one space, else by its place label: the
  // gate shows when either is a recorded space.
  const space: SpaceRef = {
    facilityId: item.facilityId ?? offering?.facilityId ?? null,
    resourceId: item.spaceResourceId ?? null,
    name: item.place,
  };
  return (
    <HeroShell
      source={art.source}
      pill={pill.text}
      live={pill.live}
      eyebrow={joinNames([
        participant,
        ...people
          .filter((p) => p.id !== item.personId && (companions ?? []).includes(p.id))
          .map((p) => (p.self ? 'You' : p.givenName)),
      ])}
      title={model.title}
      label={heroLabel(model)}
      hint="Opens the activity details"
      onOpen={href ? () => router.push(href as Href) : undefined}
      status={model.status}
    >
      <Facts
        timeLabel="Starts"
        start={model.start}
        end={model.end}
        zone={zone}
        location={model.location ?? null}
        space={space}
      />
      {notice ? (
        <Text variant="footnote" tone="muted">
          {notice}
        </Text>
      ) : null}
      {model.change && model.change.kind !== 'published' ? (
        <ChangeDetails change={model.change} testID="next-activity-card-change" />
      ) : null}
      {model.requiredAction ? (
        <InfoCard
          tone="warning"
          title="Action needed"
          message={requiredActionText(model.requiredAction)}
          testID="next-activity-card-action"
        />
      ) : null}
      {unsigned ? (
        <View
          style={styles.blocked}
          testID={blocked ? 'hero-waiver-blocked' : 'hero-waiver-unsigned'}
        >
          <Text variant="caption" style={styles.blockedText}>
            <Text variant="caption" style={styles.bold}>
              {blocked
                ? `▲ ${name} can't check in yet.`
                : `▲ ${name === 'You' ? 'Your' : `${name}'s`} waiver isn’t signed.`}
            </Text>
            {blocked ? ' The waiver isn’t signed.' : ' Sign it before you arrive.'}
          </Text>
          <Button
            label="Sign"
            onPress={() => onSign(item.personId)}
            accessibilityLabel={`Sign the waiver for ${name}`}
          />
        </View>
      ) : null}
      {form && onSignForm ? (
        <View style={styles.blocked} testID="hero-form-blocked">
          <Text variant="caption" style={styles.blockedText}>
            <Text variant="caption" style={styles.bold}>
              {`▲ ${name === 'You' ? 'You' : name} can't check in yet.`}
            </Text>
            {` ${form.offeringName} asks for a form of its own: ${form.title ?? 'a form'}, not signed yet.`}
          </Text>
          <Button
            label="Sign"
            onPress={() => onSignForm(form)}
            accessibilityLabel={`Sign ${form.title ?? `the ${form.offeringName} form`} for ${name}`}
          />
        </View>
      ) : null}
      <Actions
        space={space}
        location={model.location ?? null}
        passLabel={person && !person.self ? `Show ${person.givenName}'s pass` : 'Show pass'}
        onPass={() => onPass(item.personId)}
      />
    </HeroShell>
  );
}

/** 3g: a game of today that was cancelled, until "See what's next". */
export function CancelledHero({
  fixture,
  reason,
  zone,
  player,
  onNext,
}: {
  fixture: FixtureDetail;
  reason: string | null;
  zone: string;
  player: { name: string; color: ReturnType<typeof personColorOf> } | null;
  onNext: () => void;
}) {
  const styles = useStyles();
  const theme = useTheme();
  const router = useRouter();
  const title = fixture.away
    ? `${fixture.home.teamName} vs ${fixture.away.teamName}`
    : fixture.home.teamName;
  const place = venueOf(fixture)?.resources[0]?.name ?? null;
  const was = [
    fixture.scheduledStart ? `Was ${formatTime(fixture.scheduledStart, zone)}` : null,
    place,
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <View
      style={[elevation(theme, 'raised'), styles.card]}
      accessible={false}
      testID="home-cancelled"
    >
      <View style={styles.cancelHead} accessible accessibilityLabel={`Canceled: ${title}`}>
        <Icon name="thunderstorm" size={22} color={theme.colors.primaryText} />
        <Text style={styles.cancelHeadText}>✕ Canceled</Text>
      </View>
      <View style={styles.body}>
        <View style={styles.cancelRow}>
          {player ? (
            <Avatar name={player.name} personColor={player.color} size="lg" decorative />
          ) : null}
          <View style={styles.cancelWords}>
            <Text variant="headline" style={styles.struck}>
              {title}
            </Text>
            {was ? (
              <Text variant="footnote" tone="muted">
                {was}
              </Text>
            ) : null}
          </View>
        </View>
        <Text variant="callout">
          {reason ??
            "You don't need to come. If the league sets a new date, it will appear in Calendar."}
        </Text>
        <View style={styles.cancelButtons}>
          <View style={styles.cancelButton}>
            <Button
              label="Message coach"
              variant="secondary"
              block
              onPress={() =>
                router.push({
                  pathname: '/messages/coach',
                  params: { fixtureId: fixture.id },
                } as Href)
              }
              testID="cancelled-message-coach"
            />
          </View>
          <View style={styles.cancelButton}>
            <Button label="See what's next" onPress={onNext} block testID="cancelled-next" />
          </View>
        </View>
      </View>
    </View>
  );
}

const useStyles = makeStyles(({ colors, toneBackgrounds }) => ({
  card: {
    marginHorizontal: layout.gutter,
    borderRadius: radius.xl,
    ...continuousCorners,
    overflow: 'hidden',
  },
  photo: { position: 'relative' },
  art: { height: 196 },
  // One row while both fit; a long status ("Registration pending: payment outstanding") goes under
  // the time, never over it.
  tags: {
    position: 'absolute',
    top: 14,
    left: 14,
    right: 14,
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 6,
  },
  pill: {
    height: 28,
    paddingHorizontal: spacing.md,
    borderRadius: radius.pill,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: colors.floodlight,
  },
  pillLive: { backgroundColor: colors.floodlight },
  pillDot: { width: 7, height: 7, borderRadius: radius.pill, backgroundColor: colors.onFloodlight },
  pillText: { ...fonts.bold, fontSize: 13, lineHeight: 18, color: colors.onFloodlight },
  scrim: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.xl,
    paddingBottom: 14,
    gap: 2,
    backgroundColor: colors.scrimEnd,
  },
  eyebrow: { ...fonts.semibold, fontSize: 13, lineHeight: 18, color: colors.onMediaMuted },
  title: { ...type.title1, color: colors.onMedia },
  body: { paddingHorizontal: spacing.lg, paddingTop: 14, paddingBottom: spacing.lg, gap: 14 },
  facts: { flexDirection: 'row', gap: 10 },
  fact: { flex: 1, gap: 2 },
  factLabel: { ...fonts.semibold, fontSize: 12, lineHeight: 16, color: colors.textMuted },
  factValue: { ...tabular(type.title3), ...fonts.bold, color: colors.text },
  factSub: { ...type.footnote, color: colors.textMuted },
  actions: { flexDirection: 'row', gap: spacing.sm },
  action: { flex: 1 },
  blocked: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 10,
    paddingHorizontal: spacing.md,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.warningBorder,
    backgroundColor: toneBackgrounds.warning,
  },
  blockedText: { flex: 1, color: colors.text },
  bold: { ...fonts.bold, color: colors.warning },
  cancelHead: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    backgroundColor: colors.danger,
  },
  cancelHeadText: { ...fonts.bold, fontSize: 19, lineHeight: 24, color: colors.primaryText },
  cancelRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
  cancelWords: { flex: 1, gap: 2 },
  // Handoff M 3g: "Message coach" (M 4d, proposed) beside "See what's next".
  cancelButtons: { flexDirection: 'row', gap: spacing.sm },
  cancelButton: { flex: 1 },
  struck: { textDecorationLine: 'line-through' },
}));
