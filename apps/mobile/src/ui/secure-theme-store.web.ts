/**
 * The Legends mode choice in a browser (Metro picks this file on the web only): in `localStorage`
 * under the phone's key. It says nothing about a person, so it stays after a sign-out (ADR-010). The
 * screenshot harness seeds a theme here before the page loads. Unavailable storage leaves the
 * classic theme.
 */
import type { ThemeName } from './theme';
import { parseThemeName, type ThemePreferenceStore } from './theme-preference';

export const THEME_STORAGE_KEY = 'sportspark.theme';

export class SecureThemeStore implements ThemePreferenceStore {
  read(): ThemeName | null {
    try {
      return parseThemeName(globalThis.localStorage?.getItem(THEME_STORAGE_KEY) ?? null);
    } catch {
      return null;
    }
  }

  write(name: ThemeName): void {
    try {
      globalThis.localStorage?.setItem(THEME_STORAGE_KEY, name);
    } catch {
      // The choice applies until the page closes.
    }
  }
}
