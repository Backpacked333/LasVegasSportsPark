/**
 * How this device keeps its session and signs in (§4.13). On a phone: the platform's secure store
 * and the system sign-in browser. The web build uses `device-session.web.ts` instead (ADR-010).
 */
import { RefreshingSessionStore } from '@sportspark/api-client';
import type { AppConfig } from '../config/app-config';
import type { AppServices } from '../providers/services';
import { createManagedSignIn, deviceOidcPlatform, openDeviceAuthSession } from './managed-sign-in';
import { SecureSessionStore } from './secure-session-store';

export type DeviceSession = Pick<AppServices, 'sessionStore' | 'managedSignIn' | 'browser'>;

export function createDeviceSession(config: AppConfig, now: () => Date): DeviceSession {
  const stored = new SecureSessionStore();
  if (!config.auth) return { sessionStore: stored, managedSignIn: null };
  const managedSignIn = createManagedSignIn(config.auth, {
    platform: deviceOidcPlatform(now),
    openAuthSession: openDeviceAuthSession,
  });
  return {
    sessionStore: new RefreshingSessionStore(stored, (token) => managedSignIn.renew(token), now),
    managedSignIn,
  };
}
