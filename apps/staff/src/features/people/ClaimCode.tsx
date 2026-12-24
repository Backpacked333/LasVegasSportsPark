/**
 * Claim codes (SPK-IAM-002, §4.14): a record staff made becomes the customer's own when they enter
 * the code in the customer app. The code is shown once, to hand over at the desk; only its hash is
 * kept, so a lost code is withdrawn and a new one given.
 *
 * - An adult's own record: the code is handed over in person, to somebody staff identified. It is
 *   not offered while an account is linked already.
 * - A child's record: the code makes the person who enters it the child's guardian with exactly the
 *   permissions chosen here, and works only for an account with the phone number or email address
 *   given here confirmed. Given an email address, it is emailed there too.
 */
import type { Schema } from '@sportspark/api-client';
import { useState } from 'react';
import { usePermissions } from '../../api/permissions';
import { useApiCommand } from '../../api/useApiCommand';
import { useApp } from '../../providers/AppProviders';
import { Button } from '../../ui/Button';
import { CommandError, fieldErrorsOf } from '../../ui/CommandFeedback';
import { CheckboxField, CheckboxGroup, SelectField, TextField } from '../../ui/FormFields';
import { OneTimeCode } from '../../ui/OneTimeCode';
import { StatusBadge } from '../../ui/StatusBadge';
import { formatDateTime } from '../../ui/time';
import { useGuardianPermissions } from '../operations/supervised-pickup';
import { EmailAgain, EmailOutcome } from './CodeEmail';
import {
  contactProblem,
  GUARDIAN_PERMISSIONS,
  recordedPermissions,
  phoneForRecord,
  type ContactKind,
} from './new-person';
import type { GrantPermission } from './people';

export const ISSUE_CLAIM_ACTION = 'identity.issue_claim';
export const REVOKE_CLAIM_ACTION = 'identity.revoke_claim';

type ClaimIssued = Schema<'ClaimIssued'>;
export type ClaimSummary = Schema<'ClaimSummary'>;

const AUTHORITY_KEY = ['api', '/people/{id}/authority'] as const;

const VALIDITY = [
  { value: '24', label: 'for 1 day' },
  { value: '168', label: 'for 7 days' },
  { value: '720', label: 'for 30 days' },
] as const;

/** The address the customer app opens for a claim code (apps/mobile/src/links/link-targets.ts). */
export function claimLink(token: string): string {
  return `sportspark://link?to=claim&token=${token}`;
}

function IssuedClaim({ issued, name }: { issued: ClaimIssued; name: string }) {
  const own = issued.kind === 'self';
  return (
    <div className="claim-issued" data-claim-id={issued.id}>
      <StatusBadge tone="pending" label="Claim code ready" />
      <p>
        {own
          ? `Give this code to ${name}, in person. Whoever enters it takes over this record.`
          : `Give this code to the parent or guardian of ${name}. It works for the phone number or email address you entered.`}{' '}
        It is shown only now, and works until {formatDateTime(issued.expiresAt)}.
      </p>
      <EmailOutcome delivery={issued.emailDelivery} to={issued.emailedTo} what="code" />
      <OneTimeCode
        label="Claim code"
        value={issued.token}
        copyLabel="Copy the code"
        copied="Copied. Paste it in a message to them."
        printTitle={`Claim code for ${name}. In the app, sign in, choose "I have a claim code" and enter it.`}
        scan={{ value: claimLink(issued.token), label: 'Claim code to scan with the phone camera' }}
      />
      <p className="caption">
        They scan it with the phone the app is on, or sign in to the app, choose “I have a claim
        code” and type it.
      </p>
    </div>
  );
}

export function GiveClaimCode({
  person,
}: {
  person: {
    id: string;
    name: string;
    kind: 'adult' | 'child';
    /** An email address confirmed as this person's: the code can also go there. */
    confirmedEmail?: string | null;
  };
}) {
  const { online } = useApp();
  const permissions = usePermissions();
  const asked = useGuardianPermissions();
  const child = person.kind === 'child';
  const [open, setOpen] = useState(false);
  const [validity, setValidity] = useState('168');
  const [allowed, setAllowed] = useState<GrantPermission[]>(
    GUARDIAN_PERMISSIONS.map((p) => p.value),
  );
  const [kind, setKind] = useState<ContactKind>('phone');
  const [contact, setContact] = useState('');
  const [alsoEmail, setAlsoEmail] = useState(false);
  const [attempted, setAttempted] = useState(false);
  const [issued, setIssued] = useState<ClaimIssued | null>(null);
  const issue = useApiCommand('post', '/people/{id}/claims', { invalidate: [AUTHORITY_KEY] });
  const server = fieldErrorsOf(issue.error);

  if (permissions.isPermitted(ISSUE_CLAIM_ACTION) !== true) return null;
  if (issued) {
    return (
      <>
        <IssuedClaim issued={issued} name={person.name} />
        <div>
          <Button
            variant="secondary"
            onClick={() => {
              setIssued(null);
              setOpen(false);
              setAttempted(false);
              issue.reset();
            }}
          >
            Done
          </Button>
        </div>
      </>
    );
  }
  if (!open) {
    return (
      <div className="claim-start">
        <Button variant="secondary" disabled={!online} onClick={() => setOpen(true)}>
          Give a claim code
        </Button>
        <p className="caption">
          {child
            ? 'For a parent or guardian who uses the app: the child then shows in their family.'
            : 'For a customer who uses the app: their record, children and registrations then show there.'}
        </p>
      </div>
    );
  }
  const contactError = child ? contactProblem(kind, contact) : null;
  const permissionError = child && allowed.length === 0 ? 'Choose at least one.' : null;
  const submit = () => {
    setAttempted(true);
    if (contactError || permissionError) return;
    void issue
      .submit({
        path: { id: person.id },
        body: {
          expiresInHours: Number(validity),
          ...(child
            ? {
                kind: 'guardian' as const,
                requestedPermissions: recordedPermissions(allowed, asked),
                recipientContact: {
                  kind,
                  value: kind === 'phone' ? phoneForRecord(contact) : contact.trim(),
                },
              }
            : {
                kind: 'self' as const,
                requestedPermissions: [],
                ...(person.confirmedEmail && alsoEmail ? { emailCode: true } : {}),
              }),
        },
      })
      .then(setIssued)
      .catch(() => undefined);
  };
  return (
    <form
      noValidate
      className="form"
      aria-label={`Give a claim code for ${person.name}`}
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      {child ? (
        <>
          <CheckboxGroup
            legend="What the parent or guardian may do"
            options={asked}
            value={allowed}
            onChange={(next) => setAllowed(next as GrantPermission[])}
            error={attempted ? permissionError : null}
          />
          <SelectField
            label="Their account is known by"
            options={[
              { value: 'phone', label: 'phone number' },
              { value: 'email', label: 'email address' },
            ]}
            value={kind}
            onChange={(next) => setKind(next as ContactKind)}
          />
          <TextField
            label={kind === 'phone' ? 'Their phone number' : 'Their email address'}
            type={kind === 'phone' ? 'tel' : 'email'}
            required
            hint="The one they sign in to the app with."
            value={contact}
            onChange={setContact}
            error={(attempted ? contactError : null) ?? server['recipientContact']}
          />
        </>
      ) : (
        <>
          <p>
            Check who you are talking to first: whoever enters the code takes over the record of{' '}
            {person.name}.
          </p>
          {person.confirmedEmail ? (
            <CheckboxField
              label={`Also email it to ${person.confirmedEmail}`}
              checked={alsoEmail}
              onChange={setAlsoEmail}
            />
          ) : null}
        </>
      )}
      <SelectField
        label="The code works"
        options={VALIDITY}
        value={validity}
        onChange={setValidity}
      />
      <div className="actions-row">
        <Button type="submit" busy={issue.isProcessing} disabled={!online || issue.isProcessing}>
          Make the code
        </Button>
        <Button variant="secondary" disabled={issue.isProcessing} onClick={() => setOpen(false)}>
          Cancel
        </Button>
      </div>
      <CommandError error={issue.error} onRetry={() => void submit()} />
    </form>
  );
}

/** "Send again" for an open claim that was emailed before. */
export function EmailClaimAgain({ claim }: { claim: ClaimSummary }) {
  const permissions = usePermissions();
  if (permissions.isPermitted(ISSUE_CLAIM_ACTION) !== true || !claim.emailedTo) return null;
  return (
    <EmailAgain
      path="/claims/{id}/email"
      id={claim.id}
      revision={claim.revision}
      to={claim.emailedTo}
      invalidate={[AUTHORITY_KEY]}
    />
  );
}

/** Withdraws a code that was lost or given to the wrong person; it stops working at once. */
export function WithdrawClaim({ claim }: { claim: ClaimSummary }) {
  const { online } = useApp();
  const permissions = usePermissions();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [attempted, setAttempted] = useState(false);
  const revoke = useApiCommand('post', '/claims/{id}/revoke', { invalidate: [AUTHORITY_KEY] });
  if (permissions.isPermitted(REVOKE_CLAIM_ACTION) !== true) return null;
  if (!open) {
    return (
      <Button
        variant="secondary"
        disabled={!online}
        aria-label={`Withdraw the code issued ${formatDateTime(claim.createdAt)}`}
        onClick={() => setOpen(true)}
      >
        Withdraw
      </Button>
    );
  }
  const submit = () => {
    setAttempted(true);
    if (!reason.trim()) return;
    void revoke
      .submit({
        path: { id: claim.id },
        body: { reason: reason.trim(), expectedRevision: claim.revision },
      })
      .catch(() => undefined);
  };
  return (
    <form
      noValidate
      className="form"
      aria-label="Withdraw the claim code"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <TextField
        label="Why it is withdrawn"
        required
        value={reason}
        onChange={setReason}
        error={attempted && !reason.trim() ? 'Say why, for example "the paper was lost".' : null}
      />
      <div className="actions-row">
        <Button type="submit" busy={revoke.isProcessing} disabled={!online || revoke.isProcessing}>
          Withdraw the code
        </Button>
        <Button variant="secondary" disabled={revoke.isProcessing} onClick={() => setOpen(false)}>
          Keep it
        </Button>
      </div>
      <CommandError
        error={revoke.error}
        onRetry={submit}
        onReload={() => {
          revoke.reset();
          setOpen(false);
        }}
      />
    </form>
  );
}
