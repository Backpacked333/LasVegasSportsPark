/**
 * SCR-S-48 Import batch and reconciliation: §5.4 (validation seals and verifies the checksum, a
 * mismatch is a validation failure; review needs every exception decided; apply is repeatable and
 * never charges or notifies; abort needs a reason), partial completion per row with reasons,
 * §5.5 four levels with discrepancies never netted and per-area sign-offs (DEC-067), every command
 * with an idempotency key and the expected revision, staged payloads never shown (§4.14), and a
 * protected batch shown as not available. MIG-01: the batch's reconciliation reports listed newest
 * first with the latest one shown, and staged balances with their currency.
 */
import { apiErrorBody, fakeResponse, type FakeHandler } from '@sportspark/api-client/testing';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import {
  BATCH_1,
  MIGRATION_OPERATOR_ACTIONS,
  REPORT_1,
  uuid,
  importBatch,
  importException,
  importRow,
  ok,
  page,
  reconciliationReport,
} from '../../../features/insight-admin/__tests__/fixtures';
import { formatInstant } from '../../../features/insight-admin/format';
import { createTestApp, mePermissions } from '../../../testing/test-app';
import { expectDecisions } from '../../../testing/decisions';
import { findErrorCode } from '../../../testing/error-code';

function app(batch: ReturnType<typeof importBatch>, routes: Record<string, FakeHandler> = {}) {
  return createTestApp({
    routes: {
      'GET /me/permissions': mePermissions({ actions: MIGRATION_OPERATOR_ACTIONS }),
      'GET /import-batches/{id}': ok(batch),
      'GET /import-batches/{id}/rows': page([
        importRow(1),
        importRow(2, {
          plannedOutcome: 'exception',
          reasons: [
            { code: 'AMBIGUOUS_GUARDIAN', message: 'Guardianship is inferred, not documented.' },
          ],
        }),
      ]),
      'GET /import-exceptions': page([]),
      ...routes,
    },
  });
}

const at = `/admin/migration/batches/${BATCH_1}`;

describe('SCR-S-48 ImportBatchScreen', () => {
  it('shows what the batch retains and row outcomes without any staged payload', async () => {
    render(app(importBatch(BATCH_1, 'validated')).at(at));
    const summary = await screen.findByRole('region', { name: /Legacy registration snapshot/ });
    expect(within(summary).getByText('staging-v1.0')).toBeInTheDocument();
    expect(within(summary).getByText('matches the extraction')).toBeInTheDocument();
    expect(
      within(summary).getByText(/Tool: extract-script · Extracted by: migration operator/),
    ).toBeInTheDocument();
    expect(within(summary).queryByText(/extractedBy|[0-9a-f]{64}/)).toBeNull();
    expect(
      within(summary).getByText(/People: 2 · Open obligations: 1 · Open obligations \$25\.00/),
    ).toBeInTheDocument();
    expect(
      within(summary).getByText(/2 created, 0 matched, 0 updated, 0 skipped, 1 exceptions/),
    ).toBeInTheDocument();
    const rows = await screen.findByRole('region', { name: 'Staged rows' });
    expect(within(rows).getByText('P-2')).toBeInTheDocument();
    const reason = within(rows).getByText('Guardianship is inferred, not documented.');
    expect(reason).toHaveAttribute('data-code', 'AMBIGUOUS_GUARDIAN');
    expect(within(rows).queryByText(/AMBIGUOUS_GUARDIAN/)).toBeNull();
    expect(screen.queryByText(/Childname/)).toBeNull();
    expect(screen.queryByText(/2016-05-01/)).toBeNull();
  });

  it('validates with the expected revision and names a checksum mismatch', async () => {
    const user = userEvent.setup();
    const test = app(importBatch(BATCH_1, 'received'), {
      'POST /import-batches/{id}/validate': () =>
        fakeResponse(
          400,
          apiErrorBody('VALIDATION_FAILED', {
            nextAction: 'correct_input',
            message: 'The staged rows do not match the declared checksum.',
            details: {
              code: 'CHECKSUM_MISMATCH',
              declared: 'c'.repeat(64),
              computed: 'f'.repeat(64),
            },
          }),
        ),
    });
    render(test.at(at));
    await user.click(await screen.findByRole('button', { name: 'Validate (seal and dry run)' }));
    expect(
      await screen.findByText(
        /Contents differ: the staged rows do not match the fingerprint the extraction gave/,
      ),
    ).toBeInTheDocument();
    expect(screen.getByText('Validation failure')).toBeInTheDocument();
    const post = test.fake.requests.find((r) => r.route === '/import-batches/{id}/validate');
    expect(post?.body).toEqual({ expectedRevision: 2 });
    expect(post?.headers['idempotency-key']).toMatch(/^key-/);
  });

  it('refuses to complete the review while exceptions are open and lets them be decided', async () => {
    const user = userEvent.setup();
    const test = app(importBatch(BATCH_1, 'validated'), {
      'GET /import-exceptions': page([importException('validation')]),
      'POST /import-batches/{id}/review': () =>
        fakeResponse(
          409,
          apiErrorBody('RESOURCE_CONFLICT', {
            nextAction: 'resolve_conflict',
            message: 'Every import exception must be decided before the review completes.',
            details: { code: 'OPEN_EXCEPTIONS', open: 1 },
          }),
        ),
      'POST /import-exceptions/{id}/decide': ok(
        importException('validation', { status: 'decided', decision: 'reject', revision: 5 }),
      ),
    });
    render(test.at(at));
    await user.click(await screen.findByRole('button', { name: 'Complete the review' }));
    expect(await screen.findByText(/1 review exceptions are still open/)).toBeInTheDocument();

    expect(
      screen.getByRole('link', { name: "Open this batch's exceptions in the review queue" }),
    ).toHaveAttribute('href', `/admin/migration/review?batch=${BATCH_1}`);
    const queue = screen.getByRole('list', { name: 'Review exceptions of this batch' });
    expect(within(queue).getByText(/Review owner: Support operator/)).toBeInTheDocument();
    await user.click(within(queue).getByRole('button', { name: 'Decide Validation error X-3' }));
    const form = screen.getByRole('form', { name: /Decide exception/ });
    // A validation error can only be rejected or deferred.
    expect(within(form).queryByRole('radio', { name: 'Accept' })).toBeNull();
    await user.click(within(form).getByRole('radio', { name: 'Reject' }));
    await user.type(within(form).getByLabelText('Reason (required)'), 'Bad source row');
    await user.click(within(form).getByRole('button', { name: 'Record decision' }));
    await waitFor(() =>
      expect(
        test.fake.requests.find((r) => r.route === '/import-exceptions/{id}/decide')?.body,
      ).toEqual({
        decision: 'reject',
        reason: 'Bad source row',
        expectedRevision: 4,
      }),
    );
  });

  it('MIG-01: accepts an ambiguous balance with the amount finance approved, in minor units of its currency', async () => {
    const user = userEvent.setup();
    const test = app(importBatch(BATCH_1, 'validated'), {
      'GET /import-exceptions': page([importException('ambiguous_balance')]),
      'POST /import-exceptions/{id}/decide': ok(
        importException('ambiguous_balance', { status: 'decided', decision: 'accept' }),
      ),
    });
    render(test.at(at));
    const card = (await screen.findByText('Staged amount -$25.00')).closest('li') as HTMLElement;
    await user.click(within(card).getByRole('button', { name: 'Decide Ambiguous balance X-3' }));
    const form = screen.getByRole('form', { name: /Decide exception/ });
    await user.click(within(form).getByRole('radio', { name: 'Accept' }));
    // The staged balance's currency is on the exception: the amount is entered in its minor
    // units and the amount to be recorded is confirmed, formatted, before sending.
    await user.type(within(form).getByLabelText(/^Approved amount in minor units of USD/), '2400');
    expect(within(form).getByText(/Records amountMinor 2400: \$24\.00/)).toBeInTheDocument();
    await user.type(
      within(form).getByLabelText('Reason (required)'),
      'Finance approved the corrected balance',
    );
    await user.click(within(form).getByRole('button', { name: 'Record decision' }));
    await waitFor(() =>
      expect(
        test.fake.requests.find((r) => r.route === '/import-exceptions/{id}/decide')?.body,
      ).toEqual({
        decision: 'accept',
        reason: 'Finance approved the corrected balance',
        expectedRevision: 4,
        resolution: { amountMinor: 2400 },
      }),
    );
  });

  it('applies a reviewed batch, repeatable and without charges, and reports the outcomes', async () => {
    const user = userEvent.setup();
    let applied = false;
    const test = app(importBatch(BATCH_1, 'reviewed'), {
      'GET /import-batches/{id}': () =>
        fakeResponse(200, importBatch(BATCH_1, applied ? 'applied' : 'reviewed')),
      'POST /import-batches/{id}/apply': () => {
        applied = true;
        return fakeResponse(200, importBatch(BATCH_1, 'applied'));
      },
    });
    render(test.at(at));
    expect(
      await screen.findByText(/no payment is taken and no notice is sent/),
    ).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Apply the batch' }));
    expect(
      await screen.findByText(
        /Batch applied: 2 created, 0 matched, 0 updated, 1 skipped, 0 exceptions/,
      ),
    ).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Reconcile this batch' })).toBeInTheDocument();
    expect(test.fake.requests.find((r) => r.route === '/import-batches/{id}/apply')?.body).toEqual({
      expectedRevision: 2,
    });
  });

  it('aborts only with a reason and the expected revision', async () => {
    const user = userEvent.setup();
    const test = app(importBatch(BATCH_1, 'received'), {
      'POST /import-batches/{id}/abort': ok(importBatch(BATCH_1, 'aborted')),
    });
    render(test.at(at));
    await user.click(await screen.findByRole('button', { name: 'Abort the batch' }));
    await user.click(screen.getByRole('button', { name: 'Confirm abort' }));
    expect(screen.getByText('Enter the reason for aborting this batch.')).toBeInTheDocument();
    await user.type(
      screen.getByLabelText('Reason for aborting (required)'),
      'Wrong source snapshot',
    );
    await user.click(screen.getByRole('button', { name: 'Confirm abort' }));
    await waitFor(() =>
      expect(
        test.fake.requests.find((r) => r.route === '/import-batches/{id}/abort')?.body,
      ).toEqual({
        reason: 'Wrong source snapshot',
        expectedRevision: 2,
      }),
    );
  });

  it('reports a stale revision with Reload', async () => {
    const user = userEvent.setup();
    const test = app(importBatch(BATCH_1, 'validated'), {
      'POST /import-batches/{id}/review': () =>
        fakeResponse(
          409,
          apiErrorBody('STALE_REVISION', {
            nextAction: 'reload_and_retry',
            message: 'The batch changed.',
          }),
        ),
    });
    render(test.at(at));
    await user.click(await screen.findByRole('button', { name: 'Complete the review' }));
    await user.click(await screen.findByRole('button', { name: 'Reload' }));
    await waitFor(() =>
      expect(
        test.fake.requests.filter((r) => r.route === '/import-batches/{id}').length,
      ).toBeGreaterThan(1),
    );
  });

  it('lists the batch exceptions open first and pages them with the cursor', async () => {
    const user = userEvent.setup();
    const test = app(importBatch(BATCH_1, 'validated'), {
      'GET /import-exceptions': (req) =>
        fakeResponse(200, {
          items: [importException('validation', req.query.cursor ? { externalId: 'X-9' } : {})],
          nextCursor: req.query.cursor ? null : 'e-2',
        }),
    });
    render(test.at(at));
    await screen.findByRole('list', { name: 'Review exceptions of this batch' });
    const first = test.fake.requests.find((r) => r.route === '/import-exceptions');
    expect(first?.query).toMatchObject({ batchId: BATCH_1, status: 'open' });
    await user.click(screen.getByRole('button', { name: 'Show more exceptions' }));
    const more = await screen.findByRole('list', { name: 'More review exceptions of this batch' });
    expect(within(more).getByText(/X-9/)).toBeInTheDocument();
    expect(
      test.fake.requests.some((r) => r.route === '/import-exceptions' && r.query.cursor === 'e-2'),
    ).toBe(true);
  });

  it('§5.5: reconciles at four levels, lists discrepancies unnetted and records an area sign-off', async () => {
    const user = userEvent.setup();
    let signed = false;
    const signedReport = reconciliationReport({
      revision: 2,
      approvals: [
        {
          area: 'finance',
          decision: 'approved',
          approverPersonId: '0192f1a0-0000-7000-8000-0000000000dd',
          approverRole: 'finance_operator',
          reason: 'Difference explained by a late refund',
          acknowledgedDiscrepancies: 1,
          decidedAt: '2026-10-24T12:00:00.000Z',
        },
      ],
    });
    const test = app(importBatch(BATCH_1, 'applied'), {
      'POST /import-batches/{id}/reconciliation-reports': {
        status: 201,
        body: reconciliationReport(),
      },
      'GET /import-reconciliation-reports/{id}': () =>
        fakeResponse(200, signed ? signedReport : reconciliationReport()),
      'GET /import-batches/{id}/reconciliation-reports': () =>
        fakeResponse(200, { items: [signed ? signedReport : reconciliationReport()] }),
      'POST /import-reconciliation-reports/{id}/approvals': () => {
        signed = true;
        return fakeResponse(200, signedReport);
      },
    });
    render(test.at(at));
    await user.click(await screen.findByRole('button', { name: 'Reconcile this batch' }));
    const levels = await screen.findByRole('region', { name: 'Reconciliation levels' });
    for (const level of [
      '1. Control totals',
      '2. Record identity',
      '3. Relationships',
      '4. Operational outcomes',
    ]) {
      expect(within(levels).getByRole('rowheader', { name: level })).toBeInTheDocument();
    }
    const discrepancies = screen.getByRole('region', { name: 'Discrepancies' });
    expect(within(discrepancies).getByText('Amount mismatch')).toHaveAttribute(
      'data-code',
      'AMOUNT_MISMATCH',
    );
    expect(within(discrepancies).getByText('-$1.00')).toBeInTheDocument();
    expectDecisions(document.body, 'DEC-067');
    expect(
      screen.getByRole('link', { name: 'Open the reconciliation report' }),
    ).toBeInTheDocument();

    const signOff = screen.getByRole('form', { name: 'Record an area sign-off' });
    await user.selectOptions(within(signOff).getByLabelText('Area (required)'), 'finance');
    await user.click(within(signOff).getByRole('radio', { name: 'Approve' }));
    await user.type(
      within(signOff).getByLabelText('Reason'),
      'Difference explained by a late refund',
    );
    await user.click(within(signOff).getByRole('button', { name: 'Record sign-off' }));
    await waitFor(() =>
      expect(
        test.fake.requests.find((r) => r.route === '/import-reconciliation-reports/{id}/approvals')
          ?.body,
      ).toEqual({
        area: 'finance',
        decision: 'approved',
        expectedRevision: 1,
        reason: 'Difference explained by a late refund',
      }),
    );
    // The confirmed outcome names the result, the decided area leaves the form, and the next
    // sign-off carries the refetched revision.
    expect(await screen.findByText(/Finance approved; sign-off pending/i)).toBeInTheDocument();
    await waitFor(() =>
      expect(
        within(screen.getByRole('form', { name: 'Record an area sign-off' })).queryByRole(
          'option',
          { name: /Finance/ },
        ),
      ).toBeNull(),
    );
    const again = screen.getByRole('form', { name: 'Record an area sign-off' });
    await user.selectOptions(within(again).getByLabelText('Area (required)'), 'identity');
    await user.click(within(again).getByRole('radio', { name: 'Approve' }));
    await user.click(within(again).getByRole('button', { name: 'Record sign-off' }));
    await waitFor(() =>
      expect(
        test.fake.requests.filter(
          (r) => r.route === '/import-reconciliation-reports/{id}/approvals',
        )[1]?.body,
      ).toMatchObject({ area: 'identity', expectedRevision: 2 }),
    );
  });

  it('appends a chunk of rows to a received batch with the expected revision', async () => {
    const user = userEvent.setup();
    const test = app(importBatch(BATCH_1, 'received'), {
      'POST /import-batches/{id}/rows': ok(
        importBatch(BATCH_1, 'received', { rowCount: 4, revision: 3 }),
      ),
    });
    render(test.at(at));
    const input = await screen.findByLabelText('Next chunk of the snapshot');
    const chunk = {
      rows: [{ entityType: 'credit', externalId: 'C-1', payload: { amountMinor: 500 } }],
    };
    await user.upload(
      input,
      new File([JSON.stringify(chunk)], 'chunk-2.json', { type: 'application/json' }),
    );
    expect(await screen.findByText('1 rows, 0 CSV documents ready to append')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Append chunk' }));
    expect(await screen.findByText('Chunk staged: the batch holds 4 rows')).toBeInTheDocument();
    const post = test.fake.requests.find(
      (r) => r.route === '/import-batches/{id}/rows' && r.method === 'POST',
    );
    expect(post?.body).toEqual({ rows: chunk.rows, csv: [], expectedRevision: 2 });
    expect(post?.headers['idempotency-key']).toMatch(/^key-/);
  });

  it('shows a batch the viewer may not see as not available', async () => {
    render(
      createTestApp({
        routes: {
          'GET /import-batches/{id}': () =>
            fakeResponse(
              404,
              apiErrorBody('NOT_FOUND', {
                nextAction: 'verify_reference',
                message: 'import batch not found',
              }),
            ),
        },
      }).at(at),
    );
    expect(await screen.findByTestId('state-unavailable')).toHaveTextContent('Not available');
    expect(screen.queryByText(/import batch not found/)).toBeNull();
  });

  it('MIG-01: lists the batch reconciliation reports newest first and shows the latest', async () => {
    const OLDER = uuid(602);
    const test = app(importBatch(BATCH_1, 'applied', { latestReconciliationReportId: REPORT_1 }), {
      'GET /import-batches/{id}/reconciliation-reports': ok({
        items: [
          reconciliationReport(),
          reconciliationReport({
            id: OLDER,
            generatedAt: '2026-10-22T08:00:00.000Z',
            approvalStatus: 'superseded',
            supersededByReportId: REPORT_1,
            status: 'discrepancy',
            discrepancyCount: 2,
          }),
        ],
      }),
      'GET /import-reconciliation-reports/{id}': ok(reconciliationReport()),
    });
    render(test.at(at));
    const list = await screen.findByRole('list', { name: 'Reconciliation reports of this batch' });
    const [latest, older] = within(list).getAllByRole('listitem') as HTMLElement[];
    expect(within(latest!).getByText('latest')).toBeInTheDocument();
    expect(within(latest!).getByText('sign-off pending')).toBeInTheDocument();
    expect(within(older!).getByText('sign-off superseded')).toBeInTheDocument();
    expect(within(older!).getByText(/superseded by a later report/)).toBeInTheDocument();
    expect(
      within(older!).getByRole('link', {
        name: `Reconciliation report of ${formatInstant('2026-10-22T08:00:00.000Z')}`,
      }),
    ).toHaveAttribute('href', `/admin/migration/reconciliation/${OLDER}`);
    // The latest report is shown with its levels and sign-off form without generating a new one.
    expect(
      await screen.findByRole('region', { name: 'Reconciliation levels' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('form', { name: 'Record an area sign-off' })).toBeInTheDocument();
    expect(
      test.fake.requests.some(
        (r) => r.method === 'POST' && r.route === '/import-batches/{id}/reconciliation-reports',
      ),
    ).toBe(false);
  });

  it('SPK-UX-005: offers each next step only when GET /v1/me/permissions lists its action', async () => {
    // A support operator reads batches and decides exceptions, but does not validate, stage or abort.
    const test = app(importBatch(BATCH_1, 'received'), {
      'GET /me/permissions': mePermissions({
        staffRoles: ['support_operator'],
        actions: [
          'migration.read_batch',
          'migration.read_exceptions',
          'migration.decide_exception',
        ],
      }),
      'GET /import-exceptions': page([importException('ambiguous_relationship')]),
    });
    render(test.at(at));
    expect(
      await screen.findByText('Validating this batch is not available to you.'),
    ).toBeInTheDocument();
    expect(screen.getByText('Appending a chunk is not available to you.')).toBeInTheDocument();
    expect(screen.getByText('Aborting this batch is not available to you.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Validate (seal and dry run)' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Append chunk' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Abort the batch' })).toBeNull();
    const queue = await screen.findByRole('list', { name: 'Review exceptions of this batch' });
    expect(
      within(queue).getByRole('button', { name: 'Decide Ambiguous relationship X-3' }),
    ).toBeInTheDocument();
    expect(test.fake.requests.some((r) => r.method === 'POST')).toBe(false);
  });

  it('a reviewed batch: apply and abort are offered only to an operator', async () => {
    render(
      app(importBatch(BATCH_1, 'reviewed'), {
        'GET /me/permissions': mePermissions({
          staffRoles: ['finance_operator'],
          actions: ['migration.read_batch', 'migration.reconcile'],
        }),
      }).at(at),
    );
    expect(
      await screen.findByText('Applying this batch is not available to you.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Apply the batch' })).toBeNull();
  });

  it('shows a failed permissions read with its code and Try again, and offers no step', async () => {
    render(
      app(importBatch(BATCH_1, 'validated'), {
        'GET /me/permissions': () =>
          fakeResponse(500, apiErrorBody('INTERNAL_ERROR', { message: 'Try again later.' })),
      }).at(at),
    );
    expect(await findErrorCode(document.body, 'INTERNAL_ERROR')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Try again' }).length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: 'Complete the review' })).toBeNull();
  });

  it('still shows the API refusal (ACCESS_DENIED) of an offered step with its message', async () => {
    const user = userEvent.setup();
    render(
      app(importBatch(BATCH_1, 'received'), {
        'POST /import-batches/{id}/validate': () =>
          fakeResponse(
            403,
            apiErrorBody('ACCESS_DENIED', {
              message: 'You are not permitted to perform this action.',
              nextAction: 'contact_support_or_request_access',
            }),
          ),
      }).at(at),
    );
    await user.click(await screen.findByRole('button', { name: 'Validate (seal and dry run)' }));
    expect(await screen.findByText('Not available to you')).toBeInTheDocument();
    expect(screen.getByText('You are not permitted to perform this action.')).toBeInTheDocument();
  });

  it('says there is no reconciliation report yet for an applied batch, without a read', async () => {
    const test = app(importBatch(BATCH_1, 'applied'));
    render(test.at(at));
    expect(
      await screen.findByText('No reconciliation report yet for this batch.'),
    ).toBeInTheDocument();
    expect(
      test.fake.requests.some((r) => r.route === '/import-batches/{id}/reconciliation-reports'),
    ).toBe(false);
  });
});
