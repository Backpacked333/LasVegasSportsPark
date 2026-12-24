/**
 * Claim a participant record entered at the front desk (SCR-C-01 "create or claim the Person",
 * SCR-C-31; SPK-IAM-002: a staff-entered registration is claimable by the correct verified
 * customer without creating another participant). `POST /v1/claims/accept`, with the code in the body
 * and never in the address, which servers on the way may log (§4.14):
 *
 * - a self claim links this login account to the person the desk created;
 * - a guardian claim records guardianship with exactly the permissions the claim carried.
 *
 * A guardian claim needs a person to record as guardian, so an account with no record of its own
 * is told to make that first (`onOwnRecordRequired` keeps the code for afterwards).
 *
 * The code is a secret: it arrives from a link (held in memory, src/links/link-secrets) or is typed;
 * it is never stored or logged. One idempotency key per code (§4.9): "Try again" reuses it.
 */
import type { ApiError, Schema } from '@sportspark/api-client';
import { useQueryClient } from '@tanstack/react-query';
import { useRouter, type Href } from 'expo-router';
import { useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { detailCodeOf } from '../../../api/error-details';
import { useApiCommand } from '../../../api/useApiCommand';
import { FacilityContact } from '../../../features/support/FacilityContact';
import { forgetLinkSecret } from '../../../links/link-secrets';
import { isLinkToken, pastedInvitationPath } from '../../../links/link-targets';
import { useConnectivity } from '../../../providers/AppProviders';
import { Button } from '../../../ui/Button';
import { StateView } from '../../../ui/StateView';
import { LiveRegion, sentences } from '../../../ui/announce';
import { StatusBadge } from '../../../ui/StatusBadge';
import { layout, spacing } from '../../../ui/theme';
import {
  listPermissions,
  ME_QUERY_KEY,
  personNameText,
  usePersonName,
  useSpokenPermissions,
} from './account-data';
import { CommandError } from '../../../ui/CommandError';
import { Text } from '../../../ui/Text';
import { TextField } from '../../../ui/Field';

type ClaimAccepted = Schema<'ClaimAccepted'>;

const OWN_RECORD_FIRST =
  "This code is for a child's record. Make your own record first; then you can claim the child's record with the same code.";

/** INVALID_TRANSITION on a claim: the state it is in now (journeys.md section 3 wording). */
export function claimNoLongerOpen(error: ApiError): string | null {
  if (error.code !== 'INVALID_TRANSITION') return null;
  const from = (error.details as { from?: unknown } | undefined)?.from;
  if (from === 'accepted') return 'This claim code has already been used.';
  if (from === 'expired') return 'This claim code has expired. Ask the front desk for a new one.';
  if (from === 'revoked') return 'This claim code was withdrawn. Ask the front desk for a new one.';
  return 'This claim code can no longer be used. Ask the front desk for a new one.';
}

/** The code is for a child's record and this account has no record of its own yet. */
export function needsOwnRecordFirst(error: ApiError | null): boolean {
  return error?.code === 'ACCESS_DENIED' && detailCodeOf(error) === 'OWN_RECORD_REQUIRED';
}

/** The code itself, whether typed or pasted as the link that carries it. */
export function claimCodeOf(input: string): string {
  const trimmed = input.trim();
  const inLink = /[?&#]token=([A-Za-z0-9_-]+)/.exec(trimmed);
  return inLink ? (inLink[1] as string) : trimmed;
}

export function ClaimForm({
  initialToken = null,
  intro,
  onOwnRecordRequired,
}: {
  initialToken?: string | null;
  intro: string;
  /** Goes on to create one's own record, keeping this code to claim after it. */
  onOwnRecordRequired?: (token: string) => void;
}) {
  const { reachable } = useConnectivity();
  const offline = reachable === false;
  const [token, setToken] = useState(initialToken ?? '');
  const [attempted, setAttempted] = useState(false);
  const queryClient = useQueryClient();
  const router = useRouter();
  const claim = useApiCommand('post', '/claims/accept');

  // A pasted link holds the code: the code is taken from it, never the whole link.
  const trimmed = claimCodeOf(token);
  const formatError =
    trimmed.length === 0
      ? 'Enter the claim code.'
      : isLinkToken(trimmed)
        ? null
        : 'A claim code has at least 16 letters, numbers, dashes or underscores.';

  const submit = async () => {
    // An invitation's link pasted here opens the invitation; it is not a claim code.
    const invitation = pastedInvitationPath(token);
    if (invitation) {
      setToken('');
      setAttempted(false);
      router.push(invitation as Href);
      return;
    }
    setAttempted(true);
    if (formatError) return;
    try {
      await claim.submit({ body: { token: trimmed } });
    } catch (error) {
      // Shown below from claim.error; the code stays in the field (SPK-UX-008). A code the API
      // says is used, expired, withdrawn or unknown is dead: forget the one from the link so no
      // later screen offers it again.
      const failure = error as ApiError;
      if (claimNoLongerOpen(failure) !== null || failure.isNotFound) forgetLinkSecret('claim');
      return;
    }
    // Forget the used code before /me refreshes, so no later step offers it again.
    forgetLinkSecret('claim');
    await queryClient.invalidateQueries({ queryKey: ME_QUERY_KEY });
  };
  if (claim.data) return <ClaimResult result={claim.data} />;

  const stale = claim.error ? claimNoLongerOpen(claim.error) : null;
  return (
    <View style={styles.form}>
      <Text inset>{intro}</Text>
      <TextField
        label="Claim code"
        autoCapitalize="none"
        autoComplete="off"
        errorAnnouncement="message"
        style={styles.field}
        hint={initialToken ? 'Filled in from the link you opened.' : 'From the front desk.'}
        value={token}
        onChangeText={(value) => {
          setToken(value);
          if (claim.error) claim.reset();
        }}
        error={attempted ? formatError : null}
        editable={!claim.isProcessing}
        testID="claim-code"
      />
      <View style={styles.inset}>
        <Button
          label="Claim record"
          onPress={() => void submit()}
          busy={claim.isProcessing}
          disabled={offline}
          accessibilityHint={offline ? 'Needs a connection' : undefined}
        />
      </View>
      {offline ? (
        <Text tone="muted" inset>
          Claiming needs a connection. Your code is kept.
        </Text>
      ) : null}
      {claim.error && stale ? (
        <View style={styles.result}>
          <StatusBadge tone="neutral" label="Claim code no longer open" />
          <Text>{stale}</Text>
          <FacilityContact />
        </View>
      ) : needsOwnRecordFirst(claim.error) ? (
        <LiveRegion
          style={styles.result}
          testID="claim-own-record-first"
          announcement={sentences(OWN_RECORD_FIRST)}
        >
          <Text>{OWN_RECORD_FIRST}</Text>
          {onOwnRecordRequired ? (
            <Button
              label="Make my own record first"
              variant="secondary"
              onPress={() => onOwnRecordRequired(trimmed)}
            />
          ) : null}
        </LiveRegion>
      ) : claim.error ? (
        <>
          <CommandError
            error={claim.error}
            onRetry={() => void submit()}
            notFound={{
              title: 'Claim code not recognised',
              description: 'Check the code with the front desk and enter it again.',
            }}
          />
          <View style={styles.inset}>
            <FacilityContact />
          </View>
        </>
      ) : null}
    </View>
  );
}

function ClaimResult({ result }: { result: ClaimAccepted }) {
  if (result.claim.kind === 'self') {
    const linked = 'Your account is now linked to your participant record.';
    return (
      <LiveRegion
        style={styles.result}
        testID="claim-result"
        announcement={sentences('Linked', linked)}
      >
        <StatusBadge tone="success" label="Linked" />
        <Text>{linked}</Text>
      </LiveRegion>
    );
  }
  return <GuardianClaimResult result={result} />;
}

function GuardianClaimResult({ result }: { result: ClaimAccepted }) {
  const name = usePersonName(result.claim.subjectPersonId);
  const spoken = useSpokenPermissions();
  const granted = result.grants.filter((g) => g.effective).map((g) => g.permission);
  const recorded = `You are now recorded as guardian of ${personNameText(name)} with these permissions: ${listPermissions(spoken(granted))}.`;
  return (
    <View style={styles.result} testID="claim-result">
      {/* The claim's outcome is announced (SPK-UX-009); "No permissions yet" announces itself. */}
      <LiveRegion announcement={sentences('Claimed', recorded, 'Nothing else was granted.')}>
        <StatusBadge tone="success" label="Claimed" />
        <Text>{recorded}</Text>
        <Text tone="muted">Nothing else was granted.</Text>
      </LiveRegion>
      {granted.length === 0 ? (
        <StateView
          variant="unavailable"
          title="No permissions yet"
          description="The claim carried no permissions that are in effect now. Ask the front desk."
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  form: { gap: spacing.md },
  inset: { paddingHorizontal: spacing.lg },
  field: { paddingHorizontal: layout.gutter },
  result: { paddingHorizontal: spacing.lg, gap: spacing.sm },
});
