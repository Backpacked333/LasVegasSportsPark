// The page behind the customer app's links (SCR-C-39, §4.13, §4.14). A phone with the app opens the
// link in the app and never shows this page; everybody else lands here. The one-time code is after
// the "#", which the browser keeps to itself: this script only hands it on to the app, on this
// device, and sends nothing anywhere.
/* global document, location, navigator, URLSearchParams */
(() => {
  const TITLES = {
    invitation: 'You are invited to help with a family',
    'team-invitation': 'You are invited to join a team',
    invitations: 'You have an invitation',
    claim: "Connect your family's record",
    activity: 'Look at this activity',
  };
  const byId = (id) => document.getElementById(id);
  const query = new URLSearchParams(location.search);
  const to = query.get('to') ?? '';
  const id = query.get('id');
  const token = new URLSearchParams(location.hash.slice(1)).get('token');

  if (/^[a-z-]{1,40}$/.test(to)) {
    const inApp = new URLSearchParams({ to });
    if (id) inApp.set('id', id);
    if (token) inApp.set('token', token);
    byId('open').href = `sportspark://link?${inApp.toString()}`;
    byId('open').hidden = false;
    if (Object.hasOwn(TITLES, to)) byId('title').textContent = TITLES[to];
    byId('invited').hidden = !to.includes('invitation');
    byId('copying').hidden = !token;
    // Only on a page that names where to get the app.
    byId('back')?.removeAttribute('hidden');
  } else {
    byId('title').textContent = 'This link is incomplete';
    byId('lead').textContent = 'Open it again from the message you received.';
  }

  byId('copy').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(location.href);
      byId('copied').textContent = 'Copied.';
    } catch {
      byId('copied').textContent = 'Could not copy. Copy the address of this page instead.';
    }
  });
})();
