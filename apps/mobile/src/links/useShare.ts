/**
 * The "Share" of every screen: the share sheet, or the clipboard in a browser without one, which
 * says so (nothing else on the screen would show that something happened).
 */
import { useCallback } from 'react';
import { useToast } from '../ui/Toast';
import { shareVerb, shareWords, type ShareOutcome } from './share-sheet';

export const COPIED = 'Copied. Paste it into a message.';
export const NOT_SHARED = "We couldn't share this. Try again.";

export function useShare(): {
  /** "Share", or "Copy" where that is what happens: the first word of the button's label. */
  verb: 'Share' | 'Copy';
  share: (message: string) => Promise<ShareOutcome>;
} {
  const toast = useToast();
  const share = useCallback(
    async (message: string) => {
      const outcome = await shareWords(message);
      if (outcome === 'copied') toast.show({ message: COPIED });
      if (outcome === 'failed') toast.show({ message: NOT_SHARED, tone: 'danger' });
      return outcome;
    },
    [toast],
  );
  return { verb: shareVerb(), share };
}
