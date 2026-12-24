# First-run setup

**Status (§6.7):** the command, and the path from it to a published program and league, are
**Verified** in tests on an empty migrated database with `NODE_ENV=production` and managed identity
(`apps/api/src/cli/__tests__/bootstrap.spec.ts`,
`apps/api/src/__tests__/journeys/first-run-to-published.spec.ts`). Neither has run on a real
deployment, because the host is not chosen yet.

An empty production database has no organization, no facility and nobody who may sign in. This
command creates all three. Run it once, after the first migration and before anyone uses the
product.

## 1. What to have ready

- The organization's name and a short name for links (`example-park`).
- The facility's official name, street address and time zone (`America/Los_Angeles`).
- The first administrator's name and email address.
- That person's user id at the sign-in provider. In the provider's console open Authentication, Users,
  "Add user", "Create a new user": enter their email address and a first password, and leave "Auto confirm
  user?" ticked. Then press the user in the list and copy the **User UID** (`1b9d6bcd-…`), which is the `sub`
  of their tokens. Give them the password in person: they choose their own with "Forgot your password?" on
  the sign-in page.
- Their phone with an authenticator app on it, for section 4.

## 2. Run it

Use the same environment as the API (`docs/deploy/production.md` section 3), and a database user
that owns the tables. On the server, in `/opt/sportspark`, that is `./stack.sh run --rm --no-deps api` in
front of the command. Start with a dry run:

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
`--help` lists every option. On the server the command sees only files that are handed to it:
`./stack.sh run --rm --no-deps -v "$PWD/setup.json:/setup.json:ro" api node dist/cli/bootstrap.js --file /setup.json`.

In one transaction it creates the organization, the facility, the administrator (a person with a
verified email, their sign-in and their staff roles), two ready-made entitlement definitions and one
draft eligibility rule. Each record has an audit entry by `kernel.bootstrap`.

The administrator gets these roles unless `--admin-roles` names others: system administrator,
general manager, program manager, league manager and finance operator.

## 3. Run it again

- With the same values nothing changes. A run that was interrupted wrote nothing.
- A value that differs from what is stored is printed as `Different` and kept. `--update` corrects the
  names, the address, the currency, and the administrator's name and email address. The time zone
  can change only while nothing has been scheduled. Roles are changed on the dashboard, under
  Administration, Accounts and roles.
- The administrator cannot sign in because the user id was wrong: run it with the right
  `--admin-subject` and `--update`.
- It refuses a second administrator, facility or organization. `--add-admin`, `--add-facility` and
  `--add-organization` allow one. When the user id already belongs to somebody, `--add-admin` makes
  that person an administrator and prints their name: check it in a dry run first.

## 4. Continue on the dashboard

Sign in to the staff dashboard as the administrator. The first time it says "One more step": press "Set
up my authenticator app", scan the picture with the app on the phone, or type the key, and enter the
6 digits it shows. From then on every sign-in asks for them. Do this the moment the account exists: until
then whoever knows the password could set the step up on a phone of their own. Set up a second
administrator the same day, so that each can help the other (section 5). Then, in this order:

1. **Administration, Accounts and roles:** "Invite staff" for everybody else, with their own email
   address and their roles ([launch.md](launch.md) step 9). Each person opens the link, signs up or
   signs in with that same address, and accepts. Somebody who already has an account is given a role,
   or another one, in the same place without an invitation.
2. **Schedule, Resource inventory:** add the fields, their halves if you use them separately, and the
   operating hours.
3. **Administration, Capability switches:** turn on what the pilot uses. Liability waivers must be on
   before a waiver can be written.
4. **Programs, Policies and waivers:** approve the ready-made rule about who may register or write
   your own, then write and approve the cancellation terms and the waiver. The waiver wording must be
   the text your lawyer or insurer approved.
5. **Programs:** create the program and its offering, then its price, the waivers it requires and its
   sessions. An offering needs a description, a format and a location before it can be published. The
   price is entered by a finance operator, a general manager or a system administrator; a program
   manager does the rest. A session holds its field as soon as it is added. "Publication and
   registration" says what is missing, publishes the offering and opens registration. "Assign a
   coach" gives one person every upcoming session.
6. **Leagues:** enter the rule set, create the competition and the season, then choose the offering
   its teams register through. That offering has the kind "Season participation" and counts team
   entries.

**Programs, What a registration gives** lists the two ready-made choices an offering uses: a place in
a class or camp, and a team place in a league. The facility's name and address are corrected under
**Administration, Integrations and settings**.

## 5. Somebody lost the phone with the authenticator app

The staff site cannot take the second step away, on purpose: whoever could do it there could also do it
with a stolen session. It is done in the sign-in provider's console, which has a sign-in of its own.

1. Somebody else who may open the console (launch step 1: two people) speaks to the person, face to face or
   on a number the park already has. A message or an email that asks for a reset is not enough: this is how
   accounts are stolen. Stay with the person until step 4 is done: between steps 2 and 4 the password alone
   lets somebody set the app up on a phone of their own.
2. In the console: Authentication, Users, press the person in the list, and at the bottom, under "Danger zone",
   "Remove MFA factors". A session that is still open loses the second step with it when it is next renewed,
   within the hour.
3. Is the phone stolen, or did somebody else see the password? Then the person first chooses a new one, with
   "Forgot your password?" on the sign-in page.
4. The person signs in on the staff site with the password and sets the app up again on the new phone.
5. Write down who asked, who did it and when, in the notes of the day.

**Verified** with the same software: after the app is removed, the next sign-in asks to set it up again
(`pnpm --filter @sportspark/staff e2e:sign-in`). The names of the menus are those of the console's published source
on 2026-12-24; **not verified** in a console of ours.
