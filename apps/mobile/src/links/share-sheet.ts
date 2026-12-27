/**
 * Sending words to somebody through the phone's share sheet (redesign handoff 3d "Share"), and the
 * address a shared link has. A browser uses `share-sheet.web.ts` instead.
 */
import { Share } from 'react-native';
import { buildAppLink, type LinkTarget } from './link-targets';

/** What became of it: `copied` only where there is no share sheet. */
export type ShareOutcome = 'shared' | 'copied' | 'dismissed' | 'failed';

/** The word on the button: what pressing it does here. */
export function shareVerb(): 'Share' | 'Copy' {
  return 'Share';
}

export async function shareWords(message: string): Promise<ShareOutcome> {
  try {
    const { action } = await Share.share({ message });
    return action === Share.dismissedAction ? 'dismissed' : 'shared';
  } catch {
    return 'failed';
  }
}

/** The link to `target` for somebody else: a web address where the build has a link host. */
export function linkAddress(target: LinkTarget, linkHost?: string | null): string {
  return buildAppLink(target, linkHost);
}

/** The app's own web address, for people who cannot open the link; none on a phone. */
export function siteAddress(): string | null {
  return null;
}
