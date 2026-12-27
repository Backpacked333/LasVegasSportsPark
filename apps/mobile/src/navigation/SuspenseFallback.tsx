/**
 * What stands in a screen's place while a browser loads that screen (SPK-UX-008 loading, ADR-013).
 * Named and exported as the router's own component, which `metro.config.js` replaces with it. On a
 * phone every screen comes with the app, and it is never used. It keeps still for a moment first:
 * most screens are there sooner, and a line that only flashes by helps nobody.
 */
import { useEffect, useState } from 'react';
import { StateView } from '../ui/StateView';

export const QUIET_MS = 300;

export function SuspenseFallback() {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), QUIET_MS);
    return () => clearTimeout(timer);
  }, []);
  return slow ? <StateView variant="loading" label="the page" /> : null;
}
