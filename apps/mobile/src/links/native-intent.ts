/**
 * Expo Router `+native-intent` handler (SCR-C-39, §4.13): every URL the operating system opens the
 * app with goes through `safeSystemPath`, so only Home and the link landing open from outside.
 *
 * The identity provider's return address is for the sign-in that is waiting for it
 * (`session/managed-sign-in.ts`), which on Android hears it at the same time as the router. While
 * the app is running the router is given no path, which it ignores, so no second sign-in screen
 * opens over the first. A start from it (the system closed the app meanwhile) opens sign-in, to
 * begin again.
 *
 * The way back from a card page works the same way: the screen that opened the page asks the API
 * what became of the payment, so the router is given nothing; a start from it opens the payments.
 */
import { readAppConfig } from '../config/app-config';
import { PAYMENTS_PATH, safeSystemPath, SIGN_IN_RETURN_PATH } from './link-targets';

export function redirectSystemPath({ path, initial }: { path: string; initial: boolean }): string {
  try {
    const target = safeSystemPath(path, {
      development: __DEV__,
      verifiedHosts: readAppConfig().verifiedLinkHosts ?? [],
    });
    // Both are named only by our own return addresses, which a running app has already heard.
    const heard =
      target === SIGN_IN_RETURN_PATH ||
      (target === PAYMENTS_PATH && !path.trim().startsWith(PAYMENTS_PATH));
    return heard && !initial ? '' : target;
  } catch {
    // Never crash on a hostile or damaged URL: land on "Link not available".
    return '/link?problem=unsupported';
  }
}
