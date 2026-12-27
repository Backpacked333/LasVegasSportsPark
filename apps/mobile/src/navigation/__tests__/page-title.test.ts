/** The browser's tab names the screen (WCAG 2.2 criterion 2.4.2, SPK-UX-009). */
import { pageTitle } from '../page-title';

it('names the screen first, then the app', () => {
  expect(pageTitle('Mini kickers')).toBe('Mini kickers · Sportspark');
});

it('a screen without a title shows the app alone', () => {
  for (const none of ['', '  ', undefined]) expect(pageTitle(none)).toBe('Sportspark');
});
