# Launch: from nothing to open, in order

**Status (§6.7).** **Verified** on one local machine with `deploy/rehearse.sh` (2026-12-23): the release, going
back, the alert, the backup and the restore (steps 7, 9, 13 and 14), with a stand-in for the server, the
provider and the web address. Everything else is **Proposed**: nobody has followed this list on a real server.
The command of step 8 belongs to the first-run set-up and is not part of that rehearsal. The decisions in
section 1 are **Pending decision**. Do every step on staging first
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

## 2. The steps

### Step 1. Accounts

- [ ] In the business's name, each with a second person who can sign in and with two-step sign-in on: server
      provider, database provider, sign-in provider, storage for the second backup copy, and an
      administrator of this repository.
- **Check:** both people have signed in to each.

### Step 2. The server and its name

- [ ] A Linux server (2 processors, 4 GB memory, 40 GB disk) with Docker and its Compose plugin 2.30 or
      newer. Open ports 22, 80 and 443 only.
- [ ] A user `deploy` that may run Docker, and its folder:
      `sudo useradd -m -G docker deploy && sudo install -d -o deploy -g deploy /opt/sportspark`.
- [ ] A DNS `A` record for the web address that points at the server, and no `AAAA` record
      ([production.md](../deploy/production.md) section 3, `TRUST_PROXY`).
- **Check:** `docker compose version` says 2.30 or newer; `getent hosts <address>` prints the server's address.

### Step 3. The database

- [ ] A new, empty PostgreSQL 16 or newer project on the paid plan, in a region near the facility, with its own
      password. Raise the session pooler's size to 30.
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
      to have ready and every option are in `docs/runbooks/first-run-setup.md`:

  ```bash
  ./stack.sh run --rm --no-deps api node dist/cli/bootstrap.js --help
  ```

- **Check:** that person signs in to the staff site and sees Today.

### Step 9. People and alerts

- [ ] Staff site, Admin: an account and the right roles for everyone who works during the pilot. Nobody shares an
      account.
- [ ] First person to call: [name, phone]. Backup: [name, phone]. Hours: [hours].
- [ ] A test message: `./stack.sh run --rm watch node /app/scripts/watch.mjs --test`.
- [ ] The look from outside ([alerts.md](alerts.md) section 3).
- **Check:** both people have the test message on their phones. Then `./stack.sh stop api`, wait for the alert,
  `./stack.sh start api`, wait for "back to normal". Do the same check for the look from outside.

### Step 10. The facility

- [ ] Spaces, halves and opening hours, compared with the real fields by someone standing on them (DEC-001).
- [ ] Only the capabilities the pilot uses turned on (DEC-016, DEC-046).
- **Check:** Operations signs the list.

### Step 11. Policies and the waiver

- [ ] Registration rules, the cancellation terms and the privacy text, approved by the person who owns each.
- [ ] The liability waiver exactly as the lawyer or insurer approved it (DEC-095).
- **Check:** each shows as approved, with the approver's name, in the staff site.

### Step 12. Programs and the league

- [ ] The pilot's program, league, prices, places and sessions, published.
- **Check:** someone who has never seen the app registers a made-up family from their own phone, signs the waiver
  and sees the confirmation; the desk finds them and checks them in. Then remove the made-up family.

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
- [ ] The customer app installed from its store or test link on a real iPhone and a real Android phone (§6.2).
- **Check:** the results are in the evidence ledger, with who did them.

## 3. Go or no go

The person of section 1 decides, the day before, with this list. One "no" is a no.

- [ ] Every box above is ticked, on production.
- [ ] `GET /v1/ready` says `ready`, and there was no urgent alert in the last 24 hours.
- [ ] The newest backup is less than a day old and its check passed.
- [ ] No open critical exception in the staff site.
- [ ] The people of step 9 are reachable tomorrow and know it.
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
