/**
 * What a registration gives (SPK-CAT-001 participation entitlement; §4.4 EntitlementDefinition):
 * the definitions offerings point at, for example "A place in a class or camp". A new organization
 * starts with two ready-made ones (first-run setup), so staff rarely need this form.
 *
 * `GET`, `POST` and `PATCH /v1/entitlement-definitions` (revision sent on a change). Places in
 * classes, camps, sessions and teams have a plain form. Rentals, parties, session packages and
 * memberships state more values (resources, credits, benefits): those are written as structured
 * values, checked by the API, because their screens belong to capabilities that start turned off.
 */
import type { Schema } from '@sportspark/api-client';
import { useEffect, useId, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import { usePermissions } from '../../api/permissions';
import { useApiCommand } from '../../api/useApiCommand';
import { useApiQuery } from '../../api/useApiQuery';
import { CommandError, fieldErrorsOf } from '../../features/registration-finance/CommandError';
import { SelectField, TextArea, TextField } from '../../features/registration-finance/fields';
import { OfflineCaption, useOnline } from '../../features/registration-finance/offline';
import { PROGRAM_LINKS, SectionNav } from '../../features/registration-finance/SectionNav';
import { Button } from '../../ui/Button';
import { PageHeader } from '../../ui/Page';
import { QueryBoundary } from '../../ui/QueryBoundary';
import { StatusBadge } from '../../ui/StatusBadge';

type Definition = Schema<'EntitlementDefinition'>;
type Kind = Schema<'EntitlementKind'>;
type Scope = Schema<'EquivalenceScope'>;

const KEY = ['api', '/entitlement-definitions'] as const;
const MANAGE = 'catalog.manage_entitlement_definitions';

const KIND_LABEL: Record<Kind, string> = {
  seat: 'A place in a class or camp',
  camp_group_place: 'A place in a camp group',
  session_seat: 'A place in one session',
  team_entry: 'A team place in a league',
  roster_place: 'A player place on a team',
  rental_resource: 'A field rental',
  party_package: 'A party package',
  package_credits: 'A package of sessions',
  membership_benefit: 'A membership',
};
/** Kinds whose effects need no more than a name; the others state their values. */
const PLAIN_KINDS: readonly Kind[] = [
  'seat',
  'camp_group_place',
  'session_seat',
  'team_entry',
  'roster_place',
];
const SCOPE_LABEL: Record<Scope, string> = {
  offering: 'Once per offering',
  program: 'Once per program, whatever the offering',
  program_period: 'Once per program in the same period',
  session: 'Once per session',
  none: 'No limit',
};
/** The usual answer for each plain kind, preselected and open to change. */
const USUAL_SCOPE: Partial<Record<Kind, Scope>> = { session_seat: 'session' };
/** A seat covers every session of its offering; the other plain kinds have nothing to state. */
const plainScope = (kind: Kind): Record<string, unknown> =>
  kind === 'seat' || kind === 'camp_group_place' ? { sessionsIncluded: 'all' } : {};

function DefinitionForm({
  initial,
  onDone,
  onClose,
}: {
  initial: Definition | null;
  onDone: (message: string) => void;
  onClose: () => void;
}) {
  const online = useOnline();
  const titleId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);
  const [name, setName] = useState(initial?.name ?? '');
  const [description, setDescription] = useState(initial?.description ?? '');
  const [kind, setKind] = useState<Kind | ''>(initial?.kind ?? '');
  const [once, setOnce] = useState<Scope>(initial?.equivalenceScope ?? 'offering');
  const [values, setValues] = useState(JSON.stringify(initial?.scope ?? {}, null, 2));
  const [local, setLocal] = useState<Record<string, string>>({});
  const create = useApiCommand('post', '/entitlement-definitions', { invalidate: [KEY] });
  const update = useApiCommand('patch', '/entitlement-definitions/{id}', { invalidate: [KEY] });
  const command = initial ? update : create;
  const server = fieldErrorsOf(command.error);
  const plain = kind === '' || PLAIN_KINDS.includes(kind);
  const err = (key: string) => local[key] ?? server[key] ?? null;

  const submit = () => {
    const errors: Record<string, string> = {};
    if (name.trim() === '') errors.name = 'Enter a name.';
    if (kind === '') errors.kind = 'Choose what it gives.';
    let scope: Record<string, unknown> = {};
    if (kind !== '' && plain) scope = initial ? initial.scope : plainScope(kind);
    if (!plain) {
      try {
        const parsed: unknown = JSON.parse(values);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
        scope = parsed as Record<string, unknown>;
      } catch {
        errors.scope = 'This is not a valid JSON object.';
      }
    }
    setLocal(errors);
    if (kind === '' || Object.keys(errors).length > 0) return;
    const text = description.trim();
    const saved = initial
      ? update.submit({
          path: { id: initial.id },
          body: {
            expectedRevision: initial.revision,
            name: name.trim(),
            description: text || null,
            equivalenceScope: once,
            ...(plain ? {} : { scope }),
          },
        })
      : create.submit({
          body: {
            name: name.trim(),
            ...(text ? { description: text } : {}),
            kind,
            scope,
            equivalenceScope: once,
            equivalenceRule: {},
          },
        });
    saved.then((d) => onDone(`${d.name} is saved.`)).catch(() => undefined);
  };

  return (
    <section className="rf-panel" aria-labelledby={titleId}>
      <h3 id={titleId} ref={heading} tabIndex={-1}>
        {initial ? `Change ${initial.name}` : 'Add what a registration gives'}
      </h3>
      <form
        noValidate
        aria-labelledby={titleId}
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <div className="rf-grid">
          <TextField label="Name" required value={name} onChange={setName} error={err('name')} />
          {initial ? (
            <TextField
              label="It gives"
              disabled
              value={KIND_LABEL[initial.kind]}
              onChange={() => undefined}
            />
          ) : (
            <SelectField
              label="It gives"
              required
              placeholder="Choose one"
              value={kind}
              onChange={(value) => {
                const next = value as Kind | '';
                setKind(next);
                setOnce((next && USUAL_SCOPE[next]) || 'offering');
              }}
              options={(Object.keys(KIND_LABEL) as Kind[]).map((value) => ({
                value,
                label: KIND_LABEL[value],
              }))}
              error={err('kind')}
            />
          )}
          <SelectField
            label="The same person may hold it"
            hint="A second registration beyond this is refused as a duplicate."
            value={once}
            onChange={(value) => setOnce(value as Scope)}
            options={(Object.keys(SCOPE_LABEL) as Scope[]).map((value) => ({
              value,
              label: SCOPE_LABEL[value],
            }))}
            error={err('equivalenceScope')}
          />
        </div>
        <TextArea
          label="Description"
          value={description}
          onChange={setDescription}
          error={err('description')}
        />
        {plain ? null : (
          <TextArea
            label="Values (JSON)"
            hint="Someone who knows the resources, credits or benefits writes them here; the system checks them."
            required
            value={values}
            onChange={setValues}
            error={err('scope')}
          />
        )}
        <div className="rf-actions">
          <Button type="submit" busy={command.isProcessing} disabled={!online}>
            Save
          </Button>
          <Button variant="secondary" onClick={onClose}>
            Close
          </Button>
        </div>
        <OfflineCaption action="saving" />
        <CommandError
          error={command.error}
          onRetry={() => void command.resend().catch(() => undefined)}
        />
      </form>
    </section>
  );
}

function DefinitionRow({
  definition,
  mayManage,
  onEdit,
  onChanged,
}: {
  definition: Definition;
  mayManage: boolean;
  onEdit: () => void;
  onChanged: (message: string) => void;
}) {
  const online = useOnline();
  const update = useApiCommand('patch', '/entitlement-definitions/{id}', { invalidate: [KEY] });
  const active = definition.status === 'active';
  return (
    <li aria-label={definition.name}>
      <div className="row-text">
        <span className="row-title">{definition.name}</span>
        <StatusBadge
          tone={active ? 'success' : 'neutral'}
          label={active ? 'In use' : 'Not offered any more'}
        />
        <span className="caption">
          {KIND_LABEL[definition.kind]} · {SCOPE_LABEL[definition.equivalenceScope]}
        </span>
        {definition.description ? <span>{definition.description}</span> : null}
        <CommandError
          error={update.error}
          onRetry={() => void update.resend().catch(() => undefined)}
        />
      </div>
      {mayManage ? (
        <div className="rf-actions">
          <Button variant="secondary" aria-label={`Change ${definition.name}`} onClick={onEdit}>
            Change
          </Button>
          <Button
            variant="secondary"
            busy={update.isProcessing}
            disabled={!online}
            aria-label={`${active ? 'Stop offering' : 'Offer again'}: ${definition.name}`}
            onClick={() => {
              update
                .submit({
                  path: { id: definition.id },
                  body: {
                    expectedRevision: definition.revision,
                    status: active ? 'archived' : 'active',
                  },
                })
                .then(() =>
                  onChanged(
                    active
                      ? `${definition.name} can no longer be chosen for an offering.`
                      : `${definition.name} can be chosen again.`,
                  ),
                )
                .catch(() => undefined);
            }}
          >
            {active ? 'Stop offering' : 'Offer again'}
          </Button>
        </div>
      ) : null}
    </li>
  );
}

export function EntitlementsScreen() {
  const permissions = usePermissions();
  const [params, setParams] = useSearchParams();
  const [form, setForm] = useState<{ initial: Definition | null } | null>(
    params.has('new') ? { initial: null } : null,
  );
  const [notice, setNotice] = useState('');
  const definitions = useApiQuery({ path: '/entitlement-definitions' });
  const mayManage = permissions.isPermitted(MANAGE) === true;
  const open = (initial: Definition | null) => {
    setNotice('');
    setForm({ initial });
  };
  const close = () => {
    setForm(null);
    if (params.has('new')) {
      params.delete('new');
      setParams(params, { replace: true });
    }
  };
  return (
    <section aria-labelledby="entitlements-title" className="grow">
      <PageHeader
        eyebrow="Grow · Programs and camps"
        title="What a registration gives"
        titleId="entitlements-title"
        intro="Each offering names one of these: a place in a class, a team place in a league. It also decides when a second registration counts as a duplicate."
        actions={mayManage && !form ? <Button onClick={() => open(null)}>Add one</Button> : null}
      />
      <SectionNav label="Programs pages" links={PROGRAM_LINKS} />
      <p role="status" className="policy-notice">
        {notice}
      </p>
      {form && mayManage ? (
        <DefinitionForm
          key={form.initial?.id ?? 'new'}
          initial={form.initial}
          onClose={close}
          onDone={(message) => {
            close();
            setNotice(message);
          }}
        />
      ) : null}
      <section className="rf-panel" aria-labelledby="entitlement-list-title">
        <h3 id="entitlement-list-title">All of them</h3>
        <QueryBoundary
          query={definitions}
          label="what a registration gives"
          isEmpty={(list) => list.length === 0}
          empty={{
            title: 'None yet',
            description: 'Add one before you set up the first offering.',
          }}
          unavailableOffline={['adding or changing them']}
        >
          {(list) => (
            <ul className="list" aria-label="What a registration gives">
              {list.map((definition) => (
                <DefinitionRow
                  key={definition.id}
                  definition={definition}
                  mayManage={mayManage}
                  onEdit={() => open(definition)}
                  onChanged={setNotice}
                />
              ))}
            </ul>
          )}
        </QueryBoundary>
      </section>
    </section>
  );
}
