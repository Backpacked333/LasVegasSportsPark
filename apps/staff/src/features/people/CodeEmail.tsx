/**
 * What became of the email that carries an invitation or claim code (SPK-IAM-002, SPK-IAM-004,
 * §4.11), in the API's words: queued, taken by the email service (which is not proof it arrived),
 * refused, or unknown. Where nothing was emailed the screen says to hand the code over. "Send
 * again" emails a new code and stops the earlier emailed one; the code shown on the screen that
 * made it keeps working.
 */
import type { Schema } from '@sportspark/api-client';
import { useState } from 'react';
import { useApiCommand } from '../../api/useApiCommand';
import { useApp } from '../../providers/AppProviders';
import { Button } from '../../ui/Button';
import { CommandError } from '../../ui/CommandFeedback';

export type EmailDelivery = Schema<'EmailDelivery'>;

/** Under a code that was just made; `what` is "code" or "link". */
export function EmailOutcome({
  delivery,
  to,
  what,
}: {
  delivery: EmailDelivery;
  to: string | null;
  what: 'code' | 'link';
}) {
  return (
    <p data-email-delivery={delivery}>
      {delivery === 'not_sent' || !to
        ? `Not sent: hand this ${what} over yourself.`
        : `Also on its way to ${to} by email.`}
    </p>
  );
}

/** In a list, about an invitation or claim that is still open. */
export function emailWords(delivery: EmailDelivery, to: string | null): string {
  if (!to) return 'not emailed';
  switch (delivery) {
    case 'queued':
      return `email to ${to} on its way`;
    case 'sent':
      return `emailed to ${to}`;
    case 'failed':
      return `the email to ${to} was refused`;
    case 'unknown':
      return `it is not known whether the email to ${to} was sent`;
    case 'not_sent':
      return 'not emailed';
  }
}

/** "Send again" for an open invitation or claim that was emailed before. */
export function EmailAgain({
  path,
  id,
  revision,
  to,
  invalidate,
}: {
  path: '/staff-invitations/{id}/email' | '/claims/{id}/email';
  id: string;
  revision: number;
  to: string;
  invalidate: ReadonlyArray<readonly unknown[]>;
}) {
  const { online } = useApp();
  const [done, setDone] = useState(false);
  const send = useApiCommand('post', path, { invalidate });
  const submit = () => {
    setDone(false);
    void send
      .submit({ path: { id }, body: { expectedRevision: revision } })
      .then(() => setDone(true))
      .catch(() => undefined);
  };
  return (
    <>
      <Button
        variant="secondary"
        busy={send.isProcessing}
        disabled={!online || send.isProcessing}
        aria-label={`Send the email to ${to} again`}
        onClick={submit}
      >
        Send again
      </Button>
      <span className="caption" role="status">
        {done ? 'On its way. What the earlier email holds no longer works.' : null}
      </span>
      <CommandError error={send.error} onRetry={submit} onReload={() => send.reset()} />
    </>
  );
}
