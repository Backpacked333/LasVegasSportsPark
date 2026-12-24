/**
 * SCR-S-02 Exception detail (SPK-UX-006, §4.9, SPK-UX-008): the lifecycle verbs the API lists, each
 * with the expected revision and one idempotency key per intent; resolve and close need a note;
 * STALE_REVISION offers Reload and keeps the note; the affected record's own state is shown and a
 * record in recovery says so; a protected NOT_FOUND is not available; offline is read-only.
 * The affected record's state is read from its owning module for every type with a read (stage 3
 * added bookings, refunds, register sessions and more); a failed read shows its code and a retry;
 * the exception's audit history is offered only to roles that may read the audit log.
 */
import { apiErrorBody, fakeResponse } from '@sportspark/api-client/testing';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { FACILITY_A, createTestApp, mePermissions } from '../../../testing/test-app';
import {
  EXCEPTION_ID,
  PAYMENT_ID,
  auditPage,
  lifecycleActions,
  operationalException,
  paymentAttempt,
} from './fixtures';
import { cashTender } from '../../../features/registration-finance/__tests__/fixtures';
import { findErrorCode, queryErrorCode } from '../../../testing/error-code';

const BOOKING_ID = '0192f1a0-0000-7000-8000-0000000000f1';
const REFUND_ID = '0192f1a0-0000-7000-8000-0000000000f2';

const PATH = `/today/exceptions/${EXCEPTION_ID}`;

function routes(overrides: Record<string, unknown> = {}) {
  return {
    'GET /exceptions/{id}': { status: 200, body: operationalException(overrides) },
    'GET /payments/{id}': { status: 200, body: paymentAttempt('unknown') },
  };
}

describe('SCR-S-02 ExceptionDetailScreen', () => {
  it('SPK-UX-006: shows severity, owner, deadline, history and the affected record’s own state, its kind said once (tour issue 3-6)', async () => {
    const app = createTestApp({ routes: routes() });
    render(app.at(PATH));
    expect(
      await screen.findByRole('heading', { name: 'Payment outcome unknown for checkout' }),
    ).toBeInTheDocument();
    expect(screen.getByText('Severity: critical')).toBeInTheDocument();
    expect(screen.getByText('Status: open')).toBeInTheDocument();
    const facts = screen.getByLabelText('Exception details');
    // Codes in words (tour issue 4): the queue id "finance" reads as "Finance".
    expect(within(facts).getByText('Finance')).toBeInTheDocument();
    expect(within(facts).getByText('Payment outcome unknown')).toBeInTheDocument();
    const affected = screen.getByRole('region', { name: 'Affected record' });
    // The record's kind in words; its id is kept on the element for support, never shown
    // (tour issue 2-6).
    expect(within(affected).getByText('Payment attempt')).toHaveAttribute(
      'data-record-id',
      PAYMENT_ID,
    );
    expect(within(affected).queryByText(PAYMENT_ID)).toBeNull();
    // The payment attempt's state comes from finance, beside the exception.
    expect(await within(affected).findByText('Unknown')).toBeInTheDocument();
    // Tour issue 3-6 (SPK-UX-010): the kind is said once, by the reference; the state line does
    // not repeat it as a label with nothing after it ("Payment attempt: ").
    expect(within(affected).getByTestId('affected-record-state')).not.toHaveTextContent(
      'Payment attempt:',
    );
    expect(within(affected).getAllByText(/Payment attempt/)).toHaveLength(1);
    expect(
      within(affected).getByText(/closing or resolving here does not change that/),
    ).toBeInTheDocument();
    const history = screen.getByRole('list', { name: 'Resolution history' });
    expect(within(history).getByText(/Opened by the system/)).toBeInTheDocument();
    expect(
      screen.getByText('Closing does not mark the affected payment, booking or delivery resolved.'),
    ).toBeInTheDocument();
  });

  it('acknowledges with the expected revision and names the resulting state', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...routes(),
        'POST /exceptions/{id}/acknowledge': {
          status: 200,
          body: operationalException({ status: 'acknowledged', revision: 5 }),
        },
      },
    });
    render(app.at(PATH));
    await user.click(await screen.findByRole('button', { name: 'Acknowledge' }));
    expect(await screen.findByText('Exception acknowledged.')).toBeInTheDocument();
    const ack = app.fake.requests.find((r) => r.route === '/exceptions/{id}/acknowledge');
    expect(ack?.body).toEqual({ expectedRevision: 4 });
    expect(ack?.headers['idempotency-key']).toMatch(/^key-/);
  });

  it('requires a resolution note before resolving, then sends it as the reason', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...routes(),
        'POST /exceptions/{id}/resolve': {
          status: 200,
          body: operationalException({ status: 'resolved', revision: 5 }),
        },
      },
    });
    render(app.at(PATH));
    await user.click(await screen.findByRole('button', { name: 'Mark resolved' }));
    expect(
      screen.getByText('Write what was done, so the resolution history explains it.'),
    ).toBeInTheDocument();
    expect(screen.getByLabelText(/Resolution note/)).toHaveAttribute('aria-invalid', 'true');
    expect(app.fake.requests.some((r) => r.route === '/exceptions/{id}/resolve')).toBe(false);
    await user.type(screen.getByLabelText(/Resolution note/), 'Provider confirmed the payment');
    await user.click(screen.getByRole('button', { name: 'Mark resolved' }));
    expect(await screen.findByText('Exception marked resolved.')).toBeInTheDocument();
    const resolve = app.fake.requests.find((r) => r.route === '/exceptions/{id}/resolve');
    expect(resolve?.body).toEqual({
      expectedRevision: 4,
      reason: 'Provider confirmed the payment',
    });
  });

  it('SPK-UX-006 (walkthrough issue 6): resolving reads the rail counts again, so back on Today the open-issues count is not the old one', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...routes(),
        'GET /me/attention': {
          status: 200,
          body: { computedAt: '2026-10-24T12:00:00.000Z', cap: 99, areas: [] },
        },
        'POST /exceptions/{id}/resolve': {
          status: 200,
          body: operationalException({ status: 'resolved', revision: 5 }),
        },
      },
    });
    render(app.at(PATH));
    await waitFor(() =>
      expect(app.fake.requests.some((r) => r.route === '/me/attention')).toBe(true),
    );
    const before = app.fake.requests.filter((r) => r.route === '/me/attention').length;
    await user.type(await screen.findByLabelText(/Resolution note/), 'Refund settled by hand');
    await user.click(screen.getByRole('button', { name: 'Mark resolved' }));
    await screen.findByText('Exception marked resolved.');
    await waitFor(() =>
      expect(app.fake.requests.filter((r) => r.route === '/me/attention').length).toBeGreaterThan(
        before,
      ),
    );
  });

  it('reports STALE_REVISION on close with "Reload", which re-reads the exception and keeps the note', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...routes(),
        'POST /exceptions/{id}/close': () =>
          fakeResponse(409, apiErrorBody('STALE_REVISION', { nextAction: 'reload_and_retry' })),
      },
    });
    render(app.at(PATH));
    await user.type(await screen.findByLabelText(/Resolution note/), 'Duplicate of another');
    await user.click(screen.getByRole('button', { name: 'Close' }));
    expect(await findErrorCode(document.body, 'STALE_REVISION')).toBeInTheDocument();
    const reads = app.fake.requests.filter((r) => r.route === '/exceptions/{id}').length;
    await user.click(screen.getByRole('button', { name: 'Reload' }));
    await waitFor(() =>
      expect(app.fake.requests.filter((r) => r.route === '/exceptions/{id}').length).toBe(
        reads + 1,
      ),
    );
    expect(screen.getByLabelText(/Resolution note/)).toHaveValue('Duplicate of another');
  });

  it('retries the same intent with the same idempotency key after a retryable failure', async () => {
    const user = userEvent.setup();
    let calls = 0;
    const app = createTestApp({
      routes: {
        ...routes(),
        'POST /exceptions/{id}/acknowledge': () => {
          calls += 1;
          return calls === 1
            ? fakeResponse(
                503,
                apiErrorBody('INTEGRATION_UNAVAILABLE', { nextAction: 'retry_later' }),
              )
            : fakeResponse(200, operationalException({ status: 'acknowledged', revision: 5 }));
        },
      },
    });
    render(app.at(PATH));
    await user.click(await screen.findByRole('button', { name: 'Acknowledge' }));
    expect(await findErrorCode(document.body, 'INTEGRATION_UNAVAILABLE')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Exception acknowledged.')).toBeInTheDocument();
    const keys = app.fake.requests
      .filter((r) => r.route === '/exceptions/{id}/acknowledge')
      .map((r) => r.headers['idempotency-key']);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
  });

  it('shows ACCESS_DENIED on a command as not available to you, with the missing scope', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...routes(),
        'POST /exceptions/{id}/acknowledge': () =>
          fakeResponse(
            403,
            apiErrorBody('ACCESS_DENIED', {
              message: 'This exception belongs to a queue outside your scope.',
            }),
          ),
      },
    });
    render(app.at(PATH));
    await user.click(await screen.findByRole('button', { name: 'Acknowledge' }));
    expect(await screen.findByText('Not available to you')).toBeInTheDocument();
    expect(screen.getByText(/a queue outside your scope/)).toBeInTheDocument();
  });

  it('K-10, SUP-01: offers the lifecycle a queue owner holds through exceptions.manage_own_queue, and links the domain step', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...routes({
          ownerQueue: 'finance_operator',
          nextActions: [
            {
              action: 'finance.reconcile_payment',
              verb: 'open',
              label: 'Reconcile the payment with the provider',
              method: 'POST',
              href: `/v1/payments/${PAYMENT_ID}/reconcile`,
            },
            ...lifecycleActions('exceptions.manage_own_queue', ['resolve', 'close']),
          ],
        }),
        'POST /exceptions/{id}/resolve': {
          status: 200,
          body: operationalException({ status: 'resolved', revision: 5 }),
        },
      },
    });
    render(app.at(PATH));
    expect(await screen.findByRole('button', { name: 'Mark resolved' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Close' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Acknowledge' })).toBeNull();
    const next = screen.getByRole('region', { name: 'Next permitted actions' });
    expect(
      within(next).getByRole('link', { name: 'Reconcile the payment with the provider' }),
    ).toHaveAttribute('href', `/finance/payments/${PAYMENT_ID}`);
    // The lifecycle steps are buttons, never listed as domain actions.
    expect(within(next).queryByText('exceptions.manage_own_queue')).toBeNull();
    await user.type(screen.getByLabelText(/Resolution note/), 'Provider confirmed the charge');
    await user.click(screen.getByRole('button', { name: 'Mark resolved' }));
    expect(await screen.findByText('Exception marked resolved.')).toBeInTheDocument();
    const resolve = app.fake.requests.find((r) => r.route === '/exceptions/{id}/resolve');
    expect(resolve?.body).toEqual({ expectedRevision: 4, reason: 'Provider confirmed the charge' });
  });

  it('tour issue 4 (SPK-UX-010, SPK-SCHED-008): an organization-wide exception names its category, owner and steps in words, and its times are in the facility zone', async () => {
    const app = createTestApp({
      routes: routes({
        facilityId: null,
        category: 'enrollment.cancellation_consequence_pending',
        title: 'Cancellation accepted with a refund of $80.00 to settle',
        ownerQueue: 'finance_operator',
        // 06:15 UTC is 23:15 the evening before in Los Angeles (PDT).
        openedAt: '2026-10-24T06:15:00.000Z',
        history: [
          {
            at: '2026-10-24T06:15:00.000Z',
            action: 'exceptions.opened',
            actorLabel: 'system',
            reason: null,
          },
        ],
        nextActions: [
          {
            action: 'finance.reconcile_payment',
            verb: 'open',
            label: 'Reconcile the payment with the provider',
            method: 'POST',
            href: `/v1/payments/${PAYMENT_ID}/reconcile`,
          },
        ],
      }),
    });
    render(app.at(PATH));
    const facts = await screen.findByLabelText('Exception details');
    expect(within(facts).getByText('Cancellation money to settle')).toBeInTheDocument();
    expect(within(facts).getByText('Finance operator')).toBeInTheDocument();
    expect(within(facts).getByText('Whole organization')).toBeInTheDocument();
    expect(within(facts).getByText(/Oct 23.*11:15.*PDT/)).toBeInTheDocument();
    const history = screen.getByRole('list', { name: 'Resolution history' });
    expect(history).toHaveTextContent(/Oct 23.*11:15.*PDT: Opened by the system/);
    const page = screen
      .getByRole('region', { name: 'Next permitted actions' })
      .closest('.exception');
    for (const code of [
      'enrollment.cancellation_consequence_pending',
      'finance_operator',
      'finance.reconcile_payment',
      'exceptions.opened',
      'UTC',
    ]) {
      expect(page).not.toHaveTextContent(code);
    }
  });

  it('offers no workflow buttons when the API lists none for the viewer', async () => {
    const app = createTestApp({ routes: routes({ nextActions: [] }) });
    render(app.at(PATH));
    expect(
      await screen.findByText(/Acknowledging, resolving and closing it are not available to you/),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Acknowledge' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Close' })).toBeNull();
  });

  it('shows a protected NOT_FOUND as not available, without any exception details', async () => {
    const app = createTestApp({
      routes: {
        'GET /exceptions/{id}': () =>
          fakeResponse(404, apiErrorBody('NOT_FOUND', { nextAction: 'verify_reference' })),
      },
    });
    render(app.at(PATH));
    expect(await screen.findByText('Not available')).toBeInTheDocument();
    expect(screen.queryByText(/NOT_FOUND/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Acknowledge' })).toBeNull();
  });

  it('is read-only offline', async () => {
    const app = createTestApp({ routes: routes() });
    render(app.at(PATH));
    await screen.findByRole('button', { name: 'Acknowledge' });
    act(() => app.connectivity.set(false));
    expect(
      await screen.findByText('Offline: this exception is read-only until you reconnect.'),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Acknowledge' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Close' })).toBeDisabled();
  });

  it('SPK-UX-006: shows the state of a booking or refund the exception affects, read from its owning module', async () => {
    const app = createTestApp({
      routes: {
        'GET /exceptions/{id}': {
          status: 200,
          body: operationalException({
            category: 'enrollment.booking_hold_expired',
            affected: { type: 'booking', id: BOOKING_ID },
          }),
        },
        'GET /bookings/{id}': { status: 200, body: { id: BOOKING_ID, status: 'expired' } },
      },
    });
    render(app.at(PATH));
    const affected = await screen.findByRole('region', { name: 'Affected record' });
    expect(await within(affected).findByText('Expired')).toBeInTheDocument();
    expect(within(affected).getAllByText(/^Booking/).length).toBeGreaterThan(0);
    expect(app.fake.requests.find((r) => r.route === '/bookings/{id}')?.params).toEqual({
      id: BOOKING_ID,
    });

    const refund = createTestApp({
      routes: {
        'GET /exceptions/{id}': {
          status: 200,
          body: operationalException({ affected: { type: 'refund_attempt', id: REFUND_ID } }),
        },
        'GET /refunds/{id}': { status: 200, body: { id: REFUND_ID, status: 'unknown' } },
      },
    });
    render(refund.at(PATH));
    expect((await screen.findAllByText('Unknown')).length).toBeGreaterThan(0);
  });

  it('a failed read of the affected record shows its code and a retry; a denied one is not available', async () => {
    const user = userEvent.setup();
    let fail = true;
    const app = createTestApp({
      routes: {
        'GET /exceptions/{id}': { status: 200, body: operationalException() },
        'GET /payments/{id}': () =>
          fail
            ? fakeResponse(
                503,
                apiErrorBody('INTEGRATION_UNAVAILABLE', { nextAction: 'retry_later' }),
              )
            : fakeResponse(404, apiErrorBody('NOT_FOUND')),
      },
    });
    render(app.at(PATH));
    const affected = await screen.findByRole('region', { name: 'Affected record' });
    // The code stays on the element for support; the words say what happened.
    expect(await within(affected).findByText(/state could not be read\./)).toHaveAttribute(
      'data-code',
      'INTEGRATION_UNAVAILABLE',
    );
    fail = false;
    await user.click(
      within(affected).getByRole('button', { name: 'Read the payment attempt again' }),
    );
    expect(
      await within(affected).findByText('Its current state is not available to you here.'),
    ).toBeInTheDocument();
  });

  it('a record type without a read says its state is kept by its owning module', async () => {
    const app = createTestApp({
      routes: {
        'GET /exceptions/{id}': {
          status: 200,
          body: operationalException({
            affected: { type: 'delivery_attempt', id: '0192f1a0-0000-7000-8000-0000000000f3' },
          }),
        },
      },
    });
    render(app.at(PATH));
    expect(
      await screen.findByText('Its state is kept by its owning module; open it there.'),
    ).toBeInTheDocument();
    expect(app.fake.requests.some((r) => r.path.startsWith('/delivery-attempts'))).toBe(false);
  });

  describe('SPK-AT-028 / §5.8: recovery mode after a restore is lifted on the site', () => {
    const recovery = {
      category: 'reliability.recovery_mode',
      severity: 'critical',
      title: 'Recovery after restore backup-1: financial commands paused',
      affected: null,
      ownerQueue: 'general_manager',
      details: { restoreReference: 'backup-1' },
    };
    const status = (blockers: unknown[]) => ({
      status: 200,
      body: {
        active: true,
        restoreReference: 'backup-1',
        enteredAt: '2026-10-24T12:00:00.000Z',
        exceptionId: EXCEPTION_ID,
        blockers,
      },
    });
    const manager = mePermissions({
      staffRoles: ['general_manager'],
      actions: ['operations.resume_after_recovery'],
    });

    it('says what is left to settle, with the screen that settles it, and offers no resume yet', async () => {
      const app = createTestApp({
        routes: {
          ...routes(recovery),
          'GET /me/permissions': manager,
          'GET /recovery': status([
            {
              check: 'finance.provider_facts',
              code: 'payment_outcomes_unresolved',
              message: 'raw',
              count: 2,
            },
            {
              check: 'finance.provider_facts',
              code: 'processor_settlement_missing',
              message: 'raw (POST /v1/settlement-reconciliations)',
            },
          ]),
        },
      });
      render(app.at(PATH));
      const panel = await screen.findByRole('region', { name: 'Resume normal operation' });
      const left = await within(panel).findByRole('list', { name: 'Still to settle' });
      expect(left).toHaveTextContent('Payments whose outcome is not known yet. (2)');
      expect(within(left).getByRole('link', { name: 'Open payments' })).toHaveAttribute(
        'href',
        '/finance/payments?view=attempts',
      );
      expect(within(left).getByRole('link', { name: 'Open reconciliation' })).toHaveAttribute(
        'href',
        '/finance/reconciliation',
      );
      expect(left).not.toHaveTextContent('/v1/');
      expect(within(panel).queryByRole('button', { name: 'Resume normal operation' })).toBeNull();
    });

    it('names each card processor whose total is missing (SPK-PAY-010)', async () => {
      const missing = (processor: string) => ({
        check: 'finance.provider_facts',
        code: 'processor_settlement_missing',
        message: 'raw',
        processor,
      });
      const app = createTestApp({
        routes: {
          ...routes(recovery),
          'GET /me/permissions': manager,
          'GET /recovery': status([missing('first-cards'), missing('second-cards')]),
        },
      });
      render(app.at(PATH));
      const left = await screen.findByRole('list', { name: 'Still to settle' });
      expect(within(left).getAllByRole('listitem')).toHaveLength(2);
      expect(left).toHaveTextContent(/with the processor "first-cards"/);
      expect(left).toHaveTextContent(/with the processor "second-cards"/);
      expect(within(left).getAllByRole('link', { name: 'Open reconciliation' })).toHaveLength(2);
    });

    it('the general manager resumes with a reason once everything is settled', async () => {
      const user = userEvent.setup();
      const app = createTestApp({
        routes: {
          ...routes(recovery),
          'GET /me/permissions': manager,
          'GET /recovery': status([]),
          'POST /recovery/resume': {
            status: 200,
            body: {
              active: false,
              restoreReference: null,
              enteredAt: null,
              exceptionId: null,
              blockers: [],
            },
          },
        },
      });
      render(app.at(PATH));
      const panel = await screen.findByRole('region', { name: 'Resume normal operation' });
      const button = await within(panel).findByRole('button', { name: 'Resume normal operation' });
      await user.click(button);
      expect(within(panel).getByText(/Say what was compared and by whom; the/)).toBeInTheDocument();
      expect(app.fake.requests.some((r) => r.route === '/recovery/resume')).toBe(false);
      await user.type(within(panel).getByLabelText(/Reason to resume/), 'Paper list compared');
      await user.click(button);
      expect(
        await screen.findByText('Normal operation has resumed. Payments work again.'),
      ).toBeInTheDocument();
      const sent = app.fake.requests.find((r) => r.route === '/recovery/resume');
      expect(sent?.body).toEqual({ reason: 'Paper list compared' });
      expect(sent?.headers['idempotency-key']).toMatch(/^key-/);
    });

    it('a payment that turned up meanwhile: the refusal says what is left, with its link', async () => {
      const user = userEvent.setup();
      let found = false;
      const app = createTestApp({
        routes: {
          ...routes(recovery),
          'GET /me/permissions': manager,
          'GET /recovery': () =>
            fakeResponse(
              200,
              status(
                found
                  ? [
                      {
                        check: 'finance.provider_facts',
                        code: 'processor_settlement_discrepancy',
                        message: 'raw',
                      },
                    ]
                  : [],
              ).body,
            ),
          'POST /recovery/resume': () => {
            found = true;
            return fakeResponse(
              409,
              apiErrorBody('RESOURCE_CONFLICT', {
                message: 'External facts are not reconciled since the restore yet.',
                details: { code: 'recovery_reconciliation_incomplete', blockers: [] },
              }),
            );
          },
        },
      });
      render(app.at(PATH));
      const panel = await screen.findByRole('region', { name: 'Resume normal operation' });
      await user.type(await within(panel).findByLabelText(/Reason to resume/), 'Compared');
      await user.click(within(panel).getByRole('button', { name: 'Resume normal operation' }));
      const left = await within(panel).findByRole('list', { name: 'Still to settle' });
      expect(left).toHaveTextContent('The card processor’s total differs');
      expect(within(panel).queryByRole('button', { name: 'Resume normal operation' })).toBeNull();
      expect(screen.queryByText(/Payments work again/)).toBeNull();
    });

    it('§4.9: no answer, then Try again: the same request with the same key, whatever was typed since', async () => {
      const user = userEvent.setup();
      let tries = 0;
      const app = createTestApp({
        routes: {
          ...routes(recovery),
          'GET /me/permissions': manager,
          'GET /recovery': status([]),
          'POST /recovery/resume': () => {
            tries += 1;
            return tries === 1
              ? fakeResponse(500, apiErrorBody('INTERNAL_ERROR'))
              : fakeResponse(200, {
                  active: false,
                  restoreReference: null,
                  enteredAt: null,
                  exceptionId: null,
                  blockers: [],
                });
          },
        },
      });
      render(app.at(PATH));
      const panel = await screen.findByRole('region', { name: 'Resume normal operation' });
      const reason = await within(panel).findByLabelText(/Reason to resume/);
      await user.type(reason, 'Compared');
      await user.click(within(panel).getByRole('button', { name: 'Resume normal operation' }));
      const retry = await within(panel).findByRole('button', { name: 'Try again' });
      await user.type(reason, ' twice');
      await user.click(retry);
      expect(
        await screen.findByText('Normal operation has resumed. Payments work again.'),
      ).toBeInTheDocument();
      const [first, second] = app.fake.requests.filter((r) => r.route === '/recovery/resume');
      expect(second?.body).toEqual(first?.body);
      expect(second?.headers['idempotency-key']).toBe(first?.headers['idempotency-key']);
    });

    it('another role reads the state and who can resume; other exceptions show no such panel', async () => {
      const app = createTestApp({
        routes: {
          ...routes(recovery),
          'GET /me/permissions': mePermissions({ staffRoles: ['system_administrator'] }),
          'GET /recovery': status([]),
        },
      });
      const view = render(app.at(PATH));
      const panel = await screen.findByRole('region', { name: 'Resume normal operation' });
      expect(
        await within(panel).findByText(
          'Everything is settled. The general manager can resume now.',
        ),
      ).toBeInTheDocument();
      expect(within(panel).queryByRole('button', { name: 'Resume normal operation' })).toBeNull();
      view.unmount();

      const other = createTestApp({
        routes: { ...routes(), 'GET /me/permissions': manager },
      });
      render(other.at(PATH));
      await screen.findByRole('heading', { name: 'Payment outcome unknown for checkout' });
      expect(screen.queryByRole('region', { name: 'Resume normal operation' })).toBeNull();
      expect(other.fake.requests.some((r) => r.route === '/recovery')).toBe(false);
    });
  });

  describe('R3-OPERATIONS-03: a dead letter is replayed, not marked resolved by hand', () => {
    const OUTBOX_EVENT_ID = '0192f1a0-0000-7000-8000-0000000000d1';
    const INBOX_EVENT_ID = '0192f1a0-0000-7000-8000-0000000000d2';
    const outboxDeadLetter = {
      category: 'reliability.outbox_dead_letter',
      severity: 'high',
      title:
        'Follow-up for enrollment.enrollment_confirmed could not be delivered after 8 attempts',
      affected: { type: 'enrollment', id: BOOKING_ID },
      ownerQueue: 'program_manager',
      details: { eventId: OUTBOX_EVENT_ID, eventType: 'enrollment.enrollment_confirmed' },
    };
    const replayed = (source: 'outbox' | 'inbox', id: string) => ({
      status: 200,
      body: {
        id,
        source,
        status: 'pending',
        attempts: 0,
        availableAt: '2026-10-24T12:00:00.000Z',
        replayCount: 1,
        replayedAt: '2026-10-24T12:00:00.000Z',
        exceptionId: EXCEPTION_ID,
      },
    });

    it('§5.11: the queue owner replays an outbox dead letter with a reason; the exception waits for the replay to settle', async () => {
      const user = userEvent.setup();
      const app = createTestApp({
        routes: {
          ...routes(outboxDeadLetter),
          'GET /me/permissions': mePermissions({
            staffRoles: ['program_manager'],
            actions: ['core.replay_own_dead_letter'],
          }),
          'POST /outbox-events/{id}/replay': replayed('outbox', OUTBOX_EVENT_ID),
        },
      });
      render(app.at(PATH));
      const panel = await screen.findByRole('region', { name: 'Replay the event' });
      await user.click(within(panel).getByRole('button', { name: 'Replay' }));
      expect(
        within(panel).getByText(
          'Say what fixed the cause; the reason is kept in the audit record.',
        ),
      ).toBeInTheDocument();
      expect(app.fake.requests.some((r) => r.route === '/outbox-events/{id}/replay')).toBe(false);
      await user.type(within(panel).getByLabelText(/Replay reason/), 'Template fixed in 1.4.2');
      await user.click(within(panel).getByRole('button', { name: 'Replay' }));
      expect(
        await within(panel).findByText(
          'Event sent back to the worker (replay 1). Now pending. The exception is resolved when it settles.',
        ),
      ).toBeInTheDocument();
      const replay = app.fake.requests.find((r) => r.route === '/outbox-events/{id}/replay');
      expect(replay?.params).toEqual({ id: OUTBOX_EVENT_ID });
      expect(replay?.body).toEqual({ reason: 'Template fixed in 1.4.2' });
      expect(replay?.headers['idempotency-key']).toMatch(/^key-/);
    });

    it('§5.11: an inbox dead letter replays its provider event, the affected record', async () => {
      const user = userEvent.setup();
      const app = createTestApp({
        routes: {
          ...routes({
            category: 'reliability.inbox_dead_letter',
            severity: 'high',
            title: 'Provider event payments/charge.updated could not be processed',
            affected: { type: 'inbox_event', id: INBOX_EVENT_ID },
            ownerQueue: 'system_administrator',
            details: { failures: ['finance.provider_event: boom'] },
          }),
          'GET /me/permissions': mePermissions({ actions: ['core.replay_dead_letter'] }),
          'POST /provider-events/{id}/replay': replayed('inbox', INBOX_EVENT_ID),
        },
      });
      render(app.at(PATH));
      const panel = await screen.findByRole('region', { name: 'Replay the event' });
      await user.type(within(panel).getByLabelText(/Replay reason/), 'Provider outage over');
      await user.click(within(panel).getByRole('button', { name: 'Replay' }));
      await within(panel).findByText(/Event sent back to the worker \(replay 1\)/);
      const replay = app.fake.requests.find((r) => r.route === '/provider-events/{id}/replay');
      expect(replay?.params).toEqual({ id: INBOX_EVENT_ID });
      expect(replay?.body).toEqual({ reason: 'Provider outage over' });
    });

    it('offers no Replay to a role that owns another queue, nor on other exceptions', async () => {
      const app = createTestApp({
        routes: {
          ...routes(outboxDeadLetter),
          'GET /me/permissions': mePermissions({
            staffRoles: ['front_desk'],
            actions: ['core.replay_own_dead_letter'],
          }),
        },
      });
      render(app.at(PATH));
      await screen.findByRole('heading', { name: outboxDeadLetter.title });
      await screen.findByRole('region', { name: 'Workflow' });
      expect(screen.queryByRole('region', { name: 'Replay the event' })).toBeNull();

      const other = createTestApp({
        routes: {
          ...routes(),
          'GET /me/permissions': mePermissions({ actions: ['core.replay_dead_letter'] }),
        },
      });
      render(other.at(PATH));
      await screen.findByRole('heading', { name: 'Payment outcome unknown for checkout' });
      expect(screen.queryByRole('region', { name: 'Replay the event' })).toBeNull();
    });

    it('"Mark resolved" before the replay settles says to replay first, or close with a reason', async () => {
      const user = userEvent.setup();
      const app = createTestApp({
        routes: {
          ...routes(outboxDeadLetter),
          'POST /exceptions/{id}/resolve': () =>
            fakeResponse(
              409,
              apiErrorBody('INVALID_TRANSITION', {
                nextAction: 'reload_and_retry',
                details: {
                  code: 'dead_letter_replay_required',
                  source: 'outbox',
                  eventId: OUTBOX_EVENT_ID,
                  eventStatus: 'dead',
                },
              }),
            ),
        },
      });
      render(app.at(PATH));
      await user.type(await screen.findByLabelText(/Resolution note/), 'Looked into it');
      await user.click(screen.getByRole('button', { name: 'Mark resolved' }));
      expect(
        await screen.findByText(
          /Replay the event once its cause is fixed .* or close the exception/,
        ),
      ).toBeInTheDocument();
      expect(queryErrorCode(document.body, 'INVALID_TRANSITION')).toBeNull();
    });
  });

  it('§4.14: offers the audit history only to roles that may read the audit log, and reads it only when asked', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...routes(),
        'GET /me/permissions': mePermissions({ actions: ['core.view_audit'] }),
        'GET /facilities': {
          status: 200,
          body: {
            items: [
              {
                id: FACILITY_A,
                slug: 'north',
                name: 'North Park 1',
                timezone: 'America/Los_Angeles',
                status: 'active',
                address: null,
                inStaffScope: true,
              },
            ],
          },
        },
        'GET /audit-records': (req) =>
          fakeResponse(
            200,
            req.query['cursor'] === 'a-2'
              ? { items: [], nextCursor: null }
              : auditPage('operational_exception', EXCEPTION_ID, 'a-2'),
          ),
      },
    });
    render(app.at(PATH));
    const audit = await screen.findByRole('region', { name: 'Audit history' });
    expect(within(audit).getByText(/Reading the audit log is itself recorded/)).toBeInTheDocument();
    expect(app.fake.requests.some((r) => r.route === '/audit-records')).toBe(false);
    await user.click(within(audit).getByRole('button', { name: 'Show audit history' }));
    const list = await within(audit).findByRole('list', { name: 'Audit history' });
    // The action in words, not its id (tour issue 4).
    expect(within(list).getByText('Manage exceptions')).toBeInTheDocument();
    expect(within(list).getByText(/Staff GM · revision 3 to 4/)).toBeInTheDocument();
    expect(within(list).getByText('Reason: Called the provider')).toBeInTheDocument();
    // Details (which can carry masked contacts) are not shown.
    expect(within(audit).queryByText(/example\.test/)).toBeNull();
    const read = app.fake.requests.find((r) => r.route === '/audit-records');
    expect(read?.query).toMatchObject({
      targetType: 'operational_exception',
      targetId: EXCEPTION_ID,
      limit: '20',
    });
    await user.click(within(audit).getByRole('button', { name: 'Load more audit entries' }));
    await waitFor(() =>
      expect(app.fake.requests.filter((r) => r.route === '/audit-records').length).toBe(2),
    );
    // The exception's facility zone comes from GET /v1/facilities.
    expect(app.fake.requests.some((r) => r.route === '/facilities')).toBe(true);
  });

  it('shows no audit history without the role, and an ACCESS_DENIED audit read as not available', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: { ...routes(), 'GET /me/permissions': mePermissions({ actions: [] }) },
    });
    render(app.at(PATH));
    await screen.findByRole('button', { name: 'Acknowledge' });
    expect(screen.queryByRole('region', { name: 'Audit history' })).toBeNull();

    const denied = createTestApp({
      routes: {
        ...routes(),
        'GET /me/permissions': mePermissions({ actions: ['core.view_audit'] }),
        'GET /audit-records': () => fakeResponse(403, apiErrorBody('ACCESS_DENIED')),
      },
    });
    render(denied.at(PATH));
    const audit = await screen.findByRole('region', { name: 'Audit history' });
    await user.click(within(audit).getByRole('button', { name: 'Show audit history' }));
    expect(await within(audit).findByText('Not available')).toBeInTheDocument();
  });

  it('SPK-ENTRY-007: a refused pickup says which child, who came and why, with the family to phone', async () => {
    const CHILD = '0192f1a0-0000-7000-8000-00000000fe01';
    const RELEASE = '0192f1a0-0000-7000-8000-00000000fe02';
    const pickup = {
      status: 200,
      body: operationalException({
        category: 'entry.pickup_escalated',
        title: 'Pickup escalated: the collector has no current pickup authority',
        affected: { type: 'release_record', id: RELEASE },
        details: { releaseId: RELEASE },
      }),
    };
    const read = {
      status: 200,
      body: {
        id: RELEASE,
        childPersonId: CHILD,
        collectorPersonId: null,
        collectorDescription: 'A neighbor in a red jacket',
        activity: { type: 'session', id: RELEASE, offeringId: CHILD, sessionId: RELEASE },
        denialReason: 'The collecting person has no verified record.',
        restrictionNotes: null,
        escalationNotes: 'Waiting at the desk',
        outcome: 'not_released',
        decidedAt: '2026-10-24T17:05:00.000Z',
        staffActor: { kind: 'staff', accountId: null, personId: null, actorLabel: 'Casey M.' },
      },
    };
    const app = createTestApp({
      routes: {
        'GET /me/permissions': mePermissions({ actions: ['entry.read_release'] }),
        'GET /exceptions/{id}': pickup,
        'GET /releases/{id}': read,
        'GET /people/{id}': {
          status: 200,
          body: { id: CHILD, kind: 'child', givenName: 'Sam', familyName: 'Ortiz' },
        },
      },
    });
    const view = render(app.at(PATH));
    const panel = within(await screen.findByRole('region', { name: 'Who came for whom' }));
    expect(panel.getByText('Not handed over')).toBeInTheDocument();
    expect(await panel.findByRole('link', { name: 'Sam Ortiz' })).toHaveAttribute(
      'href',
      `/people/${CHILD}`,
    );
    expect(panel.getByText(/asked for by A neighbor in a red jacket/)).toBeInTheDocument();
    expect(panel.getByText('The collecting person has no verified record.')).toBeInTheDocument();
    expect(panel.getByText('Notes: Waiting at the desk')).toBeInTheDocument();
    expect(panel.getByRole('button', { name: 'Call family: Sam Ortiz' })).toBeInTheDocument();
    view.unmount();

    // §4.14: a role that may not read releases is told nothing more, and nothing is asked for.
    const other = createTestApp({
      routes: {
        'GET /me/permissions': mePermissions({ actions: [] }),
        'GET /exceptions/{id}': pickup,
        'GET /releases/{id}': read,
      },
    });
    render(other.at(PATH));
    await screen.findByText('Pickup escalated: the collector has no current pickup authority');
    expect(screen.queryByRole('region', { name: 'Who came for whom' })).toBeNull();
    expect(other.fake.requests.some((r) => r.route === '/releases/{id}')).toBe(false);
  });

  describe('settling a canceled or changed place (SPK-REG-010)', () => {
    const FROM = '0192f1a0-0000-7000-8000-00000000fc01';
    const TO = '0192f1a0-0000-7000-8000-00000000fc02';
    const ORDER = '0192f1a0-0000-7000-8000-00000000fc03';
    const PAYER = '0192f1a0-0000-7000-8000-00000000fc04';
    const people = {
      status: 200,
      body: { id: PAYER, kind: 'adult', givenName: 'Dana', familyName: 'Ortiz' },
    };
    const transfer = {
      category: 'enrollment.transfer_consequence_pending',
      title: 'Transfer accepted with a charge of USD 30.00 to settle',
      affected: { type: 'enrollment', id: FROM },
      details: {
        consequence: { kind: 'charge', amountMinor: 3000, currency: 'USD' },
        fromEnrollmentId: FROM,
        toEnrollmentId: TO,
        orderRef: ORDER,
        payerPersonId: PAYER,
      },
    };

    it('SPK-REG-010: where the policy leaves the amount to staff, finance reads whose place it was, the rule and how many sessions were held', async () => {
      const session = (id: number, day: string, status = 'scheduled') => ({
        id: `0192f1a0-0000-7000-8000-00000000fd0${id}`,
        status,
        scheduledStart: `2026-10-${day}T16:00:00.000Z`,
        scheduledEnd: `2026-10-${day}T17:00:00.000Z`,
      });
      const rule = 'We refund the sessions that have not been held yet.';
      const app = createTestApp({
        routes: {
          'GET /exceptions/{id}': {
            status: 200,
            body: operationalException({
              category: 'enrollment.cancellation_consequence_pending',
              title: 'Registration canceled: decide what goes back to the family',
              affected: { type: 'enrollment', id: FROM },
              details: {
                consequence: {
                  kind: 'review_required',
                  amountMinor: null,
                  currency: 'USD',
                  explanation: `The park decides the amount under its cancellation rule: “${rule}”`,
                },
                enrollmentId: FROM,
                payerPersonId: PAYER,
              },
            }),
          },
          'GET /people/{id}': people,
          'GET /enrollments/{id}': {
            status: 200,
            body: {
              id: FROM,
              offeringId: TO,
              participantPersonId: PAYER,
              canceledAt: '2026-10-20T12:00:00.000Z',
              selectedSessionIds: null,
              offering: { id: TO, name: 'Kickers' },
            },
          },
          'GET /offerings/{id}/sessions': {
            status: 200,
            body: [
              session(1, '03'),
              session(2, '10'),
              session(3, '17', 'canceled'),
              session(4, '24'),
            ],
          },
          'GET /makeup-entitlements': {
            status: 200,
            body: [
              { id: ORDER, originatingEnrollmentId: FROM, status: 'active' },
              { id: TO, originatingEnrollmentId: FROM, status: 'exhausted' },
            ],
          },
        },
      });
      render(app.at(PATH));
      const money = await screen.findByRole('region', { name: 'Settle the money' });
      expect(await within(money).findByText(/Dana Ortiz/)).toBeInTheDocument();
      await waitFor(() =>
        expect(money).toHaveTextContent(
          '2 of 4 sessions were held before the registration ended; 1 was canceled.',
        ),
      );
      expect(money).toHaveTextContent('Kickers');
      expect(money).toHaveTextContent(rule);
      // SPK-YOUTH-004: the canceled session is not paid back and made up as well.
      expect(money).toHaveTextContent('One makeup given for this place can still be used.');
      expect(within(money).getByRole('link', { name: 'the registration' })).toHaveAttribute(
        'href',
        `/registrations/enrollments/${FROM}`,
      );
    });

    it('SPK-PAY-004: charges the price difference to the payer, filled in, and resolves the follow-up', async () => {
      const user = userEvent.setup();
      let resolved = false;
      const app = createTestApp({
        routes: {
          'GET /me/permissions': mePermissions({ actions: ['finance.manage_obligations'] }),
          'GET /exceptions/{id}': () =>
            fakeResponse(
              200,
              operationalException({
                ...transfer,
                ...(resolved ? { status: 'resolved', revision: 5, nextActions: [] } : {}),
              }),
            ),
          'GET /people/{id}': people,
          'GET /enrollments/{id}': {
            status: 200,
            body: { id: TO, offering: { id: ORDER, name: 'Kickers plus' } },
          },
          'POST /obligations': {
            status: 201,
            body: {
              id: '0192f1a0-0000-7000-8000-00000000fc05',
              totals: { amountMinor: 3000, currency: 'USD' },
            },
          },
          'POST /exceptions/{id}/resolve': () => {
            resolved = true;
            return fakeResponse(200, operationalException({ status: 'resolved', revision: 5 }));
          },
        },
      });
      render(app.at(PATH));
      const form = await screen.findByRole('form', { name: 'Add a charge' });
      const f = within(form);
      expect(f.getByLabelText(/^Amount/)).toHaveValue('30.00');
      expect(f.getByLabelText(/^What it is for/)).toHaveValue(
        'Price difference: change to Kickers plus',
      );
      await user.type(f.getByLabelText(/^Last day to pay/), '2026-11-02');
      await user.click(f.getByRole('button', { name: 'Add the charge' }));
      expect(await screen.findByText('This follow-up is resolved')).toBeInTheDocument();
      expect(screen.getByText('Charged $30.00')).toBeInTheDocument();
      expect(app.fake.requests.find((r) => r.route === '/obligations')?.body).toEqual({
        debtor: { kind: 'person', personId: PAYER },
        mode: 'individual',
        responsiblePayerPersonId: PAYER,
        amountMinor: 3000,
        currency: 'USD',
        dueAt: '2026-11-03T07:59:00.000Z',
        description: 'Price difference: change to Kickers plus',
        // One charge for one change: the API refuses a second one for the same new place.
        source: { kind: 'manual', id: TO },
      });
      expect(app.fake.requests.find((r) => r.route === '/exceptions/{id}/resolve')?.body).toEqual({
        expectedRevision: 4,
        reason: expect.stringMatching(/^Charged \$30\.00 to the family/),
      });
    });

    it('a change already charged says so and charges nothing again; without the permission no form is shown', async () => {
      const user = userEvent.setup();
      const shared = {
        'GET /exceptions/{id}': { status: 200, body: operationalException(transfer) },
        'GET /people/{id}': people,
        'GET /enrollments/{id}': { status: 200, body: { id: TO, offering: null } },
      };
      const app = createTestApp({
        routes: {
          ...shared,
          'GET /me/permissions': mePermissions({ actions: ['finance.manage_obligations'] }),
          'POST /obligations': () =>
            fakeResponse(
              409,
              apiErrorBody('RESOURCE_CONFLICT', { details: { code: 'DUPLICATE_OBLIGATION' } }),
            ),
        },
      });
      const { unmount } = render(app.at(PATH));
      const f = within(await screen.findByRole('form', { name: 'Add a charge' }));
      await user.type(f.getByLabelText(/^Last day to pay/), '2026-11-02');
      await user.click(f.getByRole('button', { name: 'Add the charge' }));
      expect(await screen.findByText('This is already charged')).toBeInTheDocument();
      expect(app.fake.requests.some((r) => r.route === '/exceptions/{id}/resolve')).toBe(false);
      unmount();
      const other = createTestApp({ routes: shared });
      render(other.at(PATH));
      await screen.findByRole('button', { name: 'Acknowledge' });
      expect(screen.queryByRole('form', { name: 'Add a charge' })).toBeNull();
    });

    it('SPK-PAY-008: money for a canceled place goes back from the payment taken at the desk', async () => {
      const user = userEvent.setup();
      const app = createTestApp({
        routes: {
          'GET /me/permissions': mePermissions({
            actions: ['finance.read_tenders', 'finance.refund'],
          }),
          'GET /exceptions/{id}': {
            status: 200,
            body: operationalException({
              category: 'enrollment.cancellation_consequence_pending',
              affected: { type: 'enrollment', id: FROM },
              details: {
                consequence: { kind: 'refund', amountMinor: 9000, currency: 'USD' },
                enrollmentId: FROM,
                orderRef: ORDER,
                payerPersonId: PAYER,
              },
            }),
          },
          'GET /people/{id}': people,
          'GET /cash-tenders': {
            status: 200,
            body: {
              items: [
                cashTender({ amountMinor: 12000, refundableMinor: 12000, obligationId: null }),
              ],
              nextCursor: null,
            },
          },
          'POST /cash-tenders/{id}/refunds': { status: 201, body: cashTender() },
        },
      });
      render(app.at(PATH));
      expect(await screen.findByText(/\$90\.00 goes back to the family/)).toBeInTheDocument();
      await user.click(await screen.findByRole('button', { name: 'Return money' }));
      const f = within(screen.getByRole('form', { name: 'Return money' }));
      expect(f.getByLabelText(/^Amount to return/)).toHaveValue('90.00');
      await user.type(f.getByLabelText(/^Reason/), 'Canceled in time');
      await user.click(f.getByRole('button', { name: 'Record the money returned' }));
      expect(await screen.findByText('$90.00 recorded as handed back.')).toBeInTheDocument();
      const post = app.fake.requests.find((r) => r.route === '/cash-tenders/{id}/refunds');
      expect(post?.body).toMatchObject({ amountMinor: 9000, settlesEnrollmentId: FROM });
      expect(app.fake.requests.find((r) => r.route === '/cash-tenders')?.query).toMatchObject({
        orderId: ORDER,
      });
    });
  });
});
