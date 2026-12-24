# Alerts: what each one means and what to do first

**Status (§6.7).** **Verified:** the watch, its messages and both ways to send them
(`scripts/watch.mjs`; `apps/api/src/kernel/__tests__/watch.spec.ts`; `deploy/rehearse.sh` turns the API off
and waits for the message). **Pending decision** (DEC-015): who is called, who is the backup, and at which
hours. Proposed: facility opening hours, seven days a week, for urgent alerts; the next business day for the
rest. No alert goes to anyone until section 2 is done.

An alert names the place, what is wrong and the first step. It never holds a person's name or a password.
"URGENT" in the first line means: look now, in opening hours. You get one message when a problem starts
(after two looks in a row, so one slow answer is not an alert), one an hour while an urgent one lasts and one
a day for the rest, and "back to normal" when it is over.

All commands run on the server, in `/opt/sportspark`.

## 1. The alerts

| Alert (name at the end of the message) | Urgent | What it means                                                                                   | First step                                                                                                                                                                                                                        | If that does not help                                                                                                  |
| -------------------------------------- | ------ | ----------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `site_down`                            | yes    | The site does not answer. Nobody can use the app or the dashboard                               | `./stack.sh ps`. A service that is not `healthy`: `./stack.sh logs --tail 50 <service>`, then `./stack.sh restart <service>`. No answer from the server itself: restart it in the provider's console; everything starts by itself | Check the web address's DNS. If it began with a release: `./release.sh --previous`                                     |
| `not_ready`                            | yes    | The API runs but refuses work, nearly always because it cannot reach the database               | `./stack.sh logs --tail 50 api`, and the database provider's console and status page. Paused or restarting: wait or resume it; the API connects again by itself                                                                   | "migrations pending": the release did not finish, run it again. "changed": call the technical lead, change nothing     |
| `worker`                               | yes    | Notices, confirmations and follow-ups are not going out. Registrations still work and are kept  | `./stack.sh restart worker`, then `./stack.sh logs --tail 50 worker`                                                                                                                                                              | Nothing is lost: what waited goes out once it runs. Tell the front desk that messages are late                         |
| `queue`                                | no     | Work is waiting longer than it should                                                           | `./stack.sh ps`: is the worker healthy? Look again after 15 minutes                                                                                                                                                               | As for `worker`                                                                                                        |
| `backup`                               | yes    | No copy of the database for more than 26 hours, or nobody makes any                             | `./stack.sh logs --tail 50 backup`, then `./stack.sh run --rm backup node dist/cli/backup-service.js --once`                                                                                                                      | Disk full: `df -h`. No copy possible: do not release anything until there is one                                       |
| `backup_check`                         | yes    | The newest copy could not be restored, or was not complete                                      | `./stack.sh run --rm backup node dist/cli/backup-service.js --once`, then the same with `--check`                                                                                                                                 | Keep every copy there is, and call the technical lead the same day                                                     |
| `newer_migrations`                     | no     | The database is newer than the software for more than 15 minutes: an earlier release is running | Expected after `./release.sh --previous`. Otherwise a release stopped half-way: run it again                                                                                                                                      | Release the corrected version within days; an earlier release is safe with one newer database change, not with several |
| `data_interface`                       | yes    | The database provider's own web interface can open our tables with a key everyone can read      | In the provider's console turn the Data API off, then `./stack.sh run --rm --no-deps migrate`, which takes its rights away                                                                                                        | `./stack.sh logs --tail 200 api` names the tables. Call the technical lead the same day                                |
| `certificate`                          | no     | The certificate runs out within 14 days; it should have renewed itself weeks ago                | `./stack.sh logs --tail 100 web`: ports 80 and 443 must be reachable and the name must point here                                                                                                                                 | `./stack.sh restart web`                                                                                               |
| `dead_letters`                         | no     | A follow-up (a message, a report update) failed for good and waits for a person                 | Staff site, Exceptions: read it, correct the cause, then choose Replay                                                                                                                                                            | Send its text to the technical lead                                                                                    |
| `critical_exceptions`                  | yes    | A case that needs a decision today has no one looking at it                                     | Staff site, Exceptions: open it and acknowledge it, so others see who has it                                                                                                                                                      | Call the person named in it                                                                                            |
| `unknown_payments`                     | yes    | A payment or a refund was sent and no answer came back. The money may or may not have moved     | Staff site, Exceptions: check the payment in the processor's console and record what it says. **Never charge or refund again before that**                                                                                        | The finance person                                                                                                     |
| `failing_jobs`                         | no     | A nightly or hourly job failed three times in a row                                             | `./stack.sh logs --tail 200 worker` and look for the job's name                                                                                                                                                                   | Send those lines to the technical lead                                                                                 |
| `metrics`                              | no     | The counts could not be read, so the alerts that need them are blind                            | `METRICS_TOKEN` in the environment file must be the same for everyone: `./stack.sh up -d`                                                                                                                                         | `./stack.sh logs --tail 50 watch`                                                                                      |
| `other`                                | no     | A reason this list does not know yet                                                            | Read it, and `./stack.sh logs --tail 50 api`                                                                                                                                                                                      | Add a line here                                                                                                        |

## 2. Turning the alerts on

1. Agree who is called first, who is the backup, and at which hours; write both names in
   [launch.md](launch.md) step 9.
2. In the environment file, either `ALERT_WEBHOOK_URL` (the "incoming webhook" address of the chat or paging
   tool those people already use; `ALERT_WEBHOOK_FORMAT` says what it expects) or the four mail lines. For
   something that rings at night, use a tool that calls or texts.
3. `./stack.sh up -d`, then `./stack.sh run --rm watch node /app/scripts/watch.mjs --test`. Both people
   confirm that it arrived on their phones.

## 3. The look from outside

The watch lives on the same server as the site; when the server is gone, so is the watch.

- **GitHub Actions** (`.github/workflows/watch.yml`): set the repository variable `WATCH_URL` to
  `https://<site>/v1/ready` and the secret `ALERT_WEBHOOK_URL`. It looks every 30 minutes, sometimes later, tells only what is urgent, and
  a private repository pays for the minutes. Try it once with Run workflow and "Send a test message".
- **An uptime monitor** from any provider asks every minute and can call or text; most have a free plan that
  is enough. Point it at `https://<site>/v1/ready` and let it alert when there is no answer, when the answer is
  not 200, or when the text `"status":"ready"` is missing. This one is recommended before launch, because it is
  the only one that is both outside and quick.

## 4. Who watches the watch

`./stack.sh ps` shows it as `healthy` while it looks. It logs `ALERTS REACH NOBODY` every hour when it has no
destination, and says why when a message could not be sent. Send a test message on the first Monday of every
month.
