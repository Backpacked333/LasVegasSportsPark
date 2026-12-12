/**
 * StateView: the SPK-UX-008 states a screen shows instead of (or above) its content, as defined in
 * docs/package-a/screen-and-journey-inventory.md section 3. Same variants and wording as the
 * customer app (SPK-UX-010 consistent terminology):
 *
 * - loading, empty, error (code, safe message, correlation reference, recovery action),
 * - offline-stale (age of what is shown, actions unavailable offline),
 * - unavailable (protected NOT_FOUND or ACCESS_DENIED: "not available", never "exists but denied"),
 * - pending-decision (says in words that a decision is pending and who owns it; nothing invented),
 * - turned-off (a conditional capability the organization has switched off, K-12: says who
 *   decides whether it is used). An `error` that is the API's
 *   ACCESS_DENIED `CAPABILITY_DISABLED` answer renders this state too, so every screen shows a
 *   turned-off capability the same way, never as "not available to you" or a failure.
 *
 * Staff screens follow the customer app's copy rule (PA-11, SPK-UX-011 **Proposed**; tour issue
 * 4-4): a pending decision is named in words, never by its code. The decision and requirement
 * codes stay on the element (`data-decisions`) for support and tests, and in the documentation.
 */
import {
  formatAge,
  recoveryActionFor,
  turnedOffFromError,
  turnedOffLabel,
  type ApiError,
} from '@sportspark/api-client';
import type { ReactNode } from 'react';
import { Button } from './Button';
import { CommandButton } from './CommandButton';
import { Icon } from './Icon';
import { StatusBadge } from './StatusBadge';

/**
 * "Fee rules is not available yet: it waits on a decision that has not been made (owner:
 * Finance)." The decision is said in words; its code stays on the element (tour issue 4-4).
 */
export function pendingDecisionWords(subject: string, count: number, owner?: string): string {
  const which = count > 1 ? 'decisions that have' : 'a decision that has';
  return `${subject} is not available yet: it waits on ${which} not been made${
    owner ? ` (owner: ${owner})` : ''
  }.`;
}

/** The turned-off state in words: who decides, and how it is turned on (K-12, tour issue 4-4). */
export function turnedOffWords(owner = 'Product owner'): string {
  return (
    `This is turned off for this organization. Whether it is used is decided by the ` +
    `${owner.toLowerCase()}; a system administrator turns it on in Capability switches ` +
    `once it is decided. Everything else works without it.`
  );
}

interface ActionProps {
  actionLabel?: string;
  onAction?: () => void;
}

export type StateViewProps =
  | { variant: 'loading'; label: string }
  | ({ variant: 'empty'; title: string; description: string } & ActionProps)
  | { variant: 'error'; error: ApiError; onRetry?: () => void; onAction?: () => void }
  | {
      variant: 'offline-stale';
      updatedAt: Date | null;
      now: Date;
      offline: boolean;
      unavailableActions?: string[];
      onRetry?: () => void;
    }
  | ({ variant: 'unavailable'; title?: string; description?: string } & ActionProps)
  | { variant: 'pending-decision'; subject: string; decisions: string[]; owner?: string }
  | {
      variant: 'turned-off';
      /** What is turned off, e.g. "Rentals" (CAPABILITY_PRESENTATION labels). */
      subject: string;
      /** The decisions that may turn it on (DEC-016 and the capability's own record). */
      decisions: readonly string[];
      owner?: string;
      /** For a screen of existing records the API keeps available while the switch is off. */
      stillAvailable?: string;
      /** The refused command, when this state answers one (code and reference for support). */
      error?: ApiError;
    };

export function StateView(props: StateViewProps) {
  // A command refused because its capability is turned off is not a failure (K-12, DEC-016).
  const turnedOff = props.variant === 'error' ? turnedOffFromError(props.error) : null;
  const shown: StateViewProps =
    turnedOff && props.variant === 'error'
      ? {
          variant: 'turned-off',
          subject: turnedOff.label,
          decisions: turnedOff.decisions,
          owner: turnedOff.owner,
          error: props.error,
        }
      : props;
  const decisions =
    shown.variant === 'pending-decision' || shown.variant === 'turned-off'
      ? shown.decisions.join(' ')
      : undefined;
  return (
    <section
      className="state"
      aria-live="polite"
      data-variant={shown.variant}
      data-testid={`state-${shown.variant}`}
      data-decisions={decisions}
    >
      {body(shown)}
    </section>
  );
}

function body(props: StateViewProps): ReactNode {
  switch (props.variant) {
    case 'loading':
      return (
        <p role="progressbar" aria-busy="true" aria-label={`Loading ${props.label}`}>
          Loading {props.label}…
        </p>
      );
    case 'empty':
      return (
        <>
          <span className="state-glyph" aria-hidden="true">
            <Icon name="inbox" size={20} />
          </span>
          <h2>{props.title}</h2>
          <p>{props.description}</p>
          {props.actionLabel && props.onAction ? (
            <Button variant="secondary" onClick={props.onAction}>
              {props.actionLabel}
            </Button>
          ) : null}
        </>
      );
    case 'error': {
      const recovery = recoveryActionFor(props.error);
      const onClick = recovery.retry ? props.onRetry : props.onAction;
      // A command's "Try again" sends it again: offline it is disabled with "Needs a connection"
      // (`CommandButton`), never a control that does nothing. A read's retry stays a plain button.
      const RecoveryButton =
        recovery.retry && props.error.method !== 'get' ? CommandButton : Button;
      return (
        <>
          <StatusBadge tone="danger" label="Something went wrong" />
          <p>{props.error.message}</p>
          <p className="caption">
            Error code: {props.error.code}
            {props.error.correlationId ? `. Reference: ${props.error.correlationId}` : ''}
          </p>
          {onClick ? (
            <RecoveryButton onClick={onClick}>{recovery.label}</RecoveryButton>
          ) : (
            <p>{recovery.label}</p>
          )}
        </>
      );
    }
    case 'offline-stale': {
      const age = props.updatedAt ? formatAge(props.updatedAt, props.now) : null;
      return (
        <>
          <StatusBadge
            tone="warning"
            label={props.offline ? 'You are offline' : 'This information may be out of date'}
          />
          <p>
            {age
              ? `Showing information from ${age}.`
              : 'Nothing has been loaded yet. Connect to see this information.'}
          </p>
          {props.unavailableActions && props.unavailableActions.length > 0 ? (
            <p className="caption">Needs a connection: {props.unavailableActions.join(', ')}.</p>
          ) : null}
          {props.onRetry ? (
            <Button variant="secondary" onClick={props.onRetry}>
              Try again
            </Button>
          ) : null}
        </>
      );
    }
    case 'unavailable':
      return (
        <>
          <StatusBadge tone="neutral" label={props.title ?? 'Not available'} />
          <p>
            {props.description ??
              'This is not available. Check the link, or ask an administrator if you expected to see something here.'}
          </p>
          {props.actionLabel && props.onAction ? (
            <Button variant="secondary" onClick={props.onAction}>
              {props.actionLabel}
            </Button>
          ) : null}
        </>
      );
    case 'pending-decision':
      return (
        <>
          <StatusBadge tone="pending" label="Waiting on a decision" />
          <p>{pendingDecisionWords(props.subject, props.decisions.length, props.owner)}</p>
        </>
      );
    case 'turned-off':
      return (
        <>
          <StatusBadge tone="neutral" label={turnedOffLabel(props.subject)} />
          <p>{turnedOffWords(props.owner)}</p>
          {props.stillAvailable ? <p>{props.stillAvailable}</p> : null}
          {props.error ? (
            <p className="caption">
              Error code: {props.error.code} (CAPABILITY_DISABLED)
              {props.error.correlationId ? `. Reference: ${props.error.correlationId}` : ''}
            </p>
          ) : null}
        </>
      );
  }
}
