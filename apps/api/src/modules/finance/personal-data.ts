import type { PersonalDataMap } from '../../kernel';

/**
 * §4.14, §4.7: payment records are kept (the ledger is never rewritten): amounts, dates, receipt
 * numbers and who the payer record was. Only a name or a contact typed into a description or a
 * reason goes, and saved cards are removed.
 */
export const financePersonalData: PersonalDataMap = {
  module: 'finance',
  text: {
    accounting_export_batches: ['last_error', 'cancel_reason'],
    accounting_export_lines: ['memo'],
    cash_tender_reversals: ['evidence', 'reason'],
    cash_tenders: ['evidence'],
    checkouts: ['failure_details', 'recovery'],
    contribution_requests: ['message', 'cancel_reason'],
    credits: ['reason', 'revoked_reason'],
    installment_plans: ['hold_reason'],
    installments: ['last_failure_reason', 'extension_reason'],
    journal_entries: ['memo'],
    journals: ['description'],
    obligations: ['description', 'status_reason'],
    order_lines: ['description'],
    orders: ['cancel_reason'],
    payment_attempts: ['action_required_payload', 'failure_reason'],
    payment_methods: ['failure_reason'],
    payment_reminders: ['reason'],
    pos_line_approvals: ['reason'],
    pos_returns: ['evidence', 'reason'],
    pos_sale_lines: ['description'],
    pos_sales: ['void_reason'],
    pos_tenders: ['evidence', 'failure_reason'],
    quote_lines: ['description'],
    refund_attempts: ['reason', 'failure_reason'],
    settlement_reconciliations: ['notes', 'accepted_reason'],
  },
  records: [
    {
      table: 'obligations',
      about: `t.debtor_person_id = any ($1) or t.responsible_payer_person_id = any ($1)`,
      copy: {
        title: 'Fees',
        person: 't.debtor_person_id',
        columns: {
          description: 't.description',
          amountMinor: 't.amount_minor',
          paidMinor: 't.allocated_minor',
          currency: 't.currency',
          dueAt: 't.due_at',
          status: 't.status',
        },
      },
    },
    {
      table: 'receipts',
      about: `t.payer_person_id = any ($1)`,
      copy: {
        title: 'Payments',
        columns: {
          receivedAt: 't.received_at',
          amountMinor: 't.amount_minor',
          currency: 't.currency',
        },
      },
    },
    // These belong to the person's payments and do not carry the person's id themselves.
    {
      table: 'refund_attempts',
      about: `exists (select 1 from payment_attempts p where p.organization_id = t.organization_id
                and p.id = t.payment_attempt_id and p.payer_person_id = any ($1))`,
      redact: ['reason', 'failure_reason'],
      copy: {
        title: 'Refunds of card payments',
        columns: {
          returnedAt: 't.resolved_at',
          amountMinor: 't.amount_minor',
          currency: 't.currency',
        },
        rows: `t.status = 'succeeded' and t.reversed_at is null
          and exists (select 1 from payment_attempts p where p.organization_id = t.organization_id
            and p.id = t.payment_attempt_id and p.payer_person_id = any ($1))`,
      },
    },
    {
      table: 'cash_tender_reversals',
      about: `exists (select 1 from cash_tenders c where c.organization_id = t.organization_id
                and c.id = t.cash_tender_id and c.payer_person_id = any ($1))`,
      redact: ['evidence', 'reason'],
      // Without these the copy would say that everything paid at the desk was kept.
      copy: {
        title: 'Desk payments returned or corrected',
        columns: {
          date: 't.reversed_at',
          amountMinor: 't.amount_minor',
          currency: 't.currency',
          what: `case t.kind when 'refund' then 'Money given back'
            when 'returned_check' then 'The bank returned the check'
            else 'Payment entered by mistake and taken back' end`,
        },
      },
    },
    {
      table: 'installments',
      about: `exists (select 1 from installment_plans p where p.organization_id = t.organization_id
                and p.id = t.plan_id and p.payer_person_id = any ($1))`,
      redact: ['last_failure_reason', 'extension_reason'],
    },
    {
      table: 'pos_tenders',
      about: `exists (select 1 from pos_sales s where s.organization_id = t.organization_id
                and s.id = t.sale_id and s.customer_person_id = any ($1))`,
      redact: ['evidence', 'failure_reason'],
    },
    {
      table: 'pos_returns',
      about: `exists (select 1 from pos_sales s where s.organization_id = t.organization_id
                and s.id = t.sale_id and s.customer_person_id = any ($1))`,
      redact: ['evidence', 'reason'],
    },
  ],
  blockers: async (trx, scope) => {
    const people = [...scope.personIds];
    const owed = await trx
      .selectFrom('obligations')
      .select((eb) =>
        eb.fn.coalesce('responsible_payer_person_id', 'debtor_person_id').as('person_id'),
      )
      .distinct()
      .where('organization_id', '=', scope.organizationId)
      .where('status', '=', 'open')
      .where((eb) =>
        eb.or([
          eb('debtor_person_id', 'in', people),
          eb('responsible_payer_person_id', 'in', people),
        ]),
      )
      .execute();
    const paying = await trx
      .selectFrom('payment_attempts')
      .select('payer_person_id as person_id')
      .distinct()
      .where('organization_id', '=', scope.organizationId)
      .where('payer_person_id', 'in', people)
      .where('status', 'in', ['created', 'action_required', 'processing', 'unknown'])
      .execute();
    // Until the bank decides, finance has to answer it with who paid and for what (SPK-PAY-011).
    const disputed = await trx
      .selectFrom('payment_disputes as d')
      .innerJoin('payment_attempts as p', (join) =>
        join
          .onRef('p.organization_id', '=', 'd.organization_id')
          .onRef('p.id', '=', 'd.payment_attempt_id'),
      )
      .select('p.payer_person_id as person_id')
      .distinct()
      .where('d.organization_id', '=', scope.organizationId)
      .where('p.payer_person_id', 'in', people)
      .where('d.resolved_at', 'is', null)
      .execute();
    const refunding = await trx
      .selectFrom('refund_attempts as r')
      .innerJoin('payment_attempts as p', 'p.id', 'r.payment_attempt_id')
      .select('p.payer_person_id as person_id')
      .distinct()
      .where('r.organization_id', '=', scope.organizationId)
      .where('p.payer_person_id', 'in', people)
      .where('r.status', 'in', ['requested', 'processing', 'unknown'])
      .execute();
    const plans = await trx
      .selectFrom('installment_plans')
      .select('payer_person_id as person_id')
      .distinct()
      .where('organization_id', '=', scope.organizationId)
      .where('payer_person_id', 'in', people)
      .where('status', '=', 'active')
      .execute();
    const credit = await trx
      .selectFrom('credits')
      .select('owner_person_id as person_id')
      .distinct()
      .where('organization_id', '=', scope.organizationId)
      .where('owner_person_id', 'in', people)
      .where('status', 'in', ['pending_approval', 'active'])
      .where('remaining_minor', '>', 0)
      .where((eb) => eb.or([eb('expires_at', 'is', null), eb('expires_at', '>', scope.at)]))
      .execute();
    const say = (rows: { person_id: string | null }[], code: string, text: string) =>
      rows.map((r) => ({ code, text, personId: r.person_id }));
    return [
      ...say(
        owed,
        'MONEY_OWED',
        'Money is still owed. Collect it, cancel it or write it off first.',
      ),
      ...say(
        paying,
        'PAYMENT_IN_PROGRESS',
        'A payment has no final answer yet. Wait for it first.',
      ),
      ...say(
        disputed,
        'PAYMENT_DISPUTED',
        'Their bank is still deciding about a card payment. Wait for its answer first.',
      ),
      ...say(
        refunding,
        'REFUND_IN_PROGRESS',
        'A refund has no final answer yet. Wait for it first.',
      ),
      ...say(plans, 'PAYMENT_PLAN', 'A payment plan is running. Finish or cancel it first.'),
      ...say(
        credit,
        'CREDIT_LEFT',
        'They have credit left. Pay it back, or revoke it if they agree.',
      ),
    ];
  },
  end: async (trx, scope) => {
    // The payment provider is asked to forget the card by the sweep that repeats removals.
    await trx
      .updateTable('payment_methods')
      .set((eb) => ({
        status: 'removed',
        is_default: false,
        removed_at: scope.at,
        revision: eb('revision', '+', 1),
      }))
      .where('organization_id', '=', scope.organizationId)
      .where('owner_person_id', 'in', [...scope.personIds])
      .where('status', '=', 'active')
      .execute();
  },
};
