/**
 * "Who has access to Maya" on a child's profile (SPK-IAM-003, SPK-IAM-005, SPK-IAM-006): what every
 * other adult may do for the child, from `GET /v1/me/access-grants?direction=over_my_children`,
 * which answers a parent or guardian only; an adult who helps out sees no list.
 *
 * - "Remove" is offered exactly where the API says the caller may end it (`mayRevoke`: an adult they
 *   invited themselves). It ends each of that adult's permissions (`POST /v1/access-grants/{id}/
 *   revoke`, with the reason and each one's revision). One that was ended stays ended when a later
 *   one fails; "Try again" goes on with the rest, and a stale one offers "Reload" (§4.9).
 * - Another parent's access, or one the front desk recorded, is never changed here: "Ask staff to
 *   change this" opens a review (`POST /v1/access-reviews`), and staff decide.
 */
import { useQueryClient } from '@tanstack/react-query';
import { useRef, useState, type RefObject } from 'react';
import { StyleSheet, View } from 'react-native';
import { useApiCommand } from '../../api/useApiCommand';
import { useApiQuery } from '../../api/useApiQuery';
import { useKnownFacilityZone } from '../../features/today/known-zone';
import { useConnectivity } from '../../providers/AppProviders';
import { Button } from '../../ui/Button';
import { CommandError } from '../../ui/CommandError';
import { TextField } from '../../ui/Field';
import { Sheet } from '../../ui/Sheet';
import { StatusBadge } from '../../ui/StatusBadge';
import { Text } from '../../ui/Text';
import { useToast } from '../../ui/Toast';
import { spacing, useTheme } from '../../ui/theme';
import {
  listPermissions,
  ME_QUERY_KEY,
  useSpokenPermissions,
} from '../account/components/account-data';
import { groupByActor } from '../family/AccessOverMeSection';
import { ACCESS_GRANTS_KEY } from '../family/GiveUpPermission';
import { grantStatusLabel, sourceText, type GrantView } from '../family/grants';

const OVER_MY_CHILDREN = { query: { direction: 'over_my_children', limit: 100 } } as const;

export interface AccessHolder {
  personId: string;
  name: string;
  grants: GrantView[];
}

/** The adults with access to one child, each with what they hold, the longest standing first. */
export function holdersOver(childId: string, grants: readonly GrantView[]): AccessHolder[] {
  return groupByActor(grants.filter((g) => g.subjectPersonId === childId))
    .map((group) => ({
      personId: group.actorId,
      name: group.grants[0]?.actorDisplayName || 'An adult whose name is not shown',
      grants: group.grants,
    }))
    .reverse();
}

/** The other adults who may pick the child up now, by name. */
export function collectorsAmong(holders: readonly AccessHolder[]): string[] {
  return holders
    .filter((h) => h.grants.some((g) => g.permission === 'collect' && g.status === 'effective'))
    .map((h) => h.name);
}

export function useChildAccess(childId: string) {
  const read = useApiQuery({ path: '/me/access-grants', request: OVER_MY_CHILDREN });
  return {
    read,
    holders: read.data ? holdersOver(childId, read.data.items) : null,
    /** More than one page: the list says that it is not whole. */
    more: read.data ? read.data.nextCursor !== null : false,
  };
}

/** Where a holder's access comes from, in a parent's words. */
export function originWords(holder: AccessHolder, me: string | null): string {
  const [first] = holder.grants;
  if (!first) return '';
  if (first.relationshipKind === 'guardian') return 'Parent or guardian';
  if (first.invitedBy) {
    return first.invitedBy.personId === me
      ? 'You invited them'
      : `Invited by ${first.invitedBy.displayName}`;
  }
  if (first.source === 'staff') return 'Added by the front desk';
  const words = sourceText(first.source);
  return `${words[0]?.toUpperCase()}${words.slice(1)}`;
}

interface Opened {
  kind: 'remove' | 'ask';
  holder: AccessHolder;
  /** The control that opened the sheet: focus goes back to it. */
  from: RefObject<View | null>;
}

export function ChildAccessList({
  child,
  me,
  holders,
  more,
}: {
  child: { id: string; givenName: string };
  /** The signed-in person. */
  me: string | null;
  holders: readonly AccessHolder[];
  more: boolean;
}) {
  const [open, setOpen] = useState<Opened | null>(null);
  const [asked, setAsked] = useState<ReadonlySet<string>>(new Set());
  return (
    <View>
      <View accessibilityRole="list" accessibilityLabel={`Who has access to ${child.givenName}`}>
        {holders.map((holder, index) => (
          <HolderRow
            key={holder.personId}
            holder={holder}
            origin={originWords(holder, me)}
            asked={asked.has(holder.personId)}
            divided={index > 0}
            onOpen={(kind, from) => setOpen({ kind, holder, from })}
          />
        ))}
      </View>
      {more ? (
        <Text variant="footnote" tone="muted">
          There are more than fit here. Ask the front desk for the whole list.
        </Text>
      ) : null}
      {open?.kind === 'remove' ? (
        <RemoveSheet
          child={child}
          // The list as it is now: after "Reload" the permissions carry their new revisions.
          holder={holders.find((h) => h.personId === open.holder.personId) ?? null}
          name={open.holder.name}
          onClose={() => setOpen(null)}
          returnFocusTo={open.from}
        />
      ) : null}
      {open?.kind === 'ask' ? (
        <AskStaffSheet
          child={child}
          holder={open.holder}
          onClose={() => setOpen(null)}
          onAsked={() => {
            setAsked((before) => new Set([...before, open.holder.personId]));
            setOpen(null);
          }}
          returnFocusTo={open.from}
        />
      ) : null}
    </View>
  );
}

function HolderRow({
  holder,
  origin,
  asked,
  divided,
  onOpen,
}: {
  holder: AccessHolder;
  origin: string;
  asked: boolean;
  divided: boolean;
  onOpen: (kind: Opened['kind'], from: Opened['from']) => void;
}) {
  const theme = useTheme();
  const { zone } = useKnownFacilityZone();
  const button = useRef<View>(null);
  const spoken = useSpokenPermissions();
  const mine = holder.grants.some((g) => g.mayRevoke);
  // In effect now needs no badge; what is paused or starts later says so.
  const other = holder.grants.find((g) => g.status !== 'effective' || g.underReview);
  return (
    <View
      style={[
        styles.holder,
        divided ? { borderTopWidth: 1, borderTopColor: theme.colors.divider } : null,
      ]}
      testID={`access-${holder.personId}`}
    >
      <Text variant="headline">{holder.name}</Text>
      <Text variant="footnote" tone="muted">
        {origin}
      </Text>
      <Text variant="callout">
        {`Can: ${listPermissions(spoken(holder.grants.map((g) => g.permission)))}`}
      </Text>
      {other ? <StatusBadge {...grantStatusLabel(other, zone)} /> : null}
      {asked ? (
        <StatusBadge tone="info" label="Staff have your question" />
      ) : (
        <View ref={button} collapsable={false}>
          <Button
            label={mine ? 'Remove' : 'Ask staff to change this'}
            accessibilityLabel={
              mine ? `Remove ${holder.name}` : `Ask staff to change what ${holder.name} may do`
            }
            variant="secondary"
            onPress={() => onOpen(mine ? 'remove' : 'ask', button)}
            testID={`access-change-${holder.personId}`}
          />
        </View>
      )}
    </View>
  );
}

function RemoveSheet({
  child,
  holder,
  name,
  onClose,
  returnFocusTo,
}: {
  child: { givenName: string };
  /** Null once the list no longer names them. */
  holder: AccessHolder | null;
  name: string;
  onClose: () => void;
  returnFocusTo: RefObject<View | null>;
}) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const offline = useConnectivity().reachable === false;
  const [reason, setReason] = useState('');
  const [attempted, setAttempted] = useState(false);
  const [working, setWorking] = useState(false);
  // What this sheet still has to end, fixed when "Remove" is pressed: a retry sends the one that
  // failed unchanged (the same idempotency key, §4.9) and then goes on.
  const left = useRef<{ id: string; expectedRevision: number }[]>([]);
  const revoke = useApiCommand('post', '/access-grants/{id}/revoke');
  const reread = () => {
    void queryClient.invalidateQueries({ queryKey: ACCESS_GRANTS_KEY });
    void queryClient.invalidateQueries({ queryKey: ME_QUERY_KEY });
  };
  const spoken = useSpokenPermissions();
  const reasonError = reason.trim() ? null : 'Say why, so staff know if you ask later.';

  const run = async () => {
    setWorking(true);
    try {
      for (let next = left.current[0]; next; next = left.current[0]) {
        await revoke.submit({
          path: { id: next.id },
          body: { reason: reason.trim(), expectedRevision: next.expectedRevision },
        });
        left.current = left.current.slice(1);
      }
      toast.show({ message: `${name} no longer has access to ${child.givenName}` });
      reread();
      onClose();
    } catch {
      // Shown below; what was ended stays ended.
      reread();
    } finally {
      setWorking(false);
    }
  };
  const submit = () => {
    setAttempted(true);
    if (reasonError) return;
    left.current = (holder?.grants ?? [])
      .filter((g) => g.mayRevoke)
      .map((g) => ({ id: g.grantId, expectedRevision: g.revision }));
    if (left.current.length > 0) void run();
  };

  return (
    <Sheet
      open
      onClose={onClose}
      title={`Remove ${name}?`}
      locked={working}
      returnFocusTo={returnFocusTo}
      testID="access-remove"
      footer={
        <View style={styles.gap}>
          <Button
            label="Remove"
            accessibilityLabel={`Remove ${name} now`}
            variant="destructive"
            onPress={submit}
            busy={working}
            disabled={offline || holder === null || revoke.error !== null}
            accessibilityHint={offline ? 'Needs a connection' : undefined}
            testID="access-remove-now"
          />
          <Button label="Keep them" variant="secondary" onPress={onClose} disabled={working} />
        </View>
      }
    >
      <View style={styles.gap}>
        <Text variant="body">
          {holder
            ? `${name} loses this for ${child.givenName} at once: ${listPermissions(
                spoken(holder.grants.filter((g) => g.mayRevoke).map((g) => g.permission)),
              )}. To let them back in, invite them again.`
            : `${name} no longer has access to ${child.givenName}.`}
        </Text>
        <TextField
          label="Reason"
          hint="Staff can read this. The other adult cannot."
          value={reason}
          onChangeText={setReason}
          error={attempted ? reasonError : null}
          editable={!working && revoke.error === null}
          testID="access-reason"
        />
        {revoke.error ? (
          <CommandError
            error={revoke.error}
            onRetry={() => void run()}
            onReload={() => {
              revoke.reset();
              left.current = [];
              reread();
            }}
            notFound={{
              title: 'This changed meanwhile',
              description: 'Close this and look at the list again, or ask staff to change it.',
            }}
          />
        ) : null}
      </View>
    </Sheet>
  );
}

function AskStaffSheet({
  child,
  holder,
  onClose,
  onAsked,
  returnFocusTo,
}: {
  child: { id: string; givenName: string };
  holder: AccessHolder;
  onClose: () => void;
  onAsked: () => void;
  returnFocusTo: RefObject<View | null>;
}) {
  const toast = useToast();
  const offline = useConnectivity().reachable === false;
  const [reason, setReason] = useState('');
  const [attempted, setAttempted] = useState(false);
  const open = useApiCommand('post', '/access-reviews');
  const reasonError = reason.trim() ? null : 'Write what should change, and why.';
  const submit = () => {
    setAttempted(true);
    if (reasonError) return;
    void open
      .submit({
        body: {
          subjectPersonId: child.id,
          reason: reason.trim(),
          parties: [{ personId: holder.personId, description: 'The adult this is about' }],
          ownerRole: 'general_manager',
        },
      })
      .then(() => {
        toast.show({ message: 'Sent. A manager will contact you.' });
        onAsked();
      })
      .catch(() => undefined);
  };
  return (
    <Sheet
      open
      onClose={onClose}
      title={`Ask about ${holder.name}`}
      locked={open.isProcessing}
      returnFocusTo={returnFocusTo}
      testID="access-ask"
      footer={
        <View style={styles.gap}>
          <Button
            label="Send to staff"
            onPress={submit}
            busy={open.isProcessing}
            disabled={offline}
            accessibilityHint={offline ? 'Needs a connection' : undefined}
            testID="access-ask-send"
          />
          <Button
            label="Not now"
            variant="secondary"
            onPress={onClose}
            disabled={open.isProcessing}
          />
        </View>
      }
    >
      <View style={styles.gap}>
        <Text variant="body">
          {`A manager reads this and contacts you. Nothing changes until they decide. If ${holder.name} must not pick up ${child.givenName} today, tell the front desk now.`}
        </Text>
        <TextField
          label="What should change, and why"
          value={reason}
          onChangeText={setReason}
          multiline
          error={attempted ? reasonError : null}
          editable={!open.isProcessing}
          testID="access-ask-reason"
        />
        {open.error ? <CommandError error={open.error} onRetry={submit} /> : null}
      </View>
    </Sheet>
  );
}

const styles = StyleSheet.create({
  holder: { gap: spacing.xs, paddingVertical: spacing.md },
  gap: { gap: spacing.sm },
});
