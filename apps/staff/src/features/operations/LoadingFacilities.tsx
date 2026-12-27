/**
 * What an arrival screen shows while the viewer's facility is not known yet. Online that is a
 * moment's wait. After a refresh without a connection (§4.15, `public/sw.js`) it cannot be known
 * until the connection is back, so the screen says that, and that what this tablet kept is safe,
 * instead of loading without an end (SPK-UX-008).
 */
import { useApp } from '../../providers/AppProviders';
import { StateView } from '../../ui/StateView';
import { useQueuedCheckinCount } from './offline/deskCheckins';

export function LoadingFacilities() {
  const { online } = useApp();
  const waiting = useQueuedCheckinCount();
  if (online) return <StateView variant="loading" label="your facilities" />;
  const kept =
    waiting === 0
      ? ''
      : ` ${waiting === 1 ? 'The check-in' : `The ${waiting} check-ins`} waiting on this tablet ${
          waiting === 1 ? 'is' : 'are'
        } safe and will be sent then.`;
  return (
    <StateView
      variant="unavailable"
      title="Needs a connection"
      description={`This page opens again by itself when Wi-Fi is back. Until then, write arrivals on the printed list.${kept}`}
    />
  );
}
