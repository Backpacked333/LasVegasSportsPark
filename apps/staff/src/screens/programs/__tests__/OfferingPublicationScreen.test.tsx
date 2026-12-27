/**
 * SCR-S-15 offering publication (SPK-CAT-004, SPK-PAY-002): publication and registration shown
 * as separate states, the API's dry run (`GET /offerings/{id}/publication-check`) with its
 * problems, a turned-off offering kind, the server's publication report on VALIDATION_FAILED,
 * pause preserving participation, stale and permission answers, and the DEC-007 pending state.
 */
import type { FakeHandler } from '@sportspark/api-client/testing';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { createTestApp } from '../../../testing/test-app';
import {
  OFFERING_ID,
  apiError,
  offering,
  ok,
} from '../../../features/registration-finance/__tests__/fixtures';
import { expectNothingUndecided } from '../../../testing/decisions';
import { getErrorCode } from '../../../testing/error-code';

const CANCELLATION_MISSING = {
  code: 'cancellation_policy_missing',
  field: 'cancellationPolicyVersionId',
  message: 'An approved cancellation policy version is required.',
};

function check(
  overrides: Partial<{
    publishable: boolean;
    problems: { code: string; field: string; message: string }[];
    warnings: { code: string; field: string; message: string }[];
    publicationState: 'draft' | 'published' | 'registration_open';
  }> = {},
) {
  return ok({
    offeringId: OFFERING_ID,
    publicationState: 'draft',
    revision: 4,
    publishable: false,
    problems: [CANCELLATION_MISSING],
    warnings: [],
    ...overrides,
  });
}

function routes(extra: Record<string, FakeHandler> = {}): Record<string, FakeHandler> {
  return {
    'GET /offerings/{id}': ok(offering()),
    'GET /offerings/{id}/publication-check': check(),
    ...extra,
  };
}

const PATH = `/programs/offerings/${OFFERING_ID}/publication`;

describe('SCR-S-15 OfferingPublicationScreen', () => {
  it('shows publication, registration and schedule as separate states, and the dry-run report', async () => {
    const app = createTestApp({ routes: routes() });
    render(app.at(PATH));
    const states = await screen.findByRole('list', { name: 'Publication and registration state' });
    expect(within(states).getByText('draft')).toBeInTheDocument();
    expect(within(states).getByText('Registration not open')).toBeInTheDocument();
    expect(within(states).getByRole('link', { name: 'Schedule' })).toBeInTheDocument();
    // SPK-CAT-004: the problems are the API's dry run, never computed here.
    const problems = await screen.findByRole('list', { name: 'Publication check problems' });
    expect(
      within(problems).getByText('An approved cancellation policy version is required.'),
    ).toBeInTheDocument();
    expect(screen.getByText('Not ready to publish')).toBeInTheDocument();
    expect(screen.getByText(/Checked against revision 4/)).toBeInTheDocument();
    expectNothingUndecided();
    expect(screen.getByRole('button', { name: 'Validate and publish' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Open registration' })).toBeNull();
    expect(app.fake.requests.some((r) => r.route === '/offerings/{id}/price-rules')).toBe(false);
  });

  it('SPK-CAT-004: once published, the check reports nothing missing instead of a problem', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /offerings/{id}/publication-check': check({
          publicationState: 'registration_open',
          publishable: false,
          problems: [],
        }),
      }),
    });
    render(app.at(PATH));
    expect(await screen.findByText('Nothing is missing')).toBeInTheDocument();
    expect(screen.getByText(/past publication/)).toBeInTheDocument();
    expect(screen.queryByText('Not ready to publish')).toBeNull();
  });

  it('SPK-CAT-004: published but not open yet, the page names the next step instead of calling it past', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /offerings/{id}': ok(offering({ publicationState: 'published' })),
        'GET /offerings/{id}/publication-check': check({
          publicationState: 'published',
          publishable: false,
          problems: [],
        }),
      }),
    });
    render(app.at(PATH));
    expect(
      await screen.findByText(/Families can register once registration is opened/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/past publication/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Open registration' })).toBeInTheDocument();
  });

  it('SPK-PAY-002, SPK-CAT-004: a missing price says who enters it and where', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /offerings/{id}/publication-check': check({
          publishable: false,
          problems: [
            {
              code: 'price_rule_missing',
              field: 'priceRules',
              message: 'A current or future price rule is required.',
            },
          ],
        }),
      }),
    });
    render(app.at(PATH));
    const problems = await screen.findByRole('list', { name: 'Publication check problems' });
    expect(
      within(problems).getByText(
        /A finance operator, a general manager or a system administrator enters the price/,
      ),
    ).toBeInTheDocument();
    expect(within(problems).getByRole('link', { name: 'Open the offering' })).toHaveAttribute(
      'href',
      `/programs/offerings/${OFFERING_ID}`,
    );
  });

  it('SPK-CAT-002: sessions without a space are pointed out before publishing and do not stop it', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /offerings/{id}/publication-check': check({
          publishable: true,
          problems: [],
          warnings: [
            {
              code: 'sessions_without_space',
              field: 'sessions',
              message: '3 upcoming sessions have no space booked.',
            },
          ],
        }),
      }),
    });
    render(app.at(PATH));
    const list = await screen.findByRole('list', { name: 'Worth checking before publishing' });
    expect(within(list).getByText('3 upcoming sessions have no space booked.')).toBeInTheDocument();
    expect(within(list).getByRole('link', { name: 'Open the sessions' })).toHaveAttribute(
      'href',
      `/programs/offerings/${OFFERING_ID}`,
    );
    expect(screen.getByText('Ready to publish')).toBeInTheDocument();
  });

  it('SPK-CAT-004: says the offering is ready only when the API reports it publishable', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /offerings/{id}/publication-check': check({ publishable: true, problems: [] }),
      }),
    });
    render(app.at(PATH));
    expect(await screen.findByText('Ready to publish')).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Publication check problems' })).toBeNull();
    expect(screen.getByText(/publishing would succeed if nothing changes first/)).toBeVisible();
  });

  it('DEC-016: a conditional offering kind whose switch is off reads as turned off', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /offerings/{id}': ok(offering({ kind: 'membership' })),
        'GET /offerings/{id}/publication-check': check({
          problems: [
            {
              code: 'capability_disabled',
              field: 'kind',
              message: 'This organization has not enabled memberships (DEC-016, DEC-072).',
            },
          ],
        }),
      }),
    });
    render(app.at(PATH));
    expect(await screen.findByText('Memberships turned off')).toBeInTheDocument();
    expect(screen.getByText(/has not enabled memberships/)).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Publication check problems' })).toBeNull();
  });

  it('shows the dry run as not available when the API refuses it, and its error code otherwise', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /offerings/{id}/publication-check': apiError(403, 'ACCESS_DENIED', {
          nextAction: 'contact_support_or_request_access',
        }),
      }),
    });
    render(app.at(PATH));
    const panel = (await screen.findByRole('heading', { name: 'Publication check' })).closest(
      'section',
    ) as HTMLElement;
    await waitFor(() => expect(within(panel).getByText('Not available')).toBeInTheDocument());
    app.fake.set(
      'GET /offerings/{id}/publication-check',
      apiError(503, 'SERVICE_UNAVAILABLE', { nextAction: 'retry_later' }),
    );
    await act(async () => {
      await app.queryClient.resetQueries({
        queryKey: ['api', '/offerings/{id}/publication-check'],
      });
    });
    await waitFor(() => expect(getErrorCode(panel, 'SERVICE_UNAVAILABLE')).toBeInTheDocument());
  });

  it('SPK-CAT-004: publishing with missing configuration shows the server report and changes nothing', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'POST /offerings/{id}/publish': apiError(400, 'VALIDATION_FAILED', {
          message: 'The offering is missing required configuration for publication.',
          nextAction: 'correct_input',
          details: {
            problems: [
              {
                code: 'cancellation_policy_missing',
                field: 'cancellationPolicyVersionId',
                message: 'An approved cancellation policy version is required.',
              },
              {
                code: 'price_rule_missing',
                field: 'priceRules',
                message: 'A current or future price rule is required.',
              },
            ],
          },
        }),
      }),
    });
    render(app.at(PATH));
    await user.click(await screen.findByRole('button', { name: 'Validate and publish' }));
    const problems = await screen.findByRole('list', { name: 'Publication problems' });
    expect(
      within(problems).getByText(/An approved cancellation policy version is required/),
    ).toBeInTheDocument();
    expect(
      within(problems).getByText(/A current or future price rule is required/),
    ).toBeInTheDocument();
    // §6.7, SPK-UX-010: the sentence says it; the field and problem names stay off the screen.
    expect(within(problems).queryByText(/priceRules|price rule missing/)).toBeNull();
    expect(getErrorCode(document.body, 'VALIDATION_FAILED')).toBeInTheDocument();
    const publish = app.fake.requests.find((r) => r.route === '/offerings/{id}/publish');
    expect(publish?.body).toEqual({ expectedRevision: 4 });
    expect(publish?.headers['idempotency-key']).toMatch(/^key-/);
  });

  it('pauses registration, keeping existing participation, and reports the new state', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'GET /offerings/{id}': ok(offering({ publicationState: 'registration_open' })),
        'POST /offerings/{id}/registration/pause': ok(
          offering({ publicationState: 'registration_paused' }),
        ),
      }),
    });
    render(app.at(PATH));
    expect(await screen.findByText(/existing participation is preserved/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Validate and publish' })).toBeNull();
    await user.type(screen.getByLabelText(/^Reason or note/), 'Coach unavailable');
    await user.click(screen.getByRole('button', { name: 'Pause registration' }));
    expect(
      await screen.findByText('Done: the offering is now registration paused.'),
    ).toBeInTheDocument();
    expect(
      app.fake.requests.find((r) => r.route === '/offerings/{id}/registration/pause')?.body,
    ).toEqual({
      expectedRevision: 4,
      reason: 'Coach unavailable',
    });
    // The dry run is re-read after the change.
    await waitFor(() =>
      expect(
        app.fake.requests.filter((r) => r.route === '/offerings/{id}/publication-check'),
      ).toHaveLength(2),
    );
  });

  it('offers Reload after INVALID_TRANSITION and refetches the offering', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'GET /offerings/{id}': ok(offering({ publicationState: 'published' })),
        'POST /offerings/{id}/registration/open': apiError(409, 'INVALID_TRANSITION', {
          message: 'OfferingPublication cannot open_registration from closed.',
          nextAction: 'reload_current_state',
        }),
      }),
    });
    render(app.at(PATH));
    await user.click(await screen.findByRole('button', { name: 'Open registration' }));
    expect(await screen.findByText('This record changed since it was loaded')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Reload' }));
    await waitFor(() =>
      expect(app.fake.requests.filter((r) => r.route === '/offerings/{id}')).toHaveLength(2),
    );
  });

  it('shows a missing publish permission as not available to the viewer', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'POST /offerings/{id}/publish': apiError(403, 'ACCESS_DENIED', {
          nextAction: 'contact_support_or_request_access',
          details: { action: 'catalog.publish_offering' },
        }),
      }),
    });
    render(app.at(PATH));
    await user.click(await screen.findByRole('button', { name: 'Validate and publish' }));
    expect(await screen.findByText('Not available to you')).toBeInTheDocument();
    expect(screen.getByText(/permission to publish offering/)).toBeInTheDocument();
  });

  it('keeps the offering on screen offline with its age and disables the commands', async () => {
    const app = createTestApp({ routes: routes() });
    render(app.at(PATH));
    const publish = await screen.findByRole('button', { name: 'Validate and publish' });
    act(() => app.connectivity.set(false));
    await waitFor(() => expect(publish).toBeDisabled());
    expect(screen.getAllByText('You are offline').length).toBeGreaterThan(0);
    expect(
      screen.getByText(/changing publication or registration needs a connection/),
    ).toBeInTheDocument();
  });
});
