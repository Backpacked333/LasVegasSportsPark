/**
 * SCR-C-31 Family and permissions (SPK-IAM-001, SPK-IAM-003, SPK-IAM-004, SPK-IAM-005,
 * SPK-IAM-006, SPK-ENTRY-007, DEC-004, POL-023; pickup DEC-005, DEC-075).
 *
 * - People you manage: for each person this account may act for (`GET /v1/me` authorities, plus
 *   anyone over whom it holds a paused or later grant), the six permissions one by one as the API
 *   states them, with each grant's dates, source and "Under review" from a disputed-access review
 *   (`GET /v1/me/access-grants?direction=held`). Names through `GET /v1/person-names` (names only).
 *   From each person: invite a second guardian or a delegate with explicit permissions
 *   (InviteAdultForm), and give up a permission one holds (GiveUpPermission, offered when
 *   `GET /v1/me/permissions` lists `identity.revoke_access`; the API re-checks).
 * - Households (`GET /v1/me/households`): grouping only, never authority (§4.5); create one and
 *   add people held with `view` to one, when `GET /v1/me/permissions` lists the actions.
 * - Invitations sent (`GET /v1/me/invitations?direction=sent`) with their state; withdraw an open
 *   one.
 * - Who can act for you (`GET /v1/me/access-grants?direction=over_me`).
 * - Claim a record the front desk entered (SPK-IAM-002).
 * - Care notes (CareNotes.tsx; §1.7, SPK-DISC-005): one's own and, for each person held with
 *   `view`, theirs; operational notes only (an allergy, a care instruction), never medical advice.
 *   Read only when opened (every read is audited); adding and retiring for oneself and for holders
 *   of `complete_forms`.
 *
 * "Add a child" opens M 3h (`/people/new`): the API lets an adult create a child record and become
 * its guardian (SPK-IAM-001 self-service, under the engineering defaults DEC-004 leaves in place),
 * so the screen no longer sends the family to the desk for it (family walkthrough issue 19).
 * What other adults may do for a child is on the child's page, opened from here by a parent or
 * guardian ("See who has access"). Pickup is spoken of only while staff check who collects a child
 * (`supervised_pickup`, DEC-075). Pending decision, shown as such: ending the access of an adult who
 * acts for you (DEC-089).
 *
 * Layout (PA-11, ADR-008 visual system v2): person cards first (avatar, name, the permissions
 * one by one, then "Invite an adult", care notes and giving up a permission); "Invite an adult"
 * opens its form in a `Sheet`. Then your care notes, family groups (the API's households),
 * invitations you sent, who can act for you and claiming a record. What waits on a decision is
 * last, each in plain words (`src/copy/pending.ts`) with its codes in "Details for support". The
 * empty state has the family illustration. Pull to refresh reads everything again.
 *
 * States: loading; empty (no family members); ready; validation failure (form fields, API
 * VALIDATION_FAILED); permission restriction (a permission the parent does not hold cannot be
 * passed on; PARTICIPANT_AUTHORITY_REQUIRED shown with its reason; a grant paused by a review shows
 * "Under review"); stale version (STALE_REVISION on withdrawing an invitation or giving up a
 * permission reloads the list as it is now; data refetches on return to the app); offline (changes
 * disabled, cached data with age); processing; success (grants listed as they now stand,
 * invitation "Open until <date>"); partial completion: each section loads and fails on its own,
 * with its code and "Try again"; recovery required: not applicable, a failed command shows "Try
 * again" under the same key.
 */
import { useQueryClient } from '@tanstack/react-query';
import { useRouter, type Href } from 'expo-router';
import { useRef, useState } from 'react';
import { View } from 'react-native';
import { usePermissions } from '../../api/permissions';
import { usePersonNames, type PersonNameEntry } from '../../api/person-names';
import { useSupervisedPickup } from '../../api/supervised-pickup';
import { useApiPages } from '../../api/useApiPages';
import { illustrations } from '../../artwork/manifest';
import { useLinkSecret } from '../../links/useLinkSecret';
import { RequireSession } from '../../session/RequireSession';
import { Button } from '../../ui/Button';
import { EmptyState } from '../../ui/EmptyState';
import { LoadMore } from '../../ui/LoadMore';
import { QueryBoundary, QueryErrorView } from '../../ui/QueryBoundary';
import { Screen } from '../../ui/Screen';
import { Section } from '../../ui/Section';
import { Sheet } from '../../ui/Sheet';
import { StateView } from '../../ui/StateView';
import { Text } from '../../ui/Text';
import { layout, spacing } from '../../ui/theme';
import {
  personDisplayName,
  useMe,
  useSpokenPermissions,
  type Authority,
  type MeData,
} from '../account/components/account-data';
import { ClaimForm } from '../account/components/ClaimForm';
import { PersonAccessCard } from '../account/components/PersonAccess';
import { AccessOverMeSection } from './AccessOverMeSection';
import { CareNotes } from './CareNotes';
import { GiveUpPermission } from './GiveUpPermission';
import {
  grantKey,
  HELD_GRANTS_REQUEST,
  isCurrentGrant,
  managedPeople,
  type GrantView,
} from './grants';
import { HouseholdsSection, type HouseholdCandidate } from './HouseholdsSection';
import { InviteAdultForm } from './InviteAdultForm';
import { SentInvitationsSection } from './SentInvitationsSection';

export function FamilyScreen() {
  const queryClient = useQueryClient();
  const [refreshing, setRefreshing] = useState(false);
  // Pull to refresh: every read on the screen again.
  const refresh = () => {
    setRefreshing(true);
    void queryClient.refetchQueries({ type: 'active' }).finally(() => setRefreshing(false));
  };
  return (
    <Screen onRefresh={refresh} refreshing={refreshing}>
      <Text variant="body" tone="muted" style={styles.intro}>
        Each permission is separate: allowing one never allows another.
      </Text>
      <RequireSession what="your family">
        <FamilyContent />
      </RequireSession>
    </Screen>
  );
}

function FamilyContent() {
  const router = useRouter();
  const me = useMe();
  return (
    <QueryBoundary
      query={me}
      label="your family"
      empty={{ title: 'No account details', description: '' }}
      unavailableOffline={[
        'inviting someone',
        'withdrawing an invitation',
        'giving up a permission',
        'claiming a record',
      ]}
    >
      {(data) =>
        data.person ? (
          <FamilyBody me={data} />
        ) : (
          <StateView
            variant="unavailable"
            title="Finish setting up first"
            description="Family access is shown once your account is linked to your participant record."
            actionLabel="Go to account setup"
            onAction={() => router.push('/onboarding')}
          />
        )
      }
    </QueryBoundary>
  );
}

/**
 * People this account may add to a household it belongs to: those it holds `view` over now
 * (`GET /v1/me` authorities), named by the API (identity.add_household_member; the API re-checks).
 */
export function householdCandidates(
  me: MeData,
  names: ReadonlyMap<string, PersonNameEntry>,
): HouseholdCandidate[] {
  const out: HouseholdCandidate[] = [];
  for (const authority of me.authorities) {
    if (!authority.permissions.includes('view')) continue;
    const entry = names.get(authority.subjectPersonId);
    if (entry?.state !== 'ready') continue;
    out.push({ personId: authority.subjectPersonId, name: personDisplayName(entry.name) });
  }
  return out;
}

function nameOf(entry: PersonNameEntry | undefined): string {
  switch (entry?.state) {
    case 'ready':
      return personDisplayName(entry.name);
    case 'unavailable':
      return 'Name not available to you';
    case 'error':
      return `Name could not be loaded (${entry.error.code})`;
    default:
      return 'Loading name…';
  }
}

function FamilyBody({ me }: { me: MeData }) {
  const router = useRouter();
  const claimToken = useLinkSecret('claim');
  const held = useApiPages({
    path: '/me/access-grants',
    request: HELD_GRANTS_REQUEST,
    keyOf: grantKey,
  });
  const permissions = usePermissions();
  const pickup = useSupervisedPickup();
  // Offered only when the API lists the action for this account; it re-checks every request.
  // Unknown (undefined, still loading) and not listed (null) both offer nothing.
  const mayGiveUp = Boolean(permissions.actionPermission('identity.revoke_access'));
  const people = managedPeople(me, held.data);
  const names = usePersonNames(people.map((p) => p.subjectPersonId));
  return (
    <View>
      <Section title="People you manage" variant="plain">
        {people.length === 0 ? (
          <EmptyState
            source={illustrations['empty-family']}
            title="No family members yet"
            message="Children and other people you manage appear here once a guardian relationship is recorded for your account. If the front desk gave you a claim code, enter it below."
            testID="family-empty"
          />
        ) : (
          <View accessibilityRole="list" style={styles.people}>
            {people.map((authority, index) => {
              const entry = names.get(authority.subjectPersonId);
              const grants = held.data?.filter(
                (g) => g.subjectPersonId === authority.subjectPersonId,
              );
              // Who may only collect a child reads no names, but their own permission says for whom.
              const granted =
                entry?.state === 'unavailable'
                  ? grants?.find((g) => g.subjectDisplayName)?.subjectDisplayName
                  : null;
              return (
                <ManagedPerson
                  key={authority.subjectPersonId}
                  authority={authority}
                  index={index}
                  name={granted ?? nameOf(entry)}
                  subject={granted ?? (entry?.state === 'ready' ? nameOf(entry) : 'this person')}
                  grants={grants}
                  mayGiveUp={mayGiveUp}
                />
              );
            })}
          </View>
        )}
        {held.error && held.data === undefined ? (
          <View testID="grants-error">
            <Text variant="body" tone="muted">
              The dates and review state of your permissions could not be loaded. What you may do
              now is shown above.
            </Text>
            <QueryErrorView error={held.error} onRetry={() => void held.refetch()} />
          </View>
        ) : null}
        <LoadMore pages={held} label="permissions" />
      </Section>
      <OwnCareNotes personId={me.person?.id ?? null} />
      <HouseholdsSection candidates={householdCandidates(me, names)} />
      <SentInvitationsSection />
      <AccessOverMeSection />
      <Section title="Claim a record from the front desk" variant="plain">
        <ClaimForm
          key={claimToken ?? 'typed'}
          initialToken={claimToken}
          intro="If the front desk registered your child, enter the claim code they gave you. You become guardian with exactly the permissions on the claim, and no second record is made."
        />
      </Section>
      <Section title="Add a child" variant="plain">
        <Text variant="body" tone="muted">
          A child you add becomes yours to manage, with every permission, and joins your family
          group.
        </Text>
        <Button
          label="Add a child"
          variant="secondary"
          onPress={() => router.push('/people/new' as Href)}
          testID="family-add-child"
        />
      </Section>
      {pickup ? (
        <Section title="Ask the front desk" variant="plain">
          <Text variant="body" tone="muted" testID="family-pickup">
            To let another adult pick up your child, invite them from the child&apos;s card and
            choose Collect, or ask the front desk.
          </Text>
        </Section>
      ) : null}
    </View>
  );
}

/** "Your care notes": the signed-in person's own (allowSelf; recording too). */
function OwnCareNotes({ personId }: { personId: string | null }) {
  const [open, setOpen] = useState(false);
  if (!personId) return null;
  return (
    <Section title="Your care notes" variant="plain">
      <Button
        label={open ? 'Hide your care notes' : 'Show your care notes'}
        variant="secondary"
        onPress={() => setOpen((o) => !o)}
        accessibilityHint="Allergies and care instructions staff need; reading them is recorded"
      />
      {open ? <CareNotes personId={personId} personName="you" canManage /> : null}
    </Section>
  );
}

/** The sheet's title; the button names the person ("Invite an adult for Sam Morgan"). */
export const INVITE_ADULT_TITLE = 'Invite an adult';

function ManagedPerson({
  authority,
  index,
  name,
  subject,
  grants,
  mayGiveUp,
}: {
  authority: Authority;
  index: number;
  /** The heading: the name, or why it is not shown. */
  name: string;
  /** The name in sentences ("Invite an adult for Sam Morgan"), or "this person". */
  subject: string;
  grants: GrantView[] | undefined;
  mayGiveUp: boolean;
}) {
  const router = useRouter();
  const [open, setOpen] = useState<'invite' | 'give-up' | 'care' | null>(null);
  const inviteButton = useRef<View>(null);
  const mayViewCare = authority.permissions.includes('view');
  // Every grant not withdrawn or ended can be given up (the API refuses only a revoked one).
  const current = (grants ?? []).filter(isCurrentGrant);
  const spoken = useSpokenPermissions()(current.map((g) => g.permission));
  const givable = current.filter((g) => spoken.includes(g.permission));
  // The API answers who else has access to a parent or guardian only (SPK-IAM-003).
  const guardian = mayViewCare && givable.some((g) => g.relationshipKind === 'guardian');
  // Only a parent or guardian passes permissions on (SPK-IAM-004); offered until the grants say no.
  const mayInvite = grants === undefined || givable.some((g) => g.relationshipKind === 'guardian');
  return (
    <View>
      <PersonAccessCard authority={authority} index={index} name={name} grants={grants}>
        {open === null || open === 'invite' ? (
          <View style={styles.action}>
            {authority.permissions.length > 0 && mayInvite ? (
              <View ref={inviteButton}>
                <Button
                  label={`${INVITE_ADULT_TITLE} for ${subject}`}
                  icon="person_add"
                  onPress={() => setOpen('invite')}
                />
              </View>
            ) : null}
            {mayViewCare ? (
              <Button
                label={`Care notes for ${subject}`}
                variant="secondary"
                onPress={() => setOpen('care')}
                accessibilityHint="Allergies and care instructions staff need; reading them is recorded"
              />
            ) : null}
            {guardian ? (
              <Button
                label={`See who has access to ${subject}`}
                variant="secondary"
                onPress={() =>
                  router.push({
                    pathname: '/people/[id]',
                    params: { id: authority.subjectPersonId },
                  } as Href)
                }
              />
            ) : null}
            {mayGiveUp && givable.length > 0 ? (
              <Button
                label={`Give up a permission for ${subject}`}
                variant="secondary"
                onPress={() => setOpen('give-up')}
              />
            ) : null}
          </View>
        ) : null}
        {open === 'care' ? (
          <View>
            <CareNotes
              personId={authority.subjectPersonId}
              personName={subject}
              canManage={authority.permissions.includes('complete_forms')}
            />
            <Button label="Close care notes" variant="secondary" onPress={() => setOpen(null)} />
          </View>
        ) : null}
        {open === 'give-up' ? (
          <GiveUpPermission personName={subject} grants={givable} onClose={() => setOpen(null)} />
        ) : null}
      </PersonAccessCard>
      <Sheet
        open={open === 'invite'}
        onClose={() => setOpen(null)}
        title={INVITE_ADULT_TITLE}
        returnFocusTo={inviteButton}
      >
        {open === 'invite' ? (
          <InviteAdultForm
            subjectPersonId={authority.subjectPersonId}
            subjectName={subject}
            heldPermissions={authority.permissions}
            onClose={() => setOpen(null)}
          />
        ) : null}
      </Sheet>
    </View>
  );
}

const styles = {
  intro: { paddingHorizontal: layout.gutter, paddingTop: spacing.sm },
  people: { gap: spacing.md },
  action: { paddingTop: spacing.sm, gap: spacing.sm },
} as const;
