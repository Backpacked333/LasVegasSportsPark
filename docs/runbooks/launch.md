# Launch: from nothing to open, in order

**Status (§6.7).** **Verified** on one local machine with `deploy/rehearse.sh` (2026-12-24): the release, going
back, the alert, the backup and the restore (steps 7, 9, 13 and 14), with a stand-in for the server, the
provider and the web address. Everything else is **Proposed**: nobody has followed this list on a real server.
The command of step 8 belongs to the first-run set-up and is not part of that rehearsal. The pilot answers in
steps 9 and 10 (who counts the desk, which switches, which devices) are proposals until the owner agrees. The
decisions in section 1 are **Pending decision**. Do every step on staging first
([../deploy/staging.md](../deploy/staging.md)), then again for production.

Tick a box only when its check passed. Commands with `./` run on the server in `/opt/sportspark`; the others
run in a checkout of this repository.

## 1. Decisions the owner makes first

| Question                                                                                                                                                     | Proposed answer                                                                                                                        | Answer |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| Whose name, email and card are on the server, the database, the sign-in provider, the mail service and the web address? (DEC-069, DEC-021, DEC-018, DEC-020) | The facility's business, not a person's or a supplier's                                                                                | [ ]    |
| Which web address, and who can change its DNS?                                                                                                               | Two names: one for staff, for example `desk.<the facility's domain>`, and one for families, for example `play.<the facility's domain>` | [ ]    |
| From which email address do codes and notices come, and who reads the answers? (DEC-020)                                                                     | An address on the facility's own domain, and an inbox somebody reads every day                                                         | [ ]    |
| The paid database plan from the first day? What it costs: [production.md](../deploy/production.md) section 5                                                 | Yes                                                                                                                                    | [ ]    |
| Point-in-time recovery, which costs more? Without it up to a day of registrations and payments can be lost                                                   | Yes, before any real money is taken                                                                                                    | [ ]    |
| Who is called when it breaks, who is the backup, at which hours? (DEC-015)                                                                                   | Opening hours, seven days a week, for urgent problems; the next business day for the rest                                              | [ ]    |
| Who may say "go"? (DEC-017)                                                                                                                                  | One named person                                                                                                                       | [ ]    |
| Who counts the desk at the end of each day? The front desk role cannot (step 9)                                                                              | The manager on duty, with the finance role                                                                                             | [ ]    |
| Which parts are on for the pilot? (DEC-016, DEC-046)                                                                                                         | Waivers and the scannable pass; everything else off (step 10)                                                                          | [ ]    |
| Do families use the app in their browser from the first day (DEC-133), and how long does "Keep me signed in" last (DEC-134)?                                 | Yes, from step 12 on; 30 days without use                                                                                              | [ ]    |
| Do families also get the app from the stores at the opening, and who holds the two store accounts? (DEC-061, DEC-069)                                        | Ask for the accounts now: the stores check a business first, which takes weeks. The browser needs none of it                           | [ ]    |

Collect these at the same time; each step below stops without its own. The questions in plain words are in
[operator-questionnaire.md](../package-a/operator-questionnaire.md).

| What to have in hand                                                                                                                                                   | Needed in     |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| An email address the service that issues the certificate may write to (`ACME_EMAIL`)                                                                                   | step 5        |
| The first administrator's name and email address, and a phone with an authenticator app                                                                                | steps 4 and 8 |
| Everybody who works during the pilot: name, an email address of their own, what they do. Administrators, finance and the general manager need an authenticator app too | step 9        |
| The fields, halves and rooms, and when each is open                                                                                                                    | step 10       |
| The rules about who may register, the cancellation terms, the waiver, the privacy notice and the terms, approved; the last two readable on a public web page           | step 11       |
| The program: ages, group size, days, price. The league: rules, days, the fee and how a team pays it                                                                    | step 12       |
| For the app: the accounts of [app-release.md](app-release.md) section 1, weeks before                                                                                  | step 12       |

## 2. The steps

### Step 1. Accounts

- [ ] In the business's name, each with a second person who can sign in and with two-step sign-in on: server
      provider, database provider, sign-in provider, mail service, the place where the web address is managed (DNS),
      storage for the second backup copy, and an administrator of this repository.
- [ ] If families get the app at the opening: section 1 of [app-release.md](app-release.md) started today.
- **Check:** both people have signed in to each.

### Step 2. The server and its name

- [ ] A Linux server (2 processors, 4 GB memory, 40 GB disk) with Docker and its Compose plugin 2.30 or
      newer, in the same region as the database of step 3. Open ports 22, 80 and 443 only.
- [ ] A user `deploy` that may run Docker, and its folder:
      `sudo useradd -m -G docker deploy && sudo install -d -o deploy -g deploy /opt/sportspark`.
- [ ] A DNS `A` record for the web address that points at the server, and no `AAAA` record
      ([production.md](../deploy/production.md) section 3, `TRUST_PROXY`).
- [ ] When families will use the browser app: a second DNS `A` record, for its own name, at the same server. Do it
      now; the name may stay unused until step 11a.
- [ ] The DNS records that the mail service asks for, so that it may send for the facility's domain. Its console
      shows them, and shows when it has found them; that can take a day.
- **Check:** `docker compose version` says 2.30 or newer; `getent hosts <address>` prints the server's address; the
  mail service's console calls the domain verified.

### Step 3. The database

- [ ] A new, empty PostgreSQL 16 or newer project on the paid plan, in a region near the facility, with its own
      password. The server stands in the same region: a page asks the database many short questions, and
      with 20 milliseconds between the two the Today page takes 7 seconds. Raise the session pooler's size to 30.
- [ ] Copy the **session pooler** address (not the transaction pooler).
- **Check:** in the provider's console the plan is the paid one and "daily backups" is on.

### Step 4. Sign-in

- [ ] At the sign-in provider: the twelve lines of [production.md](../deploy/production.md) section 3d, in their
      order, with the site's real address. Line 3, a real sender, needs the mail service of step 1 and its records of
      step 2 first.
- [ ] For the browser app: a second public client, and its return address `https://<its name>/sign-in`
      ([production.md](../deploy/production.md) section 3e, item 2).
- [ ] The first administrator's user, and a note of their user id
      ([first-run-setup.md](first-run-setup.md) section 1).
- [ ] The five sign-in lines of the environment file (step 5) and the five variables of the web image (step 6), as
      that section lists them.
- **Check:** `node scripts/check-sign-in-provider.mjs` with the values of section 3d ends with "nothing wrong was
  found". It works now, before the site exists: it reads only what the service says about itself. Do it once more
  after step 7 with a test account in `CHECK_EMAIL` and `CHECK_PASSWORD`.

### Step 5. The settings on the server

- [ ] The example file copied to the server and filled in. The first release brings the scripts, so until step 7
      there is nothing else in the folder and no command with `./` works. From a checkout of this repository, as
      somebody who may sign in to the server as `deploy`:

      ```bash
      scp deploy/.env.production.example deploy@<address>:/opt/sportspark/.env.production
      ssh deploy@<address> chmod 600 /opt/sportspark/.env.production
      ```

      The release refuses to start without `DATABASE_URL`, `SITE_ADDRESS` (the web address, without `https://`)
      and `ACME_EMAIL`; the file explains every other line.

- [ ] `BACKUP_ENCRYPTION_KEY` made on the server (`openssl rand -hex 32`) and stored in a password manager that two
      people can open.
- [ ] `ALERT_WEBHOOK_URL`, or the three mail lines ([alerts.md](alerts.md) section 2).
- [ ] The privacy notice and the terms may still be missing here; step 11 adds them.
- **Check:** the release refuses to start with a clear message while something is missing, so step 7 checks this.

### Step 6. The repository

- [ ] The environments, secrets and variables of [production.md](../deploy/production.md) section 2 (the public half
      of the key goes into `/home/deploy/.ssh/authorized_keys` on the server), with
      "Deployment branches: `main` only" and a required reviewer on `production`.
- [ ] The organization's short name, chosen now (lower-case letters and hyphens, for example `example-park`), in
      `PRODUCTION_VITE_ORGANIZATION_SLUG`: [short name]. The site is built with it in step 7, and step 8 makes the
      organization with the same one.
- [ ] A rule for `main`: a pull request with one review, and the checks of the workflow's `guard` job.
- **Check:** a trial change cannot be pushed to `main` directly.

### Step 7. The first release

- [ ] Actions, Deploy, Run workflow: `main`, environment `production`, confirm `production`. It refuses a commit that
      is not on `main` or whose CI and Security checks did not all pass.
- **Check:** the run is green; its summary goes into the
  [release evidence ledger](../package-a/release-evidence-ledger.md). Then:

  ```bash
  node scripts/check-staff-headers.mjs https://<address>
  curl -s https://<address>/v1/ready      # "status":"ready", and "version" is the commit
  ./stack.sh ps                           # five services, all healthy
  ```

### Step 8. The first administrator

- [ ] The organization, the facility and the first administrator, first with `--dry-run`, then without. The values
      to have ready and every option are in `docs/runbooks/first-run-setup.md`. `--org-slug` is the short name of
      step 6, letter for letter:

  ```bash
  ./stack.sh run --rm --no-deps api node dist/cli/bootstrap.js --help
  ```

- **Check:** that person opens `https://<address>`, signs in with the account whose user id was given, sets up the
  authenticator app where the page says "One more step", and sees Today with Administration at the end of the menu.
  "This account has no staff role yet" means that the user id was wrong: `first-run-setup.md` section 3.
  "organization was not found" after signing in means that the site was built with another short name than
  `--org-slug`: correct the variable of step 6 and release again.

### Step 9. People and alerts

- [ ] Everyone who works during the pilot, each with an account of their own. The first administrator opens
      Administration, Accounts and roles, Invite staff, and enters the person's email address and roles. The
      person gets a link by email (without an email service the screen shows it once, to hand over), signs in
      or signs up with that same address, and accepts. Only a system administrator can invite; a general
      manager sees the list.
- [ ] The smallest role that covers the work. Each person sees only the areas of their roles:

  | Role                            | What they open the staff site for                                                                                                                                                                      |
  | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
  | Front desk                      | Today, Arrival, People, Registrations, the schedule and the notices sent. Takes cash, checks and card terminal payments. **Cannot** count the desk, refund, or take back a payment recorded by mistake |
  | Finance operator                | Finance: the daily count, refunds, mistakes at the desk, payments without an answer. Enters prices, approves the cancellation and refund terms                                                         |
  | Program manager, league manager | Their programs or leagues, teams, registrations and waitlists. Approve who may register and the waiver                                                                                                 |
  | Scheduler, facilities operator  | The schedule and its publication; the fields, their closures and maintenance                                                                                                                           |
  | General manager                 | All of the above, approving policies included, plus every report. Sees who has which role; cannot change roles or switches                                                                             |
  | System administrator            | Administration: invitations, roles, switches, settings. Two people, so that one can be away                                                                                                            |
  | Coach, official                 | The schedule, and the sessions and games they are assigned to                                                                                                                                          |

- [ ] The daily desk count: [name], and [name] when the first is away, both with the role finance operator (or
      general manager). At closing: Finance, Reconciliation, Count the desk: the cash in the drawer, the checks
      and the card terminal's own total for the day, each on its own line. Someone else than the person who took
      the money.
- [ ] First person to call: [name, phone]. Backup: [name, phone]. Hours: [hours].
- [ ] A test message: `./stack.sh run --rm watch node /app/scripts/watch.mjs --test`.
- [ ] The look from outside ([alerts.md](alerts.md) section 3).
- **Check:** both people have the test message on their phones. Then `./stack.sh stop api`, wait for the alert,
  `./stack.sh start api`, wait for "back to normal" ("better" when another alert is open). Do the same check
  for the look from outside.

### Step 10. The facility

- [ ] Spaces, halves and opening hours, under Schedule, Resource inventory, compared with the real fields by someone
      standing on them (DEC-001).
- [ ] Only the switches the pilot uses are on (DEC-016, DEC-046): Administration, Capability switches, by a system
      administrator, naming the decision. All of them start off. Proposed:

  | Switch                                                                                   | Pilot | Why                                                                                                                                   |
  | ---------------------------------------------------------------------------------------- | ----- | ------------------------------------------------------------------------------------------------------------------------------------- |
  | `liability_waivers`                                                                      | on    | Before step 11: without it no waiver can be written, asked for or checked at the desk                                                 |
  | `pass_symbol`                                                                            | on    | The pass in the app shows a code the desk can scan. Off, it shows only a reference to type                                            |
  | `per_session_pricing`, `price_tiers_addons`, `uniforms`                                  | off   | Turn one on only when the pilot's own price list needs it                                                                             |
  | `expected_absence`, `waitlist_offer_rules`, `contact_log`, `slot_holds`, `team_waitlist` | off   | Desk helpers. Later, one at a time, when the desk asks for one                                                                        |
  | `public_schedule`                                                                        | off   | Shows team names and results to anyone. First decide what may be public                                                               |
  | `saved_payment_methods`, `pay_time_installments`                                         | off   | Useless without an online payment provider                                                                                            |
  | `supervised_pickup`                                                                      | off   | Staff check who collects each child. First approve who checks, how, and what happens when a child is not collected (DEC-005, DEC-075) |
  | `installments`, `retention_tools`, `advanced_fairness`                                   | off   | Record a decision only; they switch nothing                                                                                           |
  | every other one                                                                          | off   | Not part of the pilot: rentals, parties, memberships, tournaments, point of sale, doors, messages to coaches, and so on               |

- [ ] The device at the desk. A pass is shown in the customer app only, so it can be tried with a real one from the
      test build of step 12 on; without the app the desk searches by name:

  | Device                                                                  | How a pass is read                                                                        |
  | ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
  | An Android tablet with Chrome                                           | Its camera, on the Arrival screen                                                         |
  | Any computer or tablet with a 2D code reader that types like a keyboard | The reader types into "Pass reference". Set it to press Enter after each code             |
  | Anything else: an iPad, a Windows computer without a reader             | No camera reading there. The desk searches by name, or types the reference below the code |

- **Check:** Operations signs the list. Once the test build is on a phone: its pass opens the right person on the
  desk's own device.

### Step 11. Policies and the waiver

- [ ] The rules about who may register and the cancellation terms, under Programs, Policies and waivers, approved by
      the person who owns each.
- [ ] The liability waiver there too, exactly as the lawyer or insurer approved it (DEC-095).
- [ ] The web addresses of the approved privacy notice and terms on the server, in `.env.production`:
      `IDENTITY_PRIVACY_NOTICE_URL`, `IDENTITY_TERMS_URL`, and in `IDENTITY_AGREEMENTS_VERSION` the date they took
      effect. Then `./stack.sh up --detach`. The page about deleting an account has its own link: the variable
      `PRODUCTION_SPORTSPARK_PRIVACY_URL` of the web image, seen after the next release
      ([production.md](../deploy/production.md) section 3a).
- **Check:** each policy shows as approved, with the approver's name, in the staff site. Both addresses open on a
  phone that is not signed in.

### Step 11a. The customer app in a browser

Leave this step out when families are not to use it (DEC-133); everything else works without it.

- [ ] The five items of [production.md](../deploy/production.md) section 3e. The privacy notice and the terms of
      step 11 have to be published first: the app is not built without them.
- [ ] The monitor from outside looks at its address too ([alerts.md](alerts.md) section 3).
- **Check:** `node scripts/check-customer-site.mjs https://<its name>` finds nothing wrong. Then on a real iPhone and
  a real Android phone, on the phone network and not the building's: sign in with "Keep me signed in" ticked, close
  the browser and open it again. Opening a class from a link comes with step 12, once there is one; do that once
  more with VoiceOver or TalkBack on.

### Step 12. Programs and the league

- [ ] The pilot's program, league, prices, places and sessions, published. The order in which the staff site asks for
      them is in [first-run-setup.md](first-run-setup.md) section 4, items 5 and 6.
- **Check at the desk, without the app:** the front desk enters a made-up family (People, New person or family),
  ticks the email address and the phone number under "Confirmed with the customer in person", registers the child
  (Registrations, Assisted registration), takes the waiver on the screen, takes the payment, finds the child under
  Arrival and checks it in. An email about a child goes only to an address that was confirmed, by that tick or by
  signing in; to any other address nothing is sent, and the desk gets an item on Today.
- **Check with the app,** in the browser after step 11a; from a store it needs a build for testers on a phone, so do
  [app-release.md](app-release.md) sections 2 to 4 first. Someone who has never seen the app registers a second made-up
  family from their own phone, signs the waiver and sees the confirmation; the desk finds them and checks them in.
- **Check:** a reminder goes out by itself. Every session is reminded once, two days before it starts, to the
  families registered at that moment. So first register the made-up family, and only then move a session of that
  program to tomorrow: Schedule, open the session, Move now, Move and publish. The family is told about the move at
  once. Within ten minutes staff site, Communications, Delivery status also shows a notice that begins with
  "Reminder:"; open it: "accepted" or "delivered" for the email, and for the phone when the family has the app, and it
  has arrived there. No reminder: `COMMUNICATIONS_ACTIVITY_REMINDER_LEAD_MINUTES` is not set, the family has no place
  in that session, or the session was moved before the family registered (move it once more).
- [ ] Afterwards the session moved back and the made-up families removed: cancel their registrations, give back what
      was paid, then write down a request for deletion on the adult's record and carry it out
      ([privacy-requests.md](privacy-requests.md) section 4). That tries the deletion too.

### Step 13. Backup and restore

- [ ] `./stack.sh run --rm backup node dist/cli/backup-service.js --once`, then the same with `--check`.
- [ ] Restore that copy into a second empty database with [recovery.md](recovery.md) section 5.3, steps 1 and 3 only.
      Write down how long it took; delete the second database.
- [ ] The second copy is in the other storage.
- **Check:** `restore verified`, and `GET /v1/ready` shows `"backups":{"arrangement":"scheduled",...}` with a fresh
  `lastSucceededAt`.

### Step 14. Going back

- [ ] Release again, then `./release.sh --previous`, then release again. Do this now, with nobody using the site.
- **Check:** `GET /v1/ready` names the earlier commit in between.

### Step 15. The people who will use it

- [ ] The desk, a coach and the league manager each do their tasks of §6.3 on the devices they will use.
- [ ] Everybody who works has read what the product cannot do yet and what to do meanwhile: section 5 of the
      [launch decision packet](../package-a/launch-decision-packet.md).
- [ ] The customer app, built and released with [app-release.md](app-release.md): sections 1 to 3 weeks before (the
      stores check the business first), section 4 for step 12 and this step, section 5 for the opening. Installed
      from its test link or store on a real iPhone and a real Android phone (§6.2). Once it is in the stores, run the first check of step 7 again with `--app-links` at its end.
- [ ] The desk knows where a disputed card payment is answered: in the card terminal's own portal, by the finance
      person, before the date the portal names. The staff site lists disputes only of cards paid in the app; it does
      not know about those of the terminal, and its totals do not change by themselves when one is lost. Portal:
      [address]. Who can sign in: [name], [name].
- **Check:** the results are in the evidence ledger, with who did them.

## 3. Go or no go

The person of section 1 decides, the day before, with this list. One "no" is a no.

- [ ] Every box above is ticked, on production.
- [ ] `GET /v1/ready` says `ready`, and there was no urgent alert in the last 24 hours.
- [ ] The newest backup is less than a day old and its check passed.
- [ ] No open critical exception in the staff site.
- [ ] The people of step 9 are reachable tomorrow and know it, and one of them counts the desk at closing.
- [ ] A reminder was sent for a session tomorrow and arrived (step 12).
- [ ] The desk has the paper way ready ([outage-and-offline.md](outage-and-offline.md)).
- [ ] No payment provider is connected, or its own launch checks passed.
- [ ] The browser app is closed, or steps 11a and 12 were done with it on both kinds of phone.

Decision: [go / no go], [name], [date and time].

## 4. If it goes wrong on the day

| What you see                           | Do                                                                                                                                       |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Broken since a release                 | `./release.sh --previous`; nothing people entered is lost                                                                                |
| Only the browser app is wrong          | Close it: [production.md](../deploy/production.md) section 3e. Staff go on working; the desk registers families meanwhile                |
| The site or the API is down            | [alerts.md](alerts.md), `site_down` or `not_ready`; the desk goes to paper at once                                                       |
| Wrong data, but the system works       | Correct it in the staff site; corrections are recorded. Not a restore                                                                    |
| Data is gone or was changed everywhere | Stop the API (`./stack.sh stop web api worker`), call the technical lead, [recovery.md](recovery.md) section 5                           |
| Nobody can fix it today                | Tell customers with the text agreed beforehand; registrations go to the paper list; [cutover.md](cutover.md) section 12 says who decides |

While people use the site, do not release anything except a repair.
