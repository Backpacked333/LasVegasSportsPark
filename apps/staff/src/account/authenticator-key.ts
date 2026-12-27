/**
 * The key of an authenticator app (§4.14 multifactor authentication for privileged staff): the
 * address such apps read from a picture (`otpauth://totp/…`, the key URI format they share) and the
 * same key as text to type. The key is a secret: it is shown while it is set up and kept nowhere.
 */
import { QR_MAX_BYTES, utf8Bytes } from '@sportspark/api-client';

/** Six digits every 30 seconds, which is what an app takes a key for that says nothing else. */
export function authenticatorUri(park: string, email: string | null, secret: string): string {
  const issuer = encodeURIComponent(park);
  const uri = (account: string) =>
    `otpauth://totp/${issuer}:${encodeURIComponent(account)}?secret=${secret}&issuer=${issuer}`;
  const full = uri(email ?? 'staff');
  // A very long address only labels the entry: without it the picture still fits.
  return utf8Bytes(full).length <= QR_MAX_BYTES ? full : uri('staff');
}

/** In groups of four, as people read it out and type it. Apps ignore the spaces. */
export const typedKey = (secret: string): string => secret.match(/.{1,4}/g)?.join(' ') ?? secret;
