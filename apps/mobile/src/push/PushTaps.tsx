/**
 * A tapped notice opens what it is about (SPK-UX-001, §4.13 "Safe deep-link destinations"): its
 * link goes through the same closed list as every link from outside the app, so a notice can open
 * a screen and nothing else. One without a link opens the inbox, which holds the whole notice.
 */
import { useRouter, type Href } from 'expo-router';
import { useEffect } from 'react';
import { safeSystemPath } from '../links/link-targets';
import { useApp } from '../providers/AppProviders';

export function PushTaps() {
  const router = useRouter();
  const { services } = useApp();
  useEffect(
    () =>
      services.push?.onOpened((link) => {
        const path =
          // An address of a screen is not a link: only the closed list opens from outside.
          link === null || link.startsWith('/')
            ? '/inbox'
            : safeSystemPath(link, {
                development: false,
                verifiedHosts: services.config.verifiedLinkHosts ?? [],
              });
        router.push(path as Href);
      }),
    [router, services],
  );
  return null;
}
