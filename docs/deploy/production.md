# Production deployment

**Status (§6.7).**

- **Verified:** the whole path below ran from an empty database on 2026-12-24 on one machine with
  Docker (`deploy/rehearse.sh`; the CI job "Server stack" repeats it for every change): migrate,
  release, the page behind the customer app's links, a second release with a migration, two broken
  releases put back, a cut database connection, an alert, a daily backup, its check, and a restore
  into a second database, all over TLS. The API and worker boot with `NODE_ENV=production` behind managed identity and with every
  provider gate set explicitly (`apps/api/src/__tests__/production-boot.spec.ts`).
- **Proposed:** the topology and the settings of the pilot below.
- **Pending decision:** whose account and card pay for the server and the database, and which web
  address is used (DEC-021, Technical lead/account owners); the identity provider (DEC-018),
  payments (DEC-019), messaging (DEC-020), accounting (DEC-022) and hardware (DEC-023).

Nothing has run in production. The order of a first launch, with a check for every step, is in
[../runbooks/launch.md](../runbooks/launch.md); staging is [staging.md](staging.md).

## 1. What runs where

One Linux server with Docker runs everything except the database. Any provider's server will do: 2
processors, 4 GB of memory, 40 GB of disk, a public address, ports 80 and 443 open to everybody, and 22 for
the Deploy workflow and whoever looks after the server.

| Service (`deploy/docker-compose.production.yml`) | What it does                                                                                                                                                          | Health check                                                    |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `web`                                            | Reverse proxy: gets and renews the certificate, serves the staff site and the page behind the app's links (`/link`) with their security headers, sends `/v1` to `api` | its own port                                                    |
| `api`                                            | `node dist/main.js`                                                                                                                                                   | `GET /v1/ready` (`dist/cli/ready.js`)                           |
| `worker`                                         | `node dist/worker.js`: notices, follow-ups, reports, periodic jobs                                                                                                    | a background job succeeded lately (`dist/cli/worker-health.js`) |
| `backup`                                         | An encrypted copy of the database every day, and one a month restored to prove it works                                                                               | its heartbeat                                                   |
| `watch`                                          | Looks at the site every minute and tells a person when something is wrong                                                                                             | its heartbeat                                                   |
| `migrate` (only during a release)                | `node /app/packages/db/dist/cli/migrate.js`                                                                                                                           | exit code                                                       |

The database is a managed PostgreSQL 16 or newer outside the server, reached over TLS.

**One web address serves everything**: the staff site, the API under `/v1`, the links in messages
(`/v1/open`), and the links that open the customer app (`/link`, with the two files under `/.well-known/`
that iPhones and Android phones read first). So one name in `SITE_ADDRESS`, one certificate and no
cross-origin set-up. If the links should have a name of their own, write both names with a comma **and a
space** between them (`SITE_ADDRESS=desk.example.org, links.example.org`): each name serves everything, the
first is the one the watch looks at. Links already sent and apps already installed know the name, so choose
it before the first app build; a name given up later must go on serving. The customer app in a browser has a
name of its own (section 3e).

A process that stops is started again (`restart: unless-stopped`), also after the server restarts. A
database that restarts does not stop the API or the worker: they connect again by themselves.

## 2. Releases

A release is three images built from one commit and named by their exact digests: `sportspark-api`
(API, worker, migrations), `sportspark-web` (proxy and staff site) and `sportspark-operations`
(backup and watch). `deploy/release.sh` installs it:

1. checks the settings and pulls the images that are not on the server yet; nothing has changed yet;
2. lists the migrations the release brings and, when there are any, takes a backup first;
3. applies the migrations while the running release keeps serving;
4. starts the new API without traffic and waits until `GET /v1/ready` accepts it and reports the new
   commit as `version` (§5.8). If it does not, nothing is replaced;
5. replaces the API, the worker and the site, waits until each is healthy, and checks the site (and the
   browser app, when it is on) from outside: certificate, security headers, page and API;
6. when anything is not healthy, puts the previous three images back, with the compose file they were
   installed with.

A release that has started goes on to its end when the connection that started it is lost: look at
`releases/history.log` for how it ended and at the newest file in `releases/logs` for what it said, and do
not start another one before that (the script refuses a second one while the first runs).

**Rule for migrations.** Every migration must work with the release before it: the running release
keeps serving on the new schema for some seconds, and going back puts the previous image on it for as
long as needed. Add first, remove in a later release (expand, then contract). `GET /v1/ready` therefore
answers `degraded` (200), not 503, when the database holds a migration this build does not know, and 503
while one of its own is missing or was changed.

**Going back** by hand: `./release.sh --previous` on the server, or the Deploy workflow with the action
"roll back". It puts the previous image digests and their compose file back, from what is on the server, so
it works while the image registry or `main` does not. The database stays as it is; undoing data is a
restore ([recovery runbook](../runbooks/recovery.md) section 5).

### The Deploy workflow

`.github/workflows/deploy.yml`, started by hand (Actions, Deploy, Run workflow):

- **production** is refused unless the word `production` is typed, the commit is on `main`, and every CI
  and Security check passed on exactly that commit. **Staging** takes any branch.
- For a release it builds and pushes the three images, copies the files of `deploy/` to the server, lists the
  migrations in the run's summary, runs `release.sh`, and writes the evidence of §6.8 item 11 (commit,
  digests, result) to the summary.

What a repository administrator sets once (**not done yet**):

| Where                                                                     | Name                                                                                                                                                         | Value                                                                                                                                          |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Settings, Environments, `staging` and `production`: secrets               | `DEPLOY_HOST`                                                                                                                                                | the server's address                                                                                                                           |
|                                                                           | `DEPLOY_USER`                                                                                                                                                | the user on the server that may run Docker                                                                                                     |
|                                                                           | `DEPLOY_KEY`                                                                                                                                                 | a private key made for this only (`ssh-keygen -t ed25519 -f deploy_key -N ''`); its public half goes into that user's `~/.ssh/authorized_keys` |
|                                                                           | `DEPLOY_HOST_KEY`                                                                                                                                            | the line `ssh-keyscan -t ed25519 <server>` prints; compare it with `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` on the server            |
| The same environments: variables                                          | `DEPLOY_PORT`, `DEPLOY_PATH`                                                                                                                                 | only when not 22 and `/opt/sportspark`                                                                                                         |
| The `production` environment                                              | Deployment branches: `main` only. Required reviewers                                                                                                         | without the branch rule a changed copy of the workflow on any branch could use the server's key; the person who may release (DEC-017)          |
| Settings, Secrets and variables, Actions: variables (public, not secrets) | every name in section 3a with `PRODUCTION_` in front (`PRODUCTION_VITE_AUTH_ISSUER`, `PRODUCTION_SPORTSPARK_IOS_BUNDLE_ID`), and with `STAGING_` for staging | section 3a                                                                                                                                     |
| Settings, Rules, a rule for `main`                                        | Require a pull request with one review, and the checks named in the workflow's `guard` job                                                                   | keeps unchecked changes out of `main`; the workflow checks again by itself                                                                     |

Without the secrets the run stops with the name of what is missing and changes nothing.

### Without GitHub

`release.sh` needs only Docker and a file with four lines (its first comment shows them), so a release can
be installed by hand with images from any registry.

## 3. Environment

One file on the server holds every setting: copy `deploy/.env.production.example` to
`/opt/sportspark/.env.production` and fill it in. Before the first release nothing else is on the server, so copy it
there from a checkout ([launch.md](../runbooks/launch.md) step 5). It explains each line. Values are written exactly
as they are, without quotation marks and without a space at either end; a `$` in a password needs nothing. A file
saved with Windows line endings is refused. Only the deploy user may read the file, and no copy of it belongs in the
repository or in a chat.

The API refuses to start, and a release stops before it changes anything, unless these are right:

| Variable                                              | Value                                                                                                                                                   |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SITE_ADDRESS`                                        | the web address without `https://`; two of them with a comma and a space between                                                                        |
| `ACME_EMAIL`                                          | an email address for the certificate service                                                                                                            |
| `NODE_ENV`                                            | `production` (the image sets it)                                                                                                                        |
| `DATABASE_URL` \*                                     | the managed database: its **session pooler** or direct address, never the transaction pooler (it cannot hold the migration lock or a backup's snapshot) |
| `DATABASE_SSL`                                        | `require`, or `verify-full` (below)                                                                                                                     |
| `AUTH_MODE`                                           | `oidc`                                                                                                                                                  |
| `AUTH_JWKS_URL`, `AUTH_ISSUER`, `AUTH_AUDIENCE`       | the identity provider's key set (https), issuer and access-token audience                                                                               |
| `AUTH_SECOND_STEP_CLAIMS`                             | how a token shows the second step of signing in: `aal=aal2,amr=mfa` (section 3d)                                                                        |
| `PROVIDER_DECISIONS`                                  | `identity=DEC-018`; one more entry for each gate whose provider adapter runs, `identity=DEC-018,messaging=DEC-020` with email or push                   |
| `PAYMENT_PROVIDER`                                    | `none`, or `stripe` with everything under "Cards in the app" below                                                                                      |
| `ACCOUNTING_PROVIDER`, `ACCESS_DEVICE_PROVIDER`       | `none` until the gate's adapter exists (production refuses `fake`)                                                                                      |
| `MESSAGING_EMAIL_PROVIDER`, `MESSAGING_PUSH_PROVIDER` | `none`, or `resend` and `expo` with everything under "Email and notices on phones" below                                                                |
| `MESSAGING_SMS_PROVIDER`                              | `none` until the gate's adapter exists                                                                                                                  |
| `TRUST_PROXY`                                         | `1`: the `web` service is the only proxy. `2` when a CDN is in front of the server                                                                      |

**Encryption to the database.** `DATABASE_SSL=require` encrypts. `verify-full` also proves that the server is
the right one: download the provider's certificate authority file, name it in `DATABASE_SSL_CA_PATH`, and
mount it for `api`, `worker`, `migrate` and `backup` in a `docker-compose.override.yml` beside the compose
file. Do not put `sslmode=require` in the address instead: the driver reads it as full verification and
refuses a provider's private certificate authority. A database on another host without any of these is
refused by the API and by the migration, backup and restore commands alike. From a machine without IPv6
(GitHub's among them) a provider's direct address may not answer; the session pooler does.

**Connections.** A session pooler allows few connections, often 15 on small plans. With
`DATABASE_POOL_MAX=4`:

| While a release runs | old API | new API | old worker | new worker | migration or backup | at most |
| -------------------- | ------- | ------- | ---------- | ---------- | ------------------- | ------- |
|                      | 4       | 4       | 4          | 4          | 2                   | 18      |

Pools open connections only when they need them, so a quiet hour needs three or four. Raise the pooler's
size to 30 in the provider's console when the paid plan is on. Without a pooler, or with a larger one, the
default of 10 for each process is right.

**Time limits.** `DATABASE_STATEMENT_TIMEOUT_MS=30000` ends a request's query after 30 seconds; the worker
gets 120 seconds (`WORKER_STATEMENT_TIMEOUT_MS`). Migrations, backups and restores have no limit.

**`TRUST_PROXY`.** Rate limits and `Strict-Transport-Security` use the client address and scheme the trusted
proxy reports. Unset is refused (behind a proxy every visitor would share one rate-limit bucket), and so is
`true` or a subnet covering every address (a caller would choose its own bucket by sending
`X-Forwarded-For`).

**Links people receive.** With one web address all of these name it.

| Variable                  | Value                                                                                                                      | While it is empty                                                                                                                   |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `PUBLIC_LINK_BASE_URL`    | `https://<site>`: links in messages start with it (`/v1/open`, `/v1/unsubscribe`)                                          | email cannot be switched on                                                                                                         |
| `PUBLIC_LINK_SECRET` \*   | `openssl rand -hex 32`; signs the link that stops promotional email. A new one breaks the links in emails already sent     | email cannot be switched on                                                                                                         |
| `IDENTITY_STAFF_SITE_URL` | `https://<site>`: a staff invitation is also emailed, with a link to `/accept-invitation` there; offers of work link there | the administrator hands the link over                                                                                               |
| `IDENTITY_APP_LINK_HOST`  | `<site>` without `https://`, equal to `VITE_LINK_HOST` and the app's `SPORTSPARK_LINK_HOST`                                | an emailed family invitation carries a link of the app's own kind, which some mail apps do not open; the email says how to paste it |

**Cards in the app** (**Pending decision** DEC-019: which service, and the merchant account). Off until the
owner approves it; families then pay at the front desk. The API refuses to start with `stripe` when one of
the first three settings or `PUBLIC_LINK_BASE_URL` is missing, when a key is a test key, or when
`payments=DEC-019` is not in `PROVIDER_DECISIONS`.

| Variable                    | Value                                                                                                                           |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `PAYMENT_SECRET_KEY` \*     | the service's live secret key, or a restricted one                                                                              |
| `PAYMENT_PUBLISHABLE_KEY`   | the publishable key of the same account; the apps are told it                                                                   |
| `PAYMENT_WEBHOOK_SECRET` \* | the signing secret of the webhook added in the service's console, with the address `https://<site>/v1/webhooks/payments/stripe` |
| `PAYMENT_PAGE_ORIGIN`       | only when the account shows the card page on a web address of its own; the app opens no other                                   |
| `PAYMENT_CALL_TIMEOUT_MS`   | how long one call may take before its outcome counts as unknown (20 seconds)                                                    |

**Requests to delete an account or copy data** ([privacy requests](../runbooks/privacy-requests.md)). The
periods are **Proposed** (DEC-059, DEC-060) and wait on the owner. Nothing is deleted on its own.

| Variable                              | Without the line                                                       |
| ------------------------------------- | ---------------------------------------------------------------------- |
| `IDENTITY_PRIVACY_REQUEST_DAYS`       | a request is due after 30 days                                         |
| `IDENTITY_PAYMENT_RECORDS_KEPT_YEARS` | the person is told payment records stay for 7 years after a deletion   |
| `IDENTITY_FORMS_KEPT_UNTIL_AGE`       | a child's signed waivers and incident reports stay until the age of 21 |

**Email and notices on phones** (**Pending decision** DEC-020: which services, and whose accounts). Both
are off until somebody sets them up. The API refuses to start when one is chosen and a setting it needs is
missing or `messaging=DEC-020` is not in `PROVIDER_DECISIONS`, so a release stops before it changes anything.

| Variable                            | Value                                                                                                                                                                                                                   |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MESSAGING_EMAIL_PROVIDER`          | `none` or `resend`. With `none` people read messages in the app only, and staff hand over every code                                                                                                                    |
| `MESSAGING_EMAIL_API_KEY` \*        | the service's key                                                                                                                                                                                                       |
| `MESSAGING_EMAIL_FROM`              | the sender, on a domain verified in the service's console; the park's name is put in front                                                                                                                              |
| `MESSAGING_EMAIL_REPLY_TO`          | an inbox somebody reads: answers go there                                                                                                                                                                               |
| `MESSAGING_EMAIL_WEBHOOK_SECRET` \* | `whsec_...`, shown when you add a webhook in the service's console for all email events with the address `https://<site>/v1/webhooks/messaging/resend`. Without its reports nobody learns that an address does not work |
| `COMMUNICATIONS_POSTAL_ADDRESS`     | the park's postal address on one line, printed under promotional email. Empty: no promotional email is sent                                                                                                             |
| `MESSAGING_PUSH_PROVIDER`           | `none` or `expo`. With `none` nothing appears on a locked phone                                                                                                                                                         |
| `MESSAGING_PUSH_ACCESS_TOKEN` \*    | the push service's access token, so that nobody else can send to these phones ([app release runbook](../runbooks/app-release.md) section 3)                                                                             |
| `MESSAGING_SEND_TIMEOUT_MS`         | how long one call to a service may take before its outcome counts as unknown; 15000 is right                                                                                                                            |

**Rate limits count per facility address.** The API counts requests that need no sign-in, or that spend a
code, for each network address. Everybody on the park's Wi-Fi has the same one, and so have many phones of
one mobile carrier. So a limit is for a whole busy evening at the park, never for one person, and a value
that looks generous for one phone shuts out a registration evening. `RATE_LIMITS` changes single ones, as
`<name>=<limit>/<seconds>` with commas between them:

| Name                   | Limit per address | What it counts                                                                                         |
| ---------------------- | ----------------- | ------------------------------------------------------------------------------------------------------ |
| `account_registration` | 300 in 10 minutes | first sign-ins that make a login account                                                               |
| `claims`               | 300 in 10 minutes | codes that connect a family to its record                                                              |
| `invitations`          | 600 in 10 minutes | accepting a family, staff, team or booking invitation                                                  |
| `account_recovery`     | 10 in 10 minutes  | staff connecting a new login to a person                                                               |
| `public_catalog`       | 1200 a minute     | reading the programs without signing in                                                                |
| `public_views`         | 120 a minute      | lobby screens and the public schedule                                                                  |
| `calendar_feeds`       | 120 a minute      | phones reading private calendars                                                                       |
| `payment_checks`       | 300 a minute      | the app asking whether a card payment went through                                                     |
| `web_sessions`         | 600 a minute      | sign-in, renewal and sign-out in the browser app; every reload of a signed-in page counts once         |
| `discount_codes`       | 60 in 10 minutes  | promo codes one login tries; the only limit that is per login and not per address                      |
| `client_reports`       | 60 in 10 minutes  | the app or the staff site telling that a page failed; past it reports are dropped, which costs nothing |
| `dev_tokens`           | 10 a minute       | staging only                                                                                           |

When people at the park are told to wait and try again, raise that one; the access log shows the refused
requests as status 429.

Give the site's name an `A` record (IPv4) only. IPv6 is **not tested**: the stack's network has none, and
Docker then hands IPv6 visitors to the proxy from one address of its own, so they would share one rate limit.

Also useful:

| Variable                                           | Value                                                                                                      |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `CORS_ALLOWED_ORIGINS`                             | only when a browser app is served from another address than the API                                        |
| `METRICS_TOKEN` \*                                 | enables `GET /v1/metrics`; the watch uses it for its counts                                                |
| `CLIENT_MIN_VERSIONS`                              | when DEC-061 sets minimum app versions                                                                     |
| `CUSTOMER_WEB`                                     | `off`. `on` answers the browser app's sign-in (ADR-010), needs the next two, and waits for DEC-133         |
| `CUSTOMER_WEB_ORIGIN`                              | the exact address of the browser app, such as `https://play.example.org`, without a `/` at the end         |
| `AUTH_CUSTOMER_WEB_CLIENT_ID`                      | the browser app's own public client at the sign-in service, with `<address>/sign-in` as its return address |
| `CUSTOMER_WEB_STAY_DAYS`                           | days without use after which "Keep me signed in" ends; 30 is proposed (DEC-134)                            |
| `RECOVERY_RESTORE_REFERENCE`                       | after a restore (section 5)                                                                                |
| `HTTP_BODY_LIMIT_BYTES`                            | larger only while old records are imported                                                                 |
| `API_SHUTDOWN_DELAY_MS`, `API_SHUTDOWN_TIMEOUT_MS` | under the 30 seconds the stack gives a process to stop                                                     |

Never set in production: `AUTH_LOCAL_SECRET`, `DEV_TOKENS_PASSCODE`, `PGLITE_DATA_DIR`,
`STAGING_INLINE_WORKER`, `SPORTSPARK_DEMO_TIME_SHIFT_MS` (the demo clock; the API refuses to boot with it),
and the fake providers' `*_FAKE_WEBHOOK_SECRET` (no fake runs in production, so they would be ignored). Every
option is documented in `apps/api/src/kernel/config.ts`.

### 3a. What the web image is built with

Fixed when the image is built, and public (a browser reads them). The Deploy workflow takes them from
repository variables with the environment's name in front; without GitHub they are `--build-arg`s of the
`web` image. A release build stops when a required one is missing or half of a pair is
(`apps/staff/scripts/check-release-bundle.mjs`, `build-link-site.mjs`), because such a site opens and lets
nobody in.

**The staff site.**

| Variable                                                    | Needed       | Value                                                                                                                                                                                                                                                                 |
| ----------------------------------------------------------- | ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `VITE_API_SAME_ORIGIN`                                      | one of       | `true`: the site's own address serves `/v1`, as the stack does (the image's default)                                                                                                                                                                                  |
| `VITE_API_BASE_URL`                                         | these        | `https://<api>/v1`, for a site on another address than the API                                                                                                                                                                                                        |
| `VITE_AUTH_ISSUER`                                          | yes          | the identity provider's issuer address (https), equal to the API's `AUTH_ISSUER`                                                                                                                                                                                      |
| `VITE_AUTH_CLIENT_ID`                                       | yes          | the client id of the staff site at the identity provider; empty with section 3d                                                                                                                                                                                       |
| `VITE_ORGANIZATION_SLUG`                                    | yes          | the short name the organization got in the first-run setup (`--org-slug`). A person who signs in for the first time gets a login account in this organization; without it only people who already have an account can sign in, so no staff invitation can be accepted |
| `VITE_AUTH_AUDIENCE`, `VITE_AUTH_SCOPE`, `VITE_AUTH_BEARER` | provider     | when the identity provider needs them                                                                                                                                                                                                                                 |
| `VITE_LINK_HOST`                                            | with the app | the host in the invitation links staff hand out, without `https://`; equal to `SPORTSPARK_LINK_HOST` of the app's build and to the API's `IDENTITY_APP_LINK_HOST`. Unset, staff hand out links that only an installed app opens                                       |

Three more variables of the staff site have a default, and neither the `web` image nor the Deploy workflow
passes them on, so a released site always runs on it. `VITE_OFFLINE_ROSTER_MAX_AGE_MINUTES`: how old a saved
arrival list may be before the desk and the coach's page stop recording from it without a connection. While
it is unset there is no limit; the API still marks what was recorded from a list older than two hours for
review (DEC-033, **Pending decision**). `VITE_STALE_DATA_THRESHOLD_MINUTES`: after how many minutes shown
data is called out of date; while unset, pages say only when it was loaded. `VITE_OFFLINE_PAGE`: `false`
leaves out the page that opens without a connection. To set one of them, add it to the `web` stage of the
`Dockerfile` and to the build step of `.github/workflows/deploy.yml` first.

**The page behind the app's links** (`/link`), the page about deleting an account (`/delete-account/`), and
the files that let the app open the links. The same values as
the app's own build; [the app release runbook](../runbooks/app-release.md) says where each comes from.

| Variable                                                                                                | Without it                                                                                           |
| ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `SPORTSPARK_IOS_BUNDLE_ID`, `SPORTSPARK_APPLE_TEAM_ID`                                                  | on iPhones a link opens the page and not the app; `/.well-known/apple-app-site-association` is a 404 |
| `SPORTSPARK_ANDROID_PACKAGE`, `SPORTSPARK_ANDROID_CERT_FINGERPRINTS`                                    | the same on Android phones, and `/.well-known/assetlinks.json`                                       |
| `SPORTSPARK_IOS_STORE_URL`, `SPORTSPARK_ANDROID_STORE_URL`                                              | the page says to ask the front desk how to get the app                                               |
| `SPORTSPARK_SUPPORT_PHONE`, `SPORTSPARK_SUPPORT_EMAIL`                                                  | the page names no one to ask                                                                         |
| `SPORTSPARK_PRIVACY_URL`                                                                                | `/delete-account/` has no link to the privacy notice                                                 |
| `IDENTITY_PRIVACY_REQUEST_DAYS`, `IDENTITY_PAYMENT_RECORDS_KEPT_YEARS`, `IDENTITY_FORMS_KEPT_UNTIL_AGE` | `/delete-account/` says 30 days, 7 years and 21. Set them here too when the API has other values     |

They change with a new build of the image, so a release of the same commit puts them live. Once the app is
in the stores, `node scripts/check-staff-headers.mjs https://<site> --app-links` fails while either file is
missing.

The identity provider needs the return addresses registered: `<site>/sign-in/callback`, `<site>/sign-in`
where it has a sign-out page, and `sportspark://sign-in` for the customer app. It must allow the site's
origin on its token endpoint. For an email or phone to count as verified, the bearer token must carry the
standard claims `email_verified` or `phone_number_verified` at its top level; without them the contact is
recorded unverified. The customer app's own variables are in
[the app release runbook](../runbooks/app-release.md).

**The customer app in a browser** (section 3e). An image built without the first of these does not
contain it.

| Variable                                                                                             | Needed      | Value                                                                                          |
| ---------------------------------------------------------------------------------------------------- | ----------- | ---------------------------------------------------------------------------------------------- |
| `SPORTSPARK_WEB_CLIENT_ID`                                                                           | for the app | the browser app's own client id at the sign-in service, equal to `AUTH_CUSTOMER_WEB_CLIENT_ID` |
| `SPORTSPARK_TERMS_URL`                                                                               | with it     | the published terms; `SPORTSPARK_PRIVACY_URL` and a phone number or an email above also        |
| `SPORTSPARK_SUPPORT_HOURS`, `SPORTSPARK_PLACEMENT_FIELDS`, `SPORTSPARK_STALE_DATA_THRESHOLD_MINUTES` | no          | the same as in the phone app's build                                                           |
| `SPORTSPARK_AUTH_SCOPE`                                                                              | provider    | when the sign-in service must be asked for other scopes; the same as in the phone app's build  |

The sign-in service, the organization, the audience and the kind of token are those of the staff site
(`VITE_AUTH_ISSUER`, `VITE_ORGANIZATION_SLUG`, `VITE_AUTH_AUDIENCE`, `VITE_AUTH_BEARER`).

### 3b. The staff site on another host

The stack serves the site itself. If it is ever moved to a static host or a CDN, that host must send every
header listed in `apps/staff/vercel.json` (content security policy, transport security, no framing, no
sniffing, no referrer, permissions), answer a link into the site with the page, answer a missing file under
`/assets/` with 404, and never the page for `/v1`. The links behind the app come with the site: `/link` and
every address under it answer with `/link/index.html`, and the two files under `/.well-known/` as
`application/json` without a redirect, or 404, never with the staff site. Check any address with:

```bash
node scripts/check-staff-headers.mjs https://<site>      # add --no-api when the API is elsewhere
```

Source maps are not published; the build leaves them in `apps/staff/dist-maps`.

### 3c. Pilot settings (Proposed)

Each of these waits on a decision of the park. Without a value the system does the careful thing in the last
column; it writes one line per empty setting to its log when it starts, and the staff site lists them under
its settings. Only the values in the second column are in the example file. All of them are **Proposed**: the
owner changes them in the file on the server, without a new release (`./stack.sh up --detach` puts them in
force).

| Variable                                        | Proposed for the pilot                                 | Decided in | While it is empty                                                                                                                      |
| ----------------------------------------------- | ------------------------------------------------------ | ---------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `COMMUNICATIONS_ACTIVITY_REMINDER_LEAD_MINUTES` | `2880`, two days                                       | DEC-012    | No reminder of a coming game or session is sent.                                                                                       |
| `REPORTING_EXPORT_LIFETIME_MINUTES`             | `1440`, one day                                        | DEC-060    | Reports cannot be exported.                                                                                                            |
| `COMMUNICATIONS_POSTAL_ADDRESS`                 | the park's own                                         | DEC-020    | No promotional email is sent.                                                                                                          |
| `ENROLLMENT_DESK_RESERVATIONS`                  | empty (`on` or `off`)                                  | the owner  | Families can reserve a place in the app and pay for it at the front desk.                                                              |
| `ENROLLMENT_DESK_CLOSING_TIME`                  | empty; enter the opening hours of the facility instead | the owner  | A facility with no opening hours recorded counts as closing at 21:00, which is when a reserved place that nobody paid for is released. |
| `ENROLLMENT_DESK_RELEASE_HOURS_BEFORE_SESSION`  | empty                                                  | the owner  | A reserved place that nobody paid for is released at the latest 24 hours before its first session.                                     |
| `ENROLLMENT_DESK_MINIMUM_MINUTES`               | empty                                                  | the owner  | A place reserved shortly before its first session is kept for at least 60 minutes.                                                     |
| `ENROLLMENT_DESK_MAX_PLACES`                    | empty                                                  | the owner  | One account can have at most 4 places reserved to pay at the front desk.                                                               |
| `ENROLLMENT_MAX_UNPAID_PLACES`                  | empty                                                  | the owner  | One account can hold at most 8 places it has not paid for.                                                                             |
| `ENROLLMENT_DESK_REMINDER_HOURS_BEFORE`         | empty (`0` sends none)                                 | the owner  | A family is reminded once, 24 hours before a reserved place that nobody paid for is released.                                          |
| `ENROLLMENT_DESK_SHORT_REMINDER_HOURS_BEFORE`   | empty                                                  | the owner  | For a place reserved for a shorter time than that, the one reminder goes out 3 hours before.                                           |
| `COMPETITION_TEAM_PLACE_OFFER_HOURS`            | empty                                                  | DEC-104    | A place offered to a waiting team is held for 48 hours.                                                                                |
| `REPORTING_AGING_BANDS_DAYS`                    | empty (`30,60,90` is usual)                            | DEC-007    | Unpaid balances are reported as one total, not by how late they are.                                                                   |
| `REPORTING_UNKNOWN_DELIVERY_MINUTES`            | empty                                                  | DEC-015    | A message whose delivery is unknown counts as a problem in the report at once.                                                         |
| `REPORTING_OPERATING_DAY_START`                 | empty                                                  | DEC-001    | A day in the reports runs from midnight to midnight.                                                                                   |
| `WORKFORCE_OFFICIAL_TURNAROUND_MINUTES`         | empty                                                  | DEC-011    | A referee can be given games back to back, with no break between them.                                                                 |
| `WORKFORCE_COACH_TURNAROUND_MINUTES`            | empty                                                  | DEC-011    | A coach can be given sessions back to back, with no break between them.                                                                |
| `WORKFORCE_UNCOVERED_ESCALATION_HOURS`          | empty                                                  | DEC-011    | Staff are alerted to every declined assignment at once, however far away it is.                                                        |
| `WORKFORCE_ACCESS_TRAILING_HOURS`               | empty                                                  | DEC-011    | Temporary access ends when the activity ends.                                                                                          |
| `WORKFORCE_OFFICIAL_MAX_ASSIGNMENTS_PER_DAY`    | empty                                                  | DEC-011    | There is no limit on the games a referee takes in one day.                                                                             |
| `WORKFORCE_OFFICIAL_GRADE_QUALIFICATION_KIND`   | empty                                                  | DEC-011    | Suggested replacements do not show a referee grade.                                                                                    |
| `WORKFORCE_SAFEGUARDING_QUALIFICATION_KIND`     | empty                                                  | DEC-011    | Suggested replacements do not show whether a safeguarding certificate is current.                                                      |
| `WORKFORCE_SAFEGUARDING_ENFORCEMENT`            | empty (`warn` or `block`)                              | DEC-011    | A person without a current safeguarding qualification is assigned to a children’s session with a warning, never refused.               |
| `IDENTITY_PRIVACY_NOTICE_URL`                   | the park's own                                         | DEC-059    | The app shows no privacy notice and asks nobody to accept one.                                                                         |
| `IDENTITY_TERMS_URL`                            | the park's own                                         | DEC-059    | The app shows no terms and asks nobody to accept them.                                                                                 |
| `IDENTITY_AGREEMENTS_VERSION`                   | the date the two took effect                           | DEC-059    | Nobody is asked to accept the privacy notice or the terms.                                                                             |

A test keeps this table, the example file and the settings the API reads in step
(`apps/api/src/__tests__/production-settings.spec.ts`): a new setting fails it until it is explained here or
named there as one that has no place on a server.

### 3d. Setting the sign-in service up

**Status (§6.7).** The choice of the service is a **Pending decision** (DEC-018), and so is the list of roles
that need the second step (DEC-091; the values below are **Proposed**). **Verified** with the software the
proposed service runs, started from its public image: lines 1, 2 and 4 to 9 below, both apps' sign-in and the
second step (`pnpm --filter @sportspark/staff e2e:sign-in`). The names of the menus and switches are those of
the service's public documentation and of its console's published source on 2026-12-24. **Not verified**,
because nobody has opened an account yet: that a console of ours shows them so, a real sender (line 3), the
Data API's switch (line 10; that our tables answer it nothing is verified), and the session limits (line 12).

Any OpenID Connect provider with sign-in pages of its own works with `VITE_AUTH_CLIENT_ID` and the addresses
in section 3a. The rest of this section is for the proposed service, which has no such pages: people sign in
on the site's own address, `https://<site>/sign-in/provider` for the app and `https://<site>/sign-in` for
staff. Nobody can sign in until every line is done, so do them in this order, in the project that also holds
the database.

| #   | In the service's console                    | Set it to                                                                                                                                                                                                                                                                                                                                | Without it                                                                                                                                                                                                   |
| --- | ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | Project Settings, JWT Keys                  | "Migrate JWT secret" makes an ES256 key that waits; "Rotate keys" makes it the **current** one. Then the old shared secret, under "Previously used keys": revoke it, not before an hour and a quarter has passed. The console first asks to switch off the old `anon` and `service_role` keys (API Keys); nothing of ours uses them      | The API refuses every sign-in: it never accepts a secret both sides share                                                                                                                                    |
| 2   | Authentication, Sign In / Providers         | "Allow new users to sign up": on. "Allow anonymous sign-ins": off. **"Confirm email": on**. In the list below, Email: "Minimum password length" 10, "Email OTP length" 6, "Email OTP expiration" 3600 seconds, "Enable magic links and email OTP" **off**, and "Prevent use of leaked passwords" on, which needs a paid plan. Phone: off | With confirmation off anyone could take over a family's records by typing their address. With magic links on, anybody can have emails sent to anybody                                                        |
| 3   | Authentication, Emails, SMTP Settings       | "Enable custom SMTP": a real sender, the mail service of DEC-020, with the park's own address. Then Authentication, Rate Limits, "Rate limit for sending emails": at least 100 an hour. It is 30 until you change it                                                                                                                     | The built-in sender writes only to the members of the console's own team, twice an hour: no parent gets a code. This comes before line 4, because without it the free plan does not let you change the texts |
| 4   | Authentication, Emails, Templates           | "Confirm sign up" and "Reset password": the first two texts below. "Magic link or OTP", "Change email address" and "Invite user": the third                                                                                                                                                                                              | The standard texts hold a link and no code. Whoever has an account can have the one about a change of address sent to anybody                                                                                |
| 5   | Authentication, URL Configuration           | "Site URL": `https://<site>`, without anything behind it                                                                                                                                                                                                                                                                                 | The app's sign-in opens another page                                                                                                                                                                         |
| 6   | Authentication, OAuth Server                | The first switch, which turns it on. "Authorization Path": `/sign-in/provider`. "Allow Dynamic OAuth Apps": **off**                                                                                                                                                                                                                      | The app cannot sign in; with dynamic apps on, anybody could add an app                                                                                                                                       |
| 7   | Authentication, OAuth Apps                  | "New OAuth App": the customer app, with the redirect address `sportspark://sign-in` and "Public Client" **on**. Its client id goes into `VITE_AUTH_APP_CLIENT_IDS` below and into the app's build ([app release](../runbooks/app-release.md))                                                                                            | The page approves no app that is not in the list                                                                                                                                                             |
| 8   | SQL Editor, then Authentication, Auth Hooks | Paste all of `deploy/sign-in/access-token-hook.sql` and run it once. Then "Add hook", "Customize Access Token (JWT) Claims hook": type Postgres, schema `identity_hooks`, function `verified_contacts`                                                                                                                                   | Every address counts as not confirmed, so no parent can take up a record the desk made for them                                                                                                              |
| 9   | Authentication, Multi-Factor                | Authenticator app (TOTP): enabled, as it is in a new project                                                                                                                                                                                                                                                                             | Administrators, finance operators and general managers cannot work                                                                                                                                           |
| 10  | Project Settings, Data API                  | "Enable Data API": **off**                                                                                                                                                                                                                                                                                                               | The key in line 11 is public. Our tables answer it nothing, but nothing of ours needs that door open                                                                                                         |
| 11  | Project Settings, API Keys                  | Copy the **publishable** key. Never the secret one: it is not used anywhere in this product, and no server of ours may hold it                                                                                                                                                                                                           | The build stops                                                                                                                                                                                              |
| 12  | Authentication, Sessions                    | "Access token expiry time": 3600 seconds, as it is in a new project. **Proposed:** "Inactivity timeout" 720 hours (30 days), which needs a paid plan                                                                                                                                                                                     | Somebody who never signs out stays signed in on that phone or in that tab                                                                                                                                    |

The text of "Confirm sign up" (`deploy/sign-in/email-confirm-address.html`; subject "Your code"):

```html
<h2>Your code</h2>
<p>Type this code on the sign-in page to confirm your email address:</p>
<p style="font-size: 28px; font-weight: bold; letter-spacing: 4px">{{ .Token }}</p>
<p>
  It works for one hour and only once. If you did not create an account, ignore this email: nothing
  happens without the code. Nobody from the park will ever ask you for it.
</p>
```

The text of "Reset password" (`deploy/sign-in/email-new-password.html`; subject "Your code for a new password"):

```html
<h2>Your code for a new password</h2>
<p>Type this code on the sign-in page, then choose a new password:</p>
<p style="font-size: 28px; font-weight: bold; letter-spacing: 4px">{{ .Token }}</p>
<p>
  It works for one hour and only once. If you did not ask for this, ignore this email: your password
  stays as it is. Nobody from the park will ever ask you for the code.
</p>
```

The text of "Magic link or OTP", "Change email address" and "Invite user" (`deploy/sign-in/email-not-used.html`;
subject "Nothing for you to do"). The product uses none of the three:

```html
<h2>Nothing for you to do</h2>
<p>
  Somebody asked for a way to sign in that the park does not use, or wanted to use this email
  address for another account. Nothing was changed, and this email holds no code and no link.
</p>
<p>
  Was it you? Sign in with your email address and password, or choose "Forgot your password?" on the
  sign-in page.
</p>
```

**The settings on our side.** In the server's file; `<project>` is the address the console shows:

| Variable                  | Value                                                                                                                                                                                                                                                                    |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `AUTH_ISSUER`             | `https://<project>/auth/v1`, without a `/` at the end                                                                                                                                                                                                                    |
| `AUTH_JWKS_URL`           | `https://<project>/auth/v1/.well-known/jwks.json`                                                                                                                                                                                                                        |
| `AUTH_AUDIENCE`           | `authenticated`                                                                                                                                                                                                                                                          |
| `AUTH_SECOND_STEP_CLAIMS` | Required in production: how a token shows the second step, as `claim=value`, separated by commas; one of them is enough. `aal=aal2,amr=mfa` fits this service and most others. It may be empty only with `AUTH_SECOND_STEP_ROLES=none`                                   |
| `AUTH_SECOND_STEP_ROLES`  | **Proposed** (DEC-091): `system_administrator,finance_operator,general_manager`, also when it is not set. Without the second step these roles do nothing: the API answers `SECOND_STEP_REQUIRED`, and the person keeps what they have as a customer. `none` turns it off |

And for the web image (section 3a), as repository variables with `PRODUCTION_` in front:

| Variable                   | Value                                                                                                                                                 |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `VITE_SIGN_IN_PAGE`        | `own`. Not set, or `provider`: the provider shows its own page. The build refuses settings of one way together with the other                         |
| `VITE_AUTH_ISSUER`         | the same as `AUTH_ISSUER`. `VITE_AUTH_CLIENT_ID` stays empty: the staff site needs no client                                                          |
| `VITE_AUTH_PUBLIC_KEY`     | the publishable key of line 11. The build refuses a secret key                                                                                        |
| `VITE_AUTH_APP_CLIENT_IDS` | the client id of line 7. With the browser app (section 3e) also its own, with its address: `<id of line 7>,<its id>=https://play.example.org/sign-in` |
| `VITE_PARK_NAME`           | the name on the page and in the authenticator app. Not set: Las Vegas Sports Park                                                                     |

**Check it** when every line is done, which works before the site exists, again after the first release, and
after every change in the console. It reads only what the service
tells everyone, and changes nothing:

```bash
node scripts/check-sign-in-provider.mjs --issuer https://<project>/auth/v1 \
  --jwks https://<project>/auth/v1/.well-known/jwks.json --audience authenticated \
  --key <publishable key> --app-client <client id> --page https://<site>/sign-in/provider \
  --second-step aal=aal2,amr=mfa
```

With `CHECK_EMAIL` and `CHECK_PASSWORD` of a test account made for this, it also signs in once: only that
shows whether the hook of line 8 and the authenticator app of line 9 work, and that a password alone does not
pass for the second step. The command is on the server too:
`./stack.sh run --rm --no-deps watch node /app/scripts/check-sign-in-provider.mjs …`.

**What to know.**

- The second step holds in the staff site only. The app signs in without it, so an administrator who uses the
  app as a parent has no staff rights there. Neither renewing a session nor the app's way of signing in adds
  the step.
- Signing out ends the session at the service, and no new token is given. A token already given stays valid
  until it runs out, at most the hour of line 12. To put somebody out at once, end their staff membership:
  the API reads it on every request.
- Whoever loses the phone with the authenticator app: [first-run setup](../runbooks/first-run-setup.md)
  section 5.
- A staff session belongs to its tab: a new tab asks for the password again, and "Sign out" signs out every
  tab of that browser. Closing the tab is not signing out: a browser that reopens a closed tab, or its last
  windows after a restart, can bring the session back. So the last thing of every shift at a shared computer
  is "Sign out".
- One address on the internet may ask for 30 sign-ups or codes and try 30 codes in five minutes, and
  everybody on the park's WiFi shares one. For an evening on which many families register there, raise "Rate limit
  for sign-ups…" and "Rate limit for token verifications" (Authentication, Rate Limits) to 150, and set them back
  to 30 afterwards: the second one also slows down whoever guesses codes. Until then the page says "Too many
  tries. Wait a few minutes".
- The page tells a stranger nothing about who has an account. The service itself does: asked directly, with
  the public key, it answers differently for a known and an unknown address. That cannot be turned off from
  here.
- The standard texts of the three emails nobody uses (line 4) hold a link that puts a whole session into the
  address of a page, where the browser keeps it, or gives a stranger's account the reader's address.
- Our file of line 8 ends the password an account was opened with when its address is confirmed by a code. Did
  somebody lose the page right after the code, or did you confirm their address in the console? Then "Forgot
  your password?" is their way on. An account you make in the console with a password keeps it. The file puts a
  trigger on the service's own table: **verified** as a role that does not own that table, **not verified** in a
  hosted project.

### 3e. The customer app in a browser

**Status (§6.7). Verified** on one machine (`deploy/rehearse.sh`: switched on, checked from outside,
switched off again), and from a shared link to a paid place in three browser engines against stand-ins for the
sign-in and payment services (`pnpm --filter @sportspark/mobile e2e:web`). Signing in and out also ran
against the software of the proposed sign-in service (`pnpm --filter @sportspark/staff e2e:sign-in`). The
[security review](../../.10x/reviews/2026-12-27-security-review.md) left nothing open that keeps it closed. **Not verified**: a real phone, a real screen
reader, the real services, and its speed on a server ([staging](staging.md) section 3). **Pending decision**: whether and when it opens (DEC-133) and
how long people stay signed in (DEC-134). Until then `CUSTOMER_WEB` stays off, and nothing on the server
answers for it ([ADR-012](../../.10x/adrs/012-two-addresses-one-image.md)).

It has a web address of its own, such as `play.example.org`: families' sessions and the staff's are then kept
apart by the browser. To open it:

1. Point the DNS record of that name at the server, as for the first one. Do **not** add it to
   `SITE_ADDRESS`; a release refuses that.
2. At the sign-in service, add a public client for it, with `https://play.example.org/sign-in` as its return
   address. When the staff site shows its own sign-in page (section 3d), `VITE_AUTH_APP_CLIENT_IDS` names it too,
   with that address: `<the phone app's id>,<this id>=https://play.example.org/sign-in`. The build and the
   release refuse an image where that is missing or another address.
3. Set the repository variables of section 3a for it, and `WATCH_APP_URL` to its address for the look from
   outside ([alerts](../runbooks/alerts.md) section 3).
4. In the server's settings file: `CUSTOMER_WEB=on`, `CUSTOMER_WEB_ORIGIN=https://play.example.org` and
   `AUTH_CUSTOMER_WEB_CLIENT_ID`.
5. Release. The script refuses an image that was built without the browser app or for another client id,
   and checks the new address afterwards; the same check by hand is
   `node scripts/check-customer-site.mjs https://play.example.org`.

From then on the links in messages open the browser app. On a phone with the app from a store they still
open that one when the build names this host too: put it in `SPORTSPARK_VERIFIED_LINK_HOSTS`, or make it
`SPORTSPARK_LINK_HOST` ([app release](../runbooks/app-release.md)). Links to the other names, and links
already sent, lead there as well.

To close it, set `CUSTOMER_WEB=off` and run `release.sh` with the release that runs
(`./release.sh releases/<version>.env`). Its address is then gone, also for links sent in the meantime.
While it is on, the watch looks at its address every minute too ([alerts](../runbooks/alerts.md), `browser_app`).

## 4. Watching it (§5.11)

- **Alerts.** The `watch` service looks every minute at the site's real address and at the API's counts and
  sends a message when something starts to be wrong, every hour while it lasts (once a day when it is not
  urgent), and when it is over
  ([alerts](../runbooks/alerts.md) says what each means and what to do first). Set `ALERT_WEBHOOK_URL` or
  the mail settings; without them the service logs `ALERTS REACH NOBODY` every hour. Try it:
  `./stack.sh run --rm watch node /app/scripts/watch.mjs --test`.
- **From outside.** A server that is gone cannot report itself. `.github/workflows/watch.yml` looks twice an
  hour from outside once the repository variable `WATCH_URL` is set; a monitor that asks every minute is
  better (alerts runbook, section 3).
- **Readiness.** `GET /v1/ready` reports the schema against the build, queue delay, worker activity, dead
  letters and backups. `degraded` (200) is a message to a person; `not_ready` (503) takes the API out.
- **Logs.** `./stack.sh logs -f api`: one JSON object per line with `correlationId` (also sent to clients as
  `X-Correlation-Id`), and one access line per request with ids, calendar and claim secrets masked and
  without query strings. Docker keeps the last 50 MB of each service. The proxy writes no access log on
  purpose: a private calendar address (`/v1/calendar-feeds/...`) is a password. When the API is away it writes
  one line for each failed request, without its address and headers. **A CDN or load balancer in
  front of the server logs addresses too: turn that off or mask `/v1/calendar-feeds/*` and `/v1/claims/*`
  there.**
- **Counts.** `GET /v1/admin/metrics` (general manager, system administrator) and `GET /v1/metrics`
  (Prometheus text with `X-Metrics-Token`), for a monitoring service of your own. The second also counts the
  messages the email or push service refuses, invitation emails that wait, and screens that failed; the watch
  reads them from there.
- Who is called, who is the backup, and at which hours is a **Pending decision** (DEC-015). Proposed:
  facility opening hours, seven days a week, for urgent problems; the next business day for the rest.

## 4a. Workload validation (§5.10)

`apps/api/load/workload.manifest.json` holds the §5.10 envelope (25,000 people, 250 customer and 20 staff
sessions, 50 contenders for a final place) with arrival rates, workflow mix, duration, contention,
infrastructure and dependency failures. `pnpm --filter @sportspark/api load` creates the scaled synthetic
people through the API and runs the read mix against a running API, then writes a report with p50, p95 and
p99 per workflow against the §5.9 targets, the commit and the environment (**Verified** harness:
`apps/api/src/dev/load/load.spec.ts`; a one-percent rehearsal against `dev:all` on 2026-11-09 ran without
errors). The final-place race is asserted by the concurrency journeys under PostgreSQL (SPK-AT-005, CI job
`test-postgres`). Capacity numbers come only from a run against the production-shaped environment; the targets
themselves are **Pending decision** DEC-035 to DEC-044.

## 5. Backups and recovery (§5.8)

**What runs by itself.** Every day at 10:30 UTC the `backup` service writes a copy of the application's data
and its manifest to the folder `backups` on the server, encrypted with `BACKUP_ENCRYPTION_KEY` (AES-256),
and records it in the database. It keeps 30 days and never fewer than 7 copies. Once a month it restores the
newest copy into a throwaway database in memory and compares every table with the manifest. A copy that was
missed is made up as soon as the service runs, and a copy that could not be sent to the second place (below)
is sent again every 15 minutes. `GET /v1/ready` and the watch report a last copy older than 26
hours, a copy that could not be restored or was not complete, and a stack where nobody makes backups.

| Do this                            | On the server                                                                    |
| ---------------------------------- | -------------------------------------------------------------------------------- |
| see the copies                     | `./stack.sh run --rm backup node dist/cli/backup-service.js --list`              |
| make one now                       | `./stack.sh run --rm backup node dist/cli/backup-service.js --once`              |
| prove that the newest one restores | `./stack.sh run --rm backup node dist/cli/backup-service.js --check`             |
| restore                            | [recovery runbook](../runbooks/recovery.md) section 5.3, with the exact commands |

**A second copy away from the server** protects against losing the server: set the `BACKUP_S3_*` settings to
any storage that speaks the S3 protocol, in another account or region if possible. Copies are encrypted
before they leave the server.

**Keep the key.** Without `BACKUP_ENCRYPTION_KEY` no copy can be read, by anyone. Store it in a password
manager that two people can open. After changing the key, keep the old one for 30 days.

**What it cannot do:** it loses everything written since the last copy, up to a day of registrations and
payments. The database provider's own backups close that gap. **Pending decision** (DEC-021, the owner):

| Choice                                                          | What can be lost | Price a month, as listed by the provider on 2026-12-23       |
| --------------------------------------------------------------- | ---------------- | ------------------------------------------------------------ |
| Free plan and the copies above                                  | up to a day      | 0, but the provider pauses an idle project; not for real use |
| Paid plan (daily provider backups, kept 7 days), and the copies | up to a day      | about 30 dollars (25 plan, 15 small compute, less 10 credit) |
| The same with point-in-time recovery, 7 days                    | a few minutes    | about 130 dollars (100 more)                                 |

Proposed: the paid plan from the first day, in an organization owned by the facility's business, and
point-in-time recovery before any real money is taken. The copies above stay on in every case: they are the
way out when the provider's account itself is the problem. Only when the provider's backups are to be the
only ones, empty `BACKUP_DIR` and set `BACKUP_ARRANGEMENT=managed`; the readiness report then says so.

After a restore that follows live transactions, start the processes with
`RECOVERY_RESTORE_REFERENCE=<backup id>`: financial commands stay refused until provider facts are reconciled
and a general manager resumes operation (recovery runbook, sections 5.2 and 7).

## 6. Security (§4.14)

- Transport: TLS at the `web` service with certificates that renew themselves, HSTS, and `DATABASE_SSL`. The
  server's firewall needs only 80, 443 and SSH; nothing else is published.
- The processes run as ordinary users without extra privileges (`cap_drop: ALL`, `no-new-privileges`). The API
  and worker do not receive the backup key, the storage keys or the alert addresses.
- Identity: managed provider tokens only. For the roles in `AUTH_SECOND_STEP_ROLES` (**Proposed**, DEC-091)
  the API itself asks for the second step: a token without it carries none of them (**Verified**:
  `apps/api/src/modules/identity/__tests__/second-step.spec.ts`; section 3d). An email address or phone
  number counts as proven only when the provider says so at the top level of the token.
- A database host's own data interface has no rights here: every run of the migrate command, and every
  restore, takes every right on schema `public` away from the roles `anon`, `authenticated` and
  `service_role`, also for tables made later (**Verified**: `packages/db/src/data-interface.spec.ts`), and
  `GET /v1/ready` and the health watch (`data_interface`) report it when one of them has a right again. Turn
  that interface off all the same.
- Rate limits on token minting, claim and invitation acceptance, account relink, the public
  schedule, the public catalog (1200 a minute for each address) and calendar feeds (120 a minute).
- CI: dependency advisories (`scripts/audit-gate.mjs`), Dependabot, secret scanning (gitleaks). GitHub's own
  secret scanning is on (repository settings).
- Row level security is on for every table with no policy, so only the tables' owner (the role the
  API, the worker and the migration runner connect as) reads or writes; any other role is refused
  by the database, also through a view it was granted. **Verified**: the migration runner turns it
  on for the tables each file creates and for any table an earlier build left without it, sets
  every view to read with the asking role's rights, and `pnpm db:migrate --status` exits 1 while a
  table lacks it or a view reads around it (`packages/db/src/migrate.ts`,
  `packages/db/src/migrate.spec.ts`). The application role must therefore own the tables; a
  separate least-privilege application role needs explicit policies first (**Proposed**, not
  built).
- The same `--status` lists under `ownedByAnotherRole` the open tables and views that somebody else, such as
  the database provider or a person in its console, made in this schema. Our role may not change them, so
  they do not fail the check, and nothing of ours is in them. Ask whoever made each one to move it to a
  schema of its own or to close it: the provider's public roles may be able to read it.
- Database advisors (2026-11-09), accepted warnings: 120 trigger functions without a fixed `search_path`, and
  `btree_gist` in the `public` schema; both need a role that can create objects in the schema to exploit, and
  only the API's own role connects. 428 foreign keys without a covering index are reported for review against
  measured query plans (§5.10 workload), not indexed blindly.
