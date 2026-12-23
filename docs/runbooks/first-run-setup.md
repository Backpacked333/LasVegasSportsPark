# First-run setup

**Status (§6.7):** the command and every step below it are **Verified** in tests on an empty
migrated database with `NODE_ENV=production` and managed identity
(`apps/api/src/cli/__tests__/bootstrap.spec.ts`). It has not run on a real deployment, because the
host is not chosen yet.

An empty production database has no organization, no facility and nobody who may sign in. This
command creates all three. Run it once, after the first migration and before anyone uses the
product.

## 1. What to have ready

- The organization's name and a short name for links (`example-park`).
- The facility's official name, street address and time zone (`America/Los_Angeles`).
- The first administrator's name and email address.
- That person's user id at the sign-in provider. Create the user there first, then copy the id from
  their user page. It is the `sub` of their tokens.

## 2. Run it

Use the same environment as the API (`docs/deploy/production.md` section 3), and a database user
that owns the tables. Start with a dry run:

```bash
node dist/cli/bootstrap.js \
  --org-slug example-park --org-name "Example Park" --currency USD \
  --facility-slug main --facility-name "Example Park" --timezone America/Los_Angeles \
  --address-line "100 Example Way" --address-line "Las Vegas, NV 89101" \
  --admin-given-name Alex --admin-family-name Rivera \
  --admin-email alex@example.com --admin-subject "<user id at the sign-in provider>" \
  --dry-run
```

The dry run prints every record it would create and changes nothing. Run it again without
`--dry-run` to create them. The same values can come from a JSON file with `--file setup.json`;
`--help` lists every option.

In one transaction it creates the organization, the facility, the administrator (a person with a
verified email, their sign-in and their staff roles), two ready-made entitlement definitions and one
draft eligibility rule. Each record has an audit entry by `kernel.bootstrap`.

The administrator gets these roles unless `--admin-roles` names others: system administrator,
general manager, program manager, league manager and finance operator.

## 3. Run it again

- With the same values nothing changes. A run that was interrupted wrote nothing.
- `--update` corrects the names, the address and the currency. The time zone can change only while
  nothing has been scheduled.
- The administrator cannot sign in because the user id was wrong: run it with the right
  `--admin-subject` and `--update`.
- It refuses a second administrator, facility or organization. `--add-admin`, `--add-facility` and
  `--add-organization` allow one.

## 4. Continue on the dashboard

Sign in to the staff dashboard as the administrator, then in this order:

1. **Admin, Accounts and roles:** add the rest of the staff.
2. **Schedule, Spaces:** add the fields, their halves if you rent them separately, and the opening
   hours.
3. **Admin, Capabilities:** turn on what the pilot uses. Liability waivers must be on before a waiver
   can be written.
4. **Programs, Policies:** write and approve who may register, the cancellation terms and the
   waiver. The waiver wording must be the text your lawyer or insurer approved.
5. **Programs:** create the program, its offering, its price and its sessions, then publish it and
   open registration.
6. **Leagues:** create the competition and season, and choose the registration offering whose
   waivers its players sign.
