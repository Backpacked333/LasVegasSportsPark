/**
 * SCR-S-20 Recovering a login account (SPK-AT-025; `POST /v1/accounts/{id}/relink`): the person's
 * existing account is pointed at a new sign-in when the old one is lost. Offered to the staff who
 * may recover accounts (the API names the account to them only). It restores what the account
 * already had and adds nothing: family access, roles and records stay exactly as they are, and
 * the old sign-in stops working; staff confirm that before anything is sent. How the caller's
 * identity is checked first is the operator's procedure (pending decision), so the form asks staff
 * to record it as the reason.
 */
import type { Schema } from '@sportspark/api-client';
import { useState } from 'react';
import { useApiCommand } from '../../api/useApiCommand';
import { CommandButton } from '../../features/competition/CommandButton';
import { CommandError } from '../../features/competition/CommandError';
import { SuccessNote, keys, useRefetch } from '../../features/competition/feedback';
import { CheckboxField, TextAreaField, TextField } from '../../features/competition/fields';
import { Button } from '../../ui/Button';

type Account = NonNullable<Schema<'PersonAuthority'>['account']>;

export function RelinkSignIn({ account }: { account: Account }) {
  const [open, setOpen] = useState(false);
  const [issuer, setIssuer] = useState(account.issuer);
  const [subject, setSubject] = useState('');
  const [reason, setReason] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [problems, setProblems] = useState<Record<string, string>>({});
  const relink = useApiCommand('post', '/accounts/{id}/relink', {
    invalidate: keys('/people/{id}/authority', '/audit-records'),
  });
  const reload = useRefetch(['/people/{id}/authority']);
  const settle = (sent: ReturnType<typeof relink.submit>) =>
    void sent
      .then(() => {
        setOpen(false);
        setSubject('');
        setReason('');
        setConfirmed(false);
      })
      .catch(() => undefined);
  const submit = () => {
    const found: Record<string, string> = {};
    if (!issuer.trim()) found.issuer = 'Enter the address of the sign-in service.';
    if (!subject.trim()) found.subject = 'Enter the user ID of the new sign-in.';
    if (!reason.trim()) found.reason = 'Say why, and how you checked who is asking.';
    if (!confirmed) found.confirmed = 'Confirm that you checked who is asking.';
    setProblems(found);
    if (Object.keys(found).length > 0) return;
    settle(
      relink.submit({
        path: { id: account.id },
        body: {
          issuer: issuer.trim(),
          subject: subject.trim(),
          reason: reason.trim(),
          expectedRevision: account.revision,
        },
      }),
    );
  };
  if (!open) {
    return (
      <div className="actions">
        <Button
          variant="secondary"
          onClick={() => {
            relink.reset();
            setIssuer(account.issuer);
            setOpen(true);
          }}
        >
          Relink sign-in
        </Button>
        {relink.status === 'success' ? (
          <SuccessNote>The account opens with the new sign-in</SuccessNote>
        ) : null}
      </div>
    );
  }
  return (
    <form
      className="form"
      noValidate
      aria-label="Relink sign-in"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <p>
        For someone who can no longer sign in the old way. Their account opens with the new sign-in
        and the old one stops working. No family access, role or record is added or changed.
      </p>
      <TextField
        label="User ID of the new sign-in"
        required
        value={subject}
        onChange={setSubject}
        error={problems.subject}
        hint="As the sign-in service shows it for the person's new login. It is not the email address."
      />
      <TextField
        label="Address of the sign-in service"
        required
        value={issuer}
        onChange={setIssuer}
        error={problems.issuer}
        hint="The same as before unless the park changed its sign-in service."
      />
      <TextAreaField
        label="Reason (kept in the audit record)"
        required
        value={reason}
        onChange={setReason}
        error={problems.reason}
      />
      <CheckboxField
        label="I checked that this is the person the account belongs to"
        checked={confirmed}
        onChange={setConfirmed}
      />
      {problems.confirmed ? (
        <p className="error-text" role="alert">
          {problems.confirmed}
        </p>
      ) : null}
      <div className="actions">
        <CommandButton type="submit" busy={relink.isProcessing}>
          Relink the account
        </CommandButton>
        <Button variant="secondary" onClick={() => setOpen(false)}>
          Keep it as it is
        </Button>
      </div>
      <CommandError
        error={relink.error}
        onRetry={() => settle(relink.resend())}
        onReload={() => {
          relink.reset();
          reload();
        }}
      />
    </form>
  );
}
