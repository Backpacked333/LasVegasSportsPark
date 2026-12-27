/**
 * A conversation opened by its id (the inbox notice "New message", whose subject is the
 * conversation; SPK-COMMS-010 **Proposed**, PA-12). `GET /v1/message-threads/{id}` says which
 * conversation it is and which side this account is on:
 *
 * - a family's conversation with the coach opens as M 4d (`MessageCoachScreen`) for that team and
 *   participant; the team's thread opens as Team chat;
 * - a person who coaches the team (a captain of an adult team signed in here) reads and answers the
 *   family in place, and posts to the whole team in the team's thread. The list of a coach's
 *   conversations is in the coach workspace of the staff app.
 *
 * A conversation this account is not part of answers "not available" (protected NOT_FOUND, §4.10).
 */
import { useLocalSearchParams } from 'expo-router';
import { usePermissions } from '../../api/permissions';
import { useApiQuery } from '../../api/useApiQuery';
import { ThreadView } from '../../features/messages/ThreadView';
import { useApp } from '../../providers/AppProviders';
import { RequireSession } from '../../session/RequireSession';
import { CapabilityGate } from '../../ui/CapabilityGate';
import { QueryBoundary } from '../../ui/QueryBoundary';
import { Screen } from '../../ui/Screen';
import { COACH_MESSAGING, MessageCoachScreen } from './MessageCoachScreen';
import { TeamChatScreen } from './TeamChatScreen';

function CoachSide({ threadId }: { threadId: string }) {
  const permissions = usePermissions();
  const thread = useApiQuery({
    path: '/message-threads/{id}',
    request: { path: { id: threadId } },
  });
  const on = permissions.isCapabilityEnabled(COACH_MESSAGING) === true;
  return (
    <QueryBoundary
      query={thread}
      label="messages"
      hideUpdated
      empty={{ title: 'No conversation', description: 'This conversation is not available.' }}
    >
      {(data) => (
        <ThreadView
          title={data.kind === 'team' ? data.contextName : (data.family?.displayName ?? 'A family')}
          subtitle={
            data.kind === 'team'
              ? 'Team messages'
              : `${data.contextName}${data.subject ? ` · about ${data.subject.displayName}` : ''}`
          }
          avatarId={data.family?.personId}
          kind={data.kind}
          viewerSide="coach"
          threadId={data.id}
          target={{ threadId: data.id, open: null }}
          canPost={on && data.canPost}
          closedReason={on && !data.canPost ? 'This conversation is closed to new messages.' : null}
          maxBodyLength={data.maxBodyLength}
          placeholder={data.kind === 'team' ? 'Post to the team' : 'Write an answer'}
          emptyText="No messages yet."
        />
      )}
    </QueryBoundary>
  );
}

function Opened({ threadId }: { threadId: string }) {
  const { session } = useApp();
  const thread = useApiQuery({
    path: '/message-threads/{id}',
    request: { path: { id: threadId } },
    enabled: session.status === 'signed_in' && threadId !== '',
  });
  const data = thread.data;
  if (data?.viewerSide === 'family') {
    return data.kind === 'team' ? (
      <TeamChatScreen teamEntryId={data.contextId} />
    ) : (
      <MessageCoachScreen
        fixtureId={null}
        teamEntryId={data.contextId}
        subjectPersonId={data.subject?.personId ?? null}
      />
    );
  }
  return (
    <Screen scroll={false}>
      <RequireSession what="messages">
        <CapabilityGate
          capability={COACH_MESSAGING}
          whenOff="notice"
          stillAvailable="What was already written stays readable here."
        >
          <CoachSide threadId={threadId} />
        </CapabilityGate>
      </RequireSession>
    </Screen>
  );
}

/** Route entry: `/messages/thread/<id>` (an opaque id only, §4.14). */
export function ThreadRoute() {
  const { id } = useLocalSearchParams<{ id?: string }>();
  return <Opened threadId={typeof id === 'string' ? id : ''} />;
}
