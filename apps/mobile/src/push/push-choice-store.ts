/**
 * What the signed-in account chose about notices on this phone (SPK-UX-001, SPK-COMMS-007): on, or
 * not. Kept on the device with the account's id, so that signing in again keeps the choice, and
 * another person on the same phone is asked for their own. Nothing here is needed to stop a
 * notice: the API's registration and the phone's own setting decide that.
 */
import * as SecureStore from 'expo-secure-store';

export const PUSH_CHOICE_STORAGE_KEY = 'sportspark.push-choice';

export interface PushChoice {
  accountId: string | null;
  on: boolean;
}

export interface PushChoiceStore {
  read(): PushChoice | null;
  write(choice: PushChoice): void;
}

const OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
};

export class SecurePushChoiceStore implements PushChoiceStore {
  read(): PushChoice | null {
    try {
      const [state, accountId] = (
        SecureStore.getItem(PUSH_CHOICE_STORAGE_KEY, OPTIONS) ?? ''
      ).split(' ');
      if (state !== 'on' && state !== 'off') return null;
      return { on: state === 'on', accountId: accountId || null };
    } catch {
      return null;
    }
  }

  write({ on, accountId }: PushChoice): void {
    try {
      SecureStore.setItem(
        PUSH_CHOICE_STORAGE_KEY,
        `${on ? 'on' : 'off'} ${accountId ?? ''}`,
        OPTIONS,
      );
    } catch {
      // The choice applies until the app closes.
    }
  }
}

/** Tests, and until a choice is made. */
export class MemoryPushChoiceStore implements PushChoiceStore {
  constructor(private value: PushChoice | null = null) {}

  read(): PushChoice | null {
    return this.value;
  }

  write(choice: PushChoice): void {
    this.value = choice;
  }
}
