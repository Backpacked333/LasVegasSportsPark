# SRE: open-the-door

- **Watched:** while `CUSTOMER_WEB=on`, the browser app's address every minute: the page, the API behind
  it and its certificate (`scripts/watch.mjs`, problem `browser_app`, urgent). When everything is away that is
  one alert, `site_down`. The look from outside takes `WATCH_APP_URL`.
- **When it breaks:** `docs/runbooks/alerts.md`, row `browser_app`. Going back is `./release.sh --previous`; closing
  only the browser app is `CUSTOMER_WEB=off` and a release, without a build. The desk goes on either way.
- **The sign-in service is away:** open pages work until their token ends, at most an hour; nobody is signed
  out. New sign-ins wait. Our watch does not see it (**Proposed** for the pilot: the service's own status
  page to the person who is called).
- **Logs:** the proxy writes no address and no header, also when the API is away (`deploy/rehearse.sh`).
- **Not measured:** the speed on a real server, and what the pilot's families really wait.
