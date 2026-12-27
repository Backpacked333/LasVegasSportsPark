# SDE: park-redesign-2, lane C (money at the point of paying)

Feature: `park-redesign-2` · Amendments PA-16 (SPK-PAY-017, SPK-PAY-018) and PA-17 (SPK-PAY-019),
all **Proposed** · Capabilities `saved_payment_methods` (DEC-116), `pay_time_installments`
(DEC-117), `money_documents` (DEC-118). Unused from the lane's ranges: DEC-119 (reserved for the
pay link, which was not built).

## What was built

- **Saved payment methods (finance):** `payment_methods` behind the payments port
  (`saveMethod`, `retrieveSavedMethod`, `listSavedMethods`, `removeSavedMethod`, a saved-method
  charge in `createPayment`). Routes `GET`/`POST /v1/me/payment-methods`, `.../{id}/remove`,
  `.../{id}/make-default`; `paymentMethodId` on the pay, contribution and checkout commands.
- **An installment plan chosen when paying:** `GET /v1/obligations/{id}/installment-options`,
  `POST /v1/obligations/{id}/installment-plan`, `GET /v1/me/installment-plans`,
  `POST /v1/installment-plans/{id}/payment-method`. Later parts are collected by the existing
  worker from the plan's saved method.
- **Documents:** `POST /v1/payments/{id}/receipt-document`,
  `POST /v1/people/{id}/payment-summary-document`, `GET /v1/money-documents/{id}.pdf?key=<secret>`; a
  database-free renderer on a small PDF writer in `modules/finance/documents/`.
- **Parent app:** the Pay sheet's saved card, "Change", the declined-card state and "Pay in full /
  3 × $40" (`features/money/PaySheet.tsx`, `pay-methods.ts`, `plans.ts`); Saved cards
  (`/payments/methods`); Manage plan; Download PDF and Tax summary (`features/money/documents.tsx`).
- **Demo:** `apps/api/src/dev/demo/money-at-paying.ts` (two saved cards); the league fee that
  allows a plan and the past payment come from the existing stages and are asserted in
  `seed-demo.spec.ts`.

## Decisions taken here (each a proposed default behind its switch)

- A saved method is a provider reference plus brand, last four and expiry. Only its owner, as the
  payer, charges it; a staff principal never reaches one. The owner rule is a composite foreign
  key from the attempt and from the plan, not only a service check.
- A plan chosen when paying replaces the fee (canceled with its posting reversed) by one
  obligation per part in one transaction; the first part is an ordinary `obligation` payment, so
  every existing pay rule applies to it unchanged. A declined first charge leaves the plan
  standing with its first part an open balance.
- The existing recorded-only `installments` capability is not checked; the new rule has its own.
- A document is rendered when its link is opened and never stored. Asking for the link runs the
  read's own service method, so the two cannot drift apart. The link is the credential because a
  phone's browser or PDF viewer cannot present the app's session; it lasts ten minutes, may be
  opened more than once, and only its hash is stored. The secret travels in the query string,
  which the access log never records (the log keeps paths), so no log of this system holds it.
- No PDF dependency was added: the writer is about 200 lines (two standard fonts, WinAnsi text,
  exact cross-reference offsets), deterministic, and unit-tested.
- The fake provider's vault references name their card and are bound to their customer, so a card
  saved by the demo seed's process is honoured by the demo API's process.
- Release builds: saved cards are listed and can be removed, but nothing is paid or added in the
  app until DEC-019; documents are offered, since they are not a payment.

## Deviations and limits

- **The pay link (staff S 5a) was not built.** The first-pass presentation stands. Staff charging
  a customer's saved card ("card on file") is out of scope and not built.
- Paying a plan off early is one payment per part. Parts still to come are listed among the
  family's open fees. A plan whose first charge was declined is not undone after a time.
- The older balance screen (`/payments/[obligationId]`) and the registration review step still
  pay with the development scenarios only; the API accepts a saved method at checkout.
- A document carries no legal name, address or tax id (the system holds none); register purchases
  appear on the summary as one line; text outside Latin-1 is written as "?".
- The receipt screen shows the provider's reference and dates in the zone the app knows; the PDF
  shows the payment's own id and the facility zone. They can differ.
- No staff screen offers the documents; the API allows the staff roles that may read the records.

## Debt

- Person merges do not move saved methods (they stay with the record that saved them).
- Opening a document link has no rate limit of its own (the kernel limiter's buckets were not
  touched).
- The demo seeds a fee that allows a plan, not an active plan.
