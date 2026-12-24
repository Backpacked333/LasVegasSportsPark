/**
 * "Privacy and your data" (§4.13 account deletion and data requests, §4.14, SPK-IAM-001; SCR-C-30):
 * the operator's documents, a copy of one's data, and deleting the account. Reached from You
 * (Privacy), from account setup and from the agreement page, so an account that has no record yet
 * can ask as well (the app stores require deletion to start inside the app).
 *
 * A request is recorded (`POST /v1/me/privacy-requests`) and a person at the facility answers it;
 * nothing is deleted at once. Before asking, the screen says what goes, what stays and for how
 * long (`GET /v1/me/privacy-requests` `options`, the operator's settings), which children go with
 * the account and which stay because another parent or guardian looks after them, by when it is
 * answered, and that it can be taken back until it is done. The list below shows every request with
 * its status, and the answer.
 *
 * States: loading; ready; permission restriction (a child somebody else also looks after is not
 * offered for deletion; the API refuses it too); stale version (reload); offline (asking and taking
 * back need a connection, the note is kept); processing; success (the request appears in the list,
 * said in a toast); signed out (sign in first).
 */
import { useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { View } from 'react-native';
import { useApiCommand } from '../../api/useApiCommand';
import { DocumentRows } from '../../features/privacy/documents';
import {
  PRIVACY_REQUESTS_KEY,
  useDocuments,
  usePrivacyRequests,
  type MyPrivacyRequests,
  type PrivacyRequest,
} from '../../features/privacy/queries';
import { useKnownFacilityZone } from '../../features/today/known-zone';
import { formatDay } from '../../features/today/time';
import { useConnectivity } from '../../providers/AppProviders';
import { RequireSession } from '../../session/RequireSession';
import { Button } from '../../ui/Button';
import { Card } from '../../ui/Card';
import { CommandError } from '../../ui/CommandError';
import { TextField } from '../../ui/Field';
import { ListRow } from '../../ui/ListRow';
import { QueryBoundary } from '../../ui/QueryBoundary';
import { Screen } from '../../ui/Screen';
import { Section } from '../../ui/Section';
import { Sheet } from '../../ui/Sheet';
import { StatusBadge, type StatusBadgeProps } from '../../ui/StatusBadge';
import { Text } from '../../ui/Text';
import { useToast } from '../../ui/Toast';
import { spacing } from '../../ui/theme';

type Options = MyPrivacyRequests['options'];
type Child = Options['children'][number];

/** What the person is about to ask for. */
type Asking = { kind: 'export' | 'delete'; child: Child | null };

const STATUS: Record<PrivacyRequest['status'], StatusBadgeProps> = {
  received: { tone: 'pending', label: 'Received' },
  in_progress: { tone: 'info', label: 'Being handled' },
  completed: { tone: 'success', label: 'Done' },
  declined: { tone: 'warning', label: 'Not done' },
  withdrawn: { tone: 'neutral', label: 'Taken back' },
};

const isOpen = (request: PrivacyRequest) =>
  request.status === 'received' || request.status === 'in_progress';

/** "Maya", "Maya and Leo", "Maya, Leo and Ana". */
export function listOf(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/** What a request is, in the person's words. */
function requestTitle(request: PrivacyRequest): string {
  const child = request.scope === 'child' ? request.people[0]?.name : undefined;
  if (request.kind === 'export') return child ? `Copy of ${child}'s data` : 'Copy of your data';
  // Once it is done the name is gone here as well.
  if (child && request.status === 'completed') return "Delete a child's record";
  return child ? `Delete ${child}'s record` : 'Delete your account';
}

export function PrivacyScreen() {
  const { ask } = useLocalSearchParams<{ ask?: string }>();
  return (
    <Screen>
      <RequireSession what="your data">
        <Privacy ask={ask === 'delete' || ask === 'export' ? ask : null} />
      </RequireSession>
    </Screen>
  );
}

function Privacy({ ask }: { ask: 'delete' | 'export' | null }) {
  const documents = useDocuments();
  const mine = usePrivacyRequests();
  return (
    <View testID="privacy">
      {documents.length > 0 ? (
        <Section title="Our documents">
          <DocumentRows documents={documents} />
        </Section>
      ) : null}
      <QueryBoundary
        query={mine}
        label="your data requests"
        empty={{ title: 'Nothing here yet', description: '' }}
        unavailableOffline={['asking for your data or a deletion']}
      >
        {(data) => <Requests data={data} ask={ask} reload={() => void mine.refetch()} />}
      </QueryBoundary>
    </View>
  );
}

function Requests({
  data,
  ask,
  reload,
}: {
  data: MyPrivacyRequests;
  ask: 'delete' | 'export' | null;
  reload: () => void;
}) {
  const { requests, options } = data;
  const { zone } = useKnownFacilityZone();
  const open = (kind: Asking['kind'], childId: string | null) =>
    requests.find(
      (r) =>
        isOpen(r) &&
        r.kind === kind &&
        (childId === null
          ? r.scope === 'account'
          : r.scope === 'child' && r.people.some((p) => p.personId === childId)),
    );
  // Opened by a link of You ("Delete my account"): the question is on screen at once, unless it was
  // asked before.
  const [asking, setAsking] = useState<Asking | null>(() =>
    ask && !open(ask, null) ? { kind: ask, child: null } : null,
  );
  const row = (asked: Asking, title: string, detail: string, testID: string) => {
    const before = open(asked.kind, asked.child?.personId ?? null);
    return (
      <ListRow
        key={testID}
        title={title}
        detail={before ? `Asked. Answered by ${formatDay(before.dueAt, zone)}` : detail}
        onPress={before ? undefined : () => setAsking(asked)}
        testID={testID}
      />
    );
  };
  const childrenAlone = options.children.filter((c) => c.deletedWithAccount);
  return (
    <>
      <Section title="Your data">
        {row(
          { kind: 'export', child: null },
          'Get my data',
          'A copy of what we keep about you and your children',
          'privacy-export',
        )}
        {row(
          { kind: 'delete', child: null },
          'Delete my account',
          childrenAlone.length > 0
            ? `Removes you and ${listOf(childrenAlone.map((c) => c.name))}`
            : 'Removes your data and your sign-in',
          'privacy-delete',
        )}
        {childrenAlone.map((child) =>
          row(
            { kind: 'delete', child },
            `Delete ${child.name}'s record`,
            'Your account stays',
            `privacy-delete-${child.personId}`,
          ),
        )}
      </Section>
      {requests.length > 0 ? (
        <Section title="Your requests" variant="plain">
          <View accessibilityRole="list" accessibilityLabel="Your requests" style={GAP}>
            {requests.map((request) => (
              <RequestCard key={request.id} request={request} zone={zone} reload={reload} />
            ))}
          </View>
        </Section>
      ) : null}
      {asking ? (
        <AskSheet asking={asking} options={options} onClose={() => setAsking(null)} />
      ) : null}
    </>
  );
}

const GAP = { gap: spacing.md } as const;
const CARD = { padding: spacing.lg, gap: spacing.sm, alignItems: 'flex-start' } as const;

function RequestCard({
  request,
  zone,
  reload,
}: {
  request: PrivacyRequest;
  zone: string;
  reload: () => void;
}) {
  const toast = useToast();
  const offline = useConnectivity().reachable === false;
  const withdraw = useApiCommand('post', '/me/privacy-requests/{id}/withdraw', {
    invalidate: [PRIVACY_REQUESTS_KEY],
  });
  const takeBack = async () => {
    try {
      await withdraw.submit({
        path: { id: request.id },
        body: { expectedRevision: request.revision },
      });
      toast.show({ message: 'Your request was taken back.' });
    } catch {
      // Shown below.
    }
  };
  const status = STATUS[request.status];
  const about = request.scope === 'account' ? request.people.slice(1).map((p) => p.name) : [];
  return (
    <Card style={CARD} testID={`privacy-request-${request.id}`}>
      <Text variant="headline">{requestTitle(request)}</Text>
      <StatusBadge {...status} />
      <Text variant="callout" tone="muted">
        {`Asked ${formatDay(request.requestedAt, zone)}${
          about.length > 0 ? `, also for ${listOf(about)}` : ''
        }`}
      </Text>
      {isOpen(request) ? (
        <Text variant="body">
          {`We answer by ${formatDay(request.dueAt, zone)}.${
            request.kind === 'delete' ? ' Until then your account works as before.' : ''
          }`}
        </Text>
      ) : null}
      {request.answer ? <Text variant="body">{request.answer}</Text> : null}
      <CommandError
        error={withdraw.error}
        onRetry={() => void takeBack()}
        onReload={() => {
          withdraw.reset();
          reload();
        }}
      />
      {isOpen(request) ? (
        <Button
          label="Take back my request"
          accessibilityLabel={`Take back my request, ${requestTitle(request)}`}
          variant="secondary"
          onPress={() => void takeBack()}
          busy={withdraw.isProcessing}
          disabled={offline}
          accessibilityHint={offline ? 'Needs a connection' : undefined}
        />
      ) : null}
    </Card>
  );
}

function AskSheet({
  asking,
  options,
  onClose,
}: {
  asking: Asking;
  options: Options;
  onClose: () => void;
}) {
  const toast = useToast();
  const offline = useConnectivity().reachable === false;
  const [note, setNote] = useState('');
  const send = useApiCommand('post', '/me/privacy-requests', {
    invalidate: [PRIVACY_REQUESTS_KEY],
  });
  const { kind, child } = asking;
  const title =
    kind === 'export'
      ? 'Get my data'
      : child
        ? `Delete ${child.name}'s record`
        : 'Delete my account';
  const submit = async () => {
    try {
      await send.submit({
        body: {
          kind,
          ...(child ? { childPersonId: child.personId } : {}),
          ...(note.trim() ? { note: note.trim() } : {}),
        },
      });
      toast.show({
        message: `We received your request. We answer within ${options.answeredWithinDays} days.`,
      });
      onClose();
    } catch {
      // Shown below; the note is kept.
    }
  };
  return (
    <Sheet
      open
      onClose={onClose}
      title={title}
      locked={send.isProcessing}
      testID="privacy-ask"
      footer={
        <View style={GAP}>
          <Button
            label={kind === 'export' ? 'Ask for my data' : 'Ask to delete'}
            accessibilityLabel={
              kind === 'export'
                ? 'Ask for my data'
                : `Ask to delete ${child ? `${child.name}'s record` : 'my account'}`
            }
            variant={kind === 'export' ? 'primary' : 'destructive'}
            onPress={() => void submit()}
            busy={send.isProcessing}
            disabled={offline}
            accessibilityHint={offline ? 'Needs a connection' : undefined}
            testID="privacy-ask-send"
          />
          <Button
            label={kind === 'export' ? 'Not now' : child ? 'Keep the record' : 'Keep my account'}
            variant="secondary"
            onPress={onClose}
            disabled={send.isProcessing}
          />
        </View>
      }
    >
      <View style={GAP}>
        {kind === 'export' ? (
          <Text variant="body">
            {`You get a copy of what we keep about you${
              options.children.length > 0
                ? ` and ${listOf(options.children.map((c) => c.name))}`
                : ''
            }: names, contact details, registrations, payments, forms and your own messages.`}
          </Text>
        ) : (
          <DeleteFacts child={child} options={options} />
        )}
        <Text variant="body">
          {`A person at the front office handles your request within ${options.answeredWithinDays} days${
            kind === 'delete'
              ? '. If you still owe money, are registered for something or are on a team, that has to be settled first and they contact you. We email you when it is done. You can take your request back here until then.'
              : ' and contacts you about how to hand the copy over. The status shows here.'
          }`}
        </Text>
        <TextField
          label="Anything we should know? (optional)"
          value={note}
          onChangeText={setNote}
          multiline
          maxLength={1000}
          editable={!send.isProcessing}
          testID="privacy-ask-note"
        />
        <CommandError error={send.error} onRetry={() => void submit()} />
        {offline ? (
          <Text variant="footnote" tone="muted">
            Asking needs a connection.
          </Text>
        ) : null}
      </View>
    </Sheet>
  );
}

/** What a deletion removes, what it leaves, and for how long. */
function DeleteFacts({ child, options }: { child: Child | null; options: Options }) {
  const gone = child ? [] : options.children.filter((c) => c.deletedWithAccount).map((c) => c.name);
  const stay = child
    ? []
    : options.children.filter((c) => !c.deletedWithAccount).map((c) => c.name);
  return (
    <>
      <Fact title="What is deleted">
        {child
          ? `${child.name}'s name, birth date, care notes, and what was written about ${child.name}.`
          : `Your name, contact details and sign-in, your messages and notifications${
              gone.length > 0
                ? `, and the records of ${listOf(gone)}, with their birth dates and care notes`
                : ''
            }.`}
      </Fact>
      {stay.length > 0 ? (
        <Fact title="Who stays">
          {`${listOf(stay)}: another parent or guardian also looks after them.`}
        </Fact>
      ) : null}
      <Fact title="What we keep">
        {`Payment records, for ${options.paymentsKeptYears} years, without your name. Signed waivers and injury reports, with the names in them, until a child turns ${options.formsKeptUntilAge}, and at least ${options.paymentsKeptYears} years.`}
      </Fact>
    </>
  );
}

function Fact({ title, children }: { title: string; children: string }) {
  return (
    <View>
      <Text variant="headline" heading>
        {title}
      </Text>
      <Text variant="body">{children}</Text>
    </View>
  );
}
