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

| Question                                                                                                                  | Proposed answer                                                                           | Answer |
| ------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ------ |
| Whose name, email and card are on the server, the database, the sign-in provider and the web address? (DEC-021, DEC-018)  | The facility's business, not a person's or a supplier's                                   | [ ]    |
| Which web address, and who can change its DNS?                                                                            | One name for everything, for example `app.<the facility's domain>`                        | [ ]    |
| The paid database plan from the first day (about 30 dollars a month)?                                                     | Yes                                                                                       | [ ]    |
| Point-in-time recovery (about 100 dollars more a month)? Without it up to a day of registrations and payments can be lost | Yes, before any real money is taken                                                       | [ ]    |
| Who is called when it breaks, who is the backup, at which hours? (DEC-015)                                                | Opening hours, seven days a week, for urgent problems; the next business day for the rest | [ ]    |
| Who may say "go"? (DEC-017)                                                                                               | One named person                                                                          | [ ]    |
| Who counts the desk at the end of each day? The front desk role cannot (step 9)                                           | The manager on duty, with the finance role                                                | [ ]    |
| Which parts are on for the pilot? (DEC-016, DEC-046)                                                                      | Waivers and the scannable pass; everything else off (step 10)                             | [ ]    |

## 2. The steps

### Step 1. Accounts

- [ ] In the business's name, each with a second person who can sign in and with two-step sign-in on: server
      provider, database provider, sign-in provider, storage for the second backup copy, and an
      administrator of this repository.
- **Check:** both people have signed in to each.

### Step 2. The server and its name

- [ ] A Linux server (2 processors, 4 GB memory, 40 GB disk) with Docker and its Compose plugin 2.30 or
      newer, in the same region as the database of step 3. Open ports 22, 80 and 443 only.
- [ ] A user `deploy` that may run Docker, and its folder:
      `sudo useradd -m -G docker deploy && sudo install -d -o deploy -g deploy /opt/sportspark`.
- [ ] A DNS `A` record for the web address that points at the server, and no `AAAA` record
      ([production.md](../deploy/production.md) section 3, `TRUST_PROXY`).
- **Check:** `docker compose version` says 2.30 or newer; `getent hosts <address>` prints the server's address.

### Step 3. The database

- [ ] A new, empty PostgreSQL 16 or newer project on the paid plan, in a region near the facility, with its own
      password. The server stands in the same region: a page asks the database many short questions, and
      with 20 milliseconds between the two the Today page takes 7 seconds. Raise the session pooler's size to 30.
- [ ] Copy the **session pooler** address (not the transaction pooler).
- **Check:** in the provider's console the plan is the paid one and "daily backups" is on.

### Step 4. Sign-in

- [ ] At the sign-in provider: the twelve lines of [production.md](../deploy/production.md) section 3d, in their
      order, with the site's real address. Line 3, a real sender, needs the mail service first.
- [ ] The first administrator's user, and a note of their user id
      ([first-run-setup.md](first-run-setup.md) section 1).
- [ ] The five sign-in lines of the environment file (step 5) and the five variables of the web image (step 6), as
      that section lists them.
- **Check:** `node scripts/check-sign-in-provider.mjs` with the values of section 3d says "nothing wrong was
  found", once now and once after step 7 with a test account in `CHECK_EMAIL` and `CHECK_PASSWORD`.

### Step 5. The settings on the server

- [ ] `deploy/.env.production.example` copied to `/opt/sportspark/.env.production` and filled in.
- [ ] `BACKUP_ENCRYPTION_KEY` made on the server (`openssl rand -hex 32`) and stored in a password manager that two
      people can open.
- [ ] `ALERT_WEBHOOK_URL` or the mail settings.
- **Check:** the release refuses to start with a clear message while something is missing, so step 7 checks this.

### Step 6. The repository

- [ ] The environments, secrets and variables of [production.md](../deploy/production.md) section 2, with
      "Deployment branches: `main` only" and a required reviewer on `production`.
- [ ] The organization's short name, chosen now (lower-case letters and hyphens, for example `example-park`), in
      `PRODUCTION_VITE_ORGANIZATION_SLUG`: [short name]. The site is built with it in step 7, and step 8 makes the
      organization with the same one.
- [ ] A rule for `main`: a pull request with one review, and the checks of the workflow's `guard` job.
- **Check:** a trial change cannot be pushed to `main` directly.

### Step 7. The first release

- [ ] Actions, Deploy, Run workflow: `main`, environment `production`, confirm `production`.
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

- **Check:** that person opens `https://<address>`, signs in with the account whose user id was given, and sees
  Today with Administration at the end of the menu. "This account has no staff role yet" means that the user id
  was wrong: `first-run-setup.md` section 3. "organization was not found" after signing in means that the site was
  built with another short name than `--org-slug`: correct the variable of step 6 and release again.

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

- [ ] Spaces, halves and opening hours, compared with the real fields by someone standing on them (DEC-001).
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

- [ ] The device at the desk, tried with a real pass:

  | Device                                                                  | How a pass is read                                                                        |
  | ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
  | An Android tablet with Chrome                                           | Its camera, on the Arrival screen                                                         |
  | Any computer or tablet with a 2D code reader that types like a keyboard | The reader types into "Pass reference". Set it to press Enter after each code             |
  | Anything else: an iPad, a Windows computer without a reader             | No camera reading there. The desk searches by name, or types the reference below the code |

- **Check:** Operations signs the list; a pass on a phone opens the right person on the desk's own device.

### Step 11. Policies and the waiver

- [ ] Registration rules, the cancellation terms and the privacy text, approved by the person who owns each.
- [ ] The liability waiver exactly as the lawyer or insurer approved it (DEC-095).
- **Check:** each shows as approved, with the approver's name, in the staff site.

### Step 12. Programs and the league

- [ ] The pilot's program, league, prices, places and sessions, published.
- **Check:** someone who has never seen the app registers a made-up family from their own phone, signs the waiver
  and sees the confirmation; the desk finds them and checks them in.
- **Check:** a reminder goes out by itself. Every session is reminded once, two days before it starts, to the
  families registered at that moment. So first register the made-up family, and only then move a session of that
  program to tomorrow: Schedule, open the session, Move now, Move and publish. The family is told about the move at
  once. Within ten minutes staff site, Communications, Delivery status also shows a notice that begins with
  "Reminder:"; open it: "accepted" or "delivered" for the email and for the phone, and it is on that phone. No
  reminder: `COMMUNICATIONS_ACTIVITY_REMINDER_LEAD_MINUTES` is not set, the family has no place in that session, or
  the session was moved before the family registered (move it once more).
  Then move the session back and remove the made-up family.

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
- [ ] The customer app, built and released with [app-release.md](app-release.md): sections 1 to 3 weeks before
      (the stores check the business first), section 4 for this step, section 5 for the opening. Installed from
      its test link or store on a real iPhone and a real Android phone (§6.2). Once it is in the stores:
      `node scripts/check-staff-headers.mjs https://<address> --app-links`.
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

Decision: [go / no go], [name], [date and time].

## 4. If it goes wrong on the day

| What you see                           | Do                                                                                                                                       |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Broken since a release                 | `./release.sh --previous`; nothing people entered is lost                                                                                |
| The site or the API is down            | [alerts.md](alerts.md), `site_down` or `not_ready`; the desk goes to paper at once                                                       |
| Wrong data, but the system works       | Correct it in the staff site; corrections are recorded. Not a restore                                                                    |
| Data is gone or was changed everywhere | Stop the API (`./stack.sh stop web api worker`), call the technical lead, [recovery.md](recovery.md) section 5                           |
| Nobody can fix it today                | Tell customers with the text agreed beforehand; registrations go to the paper list; [cutover.md](cutover.md) section 12 says who decides |

While people use the site, do not release anything except a repair.
