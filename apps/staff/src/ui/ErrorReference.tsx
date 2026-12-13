/**
 * What a refusal or failure keeps for support, under its plain message (walkthrough wording,
 * SPK-UX-008, SPK-UX-010): one short reference, labelled ("Reference for support: 62826F0A"),
 * never the error code ("STALE_REVISION", "ACCESS_DENIED") or the full correlation id. The code,
 * the detail code and the full correlation id stay on the element (`data-error-code`,
 * `data-error-detail`, `data-correlation-id`) for support and tests.
 */
import './form-fields.css';

/** The last eight letters and digits of a correlation id, upper case: what a person reads out. */
export function supportReference(correlationId: string): string {
  return correlationId
    .replace(/[^0-9a-z]/giu, '')
    .slice(-8)
    .toUpperCase();
}

export function ErrorReference({
  error,
  detail,
}: {
  error: { code: string; correlationId?: string | null };
  /** The API's `details.code`, when the screen reads one (CAPABILITY_DISABLED, …). */
  detail?: string | null;
}) {
  return (
    <p
      className="caption"
      data-error-code={error.code}
      data-error-detail={detail ?? undefined}
      data-correlation-id={error.correlationId ?? undefined}
    >
      {error.correlationId
        ? `Reference for support: ${supportReference(error.correlationId)}`
        : null}
    </p>
  );
}
