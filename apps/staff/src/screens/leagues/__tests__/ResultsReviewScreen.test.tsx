/**
 * SCR-S-11 Results review and publication (SPK-RESULT-001, SPK-RESULT-002, SPK-RESULT-004 reviewed
 * corrections, SPK-AT-014 history retained and downstream review required, §4.7 invariant 8
 * publication authority, DEC-065 pending).
 */
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { createTestApp } from '../../../testing/test-app';
import {
  ID,
  bracketNode,
  created,
  fail,
  fixtureDetail,
  ok,
  operation,
  page,
  personNames,
  resultRevision,
  reviewTask,
  ruleSet,
  ruleSetContent,
  season,
  standings,
  venue,
} from '../../../features/competition/__tests__/fixtures';
import { RESULT_READS } from '../../../features/competition/feedback';
import { expectDecisions } from '../../../testing/decisions';
import { findErrorCode, getErrorCode } from '../../../testing/error-code';

const official = resultRevision({
  id: ID.result1,
  revisionNo: 1,
  status: 'official',
  publishedBy: { kind: 'staff', accountId: null, personId: null, actorLabel: 'L. Manager' },
  publishedAt: '2026-11-08T09:00:00.000Z',
});
const correction = resultRevision({
  id: ID.result2,
  revisionNo: 2,
  status: 'submitted',
  homeScore: 2,
  awayScore: 2,
  supersedesRevisionId: ID.result1,
  revision: 1,
});

function routes(revisions: unknown[], tasks: unknown[] = []) {
  return {
    'GET /fixtures/{id}': ok(fixtureDetail()),
    'GET /fixtures/{id}/results': ok(revisions),
    'GET /exceptions': (req: { query: Record<string, string> }) =>
      new Response(JSON.stringify(page(req.query.status === 'open' ? tasks : [])), { status: 200 }),
    'GET /operations/{id}': ok(operation('succeeded')),
  };
}

describe('SCR-S-11 ResultsReviewScreen (SPK-RESULT-001, SPK-RESULT-004)', () => {
  it('publishes a submitted result as official with the expected revision and shows the outcome', async () => {
    const user = userEvent.setup();
    const submitted = resultRevision();
    const app = createTestApp({
      routes: {
        ...routes([submitted]),
        'POST /results/{id}/publish': ok({
          revision: { ...submitted, status: 'official' },
          published: true,
          supersededRevisionId: null,
          reviewExceptionId: null,
          standings: standings(),
          proposedSuspensionIds: [ID.suspension],
          progressedBracketNodeIds: [],
          operationId: ID.operation,
        }),
      },
    });
    render(app.at(`/leagues/fixtures/${ID.fixture}/results`));
    const list = await screen.findByRole('list', { name: 'Result revisions, newest first' });
    expect(within(list).getByText('Revision 1: Red 3 – 1 Blue')).toBeInTheDocument();
    expect(within(list).getByText('Result submitted')).toBeInTheDocument();
    expectDecisions(document.body, 'DEC-065');
    await user.click(within(list).getByRole('button', { name: 'Publish as official' }));
    const outcome = await screen.findByTestId('publish-outcome');
    expect(within(outcome).getByText('Result official')).toBeInTheDocument();
    expect(within(outcome).getByText(/Standings recalculated/)).toBeInTheDocument();
    expect(
      within(outcome).getByText(/1 suspension was proposed by the rule set/),
    ).toBeInTheDocument();
    expect(await within(outcome).findByText('succeeded')).toBeInTheDocument();
    const publish = app.fake.requests.find((r) => r.route === '/results/{id}/publish');
    expect(publish?.params).toEqual({ id: ID.result1 });
    expect(publish?.body).toEqual({ expectedRevision: 2 });
    expect(publish?.headers['idempotency-key']).toMatch(/^key-/);
  });

  it('keeps the superseded official result with actor, reason and publication time', async () => {
    const app = createTestApp({
      routes: routes([
        {
          ...official,
          status: 'superseded',
          supersededAt: '2026-11-09T09:00:00.000Z',
          supersededByRevisionId: ID.result2,
        },
        resultRevision({
          id: ID.result2,
          revisionNo: 2,
          status: 'official',
          reason: 'Score sheet showed 2-2.',
          publishedBy: { kind: 'staff', accountId: null, personId: null, actorLabel: 'L. Manager' },
          publishedAt: '2026-11-09T09:00:00.000Z',
        }),
      ]),
    });
    render(app.at(`/leagues/fixtures/${ID.fixture}/results`));
    const list = await screen.findByRole('list', { name: 'Result revisions, newest first' });
    const items = within(list).getAllByRole('listitem');
    expect(within(items[0] as HTMLElement).getByText('Result official')).toBeInTheDocument();
    expect(
      within(items[0] as HTMLElement).getByText('Correction reason: Score sheet showed 2-2.'),
    ).toBeInTheDocument();
    expect(within(items[1] as HTMLElement).getByText('Result superseded')).toBeInTheDocument();
    expect(
      within(items[1] as HTMLElement).getByText(/Published by L. Manager/),
    ).toBeInTheDocument();
    expect(within(items[1] as HTMLElement).getByText(/Superseded/)).toBeInTheDocument();
  });

  it('requires a reason to publish a correction and reports a management review without rewriting', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...routes([correction, official]),
        'POST /results/{id}/publish': ok({
          revision: correction,
          published: false,
          supersededRevisionId: null,
          reviewExceptionId: ID.exception,
          standings: null,
          proposedSuspensionIds: [],
          progressedBracketNodeIds: [],
          operationId: ID.operation,
        }),
      },
    });
    render(app.at(`/leagues/fixtures/${ID.fixture}/results`));
    const list = await screen.findByRole('list', { name: 'Result revisions, newest first' });
    await user.click(within(list).getByRole('button', { name: 'Publish the correction' }));
    expect(
      within(list).getByText('A correction of an official result needs a reason.'),
    ).toBeInTheDocument();
    expect(app.fake.requests.some((r) => r.method === 'POST')).toBe(false);
    await user.type(
      within(list).getByLabelText(/^Reason for the correction/),
      'Score sheet showed 2-2.',
    );
    await user.click(within(list).getByRole('button', { name: 'Publish the correction' }));
    const review = await screen.findByTestId('review-required');
    expect(within(review).getByText('Management review required')).toBeInTheDocument();
    expect(within(review).getByText(/nothing was rewritten/)).toBeInTheDocument();
    expect(app.fake.requests.find((r) => r.method === 'POST')?.body).toEqual({
      expectedRevision: 1,
      reason: 'Score sheet showed 2-2.',
    });
  });

  it('publishes a reviewed correction against its open review task (SPK-AT-014)', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...routes([{ ...correction, reason: 'Score sheet showed 2-2.' }, official], [reviewTask()]),
        'POST /results/{id}/publish': ok({
          revision: { ...correction, status: 'official' },
          published: true,
          supersededRevisionId: ID.result1,
          reviewExceptionId: ID.exception,
          standings: null,
          proposedSuspensionIds: [],
          progressedBracketNodeIds: [ID.node1],
          operationId: ID.operation,
        }),
      },
    });
    render(app.at(`/leagues/fixtures/${ID.fixture}/results`));
    await user.click(await screen.findByRole('button', { name: 'Publish after review' }));
    const outcome = await screen.findByTestId('publish-outcome');
    expect(within(outcome).getByText(/now superseded and kept in the history/)).toBeInTheDocument();
    expect(app.fake.requests.find((r) => r.method === 'POST')?.body).toEqual({
      expectedRevision: 1,
      reviewExceptionId: ID.exception,
    });
  });

  it('shows ACCESS_DENIED from publication as not available, naming the missing authority', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...routes([resultRevision()]),
        'POST /results/{id}/publish': fail(
          403,
          'ACCESS_DENIED',
          'contact_support_or_request_access',
          {
            message: 'Publication authority is required.',
          },
        ),
      },
    });
    render(app.at(`/leagues/fixtures/${ID.fixture}/results`));
    await user.click(await screen.findByRole('button', { name: 'Publish as official' }));
    expect(await screen.findByText('Not available to you')).toBeInTheDocument();
    expect(screen.getByText(/Publication authority is required/)).toBeInTheDocument();
  });

  it('shows a recovery-required publication operation as recovery, not success', async () => {
    const user = userEvent.setup();
    const submitted = resultRevision();
    const app = createTestApp({
      routes: {
        ...routes([submitted]),
        'GET /operations/{id}': ok(operation('recovery_required')),
        'POST /results/{id}/publish': ok({
          revision: { ...submitted, status: 'official' },
          published: true,
          supersededRevisionId: null,
          reviewExceptionId: null,
          standings: null,
          proposedSuspensionIds: [],
          progressedBracketNodeIds: [],
          operationId: ID.operation,
        }),
      },
    });
    render(app.at(`/leagues/fixtures/${ID.fixture}/results`));
    await user.click(await screen.findByRole('button', { name: 'Publish as official' }));
    expect(await screen.findByText('recovery required')).toBeInTheDocument();
    expect(screen.getByText(/A follow-up step was not recorded/)).toBeInTheDocument();
  });

  it('returns a submitted result for correction only with a reason', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...routes([resultRevision()]),
        'POST /results/{id}/return': ok(resultRevision({ status: 'draft' })),
      },
    });
    render(app.at(`/leagues/fixtures/${ID.fixture}/results`));
    await user.click(await screen.findByRole('button', { name: 'Return for correction' }));
    const form = screen.getByRole('form', { name: 'Return for correction' });
    await user.click(within(form).getByRole('button', { name: 'Return to the submitter' }));
    expect(within(form).getByText('Say what needs correcting.')).toBeInTheDocument();
    await user.type(within(form).getByLabelText(/^What needs correcting/), 'Away score missing.');
    await user.click(within(form).getByRole('button', { name: 'Return to the submitter' }));
    expect(
      await within(form).findByText('Result draft: returned for correction'),
    ).toBeInTheDocument();
    expect(app.fake.requests.find((r) => r.method === 'POST')?.body).toEqual({
      expectedRevision: 2,
      reason: 'Away score missing.',
    });
  });

  it('asks for a classification before submitting the first result (validation failure)', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: { ...routes([]), 'POST /fixtures/{id}/results': created(resultRevision()) },
    });
    render(app.at(`/leagues/fixtures/${ID.fixture}/results`));
    await user.click(await screen.findByRole('button', { name: 'Enter the result' }));
    const form = screen.getByRole('form', { name: 'Submit a result' });
    await user.click(within(form).getByRole('button', { name: 'Submit the result for review' }));
    expect(within(form).getByText('Choose how the match ended.')).toBeInTheDocument();
    expect(app.fake.requests.some((r) => r.method === 'POST')).toBe(false);
  });

  it('SPK-RESULT-004: publishing the result just entered opens no correction, and every read it changes is asked again', async () => {
    const user = userEvent.setup();
    let revisions: unknown[] = [];
    const entered = resultRevision({ status: 'submitted' });
    const app = createTestApp({
      routes: {
        ...routes([]),
        'GET /fixtures/{id}/results': () =>
          new Response(JSON.stringify(revisions), { status: 200 }),
        'POST /fixtures/{id}/results': () => {
          revisions = [entered];
          return new Response(JSON.stringify(entered), { status: 201 });
        },
        'POST /results/{id}/publish': () => {
          revisions = [official];
          return new Response(
            JSON.stringify({
              revision: official,
              published: true,
              supersededRevisionId: null,
              reviewExceptionId: null,
              standings: standings(),
              proposedSuspensionIds: [],
              progressedBracketNodeIds: [],
              operationId: ID.operation,
            }),
            { status: 200 },
          );
        },
      },
    });
    render(app.at(`/leagues/fixtures/${ID.fixture}/results`));
    await user.click(await screen.findByRole('button', { name: 'Enter the result' }));
    const form = screen.getByRole('form', { name: 'Submit a result' });
    await user.selectOptions(within(form).getByLabelText(/^Classification/), 'completed');
    await user.type(within(form).getByLabelText(/^Red score/), '3');
    await user.type(within(form).getByLabelText(/^Blue score/), '1');
    await user.click(within(form).getByRole('button', { name: 'Submit the result for review' }));
    await user.click(await screen.findByRole('button', { name: 'Publish as official' }));
    expect(await screen.findByText('Correct the official result')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start a correction' })).toBeInTheDocument();
    expect(screen.queryByRole('form', { name: /correction/i })).not.toBeInTheDocument();
    // the table's recent form and the games waiting for a result are read from these
    const changed = RESULT_READS.map((key) => key[1]);
    expect(changed).toEqual(
      expect.arrayContaining([
        '/seasons/{id}/standings',
        '/seasons/{id}/result-revisions',
        '/seasons/{id}/results-awaiting',
        '/seasons/{id}/fixtures',
      ]),
    );
  });

  it('CMP-12 / SPK-RESULT-001: a played result before kickoff is explained, never as a changed record', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...routes([]),
        'GET /fixtures/{id}': ok(
          fixtureDetail({
            venue: {
              facilityId: ID.facility,
              facilityName: 'North Park',
              timezone: 'America/Los_Angeles',
              resources: [],
            },
          }),
        ),
        'POST /fixtures/{id}/results': fail(409, 'INVALID_TRANSITION', 'reload_and_retry', {
          message: 'The fixture has not started yet.',
          details: {
            code: 'FIXTURE_NOT_STARTED',
            fixtureId: ID.fixture,
            scheduledStart: '2026-11-14T18:00:00.000Z',
            classification: 'completed',
          },
        }),
      },
    });
    render(app.at(`/leagues/fixtures/${ID.fixture}/results`));
    await user.click(await screen.findByRole('button', { name: 'Enter the result' }));
    const form = screen.getByRole('form', { name: 'Submit a result' });
    await user.selectOptions(within(form).getByLabelText(/^Classification/), 'completed');
    await user.type(within(form).getByLabelText(/^Red score/), '5');
    await user.type(within(form).getByLabelText(/^Blue score/), '3');
    await user.click(within(form).getByRole('button', { name: 'Submit the result for review' }));
    expect(await within(form).findByText('The game has not started yet')).toBeInTheDocument();
    expect(
      within(form).getByText(
        // SPK-SCHED-008: the park's time, wherever the browser is
        /once the game has kicked off \(scheduled .*2026.* 10:00 AM PST\)\. Before then only/,
      ),
    ).toBeInTheDocument();
    expect(getErrorCode(form, 'INVALID_TRANSITION (FIXTURE_NOT_STARTED)')).toBeInTheDocument();
    expect(within(form).queryByText('This record changed')).toBeNull();
    expect(within(form).queryByRole('button', { name: 'Reload' })).toBeNull();
  });

  it('SPK-RESULT-002: a forfeit asks only who forfeited: the score is the rule set’s, against that team, and is not sent', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...routes([]),
        'GET /fixtures/{id}': ok({
          ...fixtureDetail(),
          forfeitScore: { scoreFor: 5, scoreAgainst: 0 },
        }),
        'POST /fixtures/{id}/results': created(resultRevision({ classification: 'forfeit' })),
      },
    });
    render(app.at(`/leagues/fixtures/${ID.fixture}/results`));
    await user.click(await screen.findByRole('button', { name: 'Enter the result' }));
    const form = screen.getByRole('form', { name: 'Submit a result' });
    await user.selectOptions(within(form).getByLabelText(/^Classification/), 'forfeit');
    expect(within(form).queryByLabelText(/^Red score/)).toBeNull();
    expect(within(form).getByTestId('forfeit-score')).toHaveTextContent(
      'Choose the team that forfeited',
    );
    await user.selectOptions(within(form).getByLabelText(/^Forfeiting team/), ID.entryBlue);
    expect(within(form).getByText('Recorded as 5–0 to Red.')).toBeInTheDocument();
    await user.selectOptions(within(form).getByLabelText(/^Forfeiting team/), ID.entryRed);
    expect(within(form).getByText('Recorded as 5–0 to Blue.')).toBeInTheDocument();
    await user.click(within(form).getByRole('button', { name: 'Submit the result for review' }));
    await waitFor(() =>
      expect(app.fake.requests.find((r) => r.method === 'POST')?.body).toEqual({
        classification: 'forfeit',
        forfeitingEntryId: ID.entryRed,
      }),
    );
  });

  it('SPK-RESULT-004: a correction starts from the official result and carries its cards unchanged', async () => {
    const user = userEvent.setup();
    const card = { personId: ID.person, teamEntryId: ID.entryRed, kind: 'yellow', minute: 34 };
    const withCards = { ...official, details: { ...official.details, cards: [card] } };
    const app = createTestApp({
      routes: {
        ...routes([withCards]),
        'GET /person-names': personNames({ [ID.person]: ['Robin', 'Reyes', 'adult'] }),
        'POST /fixtures/{id}/results': created(correction),
      },
    });
    render(app.at(`/leagues/fixtures/${ID.fixture}/results`));
    await user.click(await screen.findByRole('button', { name: 'Start a correction' }));
    const form = screen.getByRole('form', { name: 'Submit a correction' });
    // Prefilled from the official revision.
    expect(within(form).getByLabelText(/^Classification/)).toHaveValue('completed');
    expect(within(form).getByLabelText(/^Red score/)).toHaveValue('3');
    const carried = within(form).getByRole('list', { name: 'Cards in this revision' });
    expect(await within(carried).findByText(/Robin Reyes/)).toBeInTheDocument();
    await user.click(
      within(form).getByRole('button', { name: 'Submit the correction for review' }),
    );
    expect(within(form).getByText('A correction needs a reason.')).toBeInTheDocument();
    await user.clear(within(form).getByLabelText(/^Red score/));
    await user.type(within(form).getByLabelText(/^Red score/), '2');
    await user.clear(within(form).getByLabelText(/^Blue score/));
    await user.type(within(form).getByLabelText(/^Blue score/), '2');
    await user.type(
      within(form).getByLabelText(/^Reason for the correction/),
      'Score sheet showed 2-2.',
    );
    await user.click(
      within(form).getByRole('button', { name: 'Submit the correction for review' }),
    );
    expect(await within(form).findByText('Revision 2 submitted')).toBeInTheDocument();
    expect(app.fake.requests.find((r) => r.method === 'POST')?.body).toEqual({
      classification: 'completed',
      homeScore: 2,
      awayScore: 2,
      cards: [card],
      reason: 'Score sheet showed 2-2.',
      // R4-LIFECYCLES-REVISIONS-02: the correction names the official revision it starts from
      correctsRevisionId: ID.result1,
      expectedRevision: withCards.revision,
    });
  });

  it('R4-LIFECYCLES-REVISIONS-02 / §4.9: a correction whose official base was replaced meanwhile says so and reloads the results', async () => {
    const user = userEvent.setup();
    let resultReads = 0;
    const app = createTestApp({
      routes: {
        ...routes([official]),
        'GET /fixtures/{id}/results': () => {
          resultReads += 1;
          return new Response(JSON.stringify([official]), { status: 200 });
        },
        'POST /fixtures/{id}/results': fail(409, 'STALE_REVISION', 'reload_and_retry', {
          details: {
            code: 'CORRECTION_BASE_STALE',
            correctsRevisionId: ID.result1,
            officialRevisionId: ID.result2,
          },
        }),
      },
    });
    render(app.at(`/leagues/fixtures/${ID.fixture}/results`));
    await user.click(await screen.findByRole('button', { name: 'Start a correction' }));
    const form = screen.getByRole('form', { name: 'Submit a correction' });
    await user.type(within(form).getByLabelText(/^Reason for the correction/), 'Wrong score.');
    const readsBefore = resultReads;
    await user.click(
      within(form).getByRole('button', { name: 'Submit the correction for review' }),
    );
    expect(await screen.findByTestId('correction-base-changed')).toHaveTextContent(
      /official result changed since this correction was started/,
    );
    expect(app.fake.requests.find((r) => r.method === 'POST')?.body).toMatchObject({
      correctsRevisionId: ID.result1,
      expectedRevision: official.revision,
    });
    await waitFor(() => expect(resultReads).toBeGreaterThan(readsBefore));
  });

  it('SPK-RESULT-005: a correction opened from a decided dispute names the dispute it answers', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: { ...routes([official]), 'POST /fixtures/{id}/results': created(correction) },
    });
    render(app.at(`/leagues/fixtures/${ID.fixture}/results?disputeId=${ID.dispute}`));
    await user.click(await screen.findByRole('button', { name: 'Start a correction' }));
    const form = screen.getByRole('form', { name: 'Submit a correction' });
    expect(within(form).getByText(/^Answers dispute/)).toBeInTheDocument();
    await user.type(within(form).getByLabelText(/^Reason for the correction/), 'Dispute upheld.');
    await user.click(
      within(form).getByRole('button', { name: 'Submit the correction for review' }),
    );
    await within(form).findByText('Revision 2 submitted');
    expect(app.fake.requests.find((r) => r.method === 'POST')?.body).toMatchObject({
      disputeId: ID.dispute,
    });
  });

  it('SPK-RESULT-001: a revision returned for correction is resubmitted with POST /results/{id}/submit', async () => {
    const user = userEvent.setup();
    const returned = resultRevision({
      id: ID.result1,
      status: 'draft',
      returnReason: 'Home score is wrong',
      revision: 3,
    });
    const app = createTestApp({
      routes: {
        ...routes([returned]),
        'POST /results/{id}/submit': ok({ ...returned, status: 'submitted', revision: 4 }),
      },
    });
    render(app.at(`/leagues/fixtures/${ID.fixture}/results`));
    const card = await screen.findByTestId(`returned-${ID.result1}`);
    expect(within(card).getByText('Returned for correction')).toBeInTheDocument();
    expect(
      within(card).getByText('What needs correcting: Home score is wrong'),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        'A returned revision is waiting to be corrected and resubmitted before another one.',
      ),
    ).toBeInTheDocument();
    await user.click(within(card).getByRole('button', { name: 'Correct and resubmit' }));
    const form = within(card).getByRole('form', { name: 'Resubmit the returned result' });
    await user.clear(within(form).getByLabelText(/^Red score/));
    await user.type(within(form).getByLabelText(/^Red score/), '4');
    await user.click(within(form).getByRole('button', { name: 'Resubmit for review' }));
    await waitFor(() =>
      expect(app.fake.requests.some((r) => r.route === '/results/{id}/submit')).toBe(true),
    );
    const post = app.fake.requests.find((r) => r.route === '/results/{id}/submit');
    expect(post?.params).toEqual({ id: ID.result1 });
    expect(post?.body).toEqual({
      classification: 'completed',
      homeScore: 4,
      awayScore: 1,
      expectedRevision: 3,
    });
  });

  it('says when nothing was submitted, and when results are not available', async () => {
    const app = createTestApp({ routes: routes([]) });
    render(app.at(`/leagues/fixtures/${ID.fixture}/results`));
    expect(await screen.findByRole('heading', { name: 'Nothing submitted' })).toBeInTheDocument();

    const denied = createTestApp({
      routes: { 'GET /fixtures/{id}/results': fail(404, 'NOT_FOUND', 'verify_reference') },
    });
    render(denied.at(`/leagues/fixtures/${ID.fixture}/results`));
    await waitFor(() => expect(screen.getAllByText('Not available').length).toBeGreaterThan(0));
  });
});

describe('SCR-S-11 shootout winner of a drawn bracket game (CMP-10, SPK-COMP-001)', () => {
  const shootoutRules = ruleSet({ content: ruleSetContent({ tiebreak: { playoff: 'shootout' } }) });
  const bracketRoutes = (rules = shootoutRules) => ({
    ...routes([]),
    'GET /seasons/{id}': ok(season()),
    'GET /rule-sets/{id}': ok(rules),
    'GET /seasons/{id}/bracket-nodes': ok([bracketNode({ fixtureId: ID.fixture })]),
  });

  async function enterDraw(user: ReturnType<typeof userEvent.setup>) {
    await user.click(await screen.findByRole('button', { name: 'Enter the result' }));
    const form = screen.getByRole('form', { name: 'Submit a result' });
    await user.selectOptions(within(form).getByLabelText(/^Classification/), 'completed');
    await user.type(within(form).getByLabelText(/^Red score/), '2');
    await user.type(within(form).getByLabelText(/^Blue score/), '2');
    return form;
  }

  it('offers the shootout winner for a drawn bracket game, nothing preselected, and sends it', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...bracketRoutes(),
        'POST /fixtures/{id}/results': created(
          resultRevision({ homeScore: 2, awayScore: 2, shootoutWinnerEntryId: ID.entryBlue }),
        ),
      },
    });
    render(app.at(`/leagues/fixtures/${ID.fixture}/results`));
    const form = await enterDraw(user);
    const winner = await within(form).findByLabelText(/^Shootout winner/);
    expect(winner).toHaveValue('');
    await user.selectOptions(winner, ID.entryBlue);
    await user.click(within(form).getByRole('button', { name: 'Submit the result for review' }));
    await within(form).findByText('Revision 1 submitted');
    expect(app.fake.requests.find((r) => r.method === 'POST')?.body).toEqual({
      classification: 'completed',
      homeScore: 2,
      awayScore: 2,
      shootoutWinnerEntryId: ID.entryBlue,
    });
  });

  it('shows the API’s SHOOTOUT_NOT_ALLOWED refusal on the field', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        ...bracketRoutes(),
        'POST /fixtures/{id}/results': fail(400, 'VALIDATION_FAILED', 'correct_input', {
          message: 'A shootout does not decide this game under its rule set.',
          details: { code: 'SHOOTOUT_NOT_ALLOWED', fixtureId: ID.fixture },
        }),
      },
    });
    render(app.at(`/leagues/fixtures/${ID.fixture}/results`));
    const form = await enterDraw(user);
    await user.selectOptions(await within(form).findByLabelText(/^Shootout winner/), ID.entryRed);
    await user.click(within(form).getByRole('button', { name: 'Submit the result for review' }));
    expect(await within(form).findByText(/Leave the shootout winner empty/)).toBeInTheDocument();
    expect(await findErrorCode(form, 'VALIDATION_FAILED')).toBeInTheDocument();
  });

  it('offers no shootout for a league game or a rule set that decides draws another way', async () => {
    const user = userEvent.setup();
    const league = createTestApp({
      routes: {
        ...bracketRoutes(),
        'GET /seasons/{id}/bracket-nodes': ok([bracketNode({ fixtureId: ID.fixture2 })]),
      },
    });
    render(league.at(`/leagues/fixtures/${ID.fixture}/results`));
    const form = await enterDraw(user);
    await waitFor(() =>
      expect(league.fake.requests.some((r) => r.route === '/seasons/{id}/bracket-nodes')).toBe(
        true,
      ),
    );
    expect(within(form).queryByLabelText(/^Shootout winner/)).toBeNull();
  });

  it('says how a drawn bracket game is decided when the rule set names a replay', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: bracketRoutes(
        ruleSet({ content: ruleSetContent({ tiebreak: { playoff: 'replay' } }) }),
      ),
    });
    render(app.at(`/leagues/fixtures/${ID.fixture}/results`));
    const form = await enterDraw(user);
    expect(await within(form).findByTestId('no-shootout')).toHaveTextContent(/decided by a replay/);
    expect(within(form).queryByLabelText(/^Shootout winner/)).toBeNull();
  });

  it('shows the shootout winner on the revision', async () => {
    const app = createTestApp({
      routes: routes([
        resultRevision({ homeScore: 1, awayScore: 1, shootoutWinnerEntryId: ID.entryRed }),
      ]),
    });
    render(app.at(`/leagues/fixtures/${ID.fixture}/results`));
    expect(await screen.findByTestId(`shootout-${ID.result1}`)).toHaveTextContent(
      'Shootout won by Red',
    );
  });
});

describe('SCR-S-11 ResultsReviewQueueScreen (SPK-AT-014, SPK-FIX-002)', () => {
  it('lists open correction reviews and incomplete seasons with links to their records', async () => {
    const app = createTestApp({
      routes: {
        'GET /exceptions': ok(
          page([
            reviewTask(),
            reviewTask({
              id: ID.operation,
              category: 'competition.incomplete_season',
              title: 'Season published with unscheduled fixtures',
              affected: { type: 'season', id: ID.season },
              severity: 'warning',
              // A game that lost its date names the game; the follow-up is still the season's.
              details: { unscheduledFixtures: 2, fixtureId: ID.fixture, eventId: null },
              deadlineAt: '2026-10-31T12:00:00.000Z',
            }),
            reviewTask({ id: ID.dispute, category: 'other.thing', title: 'Unrelated' }),
          ]),
        ),
      },
    });
    render(app.at('/leagues/results-review'));
    const corrections = await screen.findByRole('list', { name: 'Corrections awaiting review' });
    expect(
      within(corrections).getByText('Result correction affects published history'),
    ).toBeInTheDocument();
    expect(within(corrections).getByText(/Affects 1 bracket node/)).toBeInTheDocument();
    expect(
      within(corrections).getByRole('link', { name: 'Review the correction' }),
    ).toHaveAttribute('href', `/leagues/fixtures/${ID.fixture}/results`);
    const seasons = screen.getByRole('list', { name: 'Seasons with remaining obligations' });
    expect(within(seasons).getByText('2 fixture(s) still unscheduled.')).toBeInTheDocument();
    expect(
      within(seasons).getByRole('link', { name: 'Open the games that need a date' }),
    ).toHaveAttribute('href', `/leagues/seasons/${ID.season}/fixtures?show=needs-date`);
    expect(screen.queryByText('Unrelated')).toBeNull();
    expect(
      screen.getByRole('heading', { name: 'Submitted results awaiting publication' }),
    ).toBeInTheDocument();
    expect(app.fake.requests.find((r) => r.route === '/exceptions')?.query).toMatchObject({
      queue: 'league_manager',
    });
  });

  it('shows the queue as not available when the viewer may not read it', async () => {
    const app = createTestApp({
      routes: {
        'GET /exceptions': fail(403, 'ACCESS_DENIED', 'contact_support_or_request_access'),
      },
    });
    render(app.at('/leagues/results-review'));
    expect(await screen.findByText('Not available')).toBeInTheDocument();
  });
});

describe('SCR-S-11 submitted results across fixtures (CMP-05, SPK-RESULT-001)', () => {
  it('lists a season’s submitted revisions with their fixture and a link to publish', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        'GET /exceptions': ok(page([])),
        'GET /seasons': ok([season()]),
        'GET /seasons/{id}/result-revisions': ok(page([correction], 'more-results')),
        'GET /fixtures/{id}': ok(fixtureDetail({ venue: venue() })),
      },
    });
    render(app.at('/leagues/results-review'));
    expect(await screen.findByText('Choose a season to see its submitted results.')).toBeVisible();
    await user.selectOptions(await screen.findByLabelText(/^Season/), ID.season);
    const list = await screen.findByRole('list', { name: 'Submitted results' });
    expect(await within(list).findByText('Red v Blue, revision 2')).toBeInTheDocument();
    expect(within(list).getByText('Result submitted')).toBeInTheDocument();
    expect(within(list).getByText(/Red 2 – 2 Blue/)).toBeInTheDocument();
    expect(within(list).getByRole('link', { name: 'Review and publish' })).toHaveAttribute(
      'href',
      `/leagues/fixtures/${ID.fixture}/results`,
    );
    const read = app.fake.requests.find((r) => r.route === '/seasons/{id}/result-revisions');
    expect(read?.query.status).toBe('submitted');
    expect(screen.getByRole('button', { name: 'Load more submitted results' })).toBeVisible();
  });
});

describe('SCR-S-11 SeasonResultsScreen (CMP-05, SPK-RESULT-004)', () => {
  const superseded = resultRevision({
    status: 'superseded',
    publishedBy: { kind: 'staff', accountId: null, personId: null, actorLabel: 'L. Manager' },
    publishedAt: '2026-11-08T09:00:00.000Z',
    supersededAt: '2026-11-09T09:00:00.000Z',
    supersededByRevisionId: ID.result2,
  });
  const replacing = resultRevision({
    id: ID.result2,
    revisionNo: 2,
    status: 'official',
    supersedesRevisionId: ID.result1,
    reason: 'Scorer corrected after video review.',
    publishedBy: { kind: 'staff', accountId: null, personId: null, actorLabel: 'L. Manager' },
    publishedAt: '2026-11-09T09:00:00.000Z',
  });

  it('keeps the history: superseded and correcting revisions with actor, reason and time', async () => {
    const app = createTestApp({
      routes: {
        'GET /seasons/{id}': ok(season()),
        'GET /seasons/{id}/result-revisions': ok(page([replacing, superseded])),
        'GET /fixtures/{id}': ok(fixtureDetail()),
      },
    });
    render(app.at(`/leagues/seasons/${ID.season}/results`));
    const list = await screen.findByRole('list', { name: 'Result revisions' });
    const items = within(list).getAllByRole('listitem');
    expect(within(items[0] as HTMLElement).getByText('Result official')).toBeInTheDocument();
    expect(
      within(items[0] as HTMLElement).getByText(/Scorer corrected after video review/),
    ).toBeInTheDocument();
    expect(within(items[1] as HTMLElement).getByText('Result superseded')).toBeInTheDocument();
    expect(within(items[1] as HTMLElement).getByText(/Superseded .* by revision/)).toBeVisible();
    expect(within(items[1] as HTMLElement).getByText(/published by L. Manager/)).toBeVisible();
  });

  it('filters by status, shows the empty state, and a refused read as not available', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        'GET /seasons/{id}': ok(season()),
        'GET /seasons/{id}/result-revisions': ok(page([])),
      },
    });
    render(app.at(`/leagues/seasons/${ID.season}/results`));
    expect(await screen.findByRole('heading', { name: 'No result revisions' })).toBeVisible();
    await user.selectOptions(screen.getByLabelText('Result status'), 'submitted');
    await waitFor(() =>
      expect(
        app.fake.requests.some(
          (r) => r.route === '/seasons/{id}/result-revisions' && r.query.status === 'submitted',
        ),
      ).toBe(true),
    );

    const denied = createTestApp({
      routes: {
        'GET /seasons/{id}': ok(season()),
        'GET /seasons/{id}/result-revisions': fail(
          403,
          'ACCESS_DENIED',
          'contact_support_or_request_access',
        ),
      },
    });
    render(denied.at(`/leagues/seasons/${ID.season}/results`));
    expect(await screen.findByText('Not available')).toBeInTheDocument();
  });

  it('tells a fixture that failed to load apart from one that is not available', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        'GET /seasons/{id}': ok(season()),
        'GET /seasons/{id}/result-revisions': ok(page([replacing])),
        'GET /fixtures/{id}': fail(500, 'INTERNAL_ERROR', 'retry_later'),
      },
    });
    render(app.at(`/leagues/seasons/${ID.season}/results`));
    const list = await screen.findByRole('list', { name: 'Result revisions' });
    expect(
      await within(list).findByText(/Fixture could not load \(INTERNAL_ERROR\)/),
    ).toBeInTheDocument();
    expect(within(list).queryByText(/Fixture not available/)).toBeNull();
    app.fake.set('GET /fixtures/{id}', ok(fixtureDetail()));
    await user.click(within(list).getByRole('button', { name: 'Try loading the fixture again' }));
    expect(await within(list).findByText(/Red v Blue, revision 2/)).toBeInTheDocument();

    const hidden = createTestApp({
      routes: {
        'GET /seasons/{id}': ok(season()),
        'GET /seasons/{id}/result-revisions': ok(page([replacing])),
        'GET /fixtures/{id}': fail(404, 'NOT_FOUND', 'verify_reference'),
      },
    });
    render(hidden.at(`/leagues/seasons/${ID.season}/results`));
    expect(await screen.findByText(/Fixture not available, revision 2/)).toBeInTheDocument();
    expect(screen.queryByText(/could not load/)).toBeNull();
  });

  it('shows the API error code with Try again when the list fails', async () => {
    const app = createTestApp({
      routes: {
        'GET /seasons/{id}': ok(season()),
        'GET /seasons/{id}/result-revisions': fail(500, 'INTERNAL_ERROR', 'retry_later'),
      },
    });
    render(app.at(`/leagues/seasons/${ID.season}/results`));
    expect((await screen.findAllByText(/INTERNAL_ERROR/)).length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: /try again/i })).toBeVisible();
  });
});
