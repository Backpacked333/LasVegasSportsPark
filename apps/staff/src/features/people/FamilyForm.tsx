/**
 * Adding a person or a family at the desk (SCR-S-20; SPK-IAM-001, SPK-IAM-002, SPK-IAM-003,
 * SPK-IAM-007, §4.9, §4.14). An adult with their contacts, the children they are responsible for,
 * what the adult may do for them, and optionally one household. Used as a screen (/people/new) and
 * in place while booking or registering, so nobody leaves a sale to add the customer.
 *
 * - Before anything is saved, the park's records are searched by phone, email and name; staff open
 *   or use the one found, or say it is somebody else.
 * - Each record is its own command with its own key (`useSteps`): a save that stops half-way says
 *   what is saved and goes on from there with "Try again".
 * - A contact confirmed in person is recorded as verified with that reason (audit).
 * - Children need a date of birth (age limits); nothing here is put in the page address.
 */
import type { ApiError } from '@sportspark/api-client';
import { useQueryClient } from '@tanstack/react-query';
import { useId, useRef, useState } from 'react';
import { usePermissions } from '../../api/permissions';
import { useApi, useApp, useNow } from '../../providers/AppProviders';
import { Button } from '../../ui/Button';
import { CommandError } from '../../ui/CommandFeedback';
import { CheckboxField, CheckboxGroup, TextField } from '../../ui/FormFields';
import { Icon } from '../../ui/Icon';
import { StatusBadge } from '../../ui/StatusBadge';
import { useGuardianPermissions } from '../operations/supervised-pickup';
import { AdultFields } from './AdultFields';
import {
  adultBody,
  adultProblems,
  childBody,
  childProblems,
  CREATE_PERSON_ACTION,
  EMPTY_ADULT,
  GUARDIAN_PERMISSIONS,
  recordedPermissions,
  localDate,
  searchesFor,
  type AdultDraft,
  type ChildDraft,
  type Problems,
} from './new-person';
import type { GrantPermission } from './people';
import { findMatches, PossibleMatches, type PersonMatch } from './PossibleMatches';
import { useSteps } from './use-steps';
import './family-form.css';

export interface SavedPerson {
  id: string;
  name: string;
}
export interface SavedFamily {
  adult: SavedPerson;
  children: SavedPerson[];
  /** False when the adult's record existed and was used. */
  adultIsNew: boolean;
}

/** Hands a family that was just saved to the next screen, in the router's memory (§4.14). */
export function familyFromState(state: unknown): SavedFamily | null {
  const family = (state as { family?: SavedFamily } | null)?.family;
  return family?.adult && Array.isArray(family.children) ? family : null;
}

const RELATE_ACTION = 'identity.create_relationship';
const HOUSEHOLD_ACTION = 'identity.create_household';

type Stage = 'editing' | 'checking' | 'matches' | 'saving' | 'stopped';

let childCount = 0;
const newChild = (familyName: string): ChildDraft => ({
  key: `child-${(childCount += 1)}`,
  givenName: '',
  familyName,
  dateOfBirth: '',
});

export function FamilyForm({
  initial = EMPTY_ADULT,
  existingAdult = null,
  adultOnly = false,
  startWithChild = false,
  onSaved,
  onCancel,
}: {
  initial?: AdultDraft;
  /** The adult already has a record: only children are added. */
  existingAdult?: SavedPerson | null;
  /** One adult, no children: a customer added while booking. */
  adultOnly?: boolean;
  startWithChild?: boolean;
  onSaved: (family: SavedFamily) => void;
  onCancel?: () => void;
}) {
  const api = useApi();
  const queryClient = useQueryClient();
  const { online } = useApp();
  const now = useNow();
  const permissions = usePermissions();
  const steps = useSteps();
  const formId = useId();
  const asked = useGuardianPermissions();
  const [draft, setDraft] = useState<AdultDraft>(initial);
  const [adult, setAdult] = useState<SavedPerson | null>(existingAdult);
  const [children, setChildren] = useState<ChildDraft[]>(() =>
    startWithChild ? [newChild(initial.familyName)] : [],
  );
  const [allowed, setAllowed] = useState<GrantPermission[]>(
    GUARDIAN_PERMISSIONS.map((p) => p.value),
  );
  const [household, setHousehold] = useState(true);
  const [attempted, setAttempted] = useState(false);
  const [stage, setStage] = useState<Stage>('editing');
  const [matches, setMatches] = useState<PersonMatch[]>([]);
  // What was looked up and answered "none of these" (or nothing): not asked twice.
  const cleared = useRef(new Set<string>());
  const [error, setError] = useState<ApiError | null>(null);

  const today = localDate(now);
  const adultErrors: Problems = adult ? {} : adultProblems(draft, today);
  const childErrors = children.map((child) => childProblems(child, today));
  const permissionError =
    children.length > 0 && allowed.length === 0
      ? 'Choose at least one, or remove the children.'
      : null;
  const nothingToSave = adult !== null && children.length === 0;
  const valid =
    Object.keys(adultErrors).length === 0 &&
    childErrors.every((e) => Object.keys(e).length === 0) &&
    !permissionError &&
    !nothingToSave;

  const saving = stage === 'saving' || stage === 'checking';
  // A record that is saved is no longer typed over here: it is changed on its own page.
  const adultLocked = saving || adult !== null || steps.saved['adult'] !== undefined;
  const mayRelate = permissions.isPermitted(RELATE_ACTION) !== false;
  const mayGroup = permissions.isPermitted(HOUSEHOLD_ACTION) !== false;
  const adultName = adult?.name ?? `${draft.givenName} ${draft.familyName}`.trim();
  const withHousehold = household && children.length > 0 && mayGroup;

  /** The names and contacts of the records still to be made that were not looked up yet. */
  const toLookUp = () => {
    const adults =
      adult || steps.idOf('adult') !== undefined
        ? []
        : searchesFor(draft).map((term) => ({ kind: 'adult' as const, term }));
    const kids = children
      .filter((c) => steps.idOf(`${c.key}:person`) === undefined)
      .flatMap((c) => searchesFor(c).map((term) => ({ kind: 'child' as const, term })));
    return [...adults, ...kids].filter((t) => !cleared.current.has(`${t.kind}:${t.term}`));
  };
  const clear = () => toLookUp().forEach((t) => cleared.current.add(`${t.kind}:${t.term}`));

  const save = async (known: SavedPerson | null) => {
    setStage('saving');
    setError(null);
    try {
      const adultRequest = adultBody(draft);
      const adultId = known
        ? known.id
        : await steps.run(
            'adult',
            adultRequest,
            async (intent) => (await api.post('/people', { body: adultRequest, intent })).id,
          );
      for (const child of children) {
        const body = childBody(child);
        const childId = await steps.run(
          `${child.key}:person`,
          body,
          async (intent) => (await api.post('/people', { body, intent })).id,
        );
        const link = {
          actorPersonId: adultId,
          subjectPersonId: childId,
          kind: 'guardian' as const,
          permissions: recordedPermissions(allowed, asked),
        };
        await steps.run(
          `${child.key}:guardian`,
          link,
          async (intent) =>
            (await api.post('/relationships', { body: link, intent })).relationship.id,
        );
      }
      if (withHousehold) await saveHousehold(adultId, known !== null);
      const family: SavedFamily = {
        adult: { id: adultId, name: known?.name ?? adultName },
        children: children.map((child) => ({
          id: steps.idOf(`${child.key}:person`) as string,
          name: `${child.givenName.trim()} ${child.familyName.trim()}`,
        })),
        adultIsNew: known === null,
      };
      void queryClient.invalidateQueries({ queryKey: ['api', '/people'] });
      void queryClient.invalidateQueries({ queryKey: ['api', '/people/{id}/authority'] });
      onSaved(family);
    } catch (problem) {
      setError(problem as ApiError);
      setStage('stopped');
    }
  };

  /** One household for the adult and the children: the one the adult is in already, or a new one. */
  const saveHousehold = async (adultId: string, adultExisted: boolean) => {
    let householdId: string | undefined;
    if (adultExisted && steps.idOf('household') === undefined) {
      const authority = await api.get('/people/{id}/authority', { path: { id: adultId } });
      householdId = authority.households[0]?.id;
    }
    if (!householdId) {
      // Made here, now or in a save that stopped: both steps are run, and a saved one is not repeated.
      const body = { name: `${(adult?.name ?? draft.familyName).trim()} household` };
      householdId = await steps.run(
        'household',
        body,
        async (intent) => (await api.post('/households', { body, intent })).id,
      );
      await join(householdId, 'adult:member', adultId);
    }
    for (const child of children) {
      await join(householdId, `${child.key}:member`, steps.idOf(`${child.key}:person`) as string);
    }
  };
  const join = (householdId: string, key: string, personId: string) =>
    steps.run(key, { householdId, personId }, async (intent) => {
      await api.post('/households/{id}/members', {
        path: { id: householdId },
        body: { personId },
        intent,
      });
      return householdId;
    });

  const submit = async () => {
    setAttempted(true);
    if (!valid || saving) return;
    const look = toLookUp();
    if (look.length > 0) {
      setStage('checking');
      setError(null);
      try {
        const of = (kind: 'adult' | 'child') =>
          findMatches(
            api,
            look.filter((t) => t.kind === kind).map((t) => t.term),
            kind,
          );
        const people = [...(await of('adult')), ...(await of('child'))];
        setMatches(people);
        if (people.length > 0) {
          setStage('matches');
          return;
        }
        clear();
      } catch (problem) {
        setError(problem as ApiError);
        setStage('stopped');
        return;
      }
    }
    await save(adult);
  };

  const shown = (problems: Problems): Problems => (attempted ? problems : {});
  const savedParts = [
    steps.saved['adult'] !== undefined ? adultName : null,
    ...children.map((c) =>
      steps.saved[`${c.key}:person`] !== undefined ? c.givenName.trim() : null,
    ),
  ].filter((name): name is string => name !== null);

  if (permissions.isPermitted(CREATE_PERSON_ACTION) === false) {
    return <p role="status">Your role cannot add people. Ask a manager to add this customer.</p>;
  }

  return (
    <form
      noValidate
      className="form family-form"
      aria-label={adultOnly ? 'New customer' : 'New person or family'}
      onSubmit={(event) => {
        event.preventDefault();
        event.stopPropagation();
        void submit();
      }}
    >
      <section aria-labelledby={`${formId}-adult`} className="family-part">
        {adultOnly ? null : (
          <h3 id={`${formId}-adult`}>{adult ? 'Parent or guardian' : 'Adult'}</h3>
        )}
        {adult ? (
          <p className="family-known">
            <Icon name="check_circle" size={18} />
            {adult.name}
            {existingAdult ? null : (
              <Button
                variant="secondary"
                disabled={saving || savedParts.length > 0}
                onClick={() => setAdult(null)}
              >
                Someone else
              </Button>
            )}
          </p>
        ) : (
          <AdultFields
            draft={draft}
            problems={shown(adultErrors)}
            onChange={setDraft}
            disabled={adultLocked}
            withDateOfBirth={!adultOnly}
          />
        )}
      </section>
      {adultOnly || !mayRelate ? null : (
        <section aria-labelledby={`${formId}-children`} className="family-part">
          <h3 id={`${formId}-children`}>Children</h3>
          {children.length === 0 ? (
            <p className="caption">Add each child this adult is responsible for.</p>
          ) : null}
          {children.map((child, i) => {
            const locked = saving || steps.saved[`${child.key}:person`] !== undefined;
            const problems = shown(childErrors[i] ?? {});
            const set = (change: Partial<ChildDraft>) =>
              setChildren((list) =>
                list.map((c) => (c.key === child.key ? { ...c, ...change } : c)),
              );
            return (
              <fieldset key={child.key} className="field fieldset" disabled={locked}>
                <legend>Child {i + 1}</legend>
                <div className="field-pair">
                  <TextField
                    label="First name"
                    required
                    value={child.givenName}
                    onChange={(givenName) => set({ givenName })}
                    error={problems['givenName']}
                  />
                  <TextField
                    label="Last name"
                    required
                    value={child.familyName}
                    onChange={(familyName) => set({ familyName })}
                    error={problems['familyName']}
                  />
                </div>
                <TextField
                  label="Date of birth"
                  type="date"
                  required
                  value={child.dateOfBirth}
                  onChange={(dateOfBirth) => set({ dateOfBirth })}
                  error={problems['dateOfBirth']}
                />
                {steps.saved[`${child.key}:person`] !== undefined ? (
                  <StatusBadge tone="success" label="Saved" />
                ) : (
                  <Button
                    variant="secondary"
                    aria-label={`Remove child ${i + 1}`}
                    onClick={() => setChildren((list) => list.filter((c) => c.key !== child.key))}
                  >
                    Remove
                  </Button>
                )}
              </fieldset>
            );
          })}
          <div>
            <Button
              variant="secondary"
              disabled={saving}
              onClick={() =>
                setChildren((list) => [
                  ...list,
                  newChild(
                    list[list.length - 1]?.familyName ||
                      draft.familyName.trim() ||
                      (adult?.name.split(' ').slice(1).join(' ') ?? ''),
                  ),
                ])
              }
            >
              {children.length === 0 ? 'Add a child' : 'Add another child'}
            </Button>
          </div>
          {children.length > 0 ? (
            <>
              <CheckboxGroup
                legend={
                  children.length === 1
                    ? 'What this adult may do for the child'
                    : 'What this adult may do for the children'
                }
                hint="All of them for a parent or legal guardian. Change them later on the child's record."
                options={asked}
                value={allowed}
                onChange={(next) => setAllowed(next as GrantPermission[])}
                error={attempted ? permissionError : null}
                disabled={saving}
              />
              {mayGroup ? (
                <CheckboxField
                  label="Put them in one household"
                  hint="A household groups the family. It gives nobody any permission."
                  checked={household}
                  onChange={setHousehold}
                  disabled={saving}
                />
              ) : null}
            </>
          ) : null}
        </section>
      )}
      {attempted && nothingToSave ? (
        <p className="error-text" role="alert">
          Add at least one child, or choose another adult.
        </p>
      ) : null}
      {stage === 'matches' ? (
        <PossibleMatches
          matches={matches}
          onUse={
            adult || steps.saved['adult'] !== undefined
              ? undefined
              : (person) => {
                  const known = {
                    id: person.id,
                    name: `${person.givenName} ${person.familyName}`.trim(),
                  };
                  setAdult(known);
                  setStage('editing');
                  // The record exists: with no child to add, there is nothing left to save.
                  if (children.length === 0) {
                    onSaved({ adult: known, children: [], adultIsNew: false });
                  }
                }
          }
          onNone={() => {
            clear();
            void save(adult);
          }}
          onBack={() => setStage('editing')}
        />
      ) : null}
      {stage === 'stopped' && savedParts.length > 0 ? (
        <p role="status" data-testid="partly-saved">
          Saved so far: {savedParts.join(', ')}. The rest is not saved yet. Trying again goes on
          from there and adds nobody twice.
        </p>
      ) : null}
      {stage === 'stopped' ? <CommandError error={error} onRetry={() => void submit()} /> : null}
      {stage === 'matches' ? null : (
        <div className="actions-row">
          <Button type="submit" busy={saving} disabled={!online || saving}>
            {stage === 'checking'
              ? 'Looking for existing records…'
              : stage === 'saving'
                ? 'Saving…'
                : adultOnly
                  ? 'Save customer'
                  : children.length > 0
                    ? 'Save family'
                    : 'Save person'}
          </Button>
          {onCancel ? (
            <Button variant="secondary" disabled={saving} onClick={onCancel}>
              Cancel
            </Button>
          ) : null}
        </div>
      )}
      {!online ? (
        <p className="caption">Offline: nothing can be saved until you reconnect.</p>
      ) : null}
    </form>
  );
}
