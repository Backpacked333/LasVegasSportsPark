/**
 * "Team chat" of Game day (handoff M 1i; SPK-COMMS-010 **Proposed**, PA-12): the team's thread as a
 * family reads it. The coach posts to everyone; a family's answer goes to the coach only and says
 * so ("Only the coach sees this"), under the post it answers. An event card on a post answers
 * "Going" in place with the existing availability command.
 *
 * - `GET /v1/message-contexts?teamEntryId=` names the team's thread, the coach and whom this
 *   account acts for on the team; the answer is written in the family's own conversation with the
 *   coach (`replyToMessageId`), opened on the first answer.
 * - Turned off (the organization's "Messages with the coach" switch): the app's turned-off state,
 *   with what was already posted still readable.
 * - Polls are not built.
 */
import { useLocalSearchParams, useRouter } from 'expo-router';
import { usePermissions } from '../../api/permissions';
import { useApiQuery } from '../../api/useApiQuery';
import { holds, useHousehold } from '../../features/home/household';
import { ThreadView, type GoingPerson } from '../../features/messages/ThreadView';
import { RequireSession } from '../../session/RequireSession';
import { CapabilityGate } from '../../ui/CapabilityGate';
import { QueryBoundary } from '../../ui/QueryBoundary';
import { Screen } from '../../ui/Screen';
import { COACH_MESSAGING, coachTitle } from './MessageCoachScreen';

function TeamChat({ teamEntryId }: { teamEntryId: string | null }) {
  const router = useRouter();
  const permissions = usePermissions();
  const { people } = useHousehold();
  const contexts = useApiQuery({
    path: '/message-contexts',
    request: { query: { teamEntryId: teamEntryId ?? '' } },
    enabled: !!teamEntryId,
  });
  const on = permissions.isCapabilityEnabled(COACH_MESSAGING) === true;
  return (
    <QueryBoundary
      query={contexts}
      label="team chat"
      hideUpdated
      isEmpty={(data) => data.items.length === 0}
      empty={{
        title: 'No team chat here',
        description: 'Team chat is for the teams you or your child plays on.',
        actionLabel: 'Back to Home',
        onAction: () => router.replace('/'),
      }}
    >
      {(data) => {
        const context = data.items[0];
        if (!context) return null;
        // Every person of the household on this team can be answered for on an event card.
        const going: GoingPerson[] = data.items.map((item) => {
          const person = people.find((p) => p.id === item.subject.personId);
          return {
            personId: item.subject.personId,
            name: person?.givenName ?? item.subject.displayName,
            self: person?.self === true,
            mayAnswer: person?.self === true || holds(person, 'register'),
          };
        });
        return (
          <ThreadView
            testID="team-chat"
            title={context.contextName}
            subtitle={`Team chat · ${coachTitle(context.coaches)}`}
            kind="team"
            viewerSide="family"
            threadId={context.teamThreadId}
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
            maxBodyLength={context.maxBodyLength}
            goingPeople={going}
            placeholder="Write to the coach"
            emptyText="The coach has not posted to the team yet."
          />
        );
      }}
    </QueryBoundary>
  );
}

export function TeamChatScreen({ teamEntryId }: { teamEntryId: string | null }) {
  return (
    <Screen scroll={false}>
      <RequireSession what="team chat">
        <CapabilityGate
          capability={COACH_MESSAGING}
          subject="Team chat"
          whenOff="notice"
          stillAvailable="What was already posted stays readable here."
        >
          <TeamChat teamEntryId={teamEntryId} />
        </CapabilityGate>
      </RequireSession>
    </Screen>
  );
}

/** Route entry: `/messages/team?teamEntryId=<id>` (an opaque id only, §4.14). */
export function TeamChatRoute() {
  const { teamEntryId } = useLocalSearchParams<{ teamEntryId?: string }>();
  return <TeamChatScreen teamEntryId={typeof teamEntryId === 'string' ? teamEntryId : null} />;
}
