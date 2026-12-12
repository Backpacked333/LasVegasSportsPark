# Proposed specification amendments (legacy parity)

Status of this document: every requirement text below is **Proposed**. None is part of the master specification until the product owner accepts it (DEC-024 governs changes to the baseline), and no behaviour that relies on one ships before then. Statements about what the code does today are **Verified** by the test or inspection named beside them (2026-11-13). Every value a requirement leaves open is **Pending decision** and names the questionnaire rows (`operator-questionnaire.md`) and the decision record (`decision-register.md` section 12) that settle it.

## 1. Why these exist

The facility's current system was reviewed read-only. Ten things the facility depends on are absent from the master specification or only implied by it. Seven are ordinary features of the current system (PA-01 to PA-07). Three exist today only as workarounds, where staff bend a feature to a purpose it was not built for (PA-08 to PA-10); for those the amendment specifies the purpose, not the workaround.

PA-14, PA-15, PA-18 and PA-19 come from the second pass of that redesign (ADR-009, 2026-12-12): rules its screens draw that the first pass could only mark as proposed. PA-18 and PA-19 are the front desk's and the schedule's rules (staff screens S 2a to S 2d, S 5a). Other lanes of that pass hold PA-12, PA-13, PA-16, PA-17 and PA-20 to PA-22.

PA-11 has a different origin: the product owner asked for it on 2026-11-16, in the redesign of the customer app, after finding the app hard to navigate and its wording internal. It changes the wording of SPK-UX-002 and adds a customer-language requirement; it does not come from the legacy review and has no questionnaire row.

PA-12 comes from the redesign handoff received on 2026-12-12 (its open decision 8: team threads and one-to-one messages through the park with phone numbers private). It adds one requirement to §3.18; it does not come from the legacy review and has no questionnaire row.

PA-16 and PA-17 come from the same handoff (parent app M 2b, M 3b, M 4a, M 4b; staff S 5a; its open decision 2 on instalments). They add requirements to §3.15; they do not come from the legacy review and have no questionnaire row.

"Observed" below means seen in the facility's current system during that review and recorded in the third column of the questionnaire. It is evidence of how the facility works today, not of what it wants; the facility confirms or corrects it by answering.

## 2. How to accept one

**Proposed** procedure, consistent with `decision-register.md` rule 10.1:

1. The product owner accepts, edits or rejects each amendment separately and the outcome is written on its decision record.
2. An accepted amendment is added to the master specification under the section and identifier given here, in the same pull request that updates `requirement-cross-reference.md`.
3. The identifiers below are reserved by this document and are not reused if an amendment is rejected.

## 3. Summary

| Id    | Proposed requirement     | Section    | Need                                                     | Today (**Verified**)                                                                                                                                | Questionnaire rows              | Decision                  |
| ----- | ------------------------ | ---------- | -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- | ------------------------- |
| PA-01 | SPK-REG-011              | §3.3       | Liability waiver                                         | Versioned forms and acknowledgements; no waiver, no paper date                                                                                      | J1 to J5                        | DEC-095                   |
| PA-02 | SPK-PAY-013              | §3.15      | Class price by sessions remaining                        | Full term price always (`facility-class.spec.ts`)                                                                                                   | G2                              | DEC-096                   |
| PA-03 | SPK-PAY-014              | §3.15      | Camp price tiers and add-ons                             | Absent                                                                                                                                              | G3                              | DEC-097                   |
| PA-04 | SPK-PAY-015              | §3.15      | Member and non-member price on one offering              | Absent                                                                                                                                              | G3, G8                          | DEC-098                   |
| PA-05 | SPK-COMMS-009            | §3.18      | Season email templates and sequences                     | Staff-composed messages only; no template, no sequence                                                                                              | K1 to K3                        | DEC-099                   |
| PA-06 | SPK-SCHED-010            | §3.7       | Lobby and public schedule views                          | Absent; standings refuse anonymous readers (`facility-league.spec.ts`)                                                                              | N1 to N4, F14                   | DEC-100                   |
| PA-07 | SPK-REG-012              | §3.3       | Uniform purchase during registration                     | Jersey numbers on rosters only                                                                                                                      | H5, H6                          | DEC-101                   |
| PA-08 | SPK-PAY-016              | §3.16      | Open-amount register line                                | Refused (`facility-register.spec.ts`)                                                                                                               | H2, H9, G12                     | DEC-102                   |
| PA-09 | SPK-COND-005             | §3.16      | Rental-group rosters with waivers                        | Absent                                                                                                                                              | D18, J1, I2                     | DEC-103                   |
| PA-10 | SPK-COMP-006             | §3.4       | Team waiting list                                        | Absent; a full division refuses the team (`facility-league.spec.ts`)                                                                                | D10                             | DEC-104                   |
| PA-11 | SPK-UX-002, SPK-UX-011   | §2.2, §2.5 | Customer destinations and plain pending states           | Tabs Home, Discover, Schedule, Teams, Account; pending panels name decision codes (`StateView.tsx`)                                                 | none (owner request)            | DEC-107                   |
| PA-12 | SPK-COMMS-010            | §3.18      | Messages between a family and a coach, and a team thread | Built behind capability `coach_messaging`, off by default (`message-threads.spec.ts`)                                                               | none (handoff open decision 8)  | DEC-108, DEC-109, DEC-110 |
| PA-14 | SPK-CAP-003              | §3.5       | Whether "maybe" is an answer                             | All three answers always accepted (`fixtures.spec.ts`, before migration 0022)                                                                       | none (redesign)                 | DEC-064                   |
| PA-15 | SPK-CAP-006              | §3.5       | "Enough to play" against a game's answers                | Answers counted; never compared with a number                                                                                                       | none (redesign)                 | DEC-112                   |
| PA-16 | SPK-PAY-017, SPK-PAY-018 | §3.15      | Saved payment methods; installments chosen when paying   | Built behind capabilities `saved_payment_methods` and `pay_time_installments`, off by default (`payment-methods.spec.ts`, `pay-time-plans.spec.ts`) | none (handoff M 2b, M 3b, M 4a) | DEC-116, DEC-117          |
| PA-17 | SPK-PAY-019              | §3.15      | Receipts and a yearly payment summary as documents       | Built behind capability `money_documents`, off by default (`money-documents.spec.ts`)                                                               | none (handoff M 4a, M 4b)       | DEC-118                   |
| PA-18 | SPK-SCHED-011            | §3.7       | A slot held while a booking is taken                     | Before migration 0310 "Hold" opened the booking drawer and held nothing                                                                             | none (redesign)                 | DEC-120                   |
| PA-19 | SPK-REG-013              | §3.3       | More time on a waitlist offer; pausing automatic offers  | Offers lapse at a fixed deadline; the next offer is always automatic (SPK-REG-008)                                                                  | none (redesign)                 | DEC-121                   |
| PA-19 | SPK-SUPPORT-004          | §3.19      | A staff log of contacts with a family                    | A call was a note kept on one staff member's device                                                                                                 | none (redesign)                 | DEC-122                   |
| PA-19 | SPK-ENTRY-009            | §3.14      | "Not coming" recorded by the desk                        | A child who will not come read as still expected, then absent                                                                                       | none (redesign)                 | DEC-123                   |

## 4. Amendments

### PA-01. Liability waiver

**SPK-REG-011** (**Proposed**)

A liability waiver is a versioned document that a person, or a guardian on a child's behalf, accepts before participating. The system must:

- Record each acceptance with the person covered, the person who accepted, the waiver version, the time, and whether it was accepted digitally or recorded from paper.
- Record a paper acceptance only as a staff entry that names the staff member and the date on the paper; it must never appear as a digital signature by the customer (SPK-REG-009: staff must not falsely sign a guardian acknowledgment).
- Evaluate, for any activity that requires a waiver, whether the participant holds an acceptance that is current under the approved renewal rule.
- Show a missing or lapsed waiver wherever the participant is registered, rostered, checked in or added to a rental group, and block or warn according to the approved rule, with a recorded override where one is permitted.
- Keep earlier versions and acceptances when the wording changes.

Observed: one waiver at version 4; signed once and not asked again when the wording changes; an alert at check-in but nothing blocked; customer records can carry a paper-waiver date.

Open values (**Pending decision**, DEC-095): who must sign (J1); how often and whether a new version requires re-acceptance (J2); block or warn, and who may override (J3); whether paper is still collected (J4); other forms (J5).

Today (**Verified** by inspection): the catalog has policy kind `form` with versions and the enrolment flow records acknowledgements against a version. Nothing distinguishes a waiver from any other form, nothing records a paper acceptance, and nothing evaluates currency outside a registration.

### PA-02. Class price by sessions remaining

**SPK-PAY-013** (**Proposed**)

An offering may be priced per session. For such an offering the price of joining is the per-session price multiplied by the number of sessions the participant can still attend, counted at the time of the quote from the offering's scheduled sessions. The quote must show the per-session price, the count and the product, and must remain reproducible later from stored facts (SPK-PAY-002). A cancelled session and a session added after purchase are handled by the approved refund and credit policy, not by silently changing a paid price.

Observed: a class listing shows "24.00 per class × 10 classes = 240".

Open values (**Pending decision**, DEC-096): which programs use the rule (G2); the cut-off after which a session no longer counts (start of the session, or earlier); whether a minimum charge applies.

Today (**Verified**, `facility-class.spec.ts`): a child joining after three of ten sessions is quoted the full term price.

### PA-03. Camp price tiers and add-ons

**SPK-PAY-014** (**Proposed**)

An offering may define:

- Price tiers selected by stored facts about the purchase: the date of purchase against a deadline, and the number of days or sessions chosen. Exactly one tier applies to a line and the quote names it.
- Optional add-ons (for example early drop-off, late pick-up) that are priced separately, selected per participant and per day, limited by their own capacity where they have one, and shown as their own lines on the quote, the receipt and the attendance list for the day.

An add-on is refunded, transferred and reported with the registration it belongs to.

Observed: a camp description lists a three-day price and early care and after-care at a daily price, all as prose; a day rate at the register.

Open values (**Pending decision**, DEC-097): the tiers, deadlines and prices (G1, G3); which add-ons exist and their capacity.

Today (**Verified** by inspection): no tier and no add-on exists in the catalog, the enrolment module or the contracts.

### PA-04. Member and non-member price on one offering

**SPK-PAY-015** (**Proposed**)

An offering may carry a price that applies only to a participant who holds a named membership entitlement that is active on the reference date. The quote must state which price applied and why. A membership that lapses, is suspended or is refunded after purchase does not change a price already paid unless the approved policy says so (SPK-COND-001 continues to apply: a membership grants only what its entitlement states).

Observed: a camp description lists a member price and a non-member price; one annual membership exists with renewal processing switched on.

Open values (**Pending decision**, DEC-098): what the membership costs and grants (G8); which offerings carry a member price (G3); the reference date (purchase, or first session); whether the member price follows the child or the paying adult.

Today (**Verified** by inspection): memberships exist as entitlements; no price rule reads one.

### PA-05. Season email templates and sequences

**SPK-COMMS-009** (**Proposed**)

Staff may keep reusable message templates and arrange them into a sequence attached to a kind of season or program. When a season is created from that kind, the sequence produces a dated schedule of messages relative to the season's own dates (for example registration opening, the week before the first session, each week of play). For each scheduled message staff must be able to preview the text with the season's real details filled in, preview the recipients (SPK-COMMS-006), edit or skip it, and see afterwards what was sent to whom. A sequence never sends to people the season's audience rules exclude, and it honours the separation of operational and promotional messages (SPK-COMMS-007).

Observed: 182 templates named by season and week; managers hold the template and broadcast permissions; game and membership reminders two days ahead.

Open values (**Pending decision**, DEC-099): the set of messages per program (K1); who sends and on which days (K2); which reminders are automatic (K3).

Today (**Verified** by inspection): staff compose a message, preview its recipients and send it, and the system sends its own schedule, competition and reminder notices. The communications module stores no reusable template and has no sequence.

### PA-06. Lobby and public schedule views

**SPK-SCHED-010** (**Proposed**)

The system must offer read-only views that need no sign-in:

- A facility schedule for a day, by field and time.
- For a competition the operator has made public: fixtures, results, standings and, in a tournament, the bracket.
- A lobby display of the same information that advances by itself, shows the time it was last updated, and keeps showing the last schedule it received while its connection is down.

A public view must show only what the approved publication policy allows. In every case a private booking appears as occupied time without the renter's name, and no child's name, photograph or contact detail appears. A public view exposes no identifier that can be used to read a private record.

Observed: public league pages and a daily game schedule are switched on; a rolling lobby schedule (time, title, field, type) is in use; renter names are visible to anyone on the public calendar today.

Open values (**Pending decision**, DEC-100): what is public and whether youth competitions differ (N2, N3); the wording shown for private bookings (N1); the number of screens and what they show (N4); live tournament views (F14).

Today (**Verified**, `facility-league.spec.ts` and inspection): standings answer 401 without sign-in. The routes that work without sign-in are the published offering list with each offering's sessions (child-safe fields, §4.14), private calendar feeds addressed by a revocable token (SPK-COMMS-008), provider callbacks and service health. None shows a facility schedule by field, a fixture, a result or a standing.

### PA-07. Uniform purchase during registration

**SPK-REG-012** (**Proposed**)

An offering may require or offer a uniform. During registration the customer chooses what the offering asks for (size, and a number where the competition uses them), the uniform is a line on the same quote and receipt, and staff can see for each team or class what has been ordered, what is paid and what has been handed over. A returning participant who already holds the current uniform is not charged again where the approved rule says so. Whether stock is counted is a configuration of the product, not an assumption.

Observed: kits are ordered through an outside shop by an emailed link; a customer tag records "jersey yes/no"; teams exist whose only purpose is to carry a jersey price.

Open values (**Pending decision**, DEC-101): whether the shop is a separate business and whether ordering should move into registration at all (H6); whether stock is counted (H5); prices and the returning-player rule (G1).

Today (**Verified** by inspection): a roster member has a jersey number and a rule set can restrict the numbers allowed (SPK-COMP-005). No uniform product, size, order or hand-over record exists.

### PA-08. Open-amount register line

**SPK-PAY-016** (**Proposed**)

A permitted staff member may add to a register sale a line whose amount they enter, with a required category from an approved list and a required description. The category determines the accounting mapping and tax treatment; the amount is positive and limited by an approved ceiling per role, above which a second approval is recorded. The line appears on the receipt and in reports under its category, and is returned through the same return workflow as any other line. A discount or refund is never entered as a negative line (SPK-PAY-003, SPK-PAY-008 govern those).

Observed: five 1.00 items rung by quantity for special rentals, deposits and coach tips; discounts and vouchers rung as negative-priced items.

Open values (**Pending decision**, DEC-102): who may use it and the ceiling (H2); the categories, including tips and deposits (H9, G12).

Today (**Verified**, `facility-register.spec.ts`): a sale line is a product and a quantity; a line with an amount is refused, and a product cannot have a negative price.

### PA-09. Rental-group rosters with waivers

**SPK-COND-005** (**Proposed**)

A rental booking, or a standing series of them, may have a group roster: the people the renter brings. The renter, or staff, can invite people to the roster; each person accepts the waiver (SPK-REG-011) for themselves or their child; and staff can see before and during the booking who is on the roster and whose waiver is missing. Being on a rental roster grants nothing else: it is not a team entry, not a registration, and does not appear in competition records or league reports.

Observed: a league named as a rental waiver list holds rental groups as teams so that their players can sign the waiver; club practices appear as rental events.

Open values (**Pending decision**, DEC-103): whether rental players must sign at all (J1, D18); whether a missing waiver blocks the booking or is only shown; how regular renters are billed (I2).

Today (**Verified** by inspection): a booking has a booker and a guest count. It has no list of people.

### PA-10. Team waiting list

**SPK-COMP-006** (**Proposed**)

When a division or season has no free place, a team entry may wait. A waiting entry keeps its order, holds no place and owes nothing. When a place opens, staff offer it to the waiting entry they choose, with the list order shown; the offer has an expiry, and accepting it moves the entry into the ordinary approval and payment path (SPK-COMP-004). A captain can see that the team is waiting and can withdraw. Waiting entries are excluded from schedules, standings and season counts.

Observed: a season named for open play "plus waiting list teams" is created each quarter to hold teams that want a league place.

Open values (**Pending decision**, DEC-104): whether this is in fact how waiting teams are tracked (D10); whether offers follow strict order; how long an offer stands; whether waiting carries over to the next season.

Today (**Verified**, `facility-league.spec.ts`): approving a team into a full division is refused with the capacity and the number occupied; the entry stays "applied" with no order and no offer. Individual waiting lists with timed offers exist for registrations (SPK-REG-008) and are not reused for teams.

### PA-11. Customer destinations and plain pending states

Requested by the product owner on 2026-11-16 (customer app redesign). **Proposed**; nothing in this section is accepted, and the redesign may ship ahead of acceptance only where the current requirement text is still met (see "Before acceptance" below).

**SPK-UX-002** (amended wording, **Proposed**)

Use five main destinations:

| Destination | Contents                                                                                                                   |
| ----------- | -------------------------------------------------------------------------------------------------------------------------- |
| Home        | Next activity, required actions, urgent changes, quick access to pass                                                      |
| Explore     | Leagues, programs, camps, trials, pickup, available rentals                                                                |
| Calendar    | Personal and authorized family activities, one week at a time, with a filter per person (absorbs SCR-C-19 Family calendar) |
| Teams       | Team workspaces, fixtures, availability, standings                                                                         |
| You         | Family, registrations, payments, credits, forms, preferences, support, grouped by topic (regroups SCR-C-30 Account)        |

The facility pass and notification inbox must remain easily accessible without requiring a permanent navigation tab. A registration in progress (an open cart) must be reachable from every destination until it is checked out or abandoned.

The contents are the same as today's SPK-UX-002; only the labels change (Discover becomes Explore, Schedule becomes Calendar, Account becomes You), the family calendar becomes a filter of Calendar, and the cart gains a persistent way back.

**SPK-UX-011** (new, **Proposed**): plain customer language and features that are not available

The customer app must:

- Speak to customers in plain words. A screen or value that waits on an operator decision says what the customer can do instead (for example "Pay at the front desk for now"), never only that a decision is pending. Decision identifiers (`DEC-###`), requirement and screen identifiers (`SPK-*`, `SCR-*`, `POL-*`, `PA-*`), section references, error codes and correlation references appear only inside a collapsed "Details for support" area that the customer opens on purpose.
- Show no entry point (tab, row, button, chip) to a conditional capability whose switch is off for the organization (K-12, DEC-016). Records the customer already holds under that capability stay readable, and cancelling one is never gated (as today, `apps/mobile/README.md` "Package G customer flows").
- Use one customer vocabulary across the app, maintained in one list in the app source: basket is "cart", quote is "review" or "price summary", obligation is "amount due", payment attempt is "payment", enrollment is "registration", entitlement is "makeups available", session package is "class pack", offering is "activity", fixture is "game", contribution request is "your share", acknowledgment is "form" or "waiver", household is "family". The status phrases of `journeys.md` section 3 (for example "Payment outcome being confirmed. Do not pay again.") stay word for word, as SPK-UX-004 and SPK-UX-010 require.

Before acceptance: renaming tab labels and moving codes into a support fold change no behaviour the specification governs except the SPK-UX-002 labels. Until the product owner accepts PA-11, the labels Discover, Schedule and Account are what the specification says; the redesign plan keeps route names, links and every behaviour assertion unchanged so that either outcome can be shipped.

Open values (**Pending decision**, DEC-107): accept, edit or reject the new labels; whether the family calendar may stop being a separate screen (SCR-C-19); the vocabulary list; whether error codes and correlation references may move into the support fold or must stay visible (§4.10 requires them to be available, not prominent).

Today (**Verified** by inspection, 2026-11-16): the tab titles are Home, Discover, Schedule, Teams and Account (`apps/mobile/src/navigation/destinations.ts`); the pending-decision state of `apps/mobile/src/ui/StateView.tsx` reads "… is not available yet: it depends on DEC-…, which has not been decided (owner: …)", and 30 places in `apps/mobile/src` render it outside tests; the turned-off state names DEC-016 and the capability's own record; the open cart is reachable from Discover only.

### PA-12. Messages between a family and a coach, and a team thread

From the redesign handoff (parent app M 4d "Message the coach" and M 1i "Team chat"; staff "Coach · Team messages"; handoff open decision 8), received on 2026-12-12. **Proposed**; nothing in this section is accepted. It is built behind one conditional capability, `coach_messaging`, which starts off for every organization (DEC-016) and is turned on only under DEC-108.

**SPK-COMMS-010** (new, **Proposed**): messages through the park

The system must let a family and the coach of a team the family plays on write to each other inside the product:

- **Who writes to whom.** A conversation is between one adult customer and the coaches of one team, about one participant: the adult themselves (an adult player), or a child the adult may act for with the permission to receive messages. The coaches are the people who hold the team's coach role (captain or co-captain of the team entry) at the time; the system derives them from the team's records and never from an identifier the client supplies. A child's own account does not open or write a conversation. A person who coaches the team does not open a family conversation with it.
- **Privacy.** Neither side sees the other's phone number or email address; the product shows names only. A conversation and its existence are private to its participants (protected, §4.10).
- **The event.** A conversation started from a game begins with that game; a message may carry one game of the team as an event card, on which the family can answer the existing availability question in place (SPK-CAP-003).
- **The team's thread.** Each team has at most one thread. Only its coaches post in it, to every family of the team. A family's answer to a post is private to the coaches and is shown to them as such; other families never see it. A coach's post shows how many of the team's participants have had it read.
- **Reading.** Each participant has an unread count; a new message reaches the other side as an operational in-app notice that names the team and no message text, and reading the conversation clears it. Push, email and text delivery follow the organization's channel decisions (DEC-020, DEC-062) and are not chosen by this requirement.
- **Who else may read.** Named staff roles may read a team's conversations for safeguarding, only with a stated reason, and every such read is audited with the reader, the reason and the conversation, never the text.
- **Keeping and withdrawing.** Messages are append-only. The writer may withdraw a message: participants then see that a message was withdrawn, not what it said; the original stays available to a safeguarding review. Nothing is deleted by a participant.
- **Limits.** A message has a maximum length, and a writer has a maximum number of messages and of new conversations per period; a refusal says so and never loses what was typed.
- **Leaving.** A coach who no longer holds the role, and a family whose participant has left the team or whose authority has ended, lose access at once; the next coach of the team sees the team's conversations.

Built as proposed defaults (**Verified** by the tests named, 2026-12-12; each is a default awaiting its decision):

| Rule                | Built                                                                                                                                                                                                                      | Test                             |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| Parties             | Adult with `receive_messages` over the participant (or the participant themselves, an adult); coaches are the captain and co-captains of the team entry; a second guardian does not read the first guardian's conversation | `message-threads.spec.ts`        |
| Team context only   | A team entry. A class or camp coach (a workforce assignment) is not a party: **not built**, see open values                                                                                                                | none                             |
| Safeguarding review | `general_manager` and `system_administrator`, `POST /v1/message-thread-reviews` with a reason of at least 10 characters, one audit record per conversation read; no staff screen                                           | `message-threads.spec.ts`        |
| Withdrawal          | By the writer at any time; a correction row, the message row is never changed                                                                                                                                              | `message-threads-schema.spec.ts` |
| Limits              | 1,000 characters; 10 messages a minute and 200 a day per writer; 20 new conversations a day per adult                                                                                                                      | `message-threads.spec.ts`        |
| Notice              | Operational, protected, in-app; one per run of unread messages in a family conversation                                                                                                                                    | `message-threads.spec.ts`        |
| Off                 | Opening and posting are refused with `CAPABILITY_DISABLED`; reading, marking read and withdrawing stay possible                                                                                                            | `message-threads.spec.ts`        |

Open values (**Pending decision**): DEC-108 (accept, edit or reject; who may write to whom, including whether a second guardian of the same child shares the conversation, whether class and camp coaches are included, and whether an adult team's captain is a "coach" for this purpose); DEC-109 (which staff roles may review, whether review needs a second person, how long messages and withdrawn text are kept, and how a deletion request is answered); DEC-110 (the length and rate limits, whether withdrawal has a time window, and whether the product states a usual reply time). Text-message fallback ("Text them") is not part of this amendment: it waits for DEC-020 and DEC-062.

Before acceptance: with the capability off (the default) no customer or staff screen offers a control to write, and the API refuses the commands. The demo dataset turns every capability on and is synthetic.

Today (**Verified**, `apps/api/src/modules/communications/__tests__/message-threads.spec.ts`, `message-threads-schema.spec.ts`; `apps/mobile/src/screens/messages/__tests__/`; `apps/staff/src/screens/crew/__tests__/TeamMessagesScreen.test.tsx`): the behaviour above, in tests against the in-process database and rendered screens. Not verified: delivery outside the app, behaviour on a phone, and use by a facility (§6.2, §6.3).

### PA-14. Whether "maybe" is an answer

From the redesign of the customer app (handoff M 1b and M 1i draw a three-way answer "Going, Maybe, Not going" and mark "Maybe" as proposed). **Proposed**; it adds no requirement and settles how SPK-CAP-003's "if enabled" is carried.

**SPK-CAP-003** (unchanged wording; **Proposed** mechanism for "Tentative, if enabled")

"Enabled" is a switch per organization (`tentative_rsvp`, §1.6 style, DEC-016). While it is off, a customer and a coach are offered "going" and "not going" only, and recording a new tentative answer is refused with a plain reason; an answer recorded as tentative while the switch was on is still shown, still counted as "maybe", and can be changed to either other answer. While it is on, "maybe" is a third answer wherever an answer is given. Who may answer for a child is unchanged and is not part of this amendment (DEC-090).

Open values (**Pending decision**, DEC-064): whether the facility uses the tentative answer at all, and from when.

Today (**Verified**, `apps/api/src/modules/competition/__tests__/game-answers.spec.ts`: "PA-14 / SPK-CAP-003: with tentative_rsvp off a new tentative answer is refused as turned off; the other answers are recorded", "PA-14 / DEC-064: turned on, the tentative answer is recorded; turned off again it still reads, can be saved again and changed, but not given anew"): the switch exists and is off unless an administrator turns it on citing DEC-016 or DEC-064; the demo dataset turns it on. Before migration `0022_core_game_answer_capabilities.sql` every organization accepted all three answers, so an organization that relied on "maybe" must turn the switch on to keep offering it: answers already recorded are kept either way.

### PA-15. "Enough to play"

From the same redesign (handoff M 1i "Who's playing": "✓ Enough to play"; staff coach week and lineup). **Proposed**.

**SPK-CAP-006** (new, **Proposed**)

Where a game's rule set says how many players a team needs to start, the team's answers are shown against that number: "Enough to play" once at least that many have answered that they are going, otherwise how many more are needed. It is shown to the people who already see the team's answers (the team, its guardians and its coach) and to staff who run the game. It is advice only: it blocks no answer, changes no eligibility (SPK-READY-002) and decides no forfeit, which stays with the rule set and the official result. Without a number nothing is shown.

Open values (**Pending decision**, DEC-112): whether the number is the rule set's players needed to start (as built), a number a coach or league manager sets per game, or another; who sees the shortfall; whether a shortfall should prompt anyone.

Today (**Verified**, same spec: "PA-15 / SPK-CAP-006: playersNeeded is null while enough_to_play is off, on the fixture and on the team sheet", "PA-15 / SPK-CAP-006, SPK-COMP-002: turned on, both reads carry the players the season’s rule-set version needs to start; another season reads its own"): behind the switch `enough_to_play` (off by default; on in the demo dataset), `GET /v1/fixtures/{id}`, `GET /v1/me/fixtures` and `GET /v1/fixtures/{id}/lineup` carry `playersNeeded` from the season's rule set (`forfeit.minimumPlayersToStart`, edited by the league manager as a new rule-set version); the parent app's game day and the staff coach week and lineup show the line. No number is stored per game: the design asked for one "on the fixture specification", and the rule set already holds it with its own authority and history; a per-game number is one of the open values.

### PA-16. Saved payment methods, and instalments chosen when paying

From the redesign handoff (parent app M 2b "Visa ending 4242 · Change" and M 3b, the declined card), received on 2026-12-12. **Proposed**; nothing in this section is accepted. Each requirement is built behind its own conditional capability, which starts off for every organization (DEC-016).

**SPK-PAY-017** (new, **Proposed**): saved payment methods

The system must let a customer keep payment methods with the payment provider and pay with one of them:

- **What is kept.** A saved method is the provider's reference to it and the facts needed to tell it apart: the network, the last four digits and the expiry. The card number, security code and any other card data are entered on the provider's own fields and never reach this system (§4.14). The reference is never returned to a client.
- **Setting one up.** The provider's hosted fields return a one-time set-up token; the system hands it to the provider and records the answer as a fact: saved, refused, or no answer yet. A set-up with no answer is asked about again and cannot be charged meanwhile.
- **Whose it is.** A method belongs to the person who saved it. Only that person, acting for themselves as the payer, may list, remove, make default or pay with it; anyone else is told it does not exist (§4.10). Staff do not charge a customer's saved method.
- **Paying.** A payment names the saved method by its identifier and is otherwise an ordinary payment attempt: one idempotency key per intent, never optimistic, a decline recorded on the attempt with no money moved, an unknown outcome kept explicit until reconciled (SPK-PAY-004, SPK-PAY-007).
- **Removing.** A removed method cannot be charged again and is removed at the provider; a method that an active instalment plan charges cannot be removed until the plan names another.
- **Limits.** A person may keep a limited number of methods and make a limited number of set-ups per period.

Built as proposed defaults (**Verified** by the tests named, 2026-12-12; each is a default awaiting its decision):

| Rule            | Built                                                                                                                                                                                               | Test                                                        |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Stored          | Provider name, provider reference, brand, last four, expiry month and year, status, default flag; a database check refuses any run of 12 to 19 digits in those columns                              | `payment-methods-schema.spec.ts`                            |
| Owner only      | The attempt's payer and the method's owner are the same person by a composite foreign key; another person's method id answers NOT_FOUND                                                             | `payment-methods.spec.ts`, `payment-methods-schema.spec.ts` |
| Set-up outcomes | active, failed (reason), unknown (swept by the finance worker after the reconciliation delay; a set-up the provider never received becomes failed)                                                  | `payment-methods.spec.ts`                                   |
| Paying          | `paymentMethodId` on `POST /v1/obligations/{id}/payments`, on a contribution, and `{ method: 'saved' }` at checkout; exactly one of a token or a saved method                                       | `payment-methods.spec.ts`                                   |
| Removing        | Refused while an active plan charges it (`PAYMENT_METHOD_IN_USE`) or a payment with it is in flight; removal at the provider is confirmed from the provider's own list and repeated until confirmed | `payment-methods.spec.ts`                                   |
| Limits          | 5 methods a person; 5 set-ups an hour                                                                                                                                                               | `payment-methods.spec.ts`                                   |
| Off             | Saving a method and paying with one are refused with `CAPABILITY_DISABLED`; listing and removing stay possible                                                                                      | `payment-methods.spec.ts`                                   |

Open values (**Pending decision**): DEC-116 (accept, edit or reject; the limits; whether another guardian or staff may ever pay with a person's method, which this build refuses; how long a removed method's display facts are kept). The provider, its vault and its hosted fields are DEC-019: the build runs against the port's fake adapter only, and a release build of the customer app offers no payment in the app, saved method or not, until DEC-019.

**SPK-PAY-018** (new, **Proposed**): an installment plan chosen when paying

Where the installment policy allows a plan (SPK-PAY-002, SPK-PAY-006), the system must let the person paying a fee choose it at the moment of paying:

- **The offer is the system's.** The number of installments, their amounts and their dates come from the installment policy in force; a client sends none of them. No plan is offered for a team fee, a fee that belongs to an order (its checkout decides its plan), an installment, a fee partly paid or being paid, or one too small to split.
- **What choosing does.** The fee is replaced by one obligation per installment, for the same debtor; the first is due and charged at once, the others on their dates. The payer names one of their own saved payment methods (SPK-PAY-017) and explicitly authorizes the later charges. Choosing twice, or replaying the request, never makes a second plan or a second charge.
- **The first charge is an ordinary payment.** If it is declined no money moved; the plan stands, the first installment is an open balance the payer pays with another method, and nothing later is collected until it is paid.
- **Later installments** are collected from the plan's method on their dates; a failure follows SPK-PAY-006 (retries, the payer's notice, a finance operator's action) and is never silent.
- **Managing.** The payer sees their plans, may move a plan to another of their saved methods, and may pay any installment early. Staff do not choose a plan for a customer or move it.

Built as proposed defaults (**Verified** by the tests named, 2026-12-12):

| Rule             | Built                                                                                                                                                                                | Test                     |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------ |
| Where offered    | An open individual fee of a person, outside an order, nothing allocated, no live charge; installment policy enabled; each installment at least 10.00                                 | `pay-time-plans.spec.ts` |
| The plan         | The policy's count and interval (default 3, 30 days); equal parts, the remainder cent on one part; the plan total equals the fee (database trigger)                                  | `pay-time-plans.spec.ts` |
| One plan per fee | The fee is canceled with its posting reversed in the same transaction; a unique index on the replaced fee; the command's idempotency key                                             | `pay-time-plans.spec.ts` |
| First charge     | An ordinary `obligation` payment attempt with the saved method; a decline is not an installment failure                                                                              | `pay-time-plans.spec.ts` |
| Collection       | The existing worker, only once the first installment is paid; never by staff for the first installment                                                                               | `pay-time-plans.spec.ts` |
| Managing         | `GET /v1/me/installment-plans`; `POST /v1/installment-plans/{id}/payment-method` (payer only, revision checked); paying early is the ordinary pay command, one installment at a time | `pay-time-plans.spec.ts` |
| Off              | No plan is offered or chosen; existing plans keep collecting                                                                                                                         | `pay-time-plans.spec.ts` |

Open values (**Pending decision**): DEC-117 (accept, edit or reject; which fees may be split; the minimum installment; whether a plan whose first charge was declined should be undone after a time, which this build does not do; the authorization wording, and whether it needs a separate tick). The count, interval, retries and notice days are the installment policy's (POL-016, DEC-008). The existing `installments` capability is recorded only (DEC-016) and is not checked: this rule is gated by `pay_time_installments` and by the installment policy being enabled.

Known limits (**Verified** by inspection): paying a plan off early is one payment per installment, not one charge; the instalments still to come are listed among the family's open fees in the customer app, where they can be paid early.

Before acceptance: with the capabilities off (the default) no customer screen offers a saved card or a plan, and the API refuses the commands.

Today (**Verified**, `apps/api/src/modules/finance/__tests__/payment-methods.spec.ts`, `payment-methods-schema.spec.ts`, `pay-time-plans.spec.ts`; `apps/mobile/src/features/money/__tests__/PaySheet.saved.test.tsx`, `PaySheet.plan.test.tsx`, `PaySheet.release.test.tsx`; `apps/mobile/src/screens/payments/__tests__/SavedCards.test.tsx`, `ManagePlan.test.tsx`): the behaviour above, in tests against the in-process database, the fake provider and rendered screens. Not verified: any real provider, behaviour on a phone, and use by a facility (§6.2, §6.3).

### PA-17. Receipts and a yearly payment summary as documents

From the redesign handoff (parent app M 4b "Download PDF" and M 4a "Tax summary"), received on 2026-12-12. **Proposed**; nothing in this section is accepted. Built behind the conditional capability `money_documents`, which starts off for every organization (DEC-016).

**SPK-PAY-019** (new, **Proposed**): money documents

The system must give a customer the receipt of a payment, and their payments of a calendar year, as a document they can keep:

- **Made from recorded facts.** A document is produced by the system from the recorded payment, its order lines or fee, and its refunds, each time it is opened. Nothing is typed into it by a person and no copy is stored, so it cannot disagree with the record.
- **Who may have it.** Exactly who may read the record it is made from: the receipt, whoever may read the payment; the yearly summary, whoever may read the person's money summary. Anyone else is told nothing exists (§4.10).
- **What it states.** The receipt: when the payment was received, its reference, what it paid for as recorded, the amount, the saved card's network and last four digits where one was used, and every refund of the payment with its state. Only a refund that went through is called refunded. The yearly summary: each payment the person made in the calendar year on the facility's clock, each refund returned in it, and the totals, per currency.
- **What it never states.** No person's name or contact details, no provider reference, no account identifier and no card data beyond the network and last four digits.
- **Handing it over.** A signed-in person asks for the document and receives a link that works for a short time. The link's secret is unguessable, is returned once, and is stored only as a hash (§4.14). Opening the link needs no sign-in, so a browser or a PDF viewer can show, save and share the file.
- **A receipt exists only for a payment that went through.**

Built as proposed defaults (**Verified** by the tests named, 2026-12-12):

| Rule          | Built                                                                                                                                                                                                                                            | Test                                              |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------- |
| The file      | A PDF written by a small writer in the finance module (text and rules, the two standard fonts, no dependency, no compression); the same facts give the same bytes                                                                                | `pdf-writer.spec.ts`, `money-documents.spec.ts`   |
| Authorization | `POST /v1/payments/{id}/receipt-document` passes `GET /v1/payments/{id}`'s own check; `POST /v1/people/{id}/payment-summary-document` passes `GET /v1/people/{id}/money-summary`'s own check                                                     | `__tests__/money-documents.spec.ts`               |
| The link      | 32 random bytes; SHA-256 stored (a database check refuses anything that is not a hash); works 10 minutes, more than once; a replayed request answers `IDEMPOTENCY_SECRET_WITHHELD`                                                               | `__tests__/money-documents.spec.ts`               |
| Link rows     | Never changed or removed (database trigger); the target matches the kind (database checks); the asking is audited without the secret                                                                                                             | `__tests__/money-documents.spec.ts`               |
| Opening       | `GET /v1/money-documents/{id}.pdf?key=<secret>`: `application/pdf`, never cacheable, not sniffed, not indexed; the secret is in the query string, which the access log never records; unknown and expired links and a wrong secret are NOT_FOUND | `__tests__/money-documents.spec.ts`               |
| The year      | Payments received and refunds returned from 1 January to 31 December on the facility's clock (UTC when facilities differ), by payer; the current year is stated "to" the day it was made                                                         | `__tests__/money-documents.spec.ts`               |
| Issuer        | The facility's name when the organization has one facility; otherwise none                                                                                                                                                                       | `__tests__/money-documents.spec.ts`               |
| Off           | No link is made (`CAPABILITY_DISABLED`); the reads are unchanged                                                                                                                                                                                 | `__tests__/money-documents.spec.ts`               |
| Customer app  | "Download PDF" on a receipt; "Tax summary" offers the year so far and last year; the link is opened by the device and shown nowhere; available in release builds, since it is not a payment                                                      | `apps/mobile/.../__tests__/PaymentsHome.test.tsx` |

Open values (**Pending decision**): DEC-118 (accept, edit or reject; what a receipt must state to serve as a tax document where the facility operates: a legal name, an address, a tax identifier, none of which the system holds today; how long a link works; whether a link should work once only, which this build does not do because a viewer may fetch a file twice). The summary says it is a record of payments and not tax advice.

Known limits (**Verified** by inspection): the summary is by payer, so a payment a parent made for a child is on the parent's summary and not on the child's; register (point-of-sale) purchases appear as "Purchase at the park" without their lines; text outside Latin-1 is written as "?"; a link is authorized when it is made and is not re-checked when opened within its ten minutes; opening a link is not rate-limited beyond the service's general limits; staff can make the same links through the API, and no staff screen offers them yet.

Before acceptance: with the capability off (the default) the customer app shows "Download PDF" disabled and the tax summary as "Proposed", and the API refuses the commands.

Today (**Verified**, `apps/api/src/modules/finance/documents/pdf-writer.spec.ts`, `documents/money-documents.spec.ts`, `__tests__/money-documents.spec.ts`; `apps/mobile/src/screens/payments/__tests__/PaymentsHome.test.tsx`): the behaviour above, in tests against the in-process database and rendered screens; a sample of each document was also opened with two independent PDF readers on 2026-12-12 (not a recorded check). Not verified: how a phone's own viewer shows the file, printing, and use by a facility (§6.2, §6.3).

### PA-18. A slot held while a booking is taken

From the redesign of the staff schedule (handoff S 2b "Find a free slot": "Hold"; S 5a the new-booking drawer; S 1b the hold drawn on the day). **Proposed**.

**SPK-SCHED-011** (new, **Proposed**)

A staff member taking a booking may hold one space for one time range while the customer decides. A hold is a record kept by the system, not by the staff member's screen:

- it is refused when the space, or space it shares ground with, is booked, closed or held by somebody else for any part of that time, and while it lasts nobody else can book or hold that time;
- it names what it is for, in the staff member's words, and who placed it, and every staff user who reads the schedule sees it there with the time it ends;
- it ends by itself after an approved length of time, counted by the system's own clock; the staff member is warned shortly before and may keep it for a further approved length, an approved number of times;
- the staff member who placed it, or a manager, may release it at any time;
- a booking made from a hold takes the held time in the same step, so the time is never free in between; if the booking fails, the hold stands until it ends;
- a staff member may have only an approved number of holds at once.

A hold is not a reservation for the customer and creates no charge, no message and no entitlement. The physical guarantee is the one reservations already have (§4.7 invariant 4).

Open values (**Pending decision**, DEC-120): whether the complex holds slots at all; how long a hold lasts, whether and how often it may be kept, and when the warning shows; how long a range one hold may cover; how many holds one staff member may have at once; which roles place a hold and which release a colleague's.

Today (**Verified**, `apps/api/src/modules/scheduling/__tests__/slot-holds.spec.ts`: "SPK-SCHED-011: Hold places a record with a server-owned expiry from the policy; every staff user reads it on the schedule", "SPK-SCHED-011 / §4.7 invariant 4: the database itself rejects a hold row over a reservation or another hold, and a unit row with two owners or none", "SPK-SCHED-011: two staff hold the same slot at once and exactly one wins", "SPK-SCHED-011: a hold expires by itself and frees the slot at once, before any job runs; the job then records the expiry once", "SPK-SCHED-011: a consumed hold releases its range to the consumer inside the same unit of work, and a failed unit leaves the hold standing", "PA-18 / DEC-016: with slot_holds off a new hold is refused as turned off; a hold placed earlier still reads, blocks, is kept, released and expired"): behind the switch `slot_holds` (off by default; on in the demo dataset), `POST /v1/slot-holds`, `POST /v1/slot-holds/{id}/extend`, `POST /v1/slot-holds/{id}/release` and `GET /v1/slot-holds` (migration `0310_scheduling_slot_holds.sql`); a booking names its hold with `slotHoldId`. The engineering placeholders are 15 minutes, kept once for 15 more, a warning two minutes before, a range of at most eight hours and three holds per staff member (`scheduling.policy.ts`, overridable per facility). The staff schedule draws holds, places one from "Hold", and offers "Keep holding" and release. With the switch off "Hold" opens the booking drawer as before and nothing is held. Before migration 0310 there was no hold: two staff could offer the same hour to two customers and the second booking was refused only at the end.

### PA-19. The desk follows up waiting and expected families

From the redesign of the staff front desk and registrations (handoff S 2c "Waitlist offers": "Extend", "Call family", the switch "Offer the next family by itself"; S 2a "Still expected"; S 2d the coach's tiles; S 4b and S 4c). **Proposed**. Three rules that share a purpose, each behind its own switch and with its own decision, so the complex may take one without the others.

**SPK-REG-013** (new, **Proposed**): more time on a waitlist offer, and pausing automatic offers

SPK-REG-008 already offers a freed place to the first family waiting, by itself, with a deadline. This adds two things for the staff who manage a waiting list:

- they may give a family holding an open offer more time, in approved steps and up to an approved total; the place stays held for that family until the new deadline, the family is told, and the change is recorded with who made it. A family cannot extend its own offer, and an offer that has ended cannot be extended;
- a manager may pause the automatic offer for the organization, with a reason. While it is paused a freed place waits, and staff offer it to the next family by the queue's own order and checks (the existing staff command). Turning it back on offers every waiting place at once. A place is never offered to two families at once, in either mode.

Open values (**Pending decision**, DEC-121): whether offers may be extended and by how much (the steps, how many times, the longest total); who may extend; whether the complex ever pauses automatic offers, who may, and whether the setting should exist per program rather than for the organization. This also answers the redesign handoff's open decision 4.

**SPK-SUPPORT-004** (new, **Proposed**): a log of contacts with a family

When staff phone, text, email or speak to a family about a record (a waitlist offer, an expected arrival, a registration, a booking, a support case), they may log that contact: who was contacted, by which channel, what it was about, when, and the outcome as one of a few fixed words (no answer, left a message, reached). The log is for staff: colleagues see on the record that the family was called and when, and the household's timeline shows it. It holds no free text. A contact logged by mistake is taken back with a reason, by a new entry; nothing is edited or removed. The person contacted and other customers do not see the log.

Open values (**Pending decision**, DEC-122): whether the complex keeps such a log; which roles write and read it; which outcomes and channels are offered; how long entries are kept; whether a family may ask to see contacts about them.

**SPK-ENTRY-009** (new, **Proposed**): "not coming" recorded by the desk

When a family tells the complex that a participant will miss an activity that has not ended, front-desk staff may record that the participant is not coming, with a reason and who told them, each chosen from a short fixed list. The participant then shows as "Not coming" rather than as still expected, at the desk and on the coach's attendance for that activity; the coach sees the fact, not the reason. It is not attendance: it records no absence, changes no entitlement, charge or eligibility, and a participant who arrives after all is checked in as usual. The note is withdrawn the same way it was made ("coming after all"), and both are kept. It cannot be recorded for a participant already checked in, or for an activity that is over or cancelled.

Open values (**Pending decision**, DEC-123): whether the desk records this; the reasons offered and whether any is needed at all; which roles record it and which see the reason; whether a guardian may say so in the app; whether a note should free the place or notify the coach.

Today (**Verified**):

- SPK-REG-013 (`apps/api/src/modules/enrollment/__tests__/waitlist-offer-rules.spec.ts`, 8 tests): behind the switch `waitlist_offer_rules` (off by default; on in the demo dataset), `POST /v1/waitlist-offers/{id}/extend`, `GET /v1/waitlist-settings` and `POST /v1/waitlist-settings` (migration `0532_enrollment_waitlist_offer_rules.sql`). Placeholders: steps of 12 or 24 hours, at most twice and 48 hours in all (`enrollment.policy.ts`); a general manager or system administrator changes the setting. The automatic offer is on unless such a person paused it; with the switch off, or turned off while paused, the queue offers by itself exactly as before. That one place is never offered twice is the existing database rule (`waitlist_offers_hold_idx`, `waitlist_offers_open_idx`, `capacity_pools_within_capacity`), proved again there with direct statements. The refund request screen (S 4b) says "The place goes to the next family by itself" when that is the rule in force.
- SPK-SUPPORT-004 (`apps/api/src/modules/support/__tests__/contact-log.spec.ts`, 7 tests): behind the switch `contact_log`, `POST /v1/contact-log`, `POST /v1/contact-log/{id}/retract` and `GET /v1/contact-log` (migration `1181_support_contact_log.sql`, append-only). Written and read by the front desk, support, program and league managers, the general manager and the system administrator, each only for a person they may read; anyone else, the contacted person included, is answered "not found". The waitlist offers tab logs "Call family" and shows "Called 8:52"; the household timeline lists the contact. With the switch off the tab keeps a note on that device only, and says so.
- SPK-ENTRY-009 (`apps/api/src/modules/entry/__tests__/expected-absences.spec.ts`, 9 tests): behind the switch `expected_absence`, `POST /v1/expected-absences`, `POST /v1/expected-absences/{id}/withdraw` and `GET /v1/expected-absences` (migration `0881_entry_expected_absences.sql`, append-only); `GET /v1/attendance` carries the names noted not coming for staff and the assigned coach, and nothing for a customer. Reasons: illness, family, travel, transport, other; told by a guardian, the participant, a coach or someone else. Recorded by the desk roles. The arrival desk's "Still expected" offers "Mark not coming" and "Coming after all"; the coach's tiles show "Not coming" apart from "Absent". The service records a note only for a participant the activity expects (a confirmed registration or booking of the session, or a commitment or roster place for an event) and answers anyone else as it answers an unknown person. With either switch off, a note or a contact recorded earlier can still be taken back.

## 5. Found in the same review, not drafted

Two further needs have no requirement and no amendment here, because their shape depends on the payment provider and on answers the facility has not given. They are recorded so they are not lost (**Pending decision**).

| Need                         | Observed                          | Questionnaire rows | Decision |
| ---------------------------- | --------------------------------- | ------------------ | -------- |
| A surcharge on card payments | A 3% surcharge is switched on     | G9                 | DEC-105  |
| Gift cards                   | Switched on; no evidence of sales | G14                | DEC-106  |
