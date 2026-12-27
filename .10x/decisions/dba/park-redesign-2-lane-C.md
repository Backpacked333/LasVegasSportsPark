# DBA: park-redesign-2, lane C (money at the point of paying)

Every file is a new migration; no applied migration was edited.

| File                                                | Module  | What                                                                                                                           |
| --------------------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `0023_core_money_at_paying_capabilities.sql`        | core    | `saved_payment_methods`, `pay_time_installments`, `money_documents` in the capability check with their applicability decisions |
| `0698_finance_saved_methods_and_pay_time_plans.sql` | finance | `payment_methods`; `payment_attempts.payment_method_id`; `installment_plans.payment_method_id` and `source_obligation_id`      |
| `0699_finance_money_document_links.sql`             | finance | `money_document_links`                                                                                                         |

## Rules kept

- Every table has `organization_id`; references are composite `(organization_id, id)`. Two go
  further: an attempt's and a plan's saved method are referenced by
  `(organization_id, payment_method_id, payer_person_id)` to
  `payment_methods (organization_id, id, owner_person_id)`, so a charge of another person's method
  cannot be stored.
- No card data: `payment_methods_no_card_data` refuses a run of 12 to 19 digits in any text column
  of a saved method, as `payment_attempts.payment_method_ref` already did. Rows are never deleted;
  `removed` is a state with its time.
- One default method per owner (partial unique index). A trigger refuses an attempt whose method
  is not active or whose reference differs from the method's, and removing a method an active plan
  charges.
- A plan has an order or a replaced fee, never both; one plan per replaced fee (unique index); the
  replaced fee must be a person's, of the plan's currency and total, and not itself an
  installment (trigger); the source never changes.
- `money_document_links` is append-only (`forbid_mutation`). `token_hash` must be 64 lower-case
  hex characters and is unique, so a secret cannot be stored in its place; the target columns
  must match the kind (checks).
- Each rule above is proven against the database by `payment-methods-schema.spec.ts`,
  `pay-time-plans.spec.ts` or `money-documents.spec.ts`, not only through the service.

## Notes for the merge

- `0023` replaces the whole capability check list. A parallel lane that widens the same list must
  merge both lists into the later migration.
- `0698` adds nullable columns to `payment_attempts` and `installment_plans`, makes
  `installment_plans.order_id` nullable (a plan chosen when paying has no order; a check requires
  an order or a replaced fee), and replaces `obligations_order_source`: an obligation of an order
  still needs its order, and an installment obligation now needs its plan instead
  (`obligations_installment_source`). A lane that also changes that check must merge the two.
- Link rows are never removed; no retention job exists (DEC-118 may set a period, which needs a
  purge that the `forbid_mutation` trigger currently refuses).
- Person ids on `payment_methods` and `money_document_links` are not rewritten by a person merge.
