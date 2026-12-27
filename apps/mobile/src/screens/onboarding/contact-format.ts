/**
 * How an email address and a phone number are written; shared with inviting an adult.
 */

/** Format checks before sending; the API's VALIDATION_FAILED stays authoritative. */
export function contactFormatError(kind: 'email' | 'phone', value: string): string | null {
  const v = value.trim();
  if (v.length === 0) return kind === 'email' ? 'Enter an email address.' : 'Enter a phone number.';
  if (v.length < 3 || v.length > 320) return 'Enter between 3 and 320 characters.';
  if (kind === 'email' && !/^[^\s@]+@[^\s@]+$/.test(v)) {
    return 'Enter an email address in the form name@example.com.';
  }
  if (kind === 'phone' && (v.replace(/\D/g, '').length < 7 || /[^0-9+\-().\s]/.test(v))) {
    return 'Enter a phone number using digits, spaces and an optional leading +.';
  }
  return null;
}
