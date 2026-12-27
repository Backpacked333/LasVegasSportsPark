/**
 * SCR-C-05 Facility pass (SPK-UX-002, SPK-ENTRY-002, SPK-ENTRY-003, §4.13, §4.14, §4.15).
 *
 * - Reachable from Home and every destination header, never a tab (SPK-UX-002).
 * - The pass is an opaque reference and nothing else: no name, household or child detail is shown
 *   or stored with it (SPK-ENTRY-002). Scanning it opens the desk's selection flow, where staff
 *   choose who actually arrived; the pass never marks anyone present (SPK-ENTRY-003).
 * - `POST /v1/passes` issues a personal pass to the signed-in person (the API allows a person to
 *   issue their own; household passes are issued by staff only). The reference comes back once,
 *   so it is kept in the device's secure store (pass-store.ts) and shown from there, also offline.
 * - "Replace pass" issues a new pass, saves it, then revokes the old one
 *   (`POST /v1/passes/{id}/revoke` with reason and expected revision), so the person is never left
 *   without a pass: when the save fails nothing is revoked; when the revoke gets no answer, the
 *   old pass stays recorded as pending and "Try again" resends the same revoke (same key).
 * - `GET /v1/me/passes` (ENT-01) lists the holder's own passes with their state, never the
 *   reference: the screen says whether the pass on this device is still active, and a pass staff
 *   revoked is shown as revoked (its reference is no longer offered for the desk) with "Get a new
 *   pass", which issues one without revoking anything. The staff revocation reason is withheld by
 *   the API (null), so none is shown. Offline, the last known state is shown with its age and the
 *   stored reference keeps the "may refuse it if it was revoked" caveat (§4.15).
 * - Passes the API lists as active but whose reference is not on this device (a reinstall, another
 *   phone) are listed under "Other active passes" with "Withdraw this pass" (`POST
 *   /v1/passes/{id}/revoke` with reason and the listed revision), so a lost reference can be
 *   stopped by its holder. The reference itself can never be shown again (only its hash is kept).
 * - The scannable symbol (SPK-ENTRY-010 **Proposed**, amendment PA-22, capability `pass_symbol`,
 *   DEC-127): with the organization's switch on, the card draws a QR Code of the reference and
 *   nothing else, made on this device (PassCard.tsx, qr-code.ts); the last known state of the
 *   switch is kept with the stored pass, so the symbol also shows offline. With the switch off
 *   the card shows the reference alone. Which scanners the desk buys is DEC-023
 *   (Technical lead/account owners); the staff camera scan reads the symbol today.
 * - A failed issue or withdrawal is shown by the shared `ui/CommandError` (§4.9, SPK-UX-008):
 *   no definite answer (`mayHaveTakenEffect`) reads "No answer yet" with "Check again", which
 *   resends the same request under the same key; IDEMPOTENCY_OUTCOME_UNAVAILABLE reads "This may
 *   already have been done" with "Reload", after which a pass it made is listed under "Other active
 *   passes". Never "Something went wrong" for a request that may have gone through.
 * - The reference is a one-time secret (SPK-ENTRY-002, §4.14), so a replay of an issue does not
 *   carry it: `POST /v1/passes` withholds it from the stored answer and a same-key replay answers
 *   IDEMPOTENCY_SECRET_WITHHELD with `details.resourceId` = the pass id (entry module,
 *   R2-TENANCY-INPUT-01). The screen reads that as "Pass issued, but its reference cannot be shown
 *   again": the passes are read again, the pass it made is listed under "Other active passes" to
 *   withdraw, and getting a pass again is a new request.
 * - The replace flow's withdrawal of the previous pass decides with the same predicates: an answer
 *   lost after it committed (IDEMPOTENCY_OUTCOME_UNAVAILABLE) reads "This may already have been
 *   done" with "Reload", never "still active"; the pending withdrawal is kept until
 *   `GET /v1/me/passes` lists the previous pass as revoked, which settles it.
 * - Every result here (a failure, the replace flow's outcomes, a withdrawal) is announced to screen
 *   readers (`ui/announce`, SPK-UX-009).
 * - Look (ADR-008, PA-11): the pass is a full-height night card over the lines of a pitch
 *   (PassCard.tsx) with the reference in large tabular figures, "Show this at the front desk" and
 *   "Works offline". No name is printed on it (SPK-ENTRY-002), and no symbol is drawn while the
 *   organization has it off. "Replace pass" and what the pass carries are behind the "More" fold, so the card is all a person sees at the desk. Codes of a failed request
 *   are in the "Details for support" fold (PA-11). Pull to refresh reads the passes again.
 */
import {
  formatAge,
  presentationForError,
  type ApiError,
  type Schema,
} from '@sportspark/api-client';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useState } from 'react';
import { StyleSheet, View, useWindowDimensions } from 'react-native';
import { useInsets } from '../../ui/insets';
import { IconButton } from '../../ui/IconButton';
import {
  keepsIntentAfterFailure,
  secretWithheldOf,
  tookEffectOutcomeLost,
} from '../../api/command-outcome';
import { usePermissions } from '../../api/permissions';
import { useApiCommand } from '../../api/useApiCommand';
import { useApiQuery, type ApiQueryResult } from '../../api/useApiQuery';
import { useMe } from '../../features/today/queries';
import { SectionQueryState } from '../../features/today/read-state';
import { useKnownFacilityZone } from '../../features/today/known-zone';
import { formatWhen } from '../../features/today/time';
import { useApp, useConnectivity, useNow } from '../../providers/AppProviders';
import { RequireSession } from '../../session/RequireSession';
import { LiveRegion, sentences } from '../../ui/announce';
import { Button } from '../../ui/Button';
import { Disclosure } from '../../ui/Disclosure';
import { OutcomeLost } from '../../ui/OutcomeLost';
import { Screen } from '../../ui/Screen';
import { Section } from '../../ui/Section';
import { StateView } from '../../ui/StateView';
import { StatusBadge } from '../../ui/StatusBadge';
import { SupportDetails } from '../../ui/SupportDetails';
import { Text } from '../../ui/Text';
import { continuousCorners, layout, makeStyles, radius, spacing } from '../../ui/theme';
import { CommandError, type NotAvailableCopy } from '../../ui/CommandError';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { NightCard, PassCard } from './PassCard';
import { PassPeople } from './PassPeople';
import { usePassStore, type StoredPass } from './pass-store';

export { groupReference, referenceRuns } from './PassCard';

type MyPass = Schema<'MyPass'>;

/** The reason recorded when the holder replaces their own pass (RevokePassRequest.reason). */
export const REPLACE_REASON = 'Replaced by the holder in the app';
/** The reason recorded when the holder withdraws a pass whose reference is not on this device. */
export const WITHDRAW_REASON = 'Withdrawn by the holder in the app: reference not on this device';

const MY_PASSES_KEY = ['api', '/me/passes'] as const;

const REPLACE_QUESTION =
  'Replace this pass? The new pass works straight away and the current one stops working.';

/** A refused issue (ACCESS_DENIED, PARTICIPANT_AUTHORITY_REQUIRED, NOT_FOUND), without the code. */
const ISSUE_NOT_AVAILABLE: NotAvailableCopy = {
  title: 'Pass not available',
  description: 'A pass cannot be issued to this account. The front desk can help.',
};
/** A refused withdrawal of a pass whose reference is not on this device. */
const WITHDRAW_NOT_AVAILABLE: NotAvailableCopy = {
  title: 'Pass not available',
  description:
    'This pass is no longer available to withdraw from the app. The front desk can help.',
};

/**
 * What the API says about the pass stored on this device (ENT-01): `active`, `revoked` (with when),
 * `unlisted` (the API's list does not include it, so nothing is claimed), or `unknown` (not read).
 */
export type HeldPassState =
  | { kind: 'active' }
  | { kind: 'revoked'; revokedAt: string | null }
  | { kind: 'unlisted' }
  | { kind: 'unknown' };

export function heldPassState(
  passId: string | null | undefined,
  passes: readonly MyPass[] | undefined,
): HeldPassState {
  if (!passId || !passes) return { kind: 'unknown' };
  const listed = passes.find((p) => p.id === passId);
  if (!listed) return { kind: 'unlisted' };
  if (listed.status === 'revoked') return { kind: 'revoked', revokedAt: listed.revokedAt };
  return { kind: 'active' };
}

/** Active person passes the API lists that are not the one on this device (nor being replaced). */
export function otherActivePasses(
  passes: readonly MyPass[] | undefined,
  stored: StoredPass | null,
): MyPass[] {
  return (passes ?? []).filter(
    (p) =>
      p.status === 'active' && p.id !== stored?.passId && p.id !== stored?.pendingRevoke?.passId,
  );
}

/** Codes after which the old pass is known to be unusable already (revoked or gone). */
const ALREADY_WITHDRAWN = new Set(['STALE_REVISION', 'INVALID_TRANSITION', 'NOT_FOUND']);

function PassContent({ personFor }: { personFor: string | null }) {
  const styles = useStyles();
  const router = useRouter();
  const insets = useInsets();
  const { height } = useWindowDimensions();
  const { session } = useApp();
  const { reachable } = useConnectivity();
  const offline = reachable === false;
  const now = useNow();
  // The pass carries no facility: the facility clock the app knows, else the device's (SPK-SCHED-008).
  const knownZone = useKnownFacilityZone();
  const store = usePassStore();
  const me = useMe();
  // The pass is kept under the account the API names (or the session's), never under a shared
  // key: another person signing in on this device never sees it (SPK-ENTRY-002, §4.14).
  const accountKey = me.data?.principal.accountId ?? session.session?.accountId ?? null;
  const [stored, setStored] = useState<{ loaded: boolean; pass: StoredPass | null }>({
    loaded: false,
    pass: null,
  });
  const [confirmReplace, setConfirmReplace] = useState(false);
  const [revokeProblem, setRevokeProblem] = useState<ApiError | null>(null);
  const [saveProblem, setSaveProblem] = useState(false);
  const issue = useApiCommand('post', '/passes', { invalidate: [MY_PASSES_KEY] });
  const revoke = useApiCommand('post', '/passes/{id}/revoke', { invalidate: [MY_PASSES_KEY] });
  const passes = useApiQuery({ path: '/me/passes', enabled: session.status === 'signed_in' });

  useEffect(() => {
    if (!accountKey) return undefined;
    let active = true;
    store
      .load(accountKey)
      .then((pass) => active && setStored({ loaded: true, pass }))
      .catch(() => active && setStored({ loaded: true, pass: null }));
    return () => {
      active = false;
    };
  }, [store, accountKey]);

  // The scannable symbol follows the organization's switch; its last known state is kept with
  // the pass so the symbol still shows when the switches cannot be read (offline, §4.15).
  const symbolNow = usePermissions().isCapabilityEnabled(PASS_SYMBOL_CAPABILITY);
  const symbol = symbolNow ?? stored.pass?.symbol ?? false;
  useEffect(() => {
    const current = stored.pass;
    if (symbolNow === undefined || !current || !accountKey) return;
    if ((current.symbol ?? false) === symbolNow) return;
    const { symbol: _was, ...rest } = current;
    const next: StoredPass = symbolNow ? { ...rest, symbol: true } : rest;
    setStored({ loaded: true, pass: next });
    // A failed save only means the symbol needs a connection next time.
    void store.save(accountKey, next).catch(() => undefined);
  }, [symbolNow, stored.pass, accountKey, store]);

  const personId = me.data?.principal.personId ?? null;

  /** Revokes the replaced pass; the same request (same key) on every retry of this intent. */
  const revokePrevious = useCallback(
    async (current: StoredPass) => {
      const pending = current.pendingRevoke;
      if (!pending || !accountKey) return;
      setRevokeProblem(null);
      try {
        await revoke.submit({
          path: { id: pending.passId },
          body: { reason: REPLACE_REASON, expectedRevision: pending.revision },
        });
      } catch (error) {
        const e = error as ApiError;
        if (!ALREADY_WITHDRAWN.has(e.code)) {
          setRevokeProblem(e);
          // The outcome is unknown, worth retrying, or committed with its answer lost: keep the
          // pending revoke (and its key). A lost answer is settled when the list shows the pass
          // revoked; nothing else is sent for it.
          if (keepsIntentAfterFailure(e)) return;
        }
      }
      const settled: StoredPass = { ...current, pendingRevoke: null };
      await store.save(accountKey, settled).catch(() => undefined);
      setStored({ loaded: true, pass: settled });
    },
    [accountKey, revoke, store],
  );

  const held = heldPassState(stored.pass?.passId, passes.data);

  // The replaced pass is listed as revoked (its withdrawal committed although the answer was lost,
  // or the desk withdrew it): nothing is pending any more.
  const pendingRevoke = stored.pass?.pendingRevoke ?? null;
  const pendingWithdrawn =
    pendingRevoke !== null &&
    passes.data?.some((p) => p.id === pendingRevoke.passId && p.status === 'revoked') === true;
  useEffect(() => {
    if (!pendingWithdrawn || !accountKey || !stored.pass) return;
    const settled: StoredPass = { ...stored.pass, pendingRevoke: null };
    setRevokeProblem(null);
    setStored({ loaded: true, pass: settled });
    void store.save(accountKey, settled).catch(() => undefined);
  }, [pendingWithdrawn, accountKey, stored.pass, store]);

  // A replayed issue whose reference the API withholds (§4.14): the pass exists, unshown. The
  // list is read again so it appears under "Other active passes", where it can be withdrawn.
  const queryClient = useQueryClient();
  const issueWithheld = issue.error !== null && secretWithheldOf(issue.error) !== null;
  useEffect(() => {
    if (issueWithheld) void queryClient.invalidateQueries({ queryKey: MY_PASSES_KEY });
  }, [issueWithheld, issue.error, queryClient]);

  const getPass = useCallback(async () => {
    if (!personId || !accountKey) return;
    // A pass the API already lists as revoked is not revoked again (nothing to withdraw).
    const previous = held.kind === 'revoked' ? null : stored.pass;
    setRevokeProblem(null);
    setSaveProblem(false);
    let issued;
    try {
      // One intent: a retry after a timeout reuses the key, so the API answers for the same pass
      // (without its reference: IDEMPOTENCY_SECRET_WITHHELD, handled by `issueWithheld` above)
      issued = await issue.submit({ body: { holder: { kind: 'person', personId } } });
    } catch {
      return; // shown from issue.error; the stored pass (if any) is untouched
    }
    const next: StoredPass = {
      passId: issued.pass.id,
      reference: issued.reference,
      issuedAt: issued.pass.issuedAt,
      revision: issued.pass.revision,
      pendingRevoke:
        previous && previous.passId !== issued.pass.id
          ? {
              passId: previous.passId,
              // The revision the API lists now, when it was read; else the one stored at issue.
              revision:
                passes.data?.find((p) => p.id === previous.passId)?.revision ?? previous.revision,
            }
          : null,
    };
    try {
      await store.save(accountKey, next);
    } catch {
      // Without a saved copy the new reference would be lost on restart (the API shows it only
      // once), so the previous pass, the one stored here, is not revoked.
      setSaveProblem(true);
      setConfirmReplace(false);
      return;
    }
    setStored({ loaded: true, pass: next });
    setConfirmReplace(false);
    if (next.pendingRevoke) await revokePrevious(next);
  }, [personId, accountKey, stored.pass, held.kind, passes.data, issue, store, revokePrevious]);

  const [refreshing, setRefreshing] = useState(false);
  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await Promise.all([passes.refetch(), me.refetch()]);
    } finally {
      setRefreshing(false);
    }
  }, [passes, me]);

  if (!accountKey) {
    if (me.data === undefined) {
      return (
        <Screen>
          <SectionQueryState read={me} label="your pass" />
        </Screen>
      );
    }
    return (
      <Screen>
        <StateView
          variant="unavailable"
          title="Pass unavailable"
          description="A pass needs a signed-in account. Ask the front desk."
        />
      </Screen>
    );
  }
  if (!stored.loaded) {
    return (
      <Screen>
        <StateView variant="loading" label="your pass" />
      </Screen>
    );
  }

  const pass = stored.pass;
  const zone = knownZone;
  const unlinked = me.data !== undefined && !personId;
  const canAct = me.data !== undefined && !unlinked;
  const revoked = pass !== null && held.kind === 'revoked';
  const others = otherActivePasses(passes.data, pass);
  const none = store.keeps
    ? { title: NO_PASS_TITLE, text: NO_PASS_TEXT }
    : { title: BROWSER_PASS_TITLE, text: BROWSER_PASS_TEXT };

  return (
    <Screen onRefresh={() => void refresh()} refreshing={refreshing}>
      <View testID="pass-content" style={[styles.page, styles.night, { minHeight: height }]}>
        {/* 1j: the full-screen night view draws its own title and close button. */}
        <View style={[styles.header, { paddingTop: insets.top + spacing.sm }]}>
          <Text variant="title1" tone="inverse" heading>
            Facility pass
          </Text>
          <IconButton
            icon="close"
            label="Close"
            variant="onMedia"
            onPress={() => (router.canGoBack() ? router.back() : router.replace('/'))}
            testID="pass-close"
          />
        </View>
        {revoked ? (
          <View style={styles.block} testID="pass-revoked">
            <Text variant="title3" heading>
              Your facility pass
            </Text>
            <StatusBadge tone="danger" label="Pass revoked" testID="pass-state" />
            <Text variant="callout">
              The pass on this device was withdrawn
              {held.revokedAt ? ` on ${formatWhen(held.revokedAt, zone.zone)}` : ''}, so the front
              desk will not accept it. Get a new pass to show at the desk.
            </Text>
          </View>
        ) : pass ? (
          <View testID="pass-ready">
            <PassPeople
              initialPersonId={personFor}
              card={(who) => (
                <PassCard
                  who={who}
                  reference={pass.reference}
                  kept={store.keeps}
                  symbol={symbol}
                  issued={`Issued ${formatWhen(pass.issuedAt, zone.zone)} (${formatAge(new Date(pass.issuedAt), now)}).`}
                />
              )}
            />
            <PassStateLine held={held} passes={passes} offline={offline} now={now} />
          </View>
        ) : (
          <LiveRegion announcement={sentences(none.title, none.text)} testID="pass-none">
            <NightCard>
              <Text variant="title1" tone="inverse" heading>
                {none.title}
              </Text>
              <Text variant="body" tone="inverse">
                {none.text}
              </Text>
            </NightCard>
          </LiveRegion>
        )}

        {me.data === undefined ? (
          <SectionQueryState read={me} label="your account" />
        ) : unlinked ? (
          <StateView
            variant="unavailable"
            description="A pass needs your account to be linked to a person. Finish setting up your account first."
          />
        ) : !pass || revoked ? (
          <View style={styles.actions}>
            <Button
              label={revoked ? 'Get a new pass' : 'Get my pass'}
              busy={issue.isProcessing}
              disabled={offline}
              onPress={() => void getPass()}
              testID={revoked ? 'pass-get-new' : 'pass-get'}
            />
            {offline ? (
              <Text variant="footnote" tone="muted">
                Getting or replacing a pass needs a connection.
              </Text>
            ) : null}
          </View>
        ) : null}

        {pass && !revoked ? (
          <Disclosure
            title="More"
            accessibilityHint="Shows how to replace this pass and what it carries"
            style={styles.more}
            testID="pass-more"
          >
            <Text variant="callout" tone="muted">
              The pass carries no name or family details. At the front desk, staff choose who is
              arriving.
            </Text>
            {symbol ? (
              <Text variant="callout" tone="muted" testID="pass-symbol-note">
                {SYMBOL_NOTE}
              </Text>
            ) : null}
            {canAct && !confirmReplace ? (
              <Button
                label="Replace pass"
                variant="secondary"
                disabled={offline}
                onPress={() => setConfirmReplace(true)}
                accessibilityHint="Asks before replacing; the current pass stops working"
                testID="pass-replace"
              />
            ) : null}
            {canAct && confirmReplace ? (
              <LiveRegion style={styles.confirm} announcement={REPLACE_QUESTION}>
                <Text variant="body">{REPLACE_QUESTION}</Text>
                <Button
                  label="Replace"
                  variant="destructive"
                  busy={issue.isProcessing || revoke.isProcessing}
                  disabled={offline}
                  onPress={() => void getPass()}
                  testID="pass-replace-confirm"
                />
                <Button
                  label="Keep this pass"
                  variant="secondary"
                  onPress={() => setConfirmReplace(false)}
                />
              </LiveRegion>
            ) : null}
            {canAct && offline ? (
              <Text variant="footnote" tone="muted">
                Getting or replacing a pass needs a connection.
              </Text>
            ) : null}
          </Disclosure>
        ) : null}

        {others.length > 0 ? (
          <Section title="Other active passes" testID="pass-others">
            <Text variant="callout" tone="muted" style={styles.othersIntro}>
              {pass
                ? 'These passes are still active, but their references are not on this device. A reference is shown only once, when the pass is issued. Withdraw any you no longer have.'
                : !store.keeps
                  ? BROWSER_OTHERS_TEXT
                  : 'You have an active pass, but its reference is not on this device: a reference is shown only once, when the pass is issued. Withdraw it if you no longer have it, and get a new one here.'}
            </Text>
            <View accessibilityRole="list">
              {others.map((other) => (
                <OtherPass
                  key={other.id}
                  pass={other}
                  zone={zone.zone}
                  offline={offline}
                  onReload={() => void passes.refetch()}
                />
              ))}
            </View>
          </Section>
        ) : null}

        {issue.error && issueWithheld ? (
          <IssueWithheld error={issue.error} hasPass={pass !== null} />
        ) : issue.error ? (
          // "Check again" after no answer resends the same issue (same key), so one pass is issued.
          <CommandError
            error={issue.error}
            onRetry={() => void getPass()}
            notFound={ISSUE_NOT_AVAILABLE}
            denied={ISSUE_NOT_AVAILABLE}
          />
        ) : null}
        {saveProblem ? (
          <LiveRegion
            style={styles.block}
            testID="pass-save-problem"
            announcement={sentences(SAVE_PROBLEM_LABEL, SAVE_PROBLEM_TEXT)}
          >
            <StatusBadge tone="warning" label={SAVE_PROBLEM_LABEL} />
            <Text variant="callout">{SAVE_PROBLEM_TEXT}</Text>
          </LiveRegion>
        ) : null}
        {pass?.pendingRevoke && revokeProblem && tookEffectOutcomeLost(revokeProblem) ? (
          // The withdrawal committed before its answer was lost: never "still active". Reload
          // reads the passes again, and the list showing the previous pass revoked settles it.
          <OutcomeLost
            error={revokeProblem}
            what="the withdrawal of your previous pass"
            testID="pass-revoke-outcome-lost"
          />
        ) : pass?.pendingRevoke && (!revokeProblem || keepsIntentAfterFailure(revokeProblem)) ? (
          <LiveRegion
            style={styles.block}
            testID="pass-revoke-unconfirmed"
            // Not while the withdrawal is being sent again: its answer is announced instead.
            announcement={
              revoke.isProcessing
                ? null
                : sentences(UNCONFIRMED_LABEL, UNCONFIRMED_TEXT, offline ? null : 'Try again')
            }
            occurrence={revokeProblem}
          >
            <StatusBadge tone="warning" label={UNCONFIRMED_LABEL} />
            <Text variant="callout">{UNCONFIRMED_TEXT}</Text>
            <Button
              label="Try again"
              variant="secondary"
              busy={revoke.isProcessing}
              disabled={offline}
              onPress={() => void revokePrevious(pass)}
            />
            {revokeProblem ? (
              <SupportDetails
                errorCode={revokeProblem.code}
                reference={revokeProblem.correlationId}
              />
            ) : null}
          </LiveRegion>
        ) : revokeProblem ? (
          <LiveRegion
            style={styles.block}
            testID="pass-revoke-problem"
            announcement={sentences(STILL_ACTIVE_LABEL, STILL_ACTIVE_TEXT)}
            occurrence={revokeProblem}
          >
            <StatusBadge tone="warning" label={STILL_ACTIVE_LABEL} />
            <Text variant="callout">{STILL_ACTIVE_TEXT}</Text>
            <SupportDetails
              errorCode={revokeProblem.code}
              reference={revokeProblem.correlationId}
            />
          </LiveRegion>
        ) : null}
      </View>
    </Screen>
  );
}

const NO_PASS_TITLE = 'No pass on this device';
const NO_PASS_TEXT =
  'Get your own pass to show at the front desk. A pass for your whole family comes from the front desk.';
export const BROWSER_PASS_TITLE = 'Get your pass at the front desk';
/** In a browser nothing of the pass is kept (ADR-010). */
export const BROWSER_PASS_TEXT =
  'Press the button when you arrive. A browser does not keep the pass: it goes when you close or reload this page. The front desk can also find you by name.';
const BROWSER_OTHERS_TEXT =
  'You have an active pass that this page cannot show: on your phone, or from an earlier visit here. Withdraw it if you no longer have it.';
/** The organization shows the pass as a scannable symbol (PA-22, DEC-127). */
export const PASS_SYMBOL_CAPABILITY = 'pass_symbol';

/** What the symbol is, in the "More" fold. */
export const SYMBOL_NOTE =
  'The code on the pass holds the same reference that is written under it, and nothing else. The front desk can scan it or type the reference.';

const SAVE_PROBLEM_LABEL = 'New pass not saved';
const SAVE_PROBLEM_TEXT =
  'Your new pass could not be saved on this device, so your previous pass was kept and still works. Try again, or ask the front desk.';
const UNCONFIRMED_LABEL = 'Previous pass may still be active';
const UNCONFIRMED_TEXT =
  'We could not confirm the previous pass was withdrawn. Your new pass is ready.';
const STILL_ACTIVE_LABEL = 'Previous pass still active';
const STILL_ACTIVE_TEXT =
  'Your new pass is ready, but the previous one could not be withdrawn. Ask the front desk to revoke it.';
export const ISSUE_WITHHELD_LABEL = 'Pass issued, but its reference cannot be shown again';

/**
 * IDEMPOTENCY_SECRET_WITHHELD on an issue (§4.14, SPK-ENTRY-002): the earlier request issued a
 * pass whose reference was shown only in the answer that never arrived. It is not a failure, and
 * not a link to revoke from here: the pass is listed under "Other active passes", where it is
 * withdrawn, and the next "Get my pass" or "Replace" is a new request.
 */
function IssueWithheld({ error, hasPass }: { error: ApiError; hasPass: boolean }) {
  const styles = useStyles();
  const text = hasPass
    ? 'Your earlier request issued a new pass, but its reference is shown only once, in an answer that did not reach this device. The pass on this device still works. The new one is listed under "Other active passes": withdraw it there.'
    : 'Your earlier request issued a pass, but its reference is shown only once, in an answer that did not reach this device. It is listed under "Other active passes": withdraw it there, then get a new pass.';
  return (
    <LiveRegion
      style={styles.block}
      testID="pass-issue-withheld"
      announcement={sentences(ISSUE_WITHHELD_LABEL, text)}
      occurrence={error}
    >
      <StatusBadge tone="warning" label={ISSUE_WITHHELD_LABEL} />
      <Text variant="callout">{text}</Text>
      <SupportDetails errorCode={error.code} reference={error.correlationId} />
    </LiveRegion>
  );
}

/** The API's state of the stored pass, or why it cannot be told (SPK-UX-008). */
function PassStateLine({
  held,
  passes,
  offline,
  now,
}: {
  held: HeldPassState;
  passes: ApiQueryResult<'/me/passes'>;
  offline: boolean;
  now: Date;
}) {
  const styles = useStyles();
  const checked = passes.updatedAt ? formatAge(passes.updatedAt, now) : null;
  if (offline) {
    return (
      <View style={styles.pad}>
        <StatusBadge tone="warning" label="Shown from this device" />
        <Text variant="callout" tone="muted">
          You are offline. This is the pass stored on this device
          {held.kind === 'active' && checked ? `; it was active when checked ${checked}` : ''}. The
          desk checks it when scanned and may refuse it if it was revoked.
        </Text>
      </View>
    );
  }
  if (held.kind === 'active') {
    return (
      <View style={styles.pad}>
        <StatusBadge tone="success" label="Active" testID="pass-state" />
        {checked ? (
          <Text variant="callout" tone="muted">
            Checked {checked}.
          </Text>
        ) : null}
      </View>
    );
  }
  if (held.kind === 'unlisted') {
    return (
      <View style={styles.pad}>
        <StatusBadge tone="warning" label="Not confirmed" testID="pass-state" />
        <Text variant="callout" tone="muted">
          Your passes do not include this one, so the app cannot confirm it is active. If the desk
          cannot accept it, replace it here.
        </Text>
      </View>
    );
  }
  if (passes.error && presentationForError(passes.error) !== 'offline') {
    if (presentationForError(passes.error) === 'unavailable') {
      return (
        <Text variant="callout" tone="muted">
          Whether this pass is still active is not available to this account. If the desk cannot
          accept it, replace it here.
        </Text>
      );
    }
    return (
      <View style={styles.pad} testID="pass-state-error">
        <Text variant="callout" tone="muted">
          Could not check whether this pass is still active.
        </Text>
        <StateView variant="error" error={passes.error} onRetry={() => void passes.refetch()} />
      </View>
    );
  }
  return <StateView variant="loading" label="whether this pass is active" />;
}

/**
 * An active pass whose reference is not on this device: the holder may withdraw it
 * (`POST /v1/passes/{id}/revoke`, one intent per pass, with the listed revision, §4.9).
 */
function OtherPass({
  pass,
  zone,
  offline,
  onReload,
}: {
  pass: MyPass;
  zone: string;
  offline: boolean;
  onReload: () => void;
}) {
  const styles = useStyles();
  const [confirming, setConfirming] = useState(false);
  const withdraw = useApiCommand('post', '/passes/{id}/revoke', { invalidate: [MY_PASSES_KEY] });
  const submit = () =>
    void withdraw
      .submit({
        path: { id: pass.id },
        body: { reason: WITHDRAW_REASON, expectedRevision: pass.revision },
      })
      .catch(() => undefined);
  const error = withdraw.error;
  return (
    <View style={styles.other} testID={`pass-other-${pass.id}`}>
      <Text variant="body">Pass issued {formatWhen(pass.issuedAt, zone)}</Text>
      {withdraw.status !== 'success' ? <StatusBadge tone="success" label="Active" /> : null}
      {withdraw.status === 'success' ? (
        <LiveRegion announcement="Withdrawn">
          <StatusBadge tone="neutral" label="Withdrawn" />
        </LiveRegion>
      ) : confirming ? (
        <View style={styles.confirm}>
          <Text variant="body">
            Withdraw this pass? It stops working at the desk straight away.
          </Text>
          <Button
            label="Withdraw"
            busy={withdraw.isProcessing}
            disabled={offline}
            onPress={submit}
            testID={`pass-withdraw-confirm-${pass.id}`}
          />
          <Button label="Keep it" variant="secondary" onPress={() => setConfirming(false)} />
        </View>
      ) : (
        <Button
          label="Withdraw this pass"
          variant="secondary"
          disabled={offline}
          accessibilityHint="Asks before withdrawing; the pass stops working"
          onPress={() => setConfirming(true)}
          testID={`pass-withdraw-${pass.id}`}
        />
      )}
      {error ? (
        <CommandError
          error={error}
          onRetry={submit}
          onReload={onReload}
          notFound={WITHDRAW_NOT_AVAILABLE}
          denied={WITHDRAW_NOT_AVAILABLE}
        />
      ) : null}
    </View>
  );
}

/** Route component for app/pass.tsx: `?person=<id>` preselects that household member (1j). */
export function PassRoute() {
  const params = useLocalSearchParams<{ person?: string | string[] }>();
  const person = Array.isArray(params.person) ? params.person[0] : params.person;
  return (
    <>
      <Stack.Screen options={{ headerShown: false }} />
      <PassScreen personId={person ?? null} />
    </>
  );
}

export function PassScreen({ personId = null }: { personId?: string | null } = {}) {
  const { session } = useApp();
  // Signed in: the pass screen draws its own frame, with pull to refresh.
  if (session.status === 'signed_in') return <PassContent personFor={personId} />;
  return (
    <Screen>
      <RequireSession what="your facility pass">{null}</RequireSession>
    </Screen>
  );
}

const useStyles = makeStyles(({ colors }) => ({
  page: { gap: spacing.lg, paddingBottom: spacing.xl },
  night: { backgroundColor: colors.night },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: layout.gutter,
  },
  block: {
    marginHorizontal: layout.gutter,
    padding: spacing.lg,
    gap: spacing.sm,
    borderRadius: radius.lg,
    ...continuousCorners,
    backgroundColor: colors.background,
    borderWidth: 1,
    borderColor: colors.border,
  },
  pad: { paddingHorizontal: layout.gutter, paddingTop: spacing.md, gap: spacing.xs },
  actions: { paddingHorizontal: layout.gutter, gap: spacing.sm },
  more: { marginHorizontal: layout.gutter },
  confirm: { gap: spacing.sm },
  othersIntro: { paddingHorizontal: layout.gutter },
  other: {
    paddingVertical: spacing.sm,
    gap: spacing.sm,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
}));
