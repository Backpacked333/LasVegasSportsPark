/**
 * The site's entry. Almost every address is the staff site; `/sign-in/provider` is the facility's
 * own sign-in page for the customer app, which people open on a phone: it loads on its own, without
 * the staff site's code (`account/AccountPage.tsx`).
 */
import { ACCOUNT_PAGE_PATH } from './session/paths';

const root = document.getElementById('root');
if (!root) throw new Error('Missing #root element');

const page =
  window.location.pathname.replace(/\/+$/, '') === ACCOUNT_PAGE_PATH
    ? import('./account/main').then((loaded) => loaded.startAccountPage(root))
    : import('./staff-site').then((loaded) => loaded.startStaffSite(root));
page.catch((error: unknown) => {
  // The rest of the page did not arrive: say so rather than show nothing.
  root.textContent = 'This page could not be loaded. Check your connection, then load it again.';
  throw error;
});
