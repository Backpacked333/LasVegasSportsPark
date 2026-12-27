# Staging

**Status (§6.7).** Staging is the production stack with another environment file. **Verified:** that stack,
its releases, roll back, backup and restore on a local machine (`deploy/rehearse.sh`,
[production.md](production.md)). **Does not exist yet:** a staging server, its web address and a running
staging database. The database project used for the first trials is paused, and its schema is older than this
repository's; `--status` below lists what it lacks. Everything here waits on the hosting account (**Pending
decision** DEC-021) and is **Proposed** until the first release is checked with the list in section 4.

Staging is where the release, the managed sign-in, the connection pooler and the restore are tried before
production, with made-up families only. Never load real people's data into it.

## 1. Set it up

1. A second small server (or the same provider's smallest), Docker installed, and a name of its own, for
   example `staging.<site>`, pointing at it.
2. A second database project. Never share one with production.
3. On the server: `/opt/sportspark/.env.staging` from `deploy/.env.production.example`, with staging's own
   address, database, keys and alert destination. `STACK_NAME=sportspark-staging`. Leave out
   `.env.production`; the scripts use `.env.staging` when it is the only one.
4. In GitHub, the environment `staging` with its own `DEPLOY_HOST`, `DEPLOY_USER`, `DEPLOY_KEY` and
   `DEPLOY_HOST_KEY` ([production.md](production.md) section 2), and the variables `STAGING_VITE_AUTH_ISSUER`,
   `STAGING_VITE_AUTH_CLIENT_ID` and `STAGING_VITE_ORGANIZATION_SLUG` ([production.md](production.md) section 3a), or
   those of section 3d when the site shows its own sign-in page. For the browser app also a second name, such as
   `play.staging.<site>`, and section 3e with `STAGING_` in front of the variables.
5. Actions, Deploy, Run workflow: environment `staging`, any branch.

Staging runs `NODE_ENV=production` with a staging client at the real identity provider, because that is what
it is there to try. Emptying the database for another round needs no new server: make a new database, change
`DATABASE_URL`, release again.

### Until an identity provider is chosen (DEC-018)

Staging can sign in with a passcode instead. It then runs in development mode with the fake providers, so it
proves the release and the screens, not the sign-in:

| Where                      | Setting                                                                                                                                                                                                                                                                                                                                                            |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `.env.staging`             | `NODE_ENV=development`, `AUTH_MODE=local`, `AUTH_LOCAL_SECRET` and `DEV_TOKENS_PASSCODE` (at least 16 characters); no `AUTH_JWKS_URL`, no `PROVIDER_DECISIONS`, no `*_PROVIDER` lines                                                                                                                                                                              |
| `.env.staging`             | `FINANCE_FAKE_WEBHOOK_SECRET`, `COMMUNICATIONS_FAKE_WEBHOOK_SECRET`, `ENTRY_FAKE_WEBHOOK_SECRET`: at least 32 random characters each (`openssl rand -hex 32`). Without them the fakes accept webhooks signed with their published test constants, so anyone who has read the source could post a payment outcome, a delivery receipt or a facility arrival (§4.14) |
| GitHub repository variable | `STAGING_PASSCODE_SIGN_IN=true`: the staging site keeps the passcode sign-in                                                                                                                                                                                                                                                                                       |

`POST /v1/dev/tokens` then gives a token only with the passcode, is rate limited for each address, and
answers 404 without `DEV_TOKENS_PASSCODE`. The staff sign-in page asks for the account id and the passcode.

## 2. The database

Migrations are part of every release. To look, or to load the made-up data once into a fresh staging
database:

```bash
./stack.sh run --rm migrate node /app/packages/db/dist/cli/migrate.js --status   # exit 1 unless current
```

```bash
# From a checkout, with the session pooler address of the staging database:
psql "$DATABASE_URL" -f docs/deploy/staging-seed.sql
```

The seed is synthetic. Its demo day is fixed to the day it was generated; add activities on the Schedule
screen. Its accounts, for the passcode sign-in:

| Account                          | Account id                             |
| -------------------------------- | -------------------------------------- |
| dev-admin (system administrator) | `01a1b21d-60d9-7f51-b3f7-88b995319799` |
| dev-desk (front desk)            | `01a1b21d-60f7-7300-87e5-02264af5a396` |
| dev-league (league manager)      | `01a1b21d-610e-774b-9f00-056183cf2f64` |
| dev-coach (coach)                | `01a1b21d-6128-7381-8ac7-ae7f77b45590` |
| dev-official (official)          | `01a1b21d-613f-7b07-8d6d-f801ea4dacf4` |

With managed sign-in, make the first administrator as in production instead
([../runbooks/launch.md](../runbooks/launch.md) step 8).

## 3. What to rehearse there, in this order

1. A release, and `./release.sh --previous`, and a release again.
2. A backup, its check, and a restore into a second empty database ([recovery
   runbook](../runbooks/recovery.md) section 5.3), with the time each took.
3. Turn the API off for three minutes and see the alert arrive at the right person.
4. The pooler: with 20 people clicking, `GET /v1/admin/metrics` and the log show no connection time-outs.
5. The staff acceptance tasks (§6.3) and a customer app build on a real phone (§6.2).
6. The browser app on real phones: a class from a link, on the phone network, readable within 3 seconds; signing
   in; a place reserved; and, when cards are to be taken, one payment in the payment service's test mode that
   ends well, one declined and one left by closing the browser. **Not verified** until then.

Record each in the release evidence ledger with the commit, the image digests and the date.

## 4. Check a release

```bash
SITE=https://staging.<site>
node scripts/check-staff-headers.mjs "$SITE"      # certificate, every header, the page, the API
curl -s "$SITE/v1/health"                         # {"status":"ok","version":"<commit>",...}
curl -s "$SITE/v1/ready"                          # "status":"ready", "migrations":{"current":true,...}
```

Then sign in to the staff dashboard, open Today, and open Administration, Integrations and settings: every kind of
provider that nobody chose shows "No provider chosen".

## 5. The earlier set-up on a function host

`apps/api/vercel.json`, `apps/staff/vercel.json` and `STAGING_INLINE_WORKER` were made for a demonstration
on a host that runs functions. It has no process that runs all the time, so notices, reports and backups
stop when nobody uses the site, and the release, roll back and restore above cannot be tried on it. It is
not a staging environment for the pilot. The files stay: `apps/staff/vercel.json` is also the list of the
security headers every host must send. On such a host `APP_VERSION` stays unset and the API reports the
commit from the host's own variable, `TRUST_PROXY` is `1`, and `VITE_STAGING=true` with `VITE_API_BASE_URL`
builds the site.
