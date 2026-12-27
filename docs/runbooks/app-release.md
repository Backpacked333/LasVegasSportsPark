# Releasing the customer app

How a version of the iPhone and Android app gets from this repository to people's phones, and how to
take it back. For whoever holds the store accounts and the engineer who makes the build.

Status of what this page describes (spec §6.7):

- **Verified** in this repository, by tests or by a command that ran here: the app configuration and
  what it refuses (`apps/mobile/src/config/__tests__/`), `eas.json` against the build service's own
  schema, the icons, the link page and its association files, both release bundles.
- **Not done yet, because it needs the accounts**: a signed build, an install on a real phone, a
  notice arriving on a real phone, a link opening the app on a real phone, a store submission. The
  first signed preview build is what [`native-acceptance-matrix.md`](../package-a/native-acceptance-matrix.md)
  is run on.
- **Waiting for the operator**: every value marked "yours" below. None has a stand-in: a preview or
  production build stops and names what is missing.

## 1. What the complex has to have first

Every account is in the complex's own name, with the engineers invited to it.

| What                                             | Why                                                             | How long it takes                                         |
| ------------------------------------------------ | --------------------------------------------------------------- | --------------------------------------------------------- |
| D-U-N-S number of the legal entity               | Apple and Google ask for it to verify an organization           | Days to weeks; ask first                                  |
| Apple Developer Program, as an organization      | Build and test on iPhones, TestFlight, the App Store            | Days, after the D-U-N-S number                            |
| Google Play Console, as an organization          | Test tracks and the Play store                                  | Days; personal accounts have extra testing rules          |
| Expo account (an organization, not a person)     | Builds, signing keys, over-the-air updates, notices to phones   | Minutes                                                   |
| Firebase project (free), Android app added to it | Android phones receive notices through it                       | Minutes                                                   |
| A web domain                                     | The app identifiers are made from it; links in invitations      | Minutes to buy; it must stay yours for as long as the app |
| Sign-in service, API and staff site on https     | The app is of no use without them (`docs/deploy/production.md`) | See there                                                 |

Two answers are **permanent once the app is in a store**: the iPhone identifier and the Android
identifier. The default is the domain written backwards with `.app` behind it, the same on both (for
`example.org`: `org.example.app`).

## 2. Every setting

The app reads these when it is built; changing one means a new build, or an over-the-air update for
those not marked "native". Nothing here is a secret (they end up inside the app), except that the
Firebase file does not belong in the repository.

"Needed" means that a preview or production build is refused without it. A development build needs
none of them.

### Needed for preview and production

| Setting                                                  | What to set                                                                                                                                                                                                                                                                                                                      | Native |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| `SPORTSPARK_ENV`                                         | `preview` or `production`. `eas build` takes it from `eas.json`; `eas update` takes it from the settings file below.                                                                                                                                                                                                             | yes    |
| `SPORTSPARK_API_BASE_URL`                                | The API, https, ending in `/v1`.                                                                                                                                                                                                                                                                                                 |        |
| `SPORTSPARK_ORGANIZATION_SLUG`                           | The organization's short name in the database (yours).                                                                                                                                                                                                                                                                           |        |
| `SPORTSPARK_AUTH_ISSUER`, `SPORTSPARK_AUTH_CLIENT_ID`    | The sign-in service and this app's public client id there, with the address `sportspark://sign-in` (production.md section 3d).                                                                                                                                                                                                   |        |
| `SPORTSPARK_SUPPORT_PHONE` or `SPORTSPARK_SUPPORT_EMAIL` | How people reach the front desk: shown on the help screens and wherever somebody cannot sign in. One of the two is enough; both are better.                                                                                                                                                                                      |        |
| `SPORTSPARK_PRIVACY_URL`, `SPORTSPARK_TERMS_URL`         | The https addresses of the privacy notice and the terms (yours: they must be published pages with approved text). Shown before the sign-in and under You. Give the API the same addresses and a version (`IDENTITY_PRIVACY_NOTICE_URL`, `IDENTITY_TERMS_URL`, `IDENTITY_AGREEMENTS_VERSION`), so that people are asked to agree. |        |
| `SPORTSPARK_IOS_BUNDLE_ID`, `SPORTSPARK_ANDROID_PACKAGE` | The permanent app identifiers (yours, section 1).                                                                                                                                                                                                                                                                                | yes    |
| `SPORTSPARK_EAS_PROJECT_ID`, `SPORTSPARK_EXPO_OWNER`     | The Expo project and the Expo organization that owns it (section 3).                                                                                                                                                                                                                                                             | yes    |
| `SPORTSPARK_LINK_HOST`                                   | The web host of the links in invitations, without `https://` (for example `links.example.org`, or the staff site's host). `none` is allowed for a preview only.                                                                                                                                                                  | yes    |
| `SPORTSPARK_GOOGLE_SERVICES_FILE`                        | Path of Firebase's `google-services.json`. Or say `SPORTSPARK_ANDROID_PUSH=off` to build an Android app that cannot receive notices.                                                                                                                                                                                             | yes    |

### Optional

| Setting                                                    | What it does                                                                                           | Without it                                            |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------- |
| `SPORTSPARK_SUPPORT_HOURS`                                 | Opening hours of the front desk, as they should read ("Daily 8 to 8").                                 | No hours are shown.                                   |
| `SPORTSPARK_IOS_STORE_URL`, `SPORTSPARK_ANDROID_STORE_URL` | Where "Update the app" leads: the TestFlight or Play test link during the pilot, the store page later. | The update screen says it in words, without a button. |
| `SPORTSPARK_AUTH_AUDIENCE`, `SPORTSPARK_AUTH_SCOPE`        | What the sign-in service must be asked for; its own documentation says.                                | The usual sign-in scopes, no audience.                |
| `SPORTSPARK_AUTH_BEARER`                                   | `id_token` if the API checks that token instead of the access token.                                   | The access token.                                     |
| `SPORTSPARK_VERIFIED_LINK_HOSTS`                           | Older link hosts that must keep opening the app, separated by commas. Native.                          | Only `SPORTSPARK_LINK_HOST` opens it.                 |
| `SPORTSPARK_PLACEMENT_FIELDS`                              | The approved questions for placing a child in a team, separated by commas.                             | None are asked.                                       |
| `SPORTSPARK_STALE_DATA_THRESHOLD_MINUTES`                  | After how many minutes shown information is called old.                                                | Its age is shown, and nothing is called old.          |
| `SPORTSPARK_ALLOW_LAN_API`                                 | Preview only: `true` lets it use an `http` API on your own network.                                    | https only.                                           |
| `SPORTSPARK_ANDROID_PUSH`                                  | `off`: see `SPORTSPARK_GOOGLE_SERVICES_FILE`.                                                          | The Firebase file is needed.                          |
| `SPORTSPARK_APP_MODE`, `SPORTSPARK_DEMO_ACCOUNTS`          | Development demo only (`pnpm demo --mobile`); a release build contains no demo.                        |                                                       |

### For the web page behind the links

Set these where the staff site is built (`apps/staff/scripts/build-link-site.mjs`, run by its build),
next to `VITE_LINK_HOST`, which makes the staff site show the same links as the app. On the server of
[the production page](../deploy/production.md) they are repository variables (its section 3a), and a
release of the web image puts them live:

| Setting                                                                                                 | What to set                                                                                                                                                                                                                                                              |
| ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `SPORTSPARK_IOS_BUNDLE_ID`, `SPORTSPARK_APPLE_TEAM_ID`                                                  | The same identifier as in the app, and the 10-character team id of the Apple developer account (Membership details). Lets iPhones open the links in the app.                                                                                                             |
| `SPORTSPARK_ANDROID_PACKAGE`, `SPORTSPARK_ANDROID_CERT_FINGERPRINTS`                                    | The same identifier, and the SHA-256 fingerprints of the signing keys, separated by commas: the one `eas credentials -p android` shows, and the one under App signing in the Play Console once the app is there. Both, or links from store installs do not open the app. |
| `SPORTSPARK_IOS_STORE_URL`, `SPORTSPARK_ANDROID_STORE_URL`                                              | "Get the app" on the page, for people who do not have it.                                                                                                                                                                                                                |
| `SPORTSPARK_PRIVACY_URL`                                                                                | The privacy notice, on the page about deleting an account.                                                                                                                                                                                                               |
| `IDENTITY_PRIVACY_REQUEST_DAYS`, `IDENTITY_PAYMENT_RECORDS_KEPT_YEARS`, `IDENTITY_FORMS_KEPT_UNTIL_AGE` | Only when the API is set to other values than 30 days, 7 years and 21: the page about deleting an account says the same.                                                                                                                                                 |
| `SPORTSPARK_SUPPORT_PHONE`, `SPORTSPARK_SUPPORT_EMAIL`                                                  | Who to ask, on both pages.                                                                                                                                                                                                                                               |

The same build writes a second page, `https://<link host>/delete-account/`: how to ask for an account
and its data to be deleted, with or without the app, and what is kept and for how long. The web server
must answer it from its own file, like `/link`, not with the staff site.

After publishing, all four must answer over https without a redirect; the first two as JSON:

```bash
curl -i https://<link host>/.well-known/apple-app-site-association
curl -i https://<link host>/.well-known/assetlinks.json
curl -i https://<link host>/link
curl -i https://<link host>/delete-account/
```

`node scripts/check-staff-headers.mjs https://<link host> --app-links` asks the same and says what is wrong.

### The same app in a browser

The web image can hold it (production.md sections 3a and 3e; `scripts/build-browser-app.mjs`). It is built
with `SPORTSPARK_ENV=browser`, which needs only the organization, the sign-in service, the support contact
and the two documents. The Dockerfile sets `SPORTSPARK_AUTH_CLIENT_ID` to the browser app's own client id,
and `SPORTSPARK_API_BASE_URL` must stay empty: it asks the API at its own address. After a registration on a
phone it offers the store page of `SPORTSPARK_IOS_STORE_URL` or `SPORTSPARK_ANDROID_STORE_URL`, when there
is one.

## 3. Once per project

All commands run in `apps/mobile`, with Node as in the repository. `npx eas-cli@latest` is the build
service's command line (written `eas` below); it is not a dependency of the app.

1. In a new terminal, without any of the settings of section 2: `eas login`, then `eas init`. This
   comes first because there is no project id yet. Choose the Expo organization as the owner. The
   command makes the project, then stops with "Cannot automatically write to dynamic config": that is
   expected. Copy the `projectId` it prints into `SPORTSPARK_EAS_PROJECT_ID`.
2. Write two settings files next to `eas.json`, `.env.release-preview` and `.env.release-production`:
   one `NAME=value` per line from section 2, values with spaces in quotes, **including
   `SPORTSPARK_ENV`** and leaving out `SPORTSPARK_GOOGLE_SERVICES_FILE`. Put Firebase's
   `google-services.json` in the same folder. Git ignores all three; keep a copy where the complex
   keeps its records.
3. Load the settings into the terminal. **Every `eas` command from here on needs this first**: it
   reads the app's configuration to know which project it is about, and says "EAS project not
   configured" without it.

   ```bash
   set -a; . ./.env.release-production; SPORTSPARK_GOOGLE_SERVICES_FILE=./google-services.json; set +a
   ```

   Then give the build service the same values. The configuration is read twice, on your computer
   and on the build machine, so both need them, and again after every change:

   ```bash
   eas env:push --environment production --path .env.release-production
   eas env:push --environment preview --path .env.release-preview
   eas env:set --environment production --environment preview --type file --visibility sensitive \
     --name SPORTSPARK_GOOGLE_SERVICES_FILE --value ./google-services.json
   ```

4. Create the app in App Store Connect and in the Play Console with the two identifiers. For Android,
   store the Play service account key with `eas credentials --platform android`; keep the file itself
   out of this folder.
5. Signing: the first `eas build` offers to make and keep the signing keys and, for iPhone, the key
   for notices. Accept. Download a copy of the Android keystore (`eas credentials -p android`) and
   keep it with the complex's records, not in this folder.
6. Notices: the API sends them. Its push settings are in the communications module's README. Turn on
   the push service's access token in the Expo account, so nobody else can send to these phones.
7. Publish the link page with the fingerprints of step 5 (section 2) and check its four addresses.

## 4. A preview build (for testers)

A preview is a signed build for named testers, with its own API and its own update channel. It needs
no store: on Android anybody with the link installs the APK. On iPhone each phone must first be
registered (`eas device:create`); for more than a few iPhones use TestFlight (section 5).

```bash
set -a; . ./.env.release-preview; SPORTSPARK_GOOGLE_SERVICES_FILE=./google-services.json; set +a
eas build --profile preview --platform all
```

`--profile preview-simulator --platform ios` makes one for the iPhone simulator on a Mac, without an
Apple account.

A preview or production build has no development sign-in: its API needs the same managed sign-in as
the real one, with test accounts in it.

## 5. A production build

1. **Raise the version** in `apps/mobile/app.config.ts` (`APP_VERSION`) and `apps/mobile/package.json`
   (a test keeps them equal). Section 7 says how far. The build number needs nothing: the build
   service counts it up by itself for both stores (`eas.json`).
2. Merge, and build from that commit:

   ```bash
   set -a; . ./.env.release-production; SPORTSPARK_GOOGLE_SERVICES_FILE=./google-services.json; set +a
   eas build --profile production --platform all
   eas submit --profile production --platform ios --latest
   eas submit --profile production --platform android --latest
   ```

   The Android submission goes to the internal test track as a draft (`eas.json`): release it in the
   Play Console.

3. Tag the commit `app-v<version>`: an over-the-air fix starts from it (section 6).

**For the pilot**, use the stores' own test programs rather than the public store:

- **iPhone: TestFlight, external testers, with the public link.** Up to 10,000 people, no Apple
  account of ours for any of them. The first build of the group is reviewed by Apple and needs the
  privacy address and the review account below; a build can be used for 90 days. (Internal testers
  must be users of the App Store Connect account: for staff, not for families.)
- **Android: internal testing for up to 100 people by email address, closed testing for more.**

Set the TestFlight and Play test links as `SPORTSPARK_IOS_STORE_URL` and
`SPORTSPARK_ANDROID_STORE_URL`, for the app and for the link page.

### Privacy and account deletion, in both stores

Both stores ask for the address of the privacy notice (`SPORTSPARK_PRIVACY_URL`) and refuse an app
with accounts that cannot be deleted from inside it. The app has it under You, Privacy, "Delete my
account"; `docs/runbooks/privacy-requests.md` says how staff answer.

- **App Store Connect:** App Privacy (the privacy address, and what the app collects), and in the
  review notes one sentence: "Account deletion: You, Privacy, Delete my account. Staff carry it out
  within 30 days and email the person."
- **Play Console:** App content, Data safety: the privacy address, "users can create an account", and
  as the web address for deletion requests `https://<link host>/delete-account/`.

Answer the questions about collected data from the approved privacy notice, not from memory.

### What the reviewer needs

The app is behind a sign-in, and a review that cannot get in is refused. Before the first submission,
in the **production** database and sign-in service, make one adult account with one made-up child and
one free registration, named so that staff recognise it ("Store Review"). Never use a real family.
Write its sign-in into App Store Connect (App Review Information, and Test Information for TestFlight)
and the Play Console (App access), with one sentence: "Sign in, open My week, then the child's pass."
If the sign-in service sends codes, give this account a fixed code or a password there.

## 6. Fixing something without a new build

A fault in the app's own screens is fixed over the air. Phones ask for an update at every start: it is
used at once if it arrives within two seconds, and at the next start otherwise. An update reaches only
phones with the same app version.

```bash
git checkout -b fix/app-<version> app-v<version>      # the released commit, then the fix on top
set -a; . ./.env.release-production; SPORTSPARK_GOOGLE_SERVICES_FILE=./google-services.json; set +a
eas update --channel production --environment production --message "What it fixes" --rollout-percentage 10
eas update:edit      # raise the percentage when all is well
```

Try it on a preview first: the same with `.env.release-preview`, `--channel preview` and
`--environment preview`, for a preview build of the same version.

Not over the air: a new or upgraded native package, an icon, a permission, a setting marked "native".
Those need a new version and a store build. A test build shows whether it is so: if
`npx expo config --type introspect` differs from the released commit's, it is native.

### Taking something back

- **A bad update that has reached only a percentage of the phones**: `eas update:revert-update-rollout`.
- **A bad update that has reached everybody**: `eas update:rollback`. Choose "Published Update" and the
  one before it, or "Embedded Update" for the version inside the store build if there was none before.
- **A bad store build**: the stores never hand out an older build. Stop the release (App Store
  Connect: pause the phased release; Play Console: halt the rollout; TestFlight: expire the build),
  then fix it over the air, or raise the version and build again.
- **A version that must not be used any more**: set `CLIENT_MIN_VERSIONS` on the API
  (`mobile-ios=1.3.0,mobile-android=1.3.0`). Older apps then show "Update the app", with a button if
  a store link was set when they were built. Only after the newer version can be installed by
  everybody: check on a phone first.

## 7. Version rules

- `1.2.3` → `1.2.4`: a store build with the same native parts. `1.3.0`: new native parts or new
  screens. `2.0.0`: older apps stop working with the API.
- Every store release has a new version. Two builds never share a version with different native parts:
  an over-the-air update would reach both and break one of them.
- Proposed, until the operator decides otherwise (DEC-061): the API keeps working with the last two
  released versions, and `CLIENT_MIN_VERSIONS` turns away older ones.

## 8. What to tell the stores about personal information

From what the database keeps and the app sends (checked against `packages/db/src/schema`,
`apps/mobile/package.json` and the app's permissions). The operator's privacy owner answers for it and
confirms it, and it has to match the published privacy policy (**pending decision**: DEC-059, DEC-060,
DEC-061).

| Kind (Apple / Google)            | What                                                                                                                         | Linked to the person | Why                                                                |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | -------------------- | ------------------------------------------------------------------ |
| Name, email, phone               | The adult's own; the names of children they manage; name and phone number of up to two emergency contacts for each child     | Yes                  | The account, registrations, notices, whom to phone in an emergency |
| Other information: date of birth | Adults and children, for age groups                                                                                          | Yes                  | Who may register for what                                          |
| Other information: taking part   | Registrations and placement answers, signed forms, attendance and entry, availability for games, a coach's notes on a player | Yes                  | Running the programs                                               |
| Health                           | Allergy and care notes a guardian writes for the coach; optional                                                             | Yes                  | Safety of the child                                                |
| Purchases, payment information   | What was registered and paid; card brand and last four digits. Card numbers go to the payment service                        | Yes                  | Payment and receipts                                               |
| Messages                         | Requests to the facility, messages with coaches and teams                                                                    | Yes                  | Support, team communication                                        |
| Identifiers: device token        | The address of the phone for notices, if they are turned on; removed at sign-out                                             | Yes                  | Notices                                                            |
| Diagnostics: crash data          | What failed and on which screen, with ids, addresses and numbers taken out; no account, not stored in the database           | No                   | Repairing the app                                                  |

Not collected: location, contacts, photos, camera, microphone, advertising identifiers, browsing or
use of other apps. Nothing is used for tracking or advertising, and nothing is sold. Data is
encrypted on the way (https). Encryption: only what the phone's system offers, already declared in
the build.

- **Audience**: adults. Children do not sign in; a guardian does. In the Play Console choose 18 and
  over, and do not enter Apple's Kids category.
- **Deleting an account**: both stores ask that a person who can make an account in the app can also
  ask in the app for its deletion, and Google asks for a web address for it as well. Both exist
  (section 5, "Privacy and account deletion, in both stores"). How long staff take and what is kept
  are proposed values until the operator confirms them (DEC-059, DEC-060).
- **Privacy policy address**: both stores ask for one before any external test (**pending**, yours:
  a build for testers or the stores is refused without `SPORTSPARK_PRIVACY_URL`).

## 9. After a release

- `GET /v1/metrics` counts `sportspark_client_reports_total` for each app and kind of failure, and
  each failure is one `client report` line in the API's log, with the version, the platform and the
  screen. Look on the day of a release and the day after. A rise in `render` or `global` for the new
  version is a reason to stop the rollout.
- `eas update:list` and `eas build:list` say what was sent out, from which commit.
