/**
 * Keeps the name of the open screen for a failure report (§5.11): the route as its file is called
 * (`people/[id]`), so a report says where something failed and never whose record was open. It is
 * noted while drawing, before the stack beside it, because a screen that fails to draw never gets
 * as far as an effect.
 */
import { useSegments } from 'expo-router';

const open: { route: string | null } = { route: null };

export function openRoute(): string | null {
  return open.route;
}

function note(segments: readonly string[]): void {
  open.route = segments.join('/') || 'index';
}

export function RouteNote() {
  note(useSegments());
  return null;
}
