/**
 * Asks before the dashboard is closed or refreshed while there is no connection, or while
 * observations of this device are still waiting to be sent (§4.15): what is on the screen cannot be
 * read again until the connection is back.
 */
import { useEffect } from 'react';

export function useLeaveWarning(active: boolean): void {
  useEffect(() => {
    if (!active) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      // Older browsers ask only when a value is set; none of them shows the text.
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [active]);
}
