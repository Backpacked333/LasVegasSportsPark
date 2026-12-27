/**
 * Keeps the name of the open screen for a failure report (§5.11): the route as its file is called
 * (`people/[id]`), so a report says where something failed and never whose record was open. It is
 * noted while drawing, before the stack beside it, because a screen that fails to draw never gets
 * as far as an effect.
 *
 * It also keeps the address to come back to after signing in in a browser, where that is a visit to
 * another page (ADR-010, NA-04).
 */
import { useSegments, useUnstableGlobalHref } from 'expo-router';
import { returnAddress } from '../session/browser/browser-sign-in';

const open: { route: string | null; address: string | null } = { route: null, address: null };

export function openRoute(): string | null {
  return open.route;
}

/** The address of the last screen that was not part of signing in. */
export function addressBeforeSignIn(): string | null {
  return open.address;
}

function note(segments: readonly string[], address: string): void {
  open.route = segments.join('/') || 'index';
  open.address = returnAddress(address) ?? open.address;
}

export function RouteNote() {
  note(useSegments(), useUnstableGlobalHref());
  return null;
}
