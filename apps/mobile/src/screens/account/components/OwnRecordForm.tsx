/**
 * Create your own record (SCR-C-01 "create or claim the Person"; SPK-IAM-001, SPK-IAM-002,
 * SPK-IAM-007). `POST /v1/me/person` makes the adult record of the signed-in account and links the
 * account to it; it grants nothing else. Email and phone are not asked here: they come from what
 * the sign-in service verified.
 *
 * When the API answers that a record with the same verified email or phone already exists (staff
 * made it at the desk), nothing was created: the person is told to claim that record instead, so
 * no second record is made.
 *
 * A claim link this account no longer needs is forgotten with the success, before the account is
 * read again, so the next step does not offer it; a newer link that arrived meanwhile is kept, and
 * so is the code of a child's record (`childClaim`), which can only be claimed after this step.
 *
 * States (SPK-UX-008): ready; validation failure (next to the field, input kept); offline (button
 * disabled, input kept); processing; success; recovery required (already linked: the account is
 * read again; no definite answer: "Check again" sends the same request, §4.9).
 */
import type { ApiError } from '@sportspark/api-client';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { useApiCommand } from '../../../api/useApiCommand';
import { forgetLinkSecretIfUnchanged, holdLinkSecret } from '../../../links/link-secrets';
import { useApp, useConnectivity } from '../../../providers/AppProviders';
import { Button } from '../../../ui/Button';
import { CommandError } from '../../../ui/CommandError';
import { DateField } from '../../../ui/DateField';
import { TextField } from '../../../ui/Field';
import { LiveRegion, sentences } from '../../../ui/announce';
import { StatusBadge } from '../../../ui/StatusBadge';
import { Text } from '../../../ui/Text';
import { layout, spacing } from '../../../ui/theme';
import { ME_QUERY_KEY } from './account-data';

/** RESOURCE_CONFLICT with the API's way forward: a desk-made record holds this verified contact. */
export function existingRecordToClaim(error: ApiError): 'email' | 'phone' | null {
  if (error.code !== 'RESOURCE_CONFLICT') return null;
  const details = error.details as { resolution?: unknown; kind?: unknown } | undefined;
  if (details?.resolution !== 'claim_existing_record') return null;
  return details.kind === 'phone' ? 'phone' : 'email';
}

/** The API's refusals about the date of birth, in the words shown under the field. */
export function dateOfBirthRefusal(error: ApiError | null): string | null {
  if (error?.code !== 'VALIDATION_FAILED') return null;
  const details = error.details as { derivedKind?: unknown } | null | undefined;
  return details?.derivedKind === 'child'
    ? 'This record is for an adult. Ask the front desk to make a record for someone younger.'
    : null;
}

export function OwnRecordForm({
  claimToken = null,
  childClaim = null,
  onUseClaimCode,
}: {
  /** The claim code from the link this account opened, forgotten once the record is made. */
  claimToken?: string | null;
  /** A code the API said is for a child's record: kept, to be claimed after this step. */
  childClaim?: string | null;
  /** Shows the claim form instead (offered when the desk already has this person's record). */
  onUseClaimCode?: () => void;
}) {
  const { services } = useApp();
  const offline = useConnectivity().reachable === false;
  const queryClient = useQueryClient();
  const [givenName, setGivenName] = useState('');
  const [familyName, setFamilyName] = useState('');
  const [dateOfBirth, setDateOfBirth] = useState<string | null>(null);
  const [attempted, setAttempted] = useState(false);
  const create = useApiCommand('post', '/me/person', {
    invalidate: [ME_QUERY_KEY],
    beforeInvalidate: () => {
      if (childClaim !== null) holdLinkSecret('claim', childClaim);
      else if (claimToken !== null) forgetLinkSecretIfUnchanged('claim', claimToken);
    },
  });

  const submit = async () => {
    setAttempted(true);
    if (givenName.trim() === '' || familyName.trim() === '' || dateOfBirth === null) return;
    try {
      await create.submit({
        body: { givenName: givenName.trim(), familyName: familyName.trim(), dateOfBirth },
      });
    } catch (error) {
      // Shown below from create.error; the input is kept (SPK-UX-008). An account that turns out
      // to be linked already is read again, so the screen shows the record it has.
      if ((error as ApiError).code === 'RESOURCE_CONFLICT') {
        await queryClient.invalidateQueries({ queryKey: ME_QUERY_KEY });
      }
    }
  };

  if (create.data) {
    const done = 'Your record is linked to this account.';
    return (
      <LiveRegion
        style={styles.result}
        testID="own-record-result"
        announcement={sentences('Created', done)}
      >
        <StatusBadge tone="success" label="Created" />
        <Text>{done}</Text>
      </LiveRegion>
    );
  }

  const edit =
    <V,>(set: (value: V) => void) =>
    (value: V) => {
      set(value);
      if (create.error) create.reset();
    };
  const refusedDate = dateOfBirthRefusal(create.error);
  const toClaim = create.error ? existingRecordToClaim(create.error) : null;
  return (
    <View style={styles.form}>
      <Text inset>
        Make your own record. It is for you, an adult. You add your children after this step.
      </Text>
      <TextField
        label="First name"
        autoCapitalize="words"
        autoComplete="given-name"
        required
        style={styles.field}
        value={givenName}
        onChangeText={edit(setGivenName)}
        error={attempted && givenName.trim() === '' ? 'Enter your first name.' : null}
        editable={!create.isProcessing}
        testID="own-given-name"
      />
      <TextField
        label="Last name"
        autoCapitalize="words"
        autoComplete="family-name"
        required
        style={styles.field}
        value={familyName}
        onChangeText={edit(setFamilyName)}
        error={attempted && familyName.trim() === '' ? 'Enter your last name.' : null}
        editable={!create.isProcessing}
        testID="own-family-name"
      />
      <DateField
        label="Date of birth"
        required
        style={styles.field}
        value={dateOfBirth}
        onChange={edit(setDateOfBirth)}
        maximumDate={services.now().toISOString().slice(0, 10)}
        error={attempted && dateOfBirth === null ? 'Enter your date of birth.' : refusedDate}
        disabled={create.isProcessing}
        testID="own-date-of-birth"
      />
      <View style={styles.inset}>
        <Button
          label="Create my record"
          onPress={() => void submit()}
          busy={create.isProcessing}
          disabled={offline}
          accessibilityHint={offline ? 'Needs a connection' : undefined}
          testID="own-record-create"
        />
      </View>
      {offline ? (
        <Text tone="muted" inset>
          Creating a record needs a connection. What you typed is kept.
        </Text>
      ) : null}
      {toClaim ? (
        <ClaimInstead kind={toClaim} onUseClaimCode={onUseClaimCode} />
      ) : create.error && !refusedDate ? (
        <CommandError error={create.error} onRetry={() => void submit()} wording="registration" />
      ) : null}
    </View>
  );
}

function ClaimInstead({
  kind,
  onUseClaimCode,
}: {
  kind: 'email' | 'phone';
  onUseClaimCode?: () => void;
}) {
  const message = `The front desk already has a record with your verified ${
    kind === 'email' ? 'email address' : 'phone number'
  }. Nothing new was created. Ask the front desk for a claim code to link your account to that record.`;
  return (
    <LiveRegion
      style={styles.result}
      testID="own-record-claim-instead"
      announcement={sentences('A record already exists', message)}
    >
      <StatusBadge tone="warning" label="A record already exists" />
      <Text>{message}</Text>
      {onUseClaimCode ? (
        <Button label="Enter a claim code" variant="secondary" onPress={onUseClaimCode} />
      ) : null}
    </LiveRegion>
  );
}

const styles = StyleSheet.create({
  form: { gap: spacing.md },
  inset: { paddingHorizontal: spacing.lg },
  field: { paddingHorizontal: layout.gutter },
  result: { paddingHorizontal: spacing.lg, gap: spacing.sm },
});
