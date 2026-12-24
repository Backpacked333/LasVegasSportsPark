/**
 * A reference to a record owned by any module (`{ type, id }`), shown as its kind in words
 * ("Enrollment", "Payment attempt"), never the id itself (tour issue 2-6, SPK-UX-010): the id stays
 * on the element (`title`, `data-record-id`) for support to quote, and the screen beside it reads
 * the record's own state. Never decorates the id with personal data.
 */
import { codeLabel } from './codes';
import './form-fields.css';

export function RecordRef({
  type,
  id,
  label,
}: {
  type: string;
  id: string;
  /** The screen's own word for the kind, where the type's name is no word of its readers. */
  label?: string;
}) {
  return (
    <span className="record-ref" title={`Reference ${id}`} data-record-id={id}>
      {label ?? codeLabel(type)}
    </span>
  );
}

/** A canonical UUID (any version), as the API's `z.uuid()` accepts it. */
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value.trim());
}
