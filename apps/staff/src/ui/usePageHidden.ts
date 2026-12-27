/**
 * Runs `onHidden` when the page is closed, reloaded, put behind another tab or app, or the phone is
 * locked: the last moment a page can count on. `visibilitychange` covers phones, which end a hidden
 * page without another event; `pagehide` covers a closed tab in browsers that skip it. Both may
 * fire for one closing, so `onHidden` must do nothing the second time.
 */
import { useEffect, useRef } from 'react';

export function usePageHidden(onHidden: () => void): void {
  const latest = useRef(onHidden);
  latest.current = onHidden;
  useEffect(() => {
    const hidden = () => latest.current();
    const changed = () => {
      if (document.visibilityState === 'hidden') hidden();
    };
    document.addEventListener('visibilitychange', changed);
    window.addEventListener('pagehide', hidden);
    return () => {
      document.removeEventListener('visibilitychange', changed);
      window.removeEventListener('pagehide', hidden);
    };
  }, []);
}
