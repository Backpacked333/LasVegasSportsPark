/**
 * Sharing from a browser (SPK-UX-001 as PA-23 proposes; section 3.5 of its specification): the
 * browser's share sheet where it has one, else the words are copied. Metro picks this file on the
 * web only.
 *
 * A link is an address of this very site, so whoever gets it opens the same place without an app: a
 * class by its own page, which needs no sign-in, everything else through the link landing. A
 * one-time code stays behind the `#`, which no browser sends to a server (§4.14).
 */
import { appLinkPath } from '@sportspark/api-client';
import type { LinkTarget } from './link-targets';
import type { ShareOutcome } from './share-sheet';

const hasSheet = () => typeof globalThis.navigator?.share === 'function';

export function shareVerb(): 'Share' | 'Copy' {
  return hasSheet() ? 'Share' : 'Copy';
}

export async function shareWords(message: string): Promise<ShareOutcome> {
  if (hasSheet()) {
    try {
      await globalThis.navigator.share({ text: message });
      return 'shared';
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') return 'dismissed';
      // The browser has a sheet and refuses this one: copying is still possible.
    }
  }
  try {
    await globalThis.navigator.clipboard.writeText(message);
    return 'copied';
  } catch {
    return copyBySelecting(message) ? 'copied' : 'failed';
  }
}

/** The older way to copy, for a browser that refuses the clipboard (one inside another app, say). */
function copyBySelecting(message: string): boolean {
  if (typeof document === 'undefined') return false;
  const focused = document.activeElement;
  const field = document.createElement('textarea');
  field.value = message;
  field.readOnly = true;
  field.setAttribute('aria-hidden', 'true');
  field.style.cssText = 'position:fixed;top:0;opacity:0';
  document.body.append(field);
  try {
    field.select();
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    field.remove();
    if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
  }
}

export function linkAddress(target: LinkTarget): string {
  const path =
    target.to === 'activity' ? `/registration/offering/${target.id}` : appLinkPath(target);
  return `${siteAddress()}${path}`;
}

export function siteAddress(): string {
  return globalThis.location.origin;
}
