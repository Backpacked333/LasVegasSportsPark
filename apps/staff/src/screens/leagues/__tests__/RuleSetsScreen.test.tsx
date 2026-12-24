/**
 * SCR-S-08 rule sets (SPK-COMP-002 every listed rule, irrelevant format fields disabled;
 * SPK-RESULT-003 versioned rule sets; SPK-UX-008 validation failure; SPK-UX-009 keyboard-operable
 * tiebreaker order). A new rule set starts from the values the API serves, which the form says are
 * to be checked; the client holds none (DEC-002).
 */
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { createTestApp } from '../../../testing/test-app';
import {
  ID,
  created,
  fail,
  ok,
  ruleSet,
  ruleSetContent,
} from '../../../features/competition/__tests__/fixtures';
import {
  buildContent,
  changedFrom,
  contentFieldErrors,
  draftFromContent,
  emptyDraft,
} from '../rule-set-form';
import { expectDecisions } from '../../../testing/decisions';
import { getErrorCode } from '../../../testing/error-code';

/** What `GET /rule-sets/starting-values?format=futsal` answers here (made-up values). */
const futsalStart = () => ({
  format: 'futsal',
  content: ruleSetContent({
    playersOnField: 5,
    rosterMin: 5,
    indoorBoarded: null,
    futsal: {
      accumulatedFoulsLimit: 5,
      secondPenaltySpot: true,
      kickIns: true,
      timeoutsPerHalf: 1,
    },
  }),
});

describe('SCR-S-08 rule-set form model (SPK-COMP-002)', () => {
  it('round-trips a stored version into the next version unchanged', () => {
    const content = ruleSetContent();
    const built = buildContent('indoor_boarded', draftFromContent(content as never));
    expect(built.errors).toEqual({});
    expect(built.content).toEqual(content);
  });

  it('keeps how a drawn playoff game is decided and the jersey numbers of a stored version', () => {
    const content = ruleSetContent({
      shootout: { enabled: true, kicks: 5 },
      tiebreak: { playoff: 'shootout' },
      roster: { ...ruleSetContent().roster, jerseyNumbers: { min: 0, max: 99 } },
    });
    const draft = draftFromContent(content as never);
    expect(buildContent('indoor_boarded', draft)).toEqual({ content, errors: {} });
    draft.values['roster.jerseyNumbers.max'] = '';
    expect(buildContent('indoor_boarded', draft).errors).toEqual({
      'roster.jerseyNumbers.max': 'Enter the highest number.',
    });
    draft.values['roster.jerseyNumbers.min'] = '50';
    draft.values['roster.jerseyNumbers.max'] = '9';
    expect(buildContent('indoor_boarded', draft).errors).toEqual({
      'roster.jerseyNumbers.max': 'The highest number cannot be below the lowest.',
    });
  });

  it('says which answers differ from the start, in the words of the form', () => {
    const start = draftFromContent(ruleSetContent() as never);
    const draft = {
      ...start,
      values: {
        ...start.values,
        protestDeadlineHours: '24',
        drawsAllowed: 'no',
        // Not asked for this format, so not a change.
        'futsal.kickIns': 'yes',
      },
      submitRoles: [...start.submitRoles, 'league_manager' as const],
    };
    expect([...changedFrom(start, draft, 'indoor_boarded').values()]).toEqual([
      { path: 'drawsAllowed', label: 'Draws allowed', from: 'Yes' },
      { path: 'protestDeadlineHours', label: 'Protest deadline (hours)', from: '48' },
      { path: 'resultApproval.submitRoles', label: 'Roles that submit results', from: 'Official' },
    ]);
    expect(changedFrom(start, start, 'indoor_boarded').size).toBe(0);
  });

  it('presets nothing: an empty draft lists every unanswered rule', () => {
    const built = buildContent('outdoor', emptyDraft());
    expect(built.content).toBeNull();
    expect(built.errors.playersOnField).toBe('Enter a whole number.');
    expect(built.errors['substitutions.unlimited']).toBe('Choose yes or no.');
    expect(built.errors.tiebreakers).toBe('Add at least one tiebreaker.');
    expect(built.errors['resultApproval.approveRoles']).toBe('Choose at least one role.');
    expect(built.errors['outdoor.offside']).toBe('Choose yes or no.');
    // A section that does not apply to the format is never asked for.
    expect(built.errors['futsal.kickIns']).toBeUndefined();
    // Sin bins do not apply to outdoor soccer.
    expect(built.errors['cards.sinBinMinutes']).toBeUndefined();
  });

  it('sends the sections of other formats as null and forces rolling substitutions indoors', () => {
    const draft = draftFromContent(
      ruleSetContent({
        substitutions: { unlimited: true, maxPerMatch: null, rolling: false, reEntryAllowed: true },
      }) as never,
    );
    const built = buildContent('indoor_boarded', draft);
    expect(built.content?.substitutions.rolling).toBe(true);
    expect(built.content?.outdoor).toBeNull();
    expect(built.content?.futsal).toBeNull();
    expect(built.content?.smallSidedOther).toBeNull();
  });

  it('maps API field paths onto form fields', () => {
    expect(contentFieldErrors({ 'content.cards.sinBinMinutes': 'x', name: 'y' })).toEqual({
      'cards.sinBinMinutes': 'x',
      name: 'y',
    });
  });
});

describe('SCR-S-08 RuleSetsScreen (SPK-COMP-002, SPK-RESULT-003)', () => {
  it('lists the latest versions and names the pending DEC-002', async () => {
    const app = createTestApp({ routes: { 'GET /rule-sets': ok([ruleSet()]) } });
    render(app.at('/leagues/rule-sets'));
    const list = await screen.findByRole('list', { name: 'Rule sets' });
    expect(within(list).getByText('Indoor 6v6, version 1')).toBeInTheDocument();
    expect(app.fake.requests.find((r) => r.route === '/rule-sets')?.query).toEqual({
      latestOnly: 'true',
    });
    expectDecisions(document.body, 'DEC-002');
  });

  it('disables the sections that do not apply to the chosen format', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: { 'GET /rule-sets': ok([]), 'GET /rule-sets/starting-values': ok(futsalStart()) },
    });
    render(app.at('/leagues/rule-sets'));
    await user.click(await screen.findByRole('button', { name: 'New rule set' }));
    const form = screen.getByRole('form', { name: 'New rule set' });
    // Before a format is chosen every rule is disabled.
    expect(within(form).getByRole('group', { name: 'Players and match length' })).toBeDisabled();
    await user.selectOptions(within(form).getByLabelText(/^Format \(required\)/), 'futsal');
    expect(await within(form).findByRole('group', { name: 'Futsal rules' })).toBeEnabled();
    expect(within(form).getByRole('group', { name: 'Outdoor soccer rules' })).toBeDisabled();
    expect(within(form).getByRole('group', { name: 'Boarded indoor soccer rules' })).toBeDisabled();
    expect(
      within(form).getAllByText(
        'Does not apply to Futsal: these fields stay disabled and are not saved.',
      ),
    ).toHaveLength(3);
  });

  it('SPK-COMP-002: a new rule set starts from the values served for its format, says they are to be checked, and stores only what is saved', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        'GET /rule-sets': ok([ruleSet()]),
        'GET /rule-sets/starting-values': ok(futsalStart()),
        'POST /rule-sets': created(ruleSet({ name: 'Futsal open', format: 'futsal' })),
      },
    });
    render(app.at('/leagues/rule-sets'));
    await user.click(await screen.findByRole('button', { name: 'New rule set' }));
    const form = screen.getByRole('form', { name: 'New rule set' });
    expect(app.fake.requests.some((r) => r.route === '/rule-sets/starting-values')).toBe(false);
    await user.selectOptions(within(form).getByLabelText(/^Format \(required\)/), 'futsal');
    expect(await within(form).findByTestId('starting-values-note')).toHaveTextContent(
      'Starting values for Futsal, not your league’s rules. Check every answer and change what differs. Nothing is saved or used until you create the rule set.',
    );
    expect(app.fake.requests.find((r) => r.route === '/rule-sets/starting-values')?.query).toEqual({
      format: 'futsal',
    });
    const protest = within(form).getByLabelText(/^Protest deadline/);
    expect(protest).toHaveValue('48');
    expect(within(form).getByLabelText(/^Kick-ins/)).toHaveValue('yes');

    // What was changed from the starting values stands at the field and before the button.
    await user.clear(protest);
    await user.type(protest, '24');
    expect(protest).toHaveAccessibleDescription('Changed. Starting value: 48');
    expect(
      within(form).getByText('You changed 1 answer: Protest deadline (hours).'),
    ).toBeInTheDocument();

    // A name in use would add a version to that rule set: the form asks for another one.
    const name = within(form).getByLabelText(/^Rule set name/);
    await user.type(name, 'Indoor 6v6');
    await user.click(within(form).getByRole('button', { name: 'Create rule set' }));
    expect(name).toHaveAccessibleDescription(/A rule set with this name exists/);
    expect(app.fake.requests.some((r) => r.method === 'POST')).toBe(false);

    await user.clear(name);
    await user.type(name, 'Futsal open');
    await user.click(within(form).getByRole('button', { name: 'Create rule set' }));
    expect(await within(form).findByText('Futsal open, version 1 saved')).toBeInTheDocument();
    expect(app.fake.requests.find((r) => r.method === 'POST')?.body).toEqual({
      name: 'Futsal open',
      format: 'futsal',
      content: { ...futsalStart().content, protestDeadlineHours: 24 },
    });
  });

  it('SPK-UX-008: when the starting values do not load, the form can be answered from empty; an incomplete one is not sent and keeps its input', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        'GET /rule-sets': ok([]),
        'GET /rule-sets/starting-values': fail(503, 'INTERNAL_ERROR', 'retry'),
      },
    });
    render(app.at('/leagues/rule-sets'));
    await user.click(await screen.findByRole('button', { name: 'New rule set' }));
    const form = screen.getByRole('form', { name: 'New rule set' });
    await user.type(within(form).getByLabelText(/^Rule set name/), 'Futsal open');
    await user.selectOptions(within(form).getByLabelText(/^Format \(required\)/), 'futsal');
    await user.click(await within(form).findByRole('button', { name: 'Start with empty answers' }));
    expect(within(form).queryByTestId('starting-values-note')).toBeNull();
    await user.click(within(form).getByRole('button', { name: 'Create rule set' }));
    expect(within(form).getByText(/answers need attention/)).toBeInTheDocument();
    expect(within(form).getByLabelText(/^Rule set name/)).toHaveValue('Futsal open');
    expect(app.fake.requests.some((r) => r.method === 'POST')).toBe(false);
  });

  it('SPK-COMP-002: a copy starts from an existing rule set, under its own name and as version 1', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        'GET /rule-sets': ok([ruleSet()]),
        'POST /rule-sets': created(ruleSet({ name: 'Indoor 6v6 copy', id: ID.season })),
      },
    });
    render(app.at('/leagues/rule-sets'));
    await user.click(await screen.findByRole('button', { name: 'Copy Indoor 6v6, version 1' }));
    const form = screen.getByRole('form', { name: 'Copy of Indoor 6v6' });
    expect(within(form).getByLabelText(/^Rule set name/)).toHaveValue('Indoor 6v6 copy');
    const win = within(form).getByLabelText(/^Points for a win/);
    await user.clear(win);
    await user.type(win, '2');
    expect(win).toHaveAccessibleDescription('Changed. In Indoor 6v6: 3');
    await user.click(within(form).getByRole('button', { name: 'Create rule set' }));
    expect(await within(form).findByText('Indoor 6v6 copy, version 1 saved')).toBeInTheDocument();
    expect(app.fake.requests.find((r) => r.method === 'POST')?.body).toEqual({
      name: 'Indoor 6v6 copy',
      format: 'indoor_boarded',
      content: ruleSetContent({
        scoring: { win: 2, draw: 1, loss: 0, forfeitWin: 3, forfeitLoss: 0 },
      }),
    });
  });

  it('saves the next version prefilled from the version it supersedes', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        'GET /rule-sets': ok([ruleSet()]),
        'POST /rule-sets': created(ruleSet({ version: 2, id: ID.season })),
      },
    });
    render(app.at('/leagues/rule-sets'));
    await user.click(await screen.findByRole('button', { name: 'New version of Indoor 6v6' }));
    const form = screen.getByRole('form', { name: 'New version of Indoor 6v6' });
    const protest = within(form).getByLabelText(/^Protest deadline/);
    expect(protest).toHaveValue('48');
    await user.clear(protest);
    await user.type(protest, '72');
    await user.click(within(form).getByRole('button', { name: 'Save version 2' }));
    expect(await within(form).findByText('Indoor 6v6, version 2 saved')).toBeInTheDocument();
    const post = app.fake.requests.find((r) => r.method === 'POST');
    const body = post?.body as {
      name: string;
      format: string;
      content: { protestDeadlineHours: number };
    };
    expect(body.name).toBe('Indoor 6v6');
    expect(body.format).toBe('indoor_boarded');
    expect(body.content.protestDeadlineHours).toBe(72);
    expect(post?.headers['idempotency-key']).toMatch(/^key-/);
  });

  it('shows the API’s field messages for an invalid rule set', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        'GET /rule-sets': ok([ruleSet()]),
        'POST /rule-sets': fail(400, 'VALIDATION_FAILED', 'correct_input', {
          message: 'Request validation failed.',
          details: [
            {
              path: 'content.rosterMin',
              message: 'The roster minimum cannot be more than the roster maximum',
            },
          ],
        }),
      },
    });
    render(app.at('/leagues/rule-sets'));
    await user.click(await screen.findByRole('button', { name: 'New version of Indoor 6v6' }));
    const form = screen.getByRole('form', { name: 'New version of Indoor 6v6' });
    await user.click(within(form).getByRole('button', { name: 'Save version 2' }));
    await waitFor(() =>
      expect(
        within(form).getAllByText('The roster minimum cannot be more than the roster maximum')
          .length,
      ).toBeGreaterThan(0),
    );
    expect(within(form).getByLabelText(/^Roster minimum/)).toHaveAttribute('aria-invalid', 'true');
    expect(getErrorCode(form, 'VALIDATION_FAILED')).toBeInTheDocument();
    // The form is long: the button says which question it is, in the words of the form.
    expect(
      within(form).getByText('One answer needs attention: Roster minimum.'),
    ).toBeInTheDocument();
    expect(form).not.toHaveTextContent('content.rosterMin');
  });

  it('SPK-UX-008: names the answers that are missing, and refuses a name in use however it is written', async () => {
    const user = userEvent.setup();
    const app = createTestApp({ routes: { 'GET /rule-sets': ok([ruleSet()]) } });
    render(app.at('/leagues/rule-sets'));
    await user.click(await screen.findByRole('button', { name: 'Copy Indoor 6v6, version 1' }));
    const form = screen.getByRole('form', { name: 'Copy of Indoor 6v6' });
    const name = within(form).getByLabelText(/^Rule set name/);
    await user.clear(name);
    await user.type(name, 'indoor 6V6 ');
    await user.clear(within(form).getByLabelText(/^Match length/));
    await user.click(within(form).getByRole('button', { name: 'Create rule set' }));
    expect(
      within(form).getByText('2 answers need attention: Rule set name, Match length (minutes).'),
    ).toBeInTheDocument();
    expect(name).toHaveAccessibleDescription(/A rule set with this name exists/);
    expect(app.fake.requests.some((r) => r.method === 'POST')).toBe(false);
  });

  it('orders tiebreakers with keyboard-operable Move buttons', async () => {
    const user = userEvent.setup();
    const app = createTestApp({ routes: { 'GET /rule-sets': ok([ruleSet()]) } });
    render(app.at('/leagues/rule-sets'));
    await user.click(await screen.findByRole('button', { name: 'New version of Indoor 6v6' }));
    const order = screen.getByRole('list', { name: 'Tiebreaker order' });
    expect(within(order).getAllByRole('listitem')[0]).toHaveTextContent('Points');
    await user.click(within(order).getByRole('button', { name: /Move Goal difference up/ }));
    const items = within(order).getAllByRole('listitem');
    expect(items[1]).toHaveTextContent('Goal difference');
  });
});
