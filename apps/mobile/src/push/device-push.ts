/**
 * Notices on this phone (SPK-UX-001 "Push notification registration and preferences", SPK-COMMS-007,
 * §4.13 "Native permission explanations", DEC-061): what the app needs from the phone's
 * notification system, behind one interface. `expo-push.ts` is the real one; a build that cannot
 * receive notices (no Expo project, Android without its Firebase file, the web) has none, and the
 * app then says so instead of offering a switch that does nothing.
 */
export type PushPermissionStatus = 'granted' | 'denied' | 'undetermined' | 'unavailable';

export interface DevicePush {
  /** What the phone allows now; never asks. */
  status(): Promise<PushPermissionStatus>;
  /** Shows the phone's own question (once; afterwards it answers without asking). */
  request(): Promise<PushPermissionStatus>;
  /** This install's push token, or null when the phone or the service gives none now. */
  token(): Promise<string | null>;
  /** This install stops receiving notices, whatever the API knows (sign-out, also offline). */
  forget(): Promise<void>;
  /** The phone replaced its token: the one registered no longer works. */
  onTokenChange(listener: () => void): () => void;
  /** A notice arrived while the app is open. */
  onReceived(listener: () => void): () => void;
  /** The person tapped a notice, also the tap that started the app. `link` may be missing. */
  onOpened(listener: (link: string | null) => void): () => void;
}
