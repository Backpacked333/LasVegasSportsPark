/**
 * §4.15: the built site opens again after a refresh without a connection, from the first visit on.
 * Only a build has the stored page (`public/sw.js`), and only a browser shows whether the page names
 * every file it needs (`vite.config.ts`).
 */
import { expect, test } from '@playwright/test';
import { BUILT_SITE } from '../playwright.config';

test('§4.15: the first visit is enough for a refresh without a connection', async ({
  page,
  context,
}) => {
  await page.goto(BUILT_SITE);
  // The sign-in page itself: before it come a loading state and, for a moment, an empty page.
  const shown = page.getByRole('heading', { name: 'Sportspark staff' });
  await expect(shown).toBeVisible();
  // The page is kept last, after its files.
  await page.waitForFunction(async () => (await caches.match('/index.html')) !== undefined);
  // Keeping it ends the installation; only an active worker answers the refresh.
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  await context.setOffline(true);
  await page.reload();
  await expect(shown).toBeVisible();
  await expect(page.getByText('This page could not be loaded')).toHaveCount(0);
});
