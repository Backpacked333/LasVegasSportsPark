/**
 * A code or link that is shown once (§4.14): the API keeps only its hash, so it can be copied or
 * printed now and never read again. Used wherever staff hand a person the way into their own record
 * or their staff access (SPK-IAM-002, SPK-IAM-004). The value is text on this page only: never in
 * an address, a log or the browser's storage.
 */
import { useState } from 'react';
import { Button } from './Button';
import { QrCode } from './QrCode';
import './one-time-code.css';

export function OneTimeCode({
  label,
  value,
  copyText = value,
  copyLabel,
  copied,
  printTitle,
  scan,
}: {
  /** What it is, e.g. "Claim code". */
  label: string;
  value: string;
  /** What "copy" puts on the clipboard, when it is more than the value itself. */
  copyText?: string;
  copyLabel: string;
  /** Said after a copy, e.g. "Copied. Paste it in a message to them." */
  copied: string;
  /** Offers printing, with this line above the code on the sheet. */
  printTitle?: string;
  /** Also shown as a code to scan: what it opens, and what the picture is called. */
  scan?: { value: string; label: string };
}) {
  const [outcome, setOutcome] = useState<string | null>(null);
  const copy = () => {
    const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
    if (!clipboard) {
      setOutcome('Copying is not available in this browser. Select the text above instead.');
      return;
    }
    void clipboard.writeText(copyText).then(
      () => setOutcome(copied),
      () => setOutcome('Could not copy. Select the text above instead.'),
    );
  };
  const print = () => {
    const page = document.documentElement;
    page.dataset.print = 'one-time-code';
    const done = () => delete page.dataset.print;
    window.addEventListener('afterprint', done, { once: true });
    window.print();
  };
  return (
    <div className="one-time-code">
      <dl className="one-time-code-value">
        <dt>{label}</dt>
        <dd>
          <code data-testid="one-time-code">{value}</code>
        </dd>
      </dl>
      {scan ? <QrCode value={scan.value} label={scan.label} /> : null}
      {printTitle ? <p className="one-time-code-print">{printTitle}</p> : null}
      <div className="actions-row">
        <Button variant="secondary" onClick={copy}>
          {copyLabel}
        </Button>
        {printTitle ? (
          <Button variant="secondary" onClick={print}>
            Print it
          </Button>
        ) : null}
      </div>
      <p className="caption" role="status">
        {outcome}
      </p>
    </div>
  );
}
