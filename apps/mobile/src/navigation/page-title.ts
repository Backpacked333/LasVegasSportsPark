const APP_NAME = 'Sportspark';

/** "Mini kickers · Sportspark"; the app's name alone for a screen without a title. */
export function pageTitle(title: unknown): string {
  return typeof title === 'string' && title.trim() ? `${title.trim()} · ${APP_NAME}` : APP_NAME;
}
