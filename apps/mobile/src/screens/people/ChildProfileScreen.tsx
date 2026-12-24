/**
 * Handoff M 3e Child profile (from You › a child; INTERACTIONS 2f row 1; SPK-IAM-003, SPK-REG-011,
 * SPK-ENTRY-007, §4.14; ADR-008 visual system v2, **Proposed**):
 *
 * - A ring in the child's person colour (the same as the who chips and Calendar) around their
 *   initials. The API stores no photos, so none is offered (SPK-UX-011). The name, age, birth date and their colour in
 *   words (`GET /v1/people/{id}`). Edit changes the name and birth date
 *   (`PATCH /v1/people/{id}` with the record's revision; STALE_REVISION reloads) and, while the
 *   organization has the `person_colours` capability on (SPK-IAM-008 **Proposed**, amendment
 *   PA-21, DEC-125), the child's colour: one of the five person colours, the ones siblings have
 *   faded and named, stored with the child and used everywhere their dot or ring is drawn.
 * - Activities: the child's registrations (`GET /v1/enrollments?participantPersonId=`), each with
 *   its kind stripe and when, and their waitlist places (`GET /v1/me/waitlist-entries`, "#1 in
 *   line"); a row opens the registration.
 * - Forms: the first form that needs signing or ends soon (`GET /v1/people/{id}/waivers`), "▲ Ends
 *   Dec 3 · renew" with Renew (the Sign sheet), else "✓ Signed".
 * - Care notes: a one-line summary (`GET /v1/people/{id}/care-notes`; protected, every read
 *   logged, so read only here where the parent asked to see the child) opening the editor (M 5c).
 * - Emergency contact (`EmergencyContactsRow`, SPK-IAM-001): who to call when no parent answers.
 * - Who can pick up, only while staff check who collects a child (`supervised_pickup`, DEC-075):
 *   whether this parent holds the `collect` permission over the child (their own grants, from
 *   `GET /v1/me`), and for a parent or guardian the other adults who do too.
 * - Who has access (`ChildAccess`): what each other adult may do for the child, for a parent or
 *   guardian (`GET /v1/me/access-grants?direction=over_my_children`), with Remove for an adult they
 *   invited and "Ask staff to change this" for anybody else. The staff read of everything about
 *   the child (`GET /v1/people/{id}/authority`) is never asked for (tour issue 10).
 * - Coach feedback (SCR-C-37): a row opening `/youth-feedback`, while youth progression is on or
 *   once something was shared for this child (`GET /v1/me/youth-feedback`).
 * - The header names the child (the route sets the stack title from the record).
 */
import type { Schema } from '@sportspark/api-client';
import { useQueryClient } from '@tanstack/react-query';
import { Stack, useLocalSearchParams, useRouter, type Href } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { Pressable, View } from 'react-native';
import { usePermissions } from '../../api/permissions';
import { useSupervisedPickup } from '../../api/supervised-pickup';
import { useApiCommand } from '../../api/useApiCommand';
import { useApiQuery } from '../../api/useApiQuery';
import { holds, lacks, useHousehold } from '../../features/home/household';
import { SignSheet } from '../../features/waivers/SignSheet';
import { formatCalendarDate, waiverIsDue } from '../../features/waivers/waivers';
import { PERSON_COLOURS_CAPABILITY } from '../../features/today/queries';
import { formatDay } from '../../features/today/time';
import { useNow } from '../../providers/AppProviders';
import { RequireSession } from '../../session/RequireSession';
import { Avatar } from '../../ui/Avatar';
import { Button } from '../../ui/Button';
import { CommandError } from '../../ui/CommandError';
import { DateField } from '../../ui/DateField';
import { TextField } from '../../ui/Field';
import { Icon } from '../../ui/Icon';
import { colourOfSlot, personColorOf, type PersonColourKey } from '../../ui/person-colors';
import { PersonColourPicker } from '../../ui/PersonColourPicker';
import { QueryBoundary } from '../../ui/QueryBoundary';
import { Screen } from '../../ui/Screen';
import { Sheet } from '../../ui/Sheet';
import { Text } from '../../ui/Text';
import {
  elevation,
  fonts,
  layout,
  makeStyles,
  MIN_TOUCH_SIZE,
  radius,
  spacing,
  type,
  useTheme,
} from '../../ui/theme';
import { peopleRoutes } from '../account/YouHub';
import { coloursInUse } from './AddChildScreen';
import { ChildAccessList, collectorsAmong, useChildAccess } from './ChildAccess';
import { careSummary } from './care-notes-model';
import { EmergencyContactsRow } from './EmergencyContactsRow';

type Person = Schema<'Person'>;
type PersonWaiver = Schema<'PersonWaiver'>;

/** Whole years on `today` for a birth date. */
export function ageOn(birth: string, today: Date): number {
  const [y, m, d] = birth.split('-').map(Number) as [number, number, number];
  const ty = today.getUTCFullYear();
  const beforeBirthday =
    today.getUTCMonth() + 1 < m || (today.getUTCMonth() + 1 === m && today.getUTCDate() < d);
  return ty - y - (beforeBirthday ? 1 : 0);
}

/** "Mar 14, 2018". */
export function birthWords(birth: string): string {
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(`${birth}T12:00:00Z`));
}

/**
 * The form to show on the profile: one to sign first, else the one ending soonest. One nobody
 * needs yet (`waiverIsDue`) is not shown.
 */
export function formToShow(all: readonly PersonWaiver[]): PersonWaiver | null {
  const waivers = all.filter((w) => w.status === 'current' || waiverIsDue(w));
  const toSign = waivers.find((w) => w.status !== 'current' && w.currentVersion !== null);
  if (toSign) return toSign;
  return (
    [...waivers]
      .filter((w) => w.validUntil)
      .sort((a, b) => (a.validUntil ?? '').localeCompare(b.validUntil ?? ''))[0] ??
    waivers[0] ??
    null
  );
}

function ProfileCard({ children, testID }: { children: React.ReactNode; testID: string }) {
  const theme = useTheme();
  const styles = useStyles();
  return (
    <View style={[elevation(theme, 'card'), styles.card]} testID={testID}>
      {children}
    </View>
  );
}

function EditSheet({
  person,
  open,
  onClose,
  colour,
}: {
  person: Person;
  open: boolean;
  onClose: () => void;
  /**
   * The colour choice, offered only while the organization has person colours on (SPK-IAM-008
   * **Proposed**, PA-21): the colour shown for the child now and who else has each colour.
   */
  colour: { shown: PersonColourKey; usedBy: Partial<Record<PersonColourKey, string[]>> } | null;
}) {
  const styles = useStyles();
  const queryClient = useQueryClient();
  const [given, setGiven] = useState(person.givenName);
  const [family, setFamily] = useState(person.familyName);
  const [birth, setBirth] = useState<string | null>(person.dateOfBirth);
  const [picked, setPicked] = useState<PersonColourKey | null>(null);
  const save = useApiCommand('patch', '/people/{id}', {
    invalidate: [['api', '/people/{id}'], ['api', '/me'], ['person-names']],
  });
  const submit = async () => {
    try {
      await save.submit({
        path: { id: person.id },
        body: {
          givenName: given.trim(),
          familyName: family.trim(),
          dateOfBirth: birth,
          // Sent only when the family picked one: the derived colour is never stored by itself.
          ...(colour && picked && picked !== person.colour ? { colour: picked } : {}),
          expectedRevision: person.revision,
        },
      });
      onClose();
    } catch {
      // Shown below.
    }
  };
  return (
    <Sheet
      open={open}
      onClose={onClose}
      title={`Edit ${person.givenName}`}
      locked={save.isProcessing}
    >
      <View style={styles.sheet}>
        <TextField label="First name" value={given} onChangeText={setGiven} />
        <TextField label="Last name" value={family} onChangeText={setFamily} />
        <DateField label="Birth date" value={birth} onChange={setBirth} />
        {colour ? (
          <PersonColourPicker
            label={`${person.givenName}'s colour in your calendar`}
            value={picked ?? colour.shown}
            onChange={setPicked}
            usedBy={colour.usedBy}
            disabled={save.isProcessing}
            testID="child-colour"
          />
        ) : null}
        <Button
          label="Save"
          block
          busy={save.isProcessing}
          disabled={!given.trim() || !family.trim()}
          onPress={() => void submit()}
        />
        {save.error ? (
          <CommandError
            error={save.error}
            onRetry={() => void submit()}
            onReload={() => {
              save.reset();
              void queryClient.invalidateQueries({ queryKey: ['api', '/people/{id}'] });
              onClose();
            }}
          />
        ) : null}
      </View>
    </Sheet>
  );
}

function Profile({ person }: { person: Person }) {
  const styles = useStyles();
  const theme = useTheme();
  const router = useRouter();
  const now = useNow();
  const { people, me } = useHousehold();
  const member = people.find((p) => p.id === person.id);
  const color = member ? personColorOf(theme, member.slot) : undefined;
  const [editing, setEditing] = useState(false);
  const [signing, setSigning] = useState(false);
  const renewRef = useRef<View>(null);

  const enrollments = useApiQuery({
    path: '/enrollments',
    request: { query: { participantPersonId: person.id, limit: 50 } },
  });
  const waitlists = useApiQuery({
    path: '/me/waitlist-entries',
    request: { query: { limit: 50 } },
  });
  const waivers = useApiQuery({
    path: '/people/{id}/waivers',
    request: { path: { id: person.id } },
  });
  const notes = useApiQuery({
    path: '/people/{id}/care-notes',
    request: { path: { id: person.id } },
  });

  // SCR-C-37: the coach's feedback, reached from the child it is about (family walkthrough issue
  // 5: no row opened it). Offered while the organization uses youth progression, or once anything
  // was shared with this family for this child (reads are never gated, DEC-016).
  const progressionOn = usePermissions().isCapabilityEnabled('youth_progression') === true;
  const feedback = useApiQuery({ path: '/me/youth-feedback' });
  const sharedForChild =
    (feedback.data?.assessments ?? []).filter((a) => a.participantPersonId === person.id).length +
    (feedback.data?.recommendations ?? []).filter((r) => r.participantPersonId === person.id)
      .length;

  useEffect(() => setEditing(false), [person.revision]);

  const active = (enrollments.data?.items ?? []).filter(
    (e) => e.status === 'confirmed' || e.status === 'pending',
  );
  const waiting = (waitlists.data?.items ?? []).filter(
    (w) => w.participantPersonId === person.id && w.status === 'waiting',
  );
  const form = waivers.data ? formToShow(waivers.data.waivers) : null;
  const formNeeds = form ? form.status !== 'current' && form.currentVersion !== null : false;
  const access = useChildAccess(person.id);
  // Said only while staff check who collects a child (DEC-075); otherwise nothing speaks of it.
  const pickup = useSupervisedPickup()
    ? pickupWords(person.givenName, holds(member, 'collect'), collectorsAmong(access.holders ?? []))
    : null;
  const age = person.dateOfBirth ? ageOn(person.dateOfBirth, now) : null;
  const colourWord = member ? colourOfSlot(member.slot) : null;
  const coloursOn = usePermissions().isCapabilityEnabled(PERSON_COLOURS_CAPABILITY) === true;
  const colourChoice =
    coloursOn && colourWord
      ? { shown: colourWord, usedBy: coloursInUse(people.filter((p) => p.id !== person.id)) }
      : null;
  const facts = [
    age !== null ? `${age} ${age === 1 ? 'year' : 'years'}` : null,
    person.dateOfBirth ? `born ${birthWords(person.dateOfBirth)}` : null,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <View testID="child-profile">
      {/* Changing the record needs `register` for the person (SPK-IAM-003): not offered without. */}
      {lacks(me.data, person.id, 'register') ? null : (
        <View style={styles.editRow}>
          <Pressable
            onPress={() => setEditing(true)}
            accessibilityRole="button"
            accessibilityLabel={`Edit ${person.givenName}'s details`}
            style={styles.link}
            testID="child-edit"
          >
            <Text style={styles.linkText}>Edit</Text>
          </Pressable>
        </View>
      )}
      <View style={styles.head}>
        <Avatar
          name={`${person.givenName} ${person.familyName}`}
          id={person.id}
          personColor={color}
          ring
          size={104}
          decorative
        />
        <Text style={styles.name} accessibilityRole="header">
          {`${person.givenName} ${person.familyName}`}
        </Text>
        <Text variant="callout" tone="muted">
          {facts}
          {colourWord && color ? (
            <>
              {facts ? ' · ' : ''}colour <Text style={{ color: color.accent }}>●</Text> {colourWord}
            </>
          ) : null}
        </Text>
      </View>

      <ProfileCard testID="child-activities">
        <View style={styles.cardHead}>
          <Text style={styles.cardTitle}>Activities</Text>
          <Text variant="footnote" tone="muted">{`${active.length + waiting.length} active`}</Text>
        </View>
        {active.map((e) => (
          <Pressable
            key={e.id}
            onPress={() => router.push(`/enrollments/${e.id}` as Href)}
            accessibilityRole="button"
            accessibilityLabel={`${e.offering?.name ?? 'Activity'}, ${e.status === 'pending' ? 'pending' : 'registered'}`}
            style={styles.activity}
          >
            <View
              style={[
                styles.stripe,
                {
                  backgroundColor:
                    e.offering?.kind === 'season'
                      ? theme.kindColors.league
                      : theme.kindColors.program,
                },
              ]}
            />
            <View style={styles.flex}>
              <Text style={styles.rowTitle}>{e.offering?.name ?? 'Activity'}</Text>
              {e.offering ? (
                <Text variant="footnote" tone="muted">
                  {offeringDates(e.offering.startsOn, e.offering.endsOn)}
                </Text>
              ) : null}
            </View>
            <Icon name="chevron_right" size={22} color={theme.colors.primary} />
          </Pressable>
        ))}
        {waiting.map((w) => (
          <View key={w.id} style={styles.activity} accessible>
            <View style={[styles.stripe, { backgroundColor: theme.colors.pending }]} />
            <View style={styles.flex}>
              <Text style={styles.rowTitle}>{w.offeringName ?? 'Waitlist'}</Text>
              <Text variant="footnote" tone="muted">
                {w.position ? `Waitlist · #${w.position} in line` : 'Waitlist'}
              </Text>
            </View>
          </View>
        ))}
        {active.length + waiting.length === 0 && enrollments.data ? (
          <Text variant="callout" tone="muted">
            Nothing yet. Find leagues, classes and camps in Explore.
          </Text>
        ) : null}
      </ProfileCard>

      <ProfileCard testID="child-records">
        {form ? (
          <View style={styles.record} ref={renewRef} collapsable={false}>
            <View
              style={[
                styles.recordIcon,
                { backgroundColor: theme.toneBackgrounds[formNeeds ? 'warning' : 'success'] },
              ]}
            >
              <Icon
                name="edit_document"
                size={20}
                color={formNeeds ? theme.colors.warning : theme.colors.success}
              />
            </View>
            <View style={styles.flex}>
              <Text style={styles.rowTitle}>{form.title}</Text>
              <Text
                variant="footnote"
                style={{ color: formNeeds ? theme.colors.warning : theme.colors.success }}
              >
                {formNeeds
                  ? `▲ ${form.validUntil ? `Ends ${formatCalendarDate(form.validUntil)} · renew` : 'To sign'}`
                  : `✓ Signed${form.validUntil ? ` until ${formatCalendarDate(form.validUntil)}` : ''}`}
              </Text>
            </View>
            {formNeeds ? (
              <Button
                label={form.acceptance ? 'Renew' : 'Sign'}
                variant="tonal"
                onPress={() => setSigning(true)}
                testID="child-renew"
              />
            ) : null}
          </View>
        ) : null}
        <Pressable
          onPress={() => router.push(peopleRoutes.careNotes(person.id))}
          accessibilityRole="button"
          accessibilityLabel={`Care notes. ${notes.data ? careSummary(notes.data.notes) : ''}`}
          style={[styles.record, form ? styles.divider : null]}
          testID="child-care-notes"
        >
          <View style={[styles.recordIcon, { backgroundColor: theme.toneBackgrounds.danger }]}>
            <Icon name="medical_information" size={20} color={theme.colors.danger} />
          </View>
          <View style={styles.flex}>
            <Text style={styles.rowTitle}>Care notes</Text>
            <Text variant="footnote" tone="muted" numberOfLines={1}>
              {notes.data ? careSummary(notes.data.notes) : ' '}
            </Text>
          </View>
          <Icon name="chevron_right" size={22} color={theme.colors.primary} />
        </Pressable>
        {holds(member, 'register') ? <EmergencyContactsRow personId={person.id} /> : null}
        {progressionOn || sharedForChild > 0 ? (
          <Pressable
            onPress={() => router.push('/youth-feedback' as Href)}
            accessibilityRole="button"
            accessibilityLabel={`Coach feedback. ${feedbackWords(sharedForChild)}`}
            style={[styles.record, styles.divider]}
            testID="child-feedback"
          >
            <View style={[styles.recordIcon, { backgroundColor: theme.colors.surface }]}>
              <Icon name="insights" size={20} color={theme.colors.text} />
            </View>
            <View style={styles.flex}>
              <Text style={styles.rowTitle}>Coach feedback</Text>
              <Text variant="footnote" tone="muted">
                {feedbackWords(sharedForChild)}
              </Text>
            </View>
            <Icon name="chevron_right" size={22} color={theme.colors.primary} />
          </Pressable>
        ) : null}
        {pickup !== null ? (
          <View
            style={[styles.record, styles.divider]}
            accessible
            accessibilityLabel={`Who can pick up: ${pickup}`}
            testID="child-pickup"
          >
            <View style={[styles.recordIcon, { backgroundColor: theme.colors.surface }]}>
              <Icon name="escalator_warning" size={20} color={theme.colors.text} />
            </View>
            <View style={styles.flex}>
              <Text style={styles.rowTitle}>Who can pick up</Text>
              <Text variant="footnote" tone="muted">
                {pickup}
              </Text>
            </View>
          </View>
        ) : null}
      </ProfileCard>

      {access.holders === null || access.holders.length > 0 ? (
        <ProfileCard testID="child-access">
          <View style={styles.cardHead}>
            <Text style={styles.cardTitle}>{`Who has access to ${person.givenName}`}</Text>
          </View>
          <QueryBoundary
            query={access.read}
            label="who has access"
            empty={{ title: 'Nobody else', description: '' }}
          >
            {() => (
              <ChildAccessList
                child={person}
                me={me.data?.person?.id ?? null}
                holders={access.holders ?? []}
                more={access.more}
              />
            )}
          </QueryBoundary>
        </ProfileCard>
      ) : null}

      <EditSheet
        person={person}
        open={editing}
        onClose={() => setEditing(false)}
        colour={colourChoice}
      />
      <SignSheet
        open={signing && form !== null}
        onClose={() => setSigning(false)}
        person={form ? { id: person.id, givenName: person.givenName, waiver: form } : null}
        siblings={[]}
        signerName={
          me.data?.person ? `${me.data.person.givenName} ${me.data.person.familyName}` : ''
        }
        onSigned={() => {
          // Signed: the sheet closes; the profile then reads "✓ Signed" (never a second Sign).
          setSigning(false);
          void waivers.refetch();
        }}
        returnFocusTo={renewRef}
      />
    </View>
  );
}

export function ChildProfileScreen({ personId }: { personId: string | undefined }) {
  const person = useApiQuery({
    path: '/people/{id}',
    request: { path: { id: personId ?? '' } },
    enabled: !!personId,
  });
  return (
    <Screen>
      <RequireSession what="this profile">
        <QueryBoundary
          query={person}
          label="the profile"
          empty={{ title: 'Not available', description: '' }}
        >
          {(data) => <Profile person={data} />}
        </QueryBoundary>
      </RequireSession>
    </Screen>
  );
}

/** Route entry: `/people/<id>` (an opaque id only). */
export function ChildProfileRoute() {
  const { id } = useLocalSearchParams<{ id?: string }>();
  const personId = typeof id === 'string' ? id : undefined;
  // The same read as the screen (one cache entry): the header names the child (tour issue 10).
  const person = useApiQuery({
    path: '/people/{id}',
    request: { path: { id: personId ?? '' } },
    enabled: !!personId,
  });
  return (
    <>
      <Stack.Screen options={{ title: person.data?.givenName ?? '' }} />
      <ChildProfileScreen personId={personId} />
    </>
  );
}

/** "2 shared with you", or "Nothing shared yet". */
export function feedbackWords(count: number): string {
  return count > 0 ? `${count} shared with you` : 'Nothing shared yet';
}

/**
 * An activity's dates: "Sat, Dec 12" for a one-day activity, else "Sat, Dec 12 to Sat, Feb 6"
 * (family walkthrough issue 21: "Sat, Dec 12 to Sat, Dec 12").
 */
export function offeringDates(startsOn: string, endsOn: string): string {
  const day = (d: string) => formatDay(`${d}T12:00:00Z`, 'UTC');
  return startsOn === endsOn ? day(startsOn) : `${day(startsOn)} to ${day(endsOn)}`;
}

/**
 * The pickup line: whether this adult may collect, the others a parent or guardian may see
 * (SPK-IAM-003), and how the list is changed.
 */
export function pickupWords(
  givenName: string,
  youCollect: boolean,
  others: readonly string[] = [],
): string {
  const named = [...(youCollect ? ['You'] : []), ...others];
  const who =
    named.length > 0
      ? `${named.length === 1 ? named[0] : `${named.slice(0, -1).join(', ')} and ${named.at(-1)}`} can pick up ${givenName}. `
      : '';
  return youCollect
    ? `${who}To let another adult pick up, invite them from Family with Collect. Managers can change this list too.`
    : `${who}Managers can change this list. Ask at the front desk.`;
}

const useStyles = makeStyles(({ colors }) => ({
  flex: { flex: 1, gap: 2 },
  editRow: { flexDirection: 'row', justifyContent: 'flex-end', paddingHorizontal: layout.gutter },
  link: { minHeight: MIN_TOUCH_SIZE, justifyContent: 'center' },
  linkText: { ...fonts.semibold, fontSize: 15, color: colors.primary },
  head: { alignItems: 'center', gap: spacing.xs, paddingHorizontal: layout.gutter },
  name: { ...type.title1, ...fonts.bold, color: colors.text, marginTop: spacing.sm },
  card: {
    marginHorizontal: layout.gutter,
    marginTop: spacing.lg,
    paddingHorizontal: 14,
    paddingVertical: spacing.sm,
    borderRadius: radius.lg,
  },
  cardHead: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingVertical: spacing.xs,
  },
  cardTitle: { ...fonts.bold, fontSize: 17, lineHeight: 22, color: colors.text },
  activity: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    minHeight: 56,
    borderTopWidth: 1,
    borderTopColor: colors.divider,
    paddingVertical: spacing.sm,
  },
  stripe: { width: 4, alignSelf: 'stretch', borderRadius: 4 },
  rowTitle: { ...fonts.bold, fontSize: 16, lineHeight: 21, color: colors.text },
  record: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    minHeight: 60,
    paddingVertical: spacing.sm,
  },
  divider: { borderTopWidth: 1, borderTopColor: colors.divider },
  recordIcon: {
    width: 38,
    height: 38,
    borderRadius: radius.sm,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sheet: { gap: spacing.md },
}));
