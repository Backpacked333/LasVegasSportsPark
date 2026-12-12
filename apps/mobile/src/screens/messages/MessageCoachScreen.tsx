/**
 * Handoff M 4d Message the coach (from "Message the coach" on Game day M 1i, or a cancelled game's
 * card M 3g; ADR-008 visual system v2). SPK-COMMS-010, **Proposed** (PA-12; decision records
 * DEC-108 to DEC-110): a conversation between an adult of the family and the coach of a team the
 * family plays on, through the park.
 *
 * - `GET /v1/message-contexts?fixtureId=` (or `teamEntryId=`) says whom this account may write to
 *   and about whom: the coach is whoever holds the team's coach role, read by the API, never an id
 *   this screen supplies. With two children on the team the person picks whom it is about.
 * - The conversation starts with the event it is about: the game's card, which the first message
 *   carries. A cancelled game is marked ✕ in words.
 * - Quick replies ("{child} will be late", "Thank you!", "Who has the ball?") send at once.
 *   Messages on their way, "Read", withdrawing and "Going" on an event card are `ThreadView`'s.
 * - While the organization has "Messages with the coach" turned off, the screen says so in the
 *   app's turned-off state, keeps what was already written readable, and offers "Write to the
 *   desk". Nothing is drawn as a mock.
 * - "Text them" is not offered: SMS is a **Pending decision** (DEC-020, DEC-062).
 */
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useState } from 'react';
import { View } from 'react-native';
import { usePermissions } from '../../api/permissions';
import { useApiQuery } from '../../api/useApiQuery';
import { holds, useHousehold } from '../../features/home/household';
import { ThreadView, type GoingPerson } from '../../features/messages/ThreadView';
import { RequireSession } from '../../session/RequireSession';
import { Button } from '../../ui/Button';
import { CapabilityGate } from '../../ui/CapabilityGate';
import { QueryBoundary } from '../../ui/QueryBoundary';
import { Screen } from '../../ui/Screen';
import { SegmentedControl } from '../../ui/SegmentedControl';
import { makeStyles, spacing } from '../../ui/theme';

export const COACH_MESSAGING = 'coach_messaging' as const;

/** The quick replies of the design, with the child's name. */
export function quickReplies(childName: string | null): string[] {
  return [
    childName ? `${childName} will be late` : "We'll be late",
    'Thank you!',
    'Who has the ball?',
  ];
}

/** "Coach Ana Ruiz", "Coach Ana Ruiz and Coach Ben Ortiz", or "The coach" when none is named. */
export function coachTitle(coaches: readonly { displayName: string }[]): string {
  if (coaches.length === 0) return 'The coach';
  return coaches.map((coach) => `Coach ${coach.displayName}`).join(' and ');
}

export interface MessageCoachProps {
  fixtureId: string | null;
  /** Without a game: the team the conversation is with (a notice about the conversation). */
  teamEntryId?: string | null;
  /** Whom the conversation is about, when the link names them. */
  subjectPersonId?: string | null;
}

function Conversation({
  fixtureId,
  teamEntryId = null,
  subjectPersonId = null,
}: MessageCoachProps) {
  const styles = useStyles();
  const router = useRouter();
  const permissions = usePermissions();
  const { people } = useHousehold();
  const contexts = useApiQuery({
    path: '/message-contexts',
    request: { query: fixtureId ? { fixtureId } : { teamEntryId: teamEntryId ?? '' } },
    enabled: !!fixtureId || !!teamEntryId,
  });
  const [chosen, setChosen] = useState<string | null>(subjectPersonId);
  const on = permissions.isCapabilityEnabled(COACH_MESSAGING) === true;
  const desk = (
    <View style={styles.desk}>
      <Button
        label="Write to the desk"
        variant="secondary"
        onPress={() => router.push('/support')}
        testID="message-desk"
      />
    </View>
  );

  return (
    <QueryBoundary
      query={contexts}
      label="messages"
      hideUpdated
      isEmpty={(data) => data.items.length === 0}
      empty={{
        title: 'No coach to write to here',
        description:
          'You can write to the coach of a team you or your child plays on. For anything else, write to the front desk.',
        actionLabel: 'Write to the desk',
        onAction: () => router.push('/support'),
      }}
    >
      {(data) => {
        const context =
          data.items.find((item) => item.subject.personId === chosen) ?? data.items[0];
        if (!context) return null;
        const person = people.find((p) => p.id === context.subject.personId);
        const self = person?.self === true;
        const given = person?.givenName ?? context.subject.displayName;
        const going: GoingPerson[] = [
          {
            personId: context.subject.personId,
            name: given,
            self,
            mayAnswer: self || holds(person, 'register'),
          },
        ];
        const noCoach = context.coaches.length === 0;
        const first = context.coaches[0];
        return (
          <ThreadView
            testID="message-coach"
            title={coachTitle(context.coaches)}
            subtitle={self ? context.contextName : `${context.contextName} · about ${given}`}
            avatarId={first?.personId}
            avatarName={first?.displayName}
            kind="direct"
            viewerSide="family"
            threadId={context.directThreadId}
            target={{
              threadId: context.directThreadId,
              open: {
                kind: 'direct',
                contextType: context.contextType,
                contextId: context.contextId,
                subjectPersonId: context.subject.personId,
              },
            }}
            canPost={on && context.canMessageCoach}
            closedReason={
              on && noCoach ? 'This team has no coach to write to yet. Write to the desk.' : null
            }
            maxBodyLength={context.maxBodyLength}
            pendingAbout={context.about}
            quick={quickReplies(self ? null : given)}
            goingPeople={going}
            placeholder={first ? `Message ${first.displayName}` : 'Message the coach'}
            emptyText={
              on
                ? 'No messages yet. Write to the coach below.'
                : 'No messages in this conversation.'
            }
            top={
              <>
                {on ? null : desk}
                {on && noCoach ? desk : null}
                {data.items.length > 1 ? (
                  <SegmentedControl
                    label="Who the conversation is about"
                    pattern="radio"
                    segments={data.items.map((item) => ({
                      value: item.subject.personId,
                      label:
                        people.find((p) => p.id === item.subject.personId)?.label ??
                        item.subject.displayName,
                    }))}
                    value={context.subject.personId}
                    onChange={setChosen}
                    testID="message-about-person"
                  />
                ) : null}
              </>
            }
          />
        );
      }}
    </QueryBoundary>
  );
}

export function MessageCoachScreen(props: MessageCoachProps) {
  return (
    <Screen scroll={false}>
      <RequireSession what="messages">
        <CapabilityGate
          capability={COACH_MESSAGING}
          whenOff="notice"
          stillAvailable="What was already written stays readable here."
        >
          <Conversation {...props} />
        </CapabilityGate>
      </RequireSession>
    </Screen>
  );
}

/** Route entry: `/messages/coach?fixtureId=<id>` (opaque ids only, §4.14). */
export function MessageCoachRoute() {
  const { fixtureId, teamEntryId, person } = useLocalSearchParams<{
    fixtureId?: string;
    teamEntryId?: string;
    person?: string;
  }>();
  return (
    <MessageCoachScreen
      fixtureId={typeof fixtureId === 'string' ? fixtureId : null}
      teamEntryId={typeof teamEntryId === 'string' ? teamEntryId : null}
      subjectPersonId={typeof person === 'string' ? person : null}
    />
  );
}

const useStyles = makeStyles(() => ({
  desk: { alignItems: 'flex-start', gap: spacing.sm },
}));
