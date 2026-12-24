/** A phone's notification system for tests: what it answers is set, and what it was told is kept. */
import { act } from '@testing-library/react-native';
import type { DevicePush, PushPermissionStatus } from './device-push';

export class FakePush implements DevicePush {
  asked = 0;
  forgotten = 0;
  pushToken: string | null = 'ExponentPushToken[test-a1b2]';
  /** What the person answers the phone's question with. */
  answer: PushPermissionStatus = 'granted';
  private readonly listeners = {
    token: new Set<() => void>(),
    received: new Set<() => void>(),
    opened: new Set<(link: string | null) => void>(),
  };

  constructor(public permission: PushPermissionStatus = 'undetermined') {}

  status = async () => this.permission;
  request = async () => {
    this.asked += 1;
    if (this.permission === 'undetermined') this.permission = this.answer;
    return this.permission;
  };
  token = async () => this.pushToken;
  forget = async () => {
    this.forgotten += 1;
  };
  onTokenChange = (listener: () => void) => add(this.listeners.token, listener);
  onReceived = (listener: () => void) => add(this.listeners.received, listener);
  onOpened = (listener: (link: string | null) => void) => add(this.listeners.opened, listener);

  replaceToken = (next: string) => {
    this.pushToken = next;
    return act(async () => this.listeners.token.forEach((l) => l()));
  };
  receive = () => act(async () => this.listeners.received.forEach((l) => l()));
  tap = (link: string | null) => act(async () => this.listeners.opened.forEach((l) => l(link)));
}

function add<T>(set: Set<T>, listener: T): () => void {
  set.add(listener);
  return () => {
    set.delete(listener);
  };
}
