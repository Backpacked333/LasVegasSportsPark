/**
 * SCR-S-08 rule sets (SPK-COMP-002 configurable formats and rule sets, SPK-RESULT-003 versioned
 * rule sets, SPK-UX-008): versions are immutable; posting an existing name creates its next
 * version, never an edit. A new version starts from the version it supersedes, a copy from the rule
 * set it copies, and a new rule set from the values the API serves for its format, which the form
 * says are to be checked (DEC-002): nothing is stored before the league manager saves. Validation
 * failures (a rule set incomplete for its format) show each field message next to its field, name
 * those fields at the button and keep the input.
 */
import type { Schema } from '@sportspark/api-client';
import { useState } from 'react';
import { useApiCommand } from '../../api/useApiCommand';
import { useApiQuery } from '../../api/useApiQuery';
import { CommandButton } from '../../features/competition/CommandButton';
import { CommandError, fieldErrorsOf } from '../../features/competition/CommandError';
import { keys, PendingNote, SuccessNote } from '../../features/competition/feedback';
import { CheckboxField, SelectField, TextField } from '../../features/competition/fields';
import { formatInstant } from '../../features/competition/format';
import { SPORT_FORMAT, humanizeCode } from '../../features/competition/labels';
import { LeaguesNav } from '../../features/competition/nav';
import { PENDING } from '../../features/competition/pending';
import { Button } from '../../ui/Button';
import { ErrorReference } from '../../ui/ErrorReference';
import { QueryBoundary } from '../../ui/QueryBoundary';
import { StateView } from '../../ui/StateView';
import { FORMAT_OPTIONS } from './LeaguesScreen';
import { RuleSetFields } from './RuleSetForm';
import {
  buildContent,
  changedFrom,
  contentFieldErrors,
  draftFromContent,
  emptyDraft,
  labelOf,
  type RuleDraft,
  type SportFormat,
} from './rule-set-form';

type RuleSet = Schema<'RuleSet'>;

/** What the form starts from: a format's starting values, a copy, or the version it supersedes. */
type Start =
  { from: 'format' } | { from: 'copy'; ruleSet: RuleSet } | { from: 'version'; ruleSet: RuleSet };

const titleOf = (start: Start): string =>
  start.from === 'format'
    ? 'New rule set'
    : start.from === 'copy'
      ? `Copy of ${start.ruleSet.name}`
      : `New version of ${start.ruleSet.name}`;

const sameName = (a: string, b: string): boolean =>
  a.trim().toLowerCase() === b.trim().toLowerCase();

function RuleSetEditor({
  start,
  known,
  onDone,
}: {
  start: Start;
  /** The rule sets there are: a name in use would add a version to that rule set instead. */
  known: readonly RuleSet[];
  onDone: () => void;
}) {
  const create = useApiCommand('post', '/rule-sets', { invalidate: keys('/rule-sets') });
  const base = start.from === 'format' ? null : start.ruleSet;
  const nextVersion =
    start.from === 'version'
      ? Math.max(
          start.ruleSet.version,
          ...known.filter((r) => r.name === start.ruleSet.name).map((r) => r.version),
        ) + 1
      : null;
  const [name, setName] = useState(
    start.from === 'version' ? start.ruleSet.name : base ? `${base.name} copy` : '',
  );
  const [format, setFormat] = useState<SportFormat | ''>(base?.format ?? '');
  // The answers as they were filled in, to say later what was changed; null until a format's
  // starting values have arrived.
  const [filled, setFilled] = useState<{ format: SportFormat; draft: RuleDraft } | null>(() =>
    base ? { format: base.format, draft: draftFromContent(base.content) } : null,
  );
  const [draft, setDraft] = useState<RuleDraft>(() => filled?.draft ?? emptyDraft());
  const [errors, setErrors] = useState<Record<string, string>>({});
  const starting = useApiQuery({
    path: '/rule-sets/starting-values',
    request: { query: { format: format || 'outdoor' } },
    enabled: !base && !!format,
    staleTime: Infinity,
  });
  const fillIn = (from: SportFormat, values: RuleDraft) => {
    setFilled({ format: from, draft: values });
    setDraft(values);
    setErrors({});
  };
  if (!base && format && starting.data?.format === format && filled?.format !== format) {
    fillIn(format, draftFromContent(starting.data.content));
  }
  const ready = !!format && filled?.format === format;
  const changes = ready ? changedFrom(filled.draft, draft, format) : new Map();
  const apiErrors = contentFieldErrors(fieldErrorsOf(create.error));
  const shown = { ...apiErrors, ...errors };

  const submit = () => {
    const next: Record<string, string> = {};
    if (!name.trim()) next.name = 'Enter the rule set name.';
    else if (nextVersion === null && known.some((r) => sameName(r.name, name)))
      next.name =
        'A rule set with this name exists. Choose another name, or use its New version button.';
    const built = buildContent(format, draft);
    Object.assign(next, built.errors);
    setErrors(next);
    if (Object.keys(next).length > 0 || !built.content || !format) return;
    void create
      .submit({ body: { name: name.trim(), format, content: built.content } })
      .catch(() => undefined);
  };

  // The answers to look at again, in the words of the form: it is too long to search for them.
  const attention = Object.keys(shown);
  const named = attention.flatMap((path) => labelOf(path) ?? []);
  const refused = create.error && Object.keys(apiErrors).length > 0 ? create.error : null;
  return (
    <form
      className="form rule-set-form"
      noValidate
      aria-label={titleOf(start)}
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <TextField
        label="Rule set name"
        required
        value={name}
        onChange={setName}
        disabled={nextVersion !== null}
        hint={
          nextVersion !== null
            ? 'A next version keeps the name of the version it supersedes.'
            : undefined
        }
        error={shown.name}
      />
      <SelectField
        label="Format"
        required
        value={format}
        onChange={(v) => setFormat(v as SportFormat | '')}
        options={FORMAT_OPTIONS}
        disabled={!!base}
        hint={
          base
            ? undefined
            : changes.size > 0
              ? 'Choosing another format fills in its starting values and drops your changes.'
              : 'Choosing a format fills in starting values for you to check.'
        }
        error={shown.format}
      />
      {start.from === 'copy' ? (
        <p>
          {`Copied from ${start.ruleSet.name}, version ${start.ruleSet.version}. Change what ` +
            'differs and save. The original stays as it is.'}
        </p>
      ) : null}
      {!base && ready && starting.data ? (
        <p data-testid="starting-values-note">
          <strong>{`Starting values for ${SPORT_FORMAT[format]}, not your league’s rules.`}</strong>{' '}
          Check every answer and change what differs. Nothing is saved or used until you create the
          rule set.
        </p>
      ) : null}
      {!base && format && !ready ? (
        starting.error || starting.fetchStatus === 'paused' ? (
          <div className="form">
            {starting.error ? (
              <StateView
                variant="error"
                error={starting.error}
                onRetry={() => void starting.refetch()}
              />
            ) : null}
            <p>The starting values did not load. You can also answer every question yourself.</p>
            <div className="actions">
              <Button variant="secondary" onClick={() => fillIn(format, emptyDraft())}>
                Start with empty answers
              </Button>
            </div>
          </div>
        ) : (
          <StateView variant="loading" label="the starting values" />
        )
      ) : (
        <RuleSetFields
          format={format}
          draft={draft}
          onChange={setDraft}
          errors={shown}
          changes={changes}
          startedFrom={
            start.from === 'format'
              ? 'Starting value'
              : start.from === 'copy'
                ? `In ${start.ruleSet.name}`
                : `In version ${start.ruleSet.version}`
          }
        />
      )}
      {changes.size > 0 ? (
        <p>
          {changes.size === 1 ? 'You changed 1 answer: ' : `You changed ${changes.size} answers: `}
          {[...changes.values()].map((c) => c.label).join(', ')}.
        </p>
      ) : null}
      {attention.length > 0 && named.length === attention.length ? (
        <p className="error-text" role="alert">
          {attention.length === 1
            ? `One answer needs attention: ${named[0]}.`
            : `${attention.length} answers need attention: ${named.join(', ')}.`}
        </p>
      ) : null}
      <div className="actions">
        <CommandButton type="submit" busy={create.isProcessing}>
          {nextVersion !== null ? `Save version ${nextVersion}` : 'Create rule set'}
        </CommandButton>
        <Button variant="secondary" onClick={onDone}>
          Close
        </Button>
      </div>
      {create.status === 'success' && create.data ? (
        <SuccessNote>{`${create.data.name}, version ${create.data.version} saved`}</SuccessNote>
      ) : null}
      {refused && named.length === attention.length ? (
        <ErrorReference error={refused} />
      ) : (
        <CommandError error={create.error} onRetry={submit} />
      )}
    </form>
  );
}

function RuleSetSummary({ ruleSet }: { ruleSet: RuleSet }) {
  const c = ruleSet.content;
  return (
    <dl className="facets" aria-label={`Rules of ${ruleSet.name}, version ${ruleSet.version}`}>
      <div>
        <dt>Players</dt>
        <dd>
          {c.playersOnField} on field, minimum {c.minimumPlayers}; roster {c.rosterMin} to{' '}
          {c.rosterMax}
        </dd>
      </div>
      <div>
        <dt>Match</dt>
        <dd>
          {c.periods} periods, {c.matchLengthMinutes} minutes
        </dd>
      </div>
      <div>
        <dt>Scoring</dt>
        <dd>
          Win {c.scoring.win}, draw {c.scoring.draw}, loss {c.scoring.loss}
          {c.drawsAllowed ? '' : '; no draws'}
        </dd>
      </div>
      <div>
        <dt>Tiebreakers</dt>
        <dd>{c.tiebreakers.map(humanizeCode).join(', ')}</dd>
      </div>
      <div>
        <dt>Protest deadline</dt>
        <dd>{c.protestDeadlineHours} hours</dd>
      </div>
      <div>
        <dt>Publish results</dt>
        {/* Walkthrough issue 7: the league manager is named once, with the other roles. */}
        <dd>{publishRoles(c.resultApproval.approveRoles)}</dd>
      </div>
    </dl>
  );
}

/** Who publishes results: the league manager always, and the roles the rule set adds, once each. */
export function publishRoles(roles: readonly string[]): string {
  const names = [...new Set(['league_manager', ...roles])].map(humanizeCode);
  return names.length <= 1
    ? (names[0] ?? 'League manager')
    : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

export function RuleSetsScreen() {
  const [allVersions, setAllVersions] = useState(false);
  const [editing, setEditing] = useState<Start | null>(null);
  const ruleSets = useApiQuery({
    path: '/rule-sets',
    request: { query: { latestOnly: allVersions ? 'false' : 'true' } },
  });
  return (
    <section aria-labelledby="rule-sets-title" className="compete">
      <span className="eyebrow">Compete · Leagues and tournaments</span>
      <h2 id="rule-sets-title">Rule sets</h2>
      <LeaguesNav />
      <PendingNote decision={PENDING.ruleSets} />
      <div className="actions">
        <CheckboxField label="Show every version" checked={allVersions} onChange={setAllVersions} />
        <Button variant="secondary" onClick={() => setEditing({ from: 'format' })}>
          New rule set
        </Button>
      </div>
      {editing ? (
        <section className="panel" aria-labelledby="rule-set-editor-title">
          <h3 id="rule-set-editor-title">{titleOf(editing)}</h3>
          <RuleSetEditor
            key={editing.from === 'format' ? 'new' : `${editing.from}:${editing.ruleSet.id}`}
            start={editing}
            known={ruleSets.data ?? []}
            onDone={() => setEditing(null)}
          />
        </section>
      ) : null}
      <QueryBoundary
        query={ruleSets}
        label="rule sets"
        isEmpty={(data) => data.length === 0}
        empty={{
          title: 'No rule sets',
          description:
            'Rule sets define each format’s rules. "New rule set" fills in starting values for the format you choose; you check them and save.',
        }}
        unavailableOffline={['creating rule sets']}
      >
        {(data) => (
          <ul className="list" aria-label="Rule sets">
            {data.map((ruleSet) => (
              <li key={ruleSet.id}>
                <div className="row-text">
                  <span className="row-title">
                    {ruleSet.name}, version {ruleSet.version}
                  </span>
                  <span className="caption">
                    {SPORT_FORMAT[ruleSet.format]} · created {formatInstant(ruleSet.createdAt)}
                  </span>
                  <RuleSetSummary ruleSet={ruleSet} />
                </div>
                <div className="actions">
                  <Button
                    variant="secondary"
                    aria-label={`New version of ${ruleSet.name}`}
                    onClick={() => setEditing({ from: 'version', ruleSet })}
                  >
                    New version
                  </Button>
                  <Button
                    variant="secondary"
                    aria-label={`Copy ${ruleSet.name}, version ${ruleSet.version}`}
                    onClick={() => setEditing({ from: 'copy', ruleSet })}
                  >
                    Copy
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </QueryBoundary>
    </section>
  );
}
