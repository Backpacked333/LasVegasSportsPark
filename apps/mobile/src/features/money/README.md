# Participation, money and support screens (SCR-C-32 to SCR-C-38)

Customer screens for enrollments and participation, cancellation and transfer previews, payments
and obligations, credits and makeup sessions, youth feedback and support
(`docs/package-a/screen-and-journey-inventory.md` section 4).

Status legend (§6.7): **Verified** = implemented and asserted by a jest test here. **Proposed** =
engineering proposal awaiting operator approval. **Pending decision** = needs an operator answer
(owners in `docs/package-a/decision-register.md`). A passing jest test is not native acceptance
(§6.2): VoiceOver, TalkBack, large text and signed builds are still to be accepted on devices.

## Screens

| Screen                                    | Route                                   | API                                                                                                                                                                                                | Status                                                                                                     |
| ----------------------------------------- | --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| SCR-C-32 Enrollments and participation    | `/enrollments`, `/enrollments/{id}`     | `GET /enrollments?participantPersonId=`, `GET /me/applications`, `GET /me/trial-participations`, `GET /session-bookings`, `GET /me/memberships`; full list in: `src/screens/enrollments/README.md` | **Verified** (`src/screens/enrollments/__tests__/`)                                                        |
| SCR-C-33 Cancellation preview             | `/enrollments/{id}/cancel`              | `GET /enrollments/{id}/cancellation-preview`, `POST /enrollments/{id}/cancel` with `acceptedConsequence`                                                                                           | **Verified** (`CancelEnrollmentScreen.test.tsx`)                                                           |
| SCR-C-33 Transfer preview                 | `/enrollments/{id}/transfer`            | `GET /offerings?programId=`, `GET /enrollments/{id}/transfer-preview`, `POST /enrollments/{id}/transfer` with `acceptedConsequence`                                                                | **Verified** (`TransferEnrollmentScreen.test.tsx`)                                                         |
| SCR-C-34 Payments and obligations         | `/payments`, `/payments/{obligationId}` | `GET /obligations?debtorPersonId=`, `GET /obligations/{id}`, `GET /orders/{id}`, `GET /installment-plans/{id}`, `POST /obligations/{id}/payments`, `GET /payments/{id}`                            | **Verified** (`src/screens/payments/__tests__/`); paying in release builds **Pending decision** DEC-019    |
| SCR-C-35 Credits and makeup entitlements  | `/credits`, `/credits/makeup/{id}`      | `GET /credits?ownerPersonId=`, `GET /makeup-entitlements?participantPersonId=`, `GET /makeup-entitlements/{id}`, `GET /offerings/{id}/sessions`, `POST /makeup-entitlements/{id}/redeem`           | **Verified** (`src/screens/credits/__tests__/`)                                                            |
| SCR-C-37 Youth feedback and development   | `/youth-feedback`                       | `GET /me/youth-feedback` (stage 4; see [`../today/README.md`](../today/README.md))                                                                                                                 | **Verified**; turned off while `youth_progression` is off (DEC-016); DEC-054, DEC-055 **Pending decision** |
| SCR-C-38 Support request and case history | `/support`, `/support/{caseId}`         | `POST /me/support-requests`, `GET /me/cases`, `GET /me/cases/{id}` (stage 4; see [`../today/README.md`](../today/README.md))                                                                       | **Verified**; contact details and service levels **Pending decision** DEC-015 unless configured            |

Route wiring is asserted in `__tests__/money-routes.test.tsx`; the vocabulary in
`__tests__/status.test.ts`.

SCR-C-34 and SCR-C-35 also read the stage-3 customer lists (`GET /me/payments`, `/me/receipts`,
`/me/orders`, `/me/registration-checkouts`, `/me/contribution-requests`,
`/me/package-entitlements`), a balance's `liveAttempt`, one payment (`/payments/attempt/{id}`)
and one order (`/payments/order/{id}`); session packages are a third list next to credits and
makeups. Those screens, their states and what stays open are in
[`src/screens/payments/README.md`](../../screens/payments/README.md); their wording is in
`payment-lists.ts` (`__tests__/payment-lists.test.ts`).

## Behaviour that is verified

- Every money consequence (refund, credit, additional charge, none, review by the facility) is
  shown with the API's own explanation before a cancellation or transfer is committed, and must be
  acknowledged. The preview is asked again at confirm time; a changed consequence is not
  committed and must be acknowledged again (SPK-REG-010, SPK-UX-008 stale version).
- Commands send `expectedRevision` where the API takes it and one idempotency key per intent: a
  retry after no answer reuses the key; a re-preview or a new payment is a new intent (§4.9).
- A command without a definite answer (`mayHaveTakenEffect`, the shared api-client predicate: a
  lost connection or a timeout after sending, IDEMPOTENCY_IN_PROGRESS, INTERNAL_ERROR or another
  5xx, a success status whose answer could not be read) reads "No answer yet" with "Check again"
  under the same key, never "Something went wrong" (`ui/CommandError`, money wording; bookings,
  cancellations, renewals, transfers, session bookings, makeup redemptions). One that committed with
  its answer lost (IDEMPOTENCY_OUTCOME_UNAVAILABLE) reads "This may already have been done" with
  "Reload", and the key is kept, so booking the same time again is not a second booking. A failed
  read passed as `read` (the transfer preview, the re-read before canceling) is a read that did not
  load, never "may already have been made". A refusal before running (503 INTEGRATION_UNAVAILABLE
  `recovery_mode`: payments paused while the service recovers from a restore, SPK-AT-028) reads
  "Not done" with the API's message and that nothing was changed (`ui/RefusedBeforeRunning.tsx`),
  never "No answer yet" or "Do not pay again"; on SCR-C-34 paying stays possible. The same refusal
  of "Check again" after no answer (`refusedAfterNoAnswer`, marked by `useApiCommand`) proves only
  that the check did not run: it reads "Check not run" with the API's message and that the earlier
  attempt may still have gone through, never "Nothing was changed", and on SCR-C-34 "Do not pay
  again" and the blocked Pay stay (R4-CLIENTS-A11Y-COPY-01).
- A payment whose outcome is unknown, or still processing, reads "Payment outcome being confirmed.
  Do not pay again." or "Payment processing", never success or failure; paying is blocked and
  "Check again" asks about the same payment (SPK-PAY-007, SPK-UX-004). PAYMENT_OUTCOME_UNKNOWN from
  the API blocks a second payment, and so does IDEMPOTENCY_OUTCOME_UNAVAILABLE on paying a balance
  (the payment may have been made: the balance and payments are read again).
- A future installment never makes an enrollment look unconfirmed ("Confirmed. Next payment due
  <date>."); a failed installment reads "Payment attention needed" (SPK-PAY-006).
- Credits and makeup entitlements are separate sections with separate empties, never added
  together; a concurrent makeup redemption refused by the database reads "Not available: already
  redeemed" (SPK-PAY-009, SPK-YOUTH-004, SPK-AT-020).
- Protected NOT_FOUND and permission restrictions read "Not available" with no hint that a record
  exists (§4.10); each section of SCR-C-35 fails on its own.
- Person ids never appear in a route; the person shown is screen state (§4.14). Only given names
  are displayed; nothing is logged.
- Offline: cached data with its age, and the actions that need a connection are disabled (§4.15).

## Values that are not the app's

- Refund, credit and charge amounts, installment notice days, retry attempts and intervals, credit
  expiry and permitted uses, makeup limits and expiry: the API's values, shown as sent (DEC-008,
  DEC-009, DEC-056, DEC-058, DEC-073; POL-007 to POL-010, POL-016, POL-035).
- Whether a card is taken: the API's answer (`GET /v1/payment-configuration`, `cards/useCardOffer.ts`),
  so cards are switched on or off in every installed app without a new release. None while no payment
  provider is selected (**Pending decision** DEC-019, Technical lead/account owners): every pay
  surface says "Pay at the front desk for now." Development builds use the API's fake provider
  through `dev/` (dropped from release bundles; `scripts/check-release-bundle.mjs`).

## Entering a card (`cards/`, SPK-PAY-007, §4.11, §4.14)

- The card is typed on the payment provider's own page: on a phone in the system browser
  (`hosted-page.ts`, expo-web-browser), which comes back through `sportspark://payment-return`; for
  the app in a browser in the same tab (`hosted-page.web.ts`), which comes back to `/payment-return`
  (`PaymentReturnScreen`): "We are checking your payment", then the screen that shows it. No card number, and no
  field for one, exists in the app. The page's address is a key to one payment: it is opened only on
  the origin the API names, and never logged, stored or shown.
- Coming back proves nothing. `CardStep.tsx` asks the API (`POST /v1/payments/{id}/check`) and shows
  its answer; "Check now" asks again. In a browser a waiting payment that this page did not start itself
  is asked about once, a second after it is shown: it may have been paid before the browser was closed.
  While nobody can say (503), only asking again is offered, never the card page. Home's To do says
  "Check" for a fee whose payment began, never "Pay". "Pay another way" closes the page at the provider first
  (`POST /v1/payments/{id}/close-page`), so a payment can never be made twice.
- "Authenticate with your bank" is the same step for a bank that wants the payer's confirmation.
  Only the payer receives either address; anyone else reads what the payment waits for.
- `MethodPicker.tsx` is the one choice of saved cards and the page (Pay sheet, Review, a balance, a
  team share, paying again); `AddCard.tsx` saves a card on the provider's page. A payment plan
  charges a saved card, never a card typed for one payment.
- **Proposed**, not verified on a device: backgrounding while the page is open and the Android way
  back (§6.2 native acceptance).
- Support contact: `SPORTSPARK_SUPPORT_PHONE`, `SPORTSPARK_SUPPORT_EMAIL`,
  `SPORTSPARK_SUPPORT_HOURS` (`app.config.ts` `extra.supportContact`). Unset, SCR-C-38 shows DEC-015
  (Technical lead/operator) and never invents a number or hours.

## Integration notes

- The Account hub (SCR-C-30) links its sections through `ACCOUNT_SECTION_ROUTES` in `routes.ts`
  (`SCR-C-32` `/enrollments`, `SCR-C-34` `/payments`, `SCR-C-35` `/credits`, `SCR-C-37`
  `/youth-feedback`, `SCR-C-38` `/support`). The hub itself belongs to the account screen group.
- `ConnectivityBanner` subscribes to the query cache through `notifyManager.batchCalls`, as
  TanStack's own hooks do: without it, a query created while another component renders updates the
  banner during that render (React warning). Any other direct `cache.subscribe` in a
  `useSyncExternalStore` needs the same.
- Tests use `testing/money-test-app.ts` (`createMoneyTestApp`, `afterEach(settleApps)`) so late
  answers land inside `act`.
