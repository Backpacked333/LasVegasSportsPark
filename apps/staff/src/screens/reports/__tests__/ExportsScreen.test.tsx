/**
 * SCR-S-45 Exports and stored runs: SPK-REPORT-007 (independent export permission, reproducible
 * after corrections), §4.14 (expiring, single-use exports; aggregate content only), SPK-UX-008
 * (empty, permission restriction, offline disabled, processing, success "download until",
 * stale "regenerate"), protected NOT_FOUND shown as not available, and the one-time token sent
 * only as a header, never in a URL. REP-01: the requester's own exports (`GET /v1/reports/exports`)
 * with status filter and cursor; REP-03: the export lifetime pending DEC-060.
 */
import { apiErrorBody, fakeResponse, type FakeHandler } from '@sportspark/api-client/testing';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import {
  EXPORT_1,
  NOW_ISO,
  RUN_1,
  uuid,
  RUN_2,
  exportCreated,
  ok,
  page,
  reportExport,
  reportRun,
  runSummary,
} from '../../../features/insight-admin/__tests__/fixtures';
import { setFileSaver, type DownloadedFile } from '../../../features/insight-admin/download';
import { formatInstant } from '../../../features/insight-admin/format';
import { createTestApp, mePermissions } from '../../../testing/test-app';
import { expectDecisions } from '../../../testing/decisions';
import { findErrorCode } from '../../../testing/error-code';

/** The run and the export in words, never their ids (walkthrough wording). */
const RUN_NAME = `Daily schedule run stored ${formatInstant(NOW_ISO)}`;
const EXPORT_NAME = `Daily schedule CSV export requested ${formatInstant(NOW_ISO)}`;

let restoreSaver: (() => void) | null = null;
afterEach(() => {
  restoreSaver?.();
  restoreSaver = null;
});

function app(routes: Record<string, FakeHandler> = {}, now?: () => Date) {
  return createTestApp({
    routes: {
      'GET /reports/runs': page([runSummary(RUN_1)]),
      'GET /reports/exports': page([]),
      ...routes,
    },
    now,
  });
}

async function createExport(user: ReturnType<typeof userEvent.setup>) {
  await user.click(
    await screen.findByRole('button', {
      name: `Create export of ${RUN_NAME}`,
    }),
  );
}

describe('SCR-S-45 ExportsScreen', () => {
  it('lists stored runs and says exports contain aggregate figures only', async () => {
    render(app().at('/reports/exports'));
    const list = await screen.findByRole('list', { name: 'Stored runs' });
    expect(within(list).getByText(RUN_NAME)).toBeInTheDocument();
    expect(screen.getByText(/no person-level rows and no child information/)).toBeInTheDocument();
    expect(screen.getByTestId('no-session-exports')).toBeInTheDocument();
  });

  it('says so when there is no stored run to export', async () => {
    render(app({ 'GET /reports/runs': page([]) }).at('/reports/exports'));
    expect(await screen.findByRole('heading', { name: 'No stored runs' })).toBeInTheDocument();
  });

  it('creates an export with an idempotency key and shows it ready until its expiry', async () => {
    const user = userEvent.setup();
    const test = app({
      'POST /reports/exports': { status: 201, body: exportCreated() },
      'GET /reports/exports/{id}': ok(reportExport('ready')),
    });
    render(test.at('/reports/exports'));
    await createExport(user);
    const list = await screen.findByRole('list', { name: 'Exports made on this page' });
    expect(await within(list).findByText('ready')).toBeInTheDocument();
    // Device time zone, named in the text (the export has no facility zone).
    expect(
      within(list).getByText(`Download until ${formatInstant('2026-10-25T12:00:00.000Z')}`),
    ).toBeInTheDocument();
    const post = test.fake.requests.find(
      (r) => r.route === '/reports/exports' && r.method === 'POST',
    );
    expect(post?.body).toEqual({ reportRunId: RUN_1, format: 'csv' });
    expect(post?.headers['idempotency-key']).toMatch(/^key-\d{8}$/);
  });

  it('SPK-REPORT-007: an export refused by its own permission is not available, separately from viewing', async () => {
    const user = userEvent.setup();
    render(
      app({
        'POST /reports/exports': () =>
          fakeResponse(
            403,
            apiErrorBody('ACCESS_DENIED', {
              message: 'You are not permitted to perform this action.',
            }),
          ),
      }).at('/reports/exports'),
    );
    await createExport(user);
    expect(await screen.findByText('Not available to you')).toBeInTheDocument();
    expect(
      screen.getByText(/Exporting needs its own permission, checked separately/),
    ).toBeInTheDocument();
  });

  it('downloads once with the token in a header, never in the URL, and shows it downloaded', async () => {
    const user = userEvent.setup();
    const saved: DownloadedFile[] = [];
    restoreSaver = setFileSaver((file) => saved.push(file));
    let downloaded = false;
    const test = app({
      'POST /reports/exports': { status: 201, body: exportCreated() },
      'GET /reports/exports/{id}': () =>
        fakeResponse(200, reportExport(downloaded ? 'downloaded' : 'ready')),
      'GET /reports/exports/{id}/download': () => {
        downloaded = true;
        return fakeResponse(200, 'space,activities\nSpace A,12\n', {
          'content-type': 'text/csv',
          'content-disposition': 'attachment; filename="daily_schedule-2026-10-24.csv"',
        });
      },
    });
    render(test.at('/reports/exports'));
    await createExport(user);
    await user.click(await screen.findByRole('button', { name: `Download ${EXPORT_NAME}` }));
    expect(
      await screen.findByText('Export downloaded as daily_schedule-2026-10-24.csv'),
    ).toBeInTheDocument();
    expect(saved).toHaveLength(1);
    expect(saved[0]?.content).toContain('Space A,12');
    const download = test.fake.requests.find((r) => r.route === '/reports/exports/{id}/download');
    expect(download?.headers['x-export-token']).toBe('spx_one-time-token-value');
    expect(download?.headers.authorization).toBe('Bearer staff-token');
    expect(
      test.fake.requests.every(
        (r) => !r.path.includes('spx_') && !JSON.stringify(r.query).includes('spx_'),
      ),
    ).toBe(true);
    const made = screen.getByRole('list', { name: 'Exports made on this page' });
    expect(await within(made).findByText('downloaded')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: `Download ${EXPORT_NAME}` })).toBeNull();
  });

  it('shows a refused download (already used) with its code and a reload', async () => {
    const user = userEvent.setup();
    const test = app({
      'POST /reports/exports': { status: 201, body: exportCreated() },
      'GET /reports/exports/{id}': ok(reportExport('ready')),
      'GET /reports/exports/{id}/download': () =>
        fakeResponse(
          409,
          apiErrorBody('INVALID_TRANSITION', {
            nextAction: 'reload_current_state',
            message: 'This export was already downloaded.',
          }),
        ),
    });
    render(test.at('/reports/exports'));
    await createExport(user);
    await user.click(await screen.findByRole('button', { name: `Download ${EXPORT_NAME}` }));
    expect(await findErrorCode(document.body, 'INVALID_TRANSITION')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reload' })).toBeInTheDocument();
  });

  it('revokes an export with a reason and its expected revision', async () => {
    const user = userEvent.setup();
    const test = app({
      'POST /reports/exports': { status: 201, body: exportCreated() },
      'GET /reports/exports/{id}': ok(reportExport('ready')),
      'POST /reports/exports/{id}/revoke': ok(reportExport('revoked', { revision: 2 })),
    });
    render(test.at('/reports/exports'));
    await createExport(user);
    await user.click(await screen.findByRole('button', { name: `Revoke ${EXPORT_NAME}` }));
    await user.type(
      screen.getByLabelText('Reason for revoking (required)'),
      'Sent to the wrong person',
    );
    await user.click(screen.getByRole('button', { name: 'Confirm revocation' }));
    await waitFor(() =>
      expect(
        test.fake.requests.find((r) => r.route === '/reports/exports/{id}/revoke')?.body,
      ).toEqual({
        reason: 'Sent to the wrong person',
        expectedRevision: 1,
      }),
    );
    expect(await screen.findByText(`${EXPORT_NAME} revoked`)).toBeInTheDocument();
  });

  it('journeys rule 4: revoking from "Your exports" is confirmed after the export leaves the "ready" list', async () => {
    const user = userEvent.setup();
    let revoked = false;
    const test = app({
      // Like the API: the status filter applies, so a revoked export leaves the "ready" list.
      'GET /reports/exports': (request) => {
        const record = revoked
          ? reportExport('revoked', { revision: 2, revokeReason: 'Sent to the wrong person' })
          : reportExport('ready');
        const items =
          request.query.status && request.query.status !== record.status ? [] : [record];
        return fakeResponse(200, { items, nextCursor: null });
      },
      'POST /reports/exports/{id}/revoke': () => {
        revoked = true;
        return fakeResponse(200, reportExport('revoked', { revision: 2 }));
      },
    });
    render(test.at('/reports/exports'));
    await screen.findByRole('list', { name: 'Your exports' });
    await user.selectOptions(screen.getByLabelText('Export status'), 'ready');
    const section = screen.getByRole('region', { name: 'Your exports' });
    const list = await within(section).findByRole('list', { name: 'Your exports' });
    await user.click(await within(list).findByRole('button', { name: `Revoke ${EXPORT_NAME}` }));
    await user.type(
      within(section).getByLabelText('Reason for revoking (required)'),
      'Sent to the wrong person',
    );
    await user.click(within(section).getByRole('button', { name: 'Confirm revocation' }));
    expect(await within(section).findByText(`${EXPORT_NAME} revoked`)).toBeInTheDocument();
    expect(await within(section).findByText('No export with this status')).toBeInTheDocument();
    expect(within(section).getByRole('status')).toHaveTextContent(`${EXPORT_NAME} revoked`);
    expect(
      test.fake.requests.find((r) => r.route === '/reports/exports/{id}/revoke')?.body,
    ).toEqual({ reason: 'Sent to the wrong person', expectedRevision: 1 });
  });

  it('treats an export past its expiry as expired, with no download', async () => {
    const user = userEvent.setup();
    render(
      app({
        'POST /reports/exports': { status: 201, body: exportCreated() },
        'GET /reports/exports/{id}': ok(
          reportExport('ready', { expiresAt: '2026-10-24T11:00:00.000Z' }),
        ),
      }).at('/reports/exports'),
    );
    await createExport(user);
    expect(
      await screen.findByText(`Expired at ${formatInstant('2026-10-24T11:00:00.000Z')}`),
    ).toBeInTheDocument();
    const made = screen.getByRole('list', { name: 'Exports made on this page' });
    expect(within(made).getByText('expired')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Download export/ })).toBeNull();
  });

  it('stale version: a reproduction that differs points to exporting the new run', async () => {
    const user = userEvent.setup();
    const test = app({
      'POST /reports/runs/{id}/reproduce': {
        status: 201,
        body: {
          originalRunId: RUN_1,
          originalDigest: 'a'.repeat(64),
          reproducedDigest: 'e'.repeat(64),
          matched: false,
          explanation: 'A correction was recorded before the as-of instant.',
          reproducedRun: reportRun(RUN_2, { reproducesRunId: RUN_1, reproductionMatched: false }),
        },
      },
    });
    render(test.at('/reports/exports'));
    await user.click(
      await screen.findByRole('button', { name: `Check reproduction of ${RUN_NAME}` }),
    );
    expect(await screen.findByText('Figures differ from the stored run')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Export the reproduced run' })).toHaveAttribute(
      'href',
      `/reports/exports?run=${RUN_2}`,
    );
    const post = test.fake.requests.find((r) => r.route === '/reports/runs/{id}/reproduce');
    expect(post?.params).toEqual({ id: RUN_1 });
    expect(post?.headers['idempotency-key']).toMatch(/^key-/);
  });

  it('runs again with current data using the same parameters without the old as-of instant', async () => {
    const user = userEvent.setup();
    const test = app({ 'POST /reports/runs': { status: 201, body: reportRun(RUN_2) } });
    render(test.at('/reports/exports'));
    await user.click(await screen.findByRole('button', { name: 'Run again with current data' }));
    expect(await screen.findByText('New run stored')).toBeInTheDocument();
    expect(
      test.fake.requests.find((r) => r.route === '/reports/runs' && r.method === 'POST')?.body,
    ).toEqual({
      report: 'daily_schedule',
      parameters: { facilityId: expect.any(String), date: '2026-10-24' },
    });
  });

  it('disables creating exports offline', async () => {
    const test = app();
    render(test.at('/reports/exports'));
    const button = await screen.findByRole('button', {
      name: `Create export of ${RUN_NAME}`,
    });
    act(() => test.connectivity.set(false));
    await waitFor(() => expect(button).toBeDisabled());
  });

  it('preselects a run from the link and lists it once (SPK-UX-009)', async () => {
    render(
      app({
        'GET /reports/runs': page([runSummary(RUN_2), runSummary(RUN_1)]),
        'GET /reports/runs/{id}': ok(reportRun(RUN_2)),
      }).at(`/reports/exports?run=${RUN_2}`),
    );
    const selected = await screen.findByRole('list', { name: 'Selected run' });
    expect(within(selected).getByText(RUN_NAME)).toBeInTheDocument();
    const stored = await screen.findByRole('list', { name: 'Stored runs' });
    const hrefs = within(stored)
      .getAllByRole('link')
      .map((a) => a.getAttribute('href'));
    expect(hrefs).toContain(`/reports/runs/${RUN_1}`);
    expect(hrefs).not.toContain(`/reports/runs/${RUN_2}`);
  });

  it('shows a selected run the viewer may not see as not available, with no export form', async () => {
    render(
      app({
        'GET /reports/runs/{id}': () =>
          fakeResponse(404, apiErrorBody('NOT_FOUND', { nextAction: 'verify_reference' })),
      }).at(`/reports/exports?run=${RUN_2}`),
    );
    const section = await screen.findByRole('region', { name: 'Selected run' });
    expect(await within(section).findByTestId('state-unavailable')).toBeInTheDocument();
    expect(within(section).queryByRole('form')).toBeNull();
  });

  it('SPK-REPORT-002: a live-only run offers no reproduction check, only running again', async () => {
    render(
      app({ 'GET /reports/runs': page([runSummary(RUN_1, { pointInTime: 'none' })]) }).at(
        '/reports/exports',
      ),
    );
    expect(
      await screen.findByRole('button', { name: 'Run again with current data' }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Check reproduction/ })).toBeNull();
  });

  it('§4.9: an export whose request got no answer is retried with the same idempotency key', async () => {
    const user = userEvent.setup();
    let calls = 0;
    const test = app({
      'POST /reports/exports': () => {
        calls += 1;
        if (calls === 1) throw new TypeError('connection dropped');
        return fakeResponse(201, exportCreated());
      },
      'GET /reports/exports/{id}': ok(reportExport('ready')),
    });
    render(test.at('/reports/exports'));
    await createExport(user);
    await user.click(await screen.findByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(calls).toBe(2));
    const [first, second] = test.fake.requests.filter(
      (r) => r.route === '/reports/exports' && r.method === 'POST',
    );
    expect(second?.headers['idempotency-key']).toBe(first?.headers['idempotency-key']);
  });

  it('§4.14: a retry that finds the export already made (IDEMPOTENCY_SECRET_WITHHELD) lists it with its revocation, re-reads your exports and holds back a second export', async () => {
    const user = userEvent.setup();
    let calls = 0;
    let listReads = 0;
    const test = app({
      'POST /reports/exports': () => {
        calls += 1;
        if (calls === 1) throw new TypeError('connection dropped');
        return fakeResponse(
          409,
          apiErrorBody('IDEMPOTENCY_SECRET_WITHHELD', {
            message: 'The request succeeded, but its one-time secret is not stored.',
            nextAction: 'revoke_and_reissue',
            details: { resourceId: EXPORT_1 },
          }),
        );
      },
      'GET /reports/exports': () => {
        listReads += 1;
        return fakeResponse(200, { items: [], nextCursor: null });
      },
      'GET /reports/exports/{id}': ok(reportExport('ready')),
    });
    render(test.at('/reports/exports'));
    await createExport(user);
    await user.click(await screen.findByRole('button', { name: 'Try again' }));
    const notice = await screen.findByTestId('state-secret-withheld');
    expect(
      within(notice).getByText('Created, but the download link cannot be shown again'),
    ).toBeInTheDocument();
    expect(screen.queryByText('Something went wrong')).toBeNull();
    // The export the API named is listed without a download, with its revocation.
    const list = await screen.findByRole('list', { name: 'Exports made on this page' });
    expect(await within(list).findByText('ready')).toBeInTheDocument();
    expect(
      within(list).getByText(/The one-time download link is no longer held on this page/),
    ).toBeInTheDocument();
    expect(within(list).getByRole('button', { name: `Revoke ${EXPORT_NAME}` })).toBeEnabled();
    expect(within(list).getByRole('button', { name: `Download ${EXPORT_NAME}` })).toBeDisabled();
    // "Your exports" was read again, and no second export is made beside the first one.
    await waitFor(() => expect(listReads).toBeGreaterThan(1));
    const create = screen.getByRole('button', {
      name: `Create export of ${RUN_NAME}`,
    });
    expect(create).toBeDisabled();
    await user.click(within(notice).getByRole('button', { name: 'Make a new export' }));
    expect(create).toBeEnabled();
    expect(calls).toBe(2);
  });

  it('REP-01: lists your earlier exports with status and expiry, never a download token', async () => {
    const EXPORT_2 = uuid(202);
    const test = app({
      'GET /reports/exports': page([
        reportExport('ready'),
        reportExport('revoked', { id: EXPORT_2 }),
      ]),
    });
    render(test.at('/reports/exports'));
    const list = await screen.findByRole('list', { name: 'Your exports' });
    const [ready, revoked] = within(list).getAllByRole('listitem') as HTMLElement[];
    expect(within(ready!).getByText('ready')).toBeInTheDocument();
    expect(
      within(ready!).getByText(
        new RegExp(`Download until ${formatInstant('2026-10-25T12:00:00.000Z')}`),
      ),
    ).toBeInTheDocument();
    expect(
      within(ready!).getByRole('link', {
        name: 'make a new export of the run',
      }),
    ).toHaveAttribute('href', `/reports/exports?run=${RUN_1}`);
    expect(within(ready!).queryByRole('button', { name: /Download export/ })).toBeNull();
    expect(
      within(ready!).getByRole('button', { name: `Revoke ${EXPORT_NAME}` }),
    ).toBeInTheDocument();
    expect(within(revoked!).getByText('revoked')).toBeInTheDocument();
    expect(within(revoked!).getByText(/Sent to the wrong person/)).toBeInTheDocument();
    expect(within(revoked!).queryByRole('button', { name: /Revoke/ })).toBeNull();
    expect(test.fake.requests.find((r) => r.route === '/reports/exports')?.query).toMatchObject({
      limit: '20',
    });
  });

  it('REP-01: filters your exports by status and loads more with the cursor', async () => {
    const user = userEvent.setup();
    const test = app({
      'GET /reports/exports': (request) =>
        request.query.cursor
          ? fakeResponse(200, {
              items: [reportExport('expired', { id: uuid(203) })],
              nextCursor: null,
            })
          : fakeResponse(200, { items: [reportExport('downloaded')], nextCursor: 'c-2' }),
    });
    render(test.at('/reports/exports'));
    await screen.findByRole('list', { name: 'Your exports' });
    await user.click(screen.getByRole('button', { name: 'Load more exports' }));
    const list = screen.getByRole('list', { name: 'Your exports' });
    await waitFor(() => expect(within(list).getAllByRole('listitem')).toHaveLength(2));
    await user.selectOptions(screen.getByLabelText('Export status'), 'expired');
    await waitFor(() =>
      expect(
        test.fake.requests.some(
          (r) => r.route === '/reports/exports' && r.query.status === 'expired',
        ),
      ).toBe(true),
    );
  });

  it('says so when you have no earlier exports, and lists an export made here only once', async () => {
    const user = userEvent.setup();
    render(
      app({
        'POST /reports/exports': { status: 201, body: exportCreated() },
        'GET /reports/exports/{id}': ok(reportExport('ready')),
        'GET /reports/exports': page([reportExport('ready')]),
      }).at('/reports/exports'),
    );
    expect(await screen.findByRole('list', { name: 'Your exports' })).toBeInTheDocument();
    await createExport(user);
    await screen.findByRole('list', { name: 'Exports made on this page' });
    expect(await screen.findByRole('heading', { name: 'No earlier exports' })).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Your exports' })).toBeNull();
  });

  it('shows your exports as not available when the API refuses the list', async () => {
    render(
      app({
        'GET /reports/exports': () =>
          fakeResponse(
            403,
            apiErrorBody('ACCESS_DENIED', { message: 'You may not list exports.' }),
          ),
      }).at('/reports/exports'),
    );
    const section = await screen.findByRole('region', { name: 'Your exports' });
    expect(await within(section).findByText('Not available to you')).toBeInTheDocument();
    expect(within(section).getByText(/Exporting needs its own permission/)).toBeInTheDocument();
  });

  it('REP-03: an unconfigured export lifetime says exports are not set up and what to do, not that something failed', async () => {
    const user = userEvent.setup();
    render(
      app({
        'POST /reports/exports': () =>
          fakeResponse(
            400,
            apiErrorBody('VALIDATION_FAILED', {
              message: 'No export lifetime is configured.',
              details: {
                code: 'EXPORT_LIFETIME_UNCONFIGURED',
                setting: 'REPORTING_EXPORT_LIFETIME_MINUTES',
                pendingDecision: 'DEC-060',
              },
            }),
          ),
      }).at('/reports/exports'),
    );
    await createExport(user);
    const note = await screen.findByTestId('state-not-set-up');
    expect(note).toHaveTextContent('Exports are not set up');
    expect(note).toHaveTextContent('Read the figures on the report itself');
    expect(note).not.toHaveTextContent(/REPORTING_|DEC-/);
    expectDecisions(note, 'DEC-060');
    expect(screen.queryByText('Something went wrong')).toBeNull();
  });
});

describe('SCR-S-45 ReportRunScreen', () => {
  it('shows the stored run exactly as produced, with its digest and figures', async () => {
    render(app({ 'GET /reports/runs/{id}': ok(reportRun(RUN_1)) }).at(`/reports/runs/${RUN_1}`));
    const digest = await screen.findByTestId('run-digest');
    expect(digest).toHaveAttribute('data-digest', 'a'.repeat(64));
    expect(digest).toHaveTextContent('Recorded');
    expect(screen.queryByText('a'.repeat(64))).toBeNull();
    expect(screen.getByRole('article', { name: 'Daily schedule' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Export or reproduce this run' })).toHaveAttribute(
      'href',
      `/reports/exports?run=${RUN_1}`,
    );
  });

  it('SPK-UX-005: a role that may not open the exports reads the run without a link there', async () => {
    render(
      app({
        'GET /me/permissions': mePermissions({ actions: ['reporting.view_operations_reports'] }),
        'GET /reports/runs/{id}': ok(reportRun(RUN_1)),
      }).at(`/reports/runs/${RUN_1}`),
    );
    expect(await screen.findByRole('article', { name: 'Daily schedule' })).toBeInTheDocument();
    await waitFor(() =>
      expect(
        screen.queryByRole('link', { name: 'Export or reproduce this run' }),
      ).not.toBeInTheDocument(),
    );
  });

  it('shows a protected run as not available without implying it exists', async () => {
    render(
      app({
        'GET /reports/runs/{id}': () =>
          fakeResponse(
            404,
            apiErrorBody('NOT_FOUND', {
              nextAction: 'verify_reference',
              message: 'report run not found',
            }),
          ),
      }).at(`/reports/runs/${RUN_2}`),
    );
    expect(await screen.findByTestId('state-unavailable')).toHaveTextContent('Not available');
    expect(screen.queryByText(/report run not found/)).toBeNull();
  });
});
