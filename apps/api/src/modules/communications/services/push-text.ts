import type { NotificationKindValue } from '@sportspark/contracts';

/** What a phone shows instead of a text that is not for its locked screen. */
export const PRIVATE_PUSH_TEXT = {
  title: 'You have a new notice',
  body: 'Open the app to read it.',
} as const;

/** Notices whose subject alone says something private about a child (§4.14). */
const PRIVATE_KINDS: ReadonlySet<NotificationKindValue> = new Set(['injury_report']);

export interface NoticeWords {
  title: string;
  body: string;
}

/**
 * The words of a push notice (§4.13, §4.14, SPK-COMMS-007). A phone shows them on its locked
 * screen to whoever holds it, so a text that names a child the notice is about, or that tells of
 * an injury, is replaced by one that says only that there is a notice; the tap opens it in the
 * app. Composed notices name activities and teams, not children: this is mostly for what staff
 * write themselves (`NotificationsService.pushWords` decides which of those show no words at all).
 * Any word equal to a part of a child's given name counts, whatever its case: a child called Will
 * gets the plain text more often than needed, never a text too many.
 */
export function pushWords(
  notice: NoticeWords & { kind: NotificationKindValue },
  childGivenNames: readonly string[],
): NoticeWords {
  if (PRIVATE_KINDS.has(notice.kind)) return PRIVATE_PUSH_TEXT;
  const words = new Set(wordsIn(`${notice.title} ${notice.body}`));
  const named = childGivenNames.some((name) => wordsIn(name).some((part) => words.has(part)));
  return named ? PRIVATE_PUSH_TEXT : { title: notice.title, body: notice.body };
}

/** The words of a text, comparable whatever the case or the way an accent was typed. */
function wordsIn(text: string): string[] {
  return (
    text
      .normalize('NFC')
      .toLocaleLowerCase('en-US')
      .match(/[\p{L}\p{M}\p{N}]+/gu) ?? []
  );
}
