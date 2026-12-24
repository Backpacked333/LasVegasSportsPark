/**
 * Policies and waivers (SPK-REG-002, SPK-REG-011, SPK-PAY-003, SPK-CAT-004; §4.4, §6.6): where
 * staff write the rules an offering needs before it can be published, and approve them.
 *
 * - The list is every version (`GET /v1/policy-versions`), newest first inside a policy, with what
 *   it does in words, its wording on request, and who approved it (`GET …/approvals`).
 * - "Write a policy" drafts version 1 of a new policy; "Write a new version" starts from the
 *   version it follows (`POST /v1/policy-versions`). A draft cannot be edited: a correction is
 *   another version, and the screen says so.
 * - Approving (`POST …/approve`) and retiring (`POST …/retire`, with a reason) send the version's
 *   revision. Each is offered only to a viewer who holds the kind's approval action; anyone else
 *   reads which roles approve it. The API decides either way.
 * - A liability waiver can be written only while the organization has waivers turned on; the form
 *   says where to turn them on instead of offering a button that would be refused.
 * - Offerings name the version they were set up with, so a new version of an eligibility rule or
 *   cancellation terms reaches an offering when staff choose it there. A waiver applies by its
 *   newest approved version.
 */
import type { Schema } from '@sportspark/api-client';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { usePermissions } from '../../api/permissions';
import { useApiCommand } from '../../api/useApiCommand';
import { useApiPages } from '../../api/useApiPages';
import { useApiQuery } from '../../api/useApiQuery';
import { personText, useDisplayNames } from '../../features/insight-admin/names';
import {
  EMPTY_DRAFT,
  POLICY_KIND_CHOICE,
  TYPED_KINDS,
  approvalActionOf,
  approversOf,
  contentOf,
  draftOf,
  isTypedKind,
  newPolicyKey,
  summaryOf,
  type PolicyDraft,
  type PolicyKind,
} from '../../features/policies/content';
import { PolicyFields } from '../../features/policies/PolicyFields';
import { PROGRAM_LINKS, SectionNav } from '../../features/registration-finance/SectionNav';
import { CommandError, fieldErrorsOf } from '../../features/registration-finance/CommandError';
import { SelectField, TextField } from '../../features/registration-finance/fields';
import { formatInstant, localToInstant } from '../../features/registration-finance/format';
import { useFacilities } from '../../features/registration-finance/facilities';
import { OfflineCaption, useOnline } from '../../features/registration-finance/offline';
import { useApp, useNow } from '../../providers/AppProviders';
import { Button } from '../../ui/Button';
import { LoadMore } from '../../ui/LoadMore';
import { PageHeader } from '../../ui/Page';
import { QueryBoundary } from '../../ui/QueryBoundary';
import { StatusBadge } from '../../ui/StatusBadge';

type PolicyVersion = Schema<'PolicyVersion'>;
type Status = Schema<'PolicyApprovalStatus'>;

const POLICIES_KEY = ['api', '/policy-versions'] as const;
const CREATE = 'catalog.create_policy_version';
const OTHER_KINDS = (Object.keys(POLICY_KIND_CHOICE) as PolicyKind[]).filter(
  (k) => !isTypedKind(k),
);
const KIND_OPTIONS = [...TYPED_KINDS, ...OTHER_KINDS].map((k) => ({
  value: k,
  label: POLICY_KIND_CHOICE[k],
}));
/** The approved version in effect that came after an approved one, or null. */
function newerOf(policy: PolicyVersion, all: readonly PolicyVersion[], now: Date) {
  if (policy.approvalStatus !== 'approved') return null;
  return all.reduce<PolicyVersion | null>(
    (found, p) =>
      p.kind === policy.kind &&
      p.key === policy.key &&
      p.approvalStatus === 'approved' &&
      new Date(p.effectiveFrom) <= now &&
      p.version > (found ?? policy).version
        ? p
        : found,
    null,
  );
}

const STATUS: Record<Status, { tone: 'warning' | 'success' | 'neutral'; label: string }> = {
  draft: { tone: 'warning', label: 'Waiting for approval' },
  approved: { tone: 'success', label: 'Approved' },
  retired: { tone: 'neutral', label: 'Retired' },
};
const isKind = (value: string | null): value is PolicyKind =>
  value !== null && value in POLICY_KIND_CHOICE;

/** The zone dates are written in: the only facility's, else the viewer's own times in UTC. */
function useZone(): string | null {
  const { facilities, timeZoneOf } = useFacilities();
  const first = facilities[0];
  return first ? timeZoneOf(first.id) : null;
}

function PolicyForm({
  from,
  initialKind,
  onDone,
  onClose,
}: {
  /** The version a new version follows; null for a new policy. */
  from: PolicyVersion | null;
  initialKind: PolicyKind | '';
  onDone: (created: PolicyVersion) => void;
  onClose: () => void;
}) {
  const online = useOnline();
  const { services } = useApp();
  const zone = useZone();
  const permissions = usePermissions();
  const [kind, setKind] = useState<PolicyKind | ''>(from?.kind ?? initialKind);
  const [draft, setDraft] = useState<PolicyDraft>(from ? draftOf(from) : EMPTY_DRAFT);
  const [starts, setStarts] = useState<'now' | 'later'>('now');
  const [startsAt, setStartsAt] = useState('');
  const [local, setLocal] = useState<Record<string, string>>({});
  const heading = useRef<HTMLHeadingElement>(null);
  const titleId = useId();
  useEffect(() => heading.current?.focus(), []);
  const create = useApiCommand('post', '/policy-versions', { invalidate: [POLICIES_KEY] });
  // The names already used by policies of this kind, so a new one never becomes a new version.
  const existing = useApiQuery({
    path: '/policy-versions',
    request: { query: { ...(kind ? { kind } : {}), limit: 200 } },
    enabled: kind !== '' && from === null,
  });
  const waiversOff =
    kind === 'waiver' && permissions.isCapabilityEnabled('liability_waivers') === false;
  const ready = kind !== '' && !waiversOff && (from !== null || existing.data !== undefined);
  const errors = { ...fieldErrorsOf(create.error), ...local };

  const submit = () => {
    if (kind === '') return;
    const result = contentOf(kind, draft);
    const found: Record<string, string> = result.ok ? {} : { ...result.errors };
    const effectiveFrom =
      starts === 'now' ? services.now().toISOString() : localToInstant(startsAt, zone);
    if (!effectiveFrom) found['effectiveFrom'] = 'Enter the date and time it starts.';
    setLocal(found);
    if (!result.ok || !effectiveFrom || Object.keys(found).length > 0) return;
    const key =
      from?.key ??
      newPolicyKey(kind, draft, new Set((existing.data?.items ?? []).map((p) => p.key)));
    create
      .submit({ body: { kind, key, title: result.title, content: result.content, effectiveFrom } })
      .then(onDone)
      .catch(() => undefined);
  };

  return (
    <section className="rf-panel" aria-labelledby={titleId}>
      <h3 id={titleId} ref={heading} tabIndex={-1}>
        {from ? `New version of ${from.title}` : 'Write a policy'}
      </h3>
      {from ? (
        <p className="caption">
          {from.kind === 'waiver'
            ? 'The waiver keeps its place on every offering that requires it. Once this version is approved and in effect, it is the one people sign.'
            : from.kind === 'eligibility' || from.kind === 'cancellation' || from.kind === 'form'
              ? 'Offerings keep the version they were set up with. After approving this one, choose it on each offering that should use it.'
              : 'Once this version is approved and in effect, it is the one that applies.'}
        </p>
      ) : (
        <SelectField
          label="What kind of policy"
          required
          placeholder="Choose a kind"
          value={kind}
          onChange={(value) => {
            setKind(value as PolicyKind | '');
            setLocal({});
          }}
          options={KIND_OPTIONS}
        />
      )}
      {waiversOff ? (
        <p role="note">
          Liability waivers are turned off for your organization. A system administrator turns them
          on under <Link to="/admin/capabilities">Administration, Capability switches</Link>. Then
          you can write the waiver here.
        </p>
      ) : kind !== '' ? (
        <form
          noValidate
          aria-labelledby={titleId}
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <PolicyFields
            kind={kind}
            draft={draft}
            errors={errors}
            onChange={(patch) => setDraft((d) => ({ ...d, ...patch }))}
          />
          <div className="rf-grid">
            <SelectField
              label="It takes effect"
              value={starts}
              onChange={(v) => setStarts(v === 'later' ? 'later' : 'now')}
              options={[
                { value: 'now', label: 'As soon as it is approved' },
                { value: 'later', label: 'At a date and time' },
              ]}
            />
            {starts === 'later' ? (
              <TextField
                label={`Takes effect at (${zone ? `facility time, ${zone}` : 'UTC'})`}
                type="datetime-local"
                required
                value={startsAt}
                onChange={setStartsAt}
                error={errors['effectiveFrom']}
              />
            ) : null}
          </div>
          <p className="caption">
            This saves a draft. It counts only after {approversOf(kind)} approves it.
          </p>
          <div className="rf-actions">
            <Button type="submit" busy={create.isProcessing} disabled={!online || !ready}>
              Save draft
            </Button>
            <Button variant="secondary" onClick={onClose}>
              Close
            </Button>
          </div>
          <OfflineCaption action="saving a policy" />
          <CommandError
            error={create.error}
            onRetry={() => void create.resend().catch(() => undefined)}
          />
        </form>
      ) : null}
      {kind === '' || waiversOff ? (
        <div className="rf-actions">
          <Button variant="secondary" onClick={onClose}>
            Close
          </Button>
        </div>
      ) : null}
    </section>
  );
}

function Approvals({ policy }: { policy: PolicyVersion }) {
  const approvals = useApiQuery({
    path: '/policy-versions/{id}/approvals',
    request: { path: { id: policy.id } },
  });
  const people = (approvals.data ?? []).flatMap((a) => (a.actorPersonId ? [a.actorPersonId] : []));
  const names = useDisplayNames(people);
  const zone = useZone();
  if (approvals.error && !approvals.data) {
    return <p className="caption">Who approved it is not available to you.</p>;
  }
  return (
    <>
      {(approvals.data ?? []).map((approval) => (
        <p className="caption" key={approval.id}>
          Approved by {approval.actorPersonId ? personText(names, approval.actorPersonId) : 'staff'}
          , {formatInstant(approval.occurredAt, zone)}
          {approval.reason ? `: ${approval.reason}` : ''}
        </p>
      ))}
    </>
  );
}

function PolicyRow({
  policy,
  newer,
  zone,
  onNewVersion,
  onChanged,
}: {
  policy: PolicyVersion;
  /** The latest approved version of the same policy, when this one is an earlier one. */
  newer: PolicyVersion | null;
  zone: string | null;
  onNewVersion: () => void;
  onChanged: (message: string) => void;
}) {
  const online = useOnline();
  const permissions = usePermissions();
  const [open, setOpen] = useState(false);
  const [action, setAction] = useState<'approve' | 'retire' | null>(null);
  const [reason, setReason] = useState('');
  const invalidate = [POLICIES_KEY, ['api', '/policy-versions/{id}/approvals']] as const;
  const approve = useApiCommand('post', '/policy-versions/{id}/approve', { invalidate });
  const retire = useApiCommand('post', '/policy-versions/{id}/retire', { invalidate });
  // A policy applies at every facility, so a role limited to some of them does not decide it.
  const held = permissions.actionPermission(approvalActionOf(policy.kind));
  const mayApprove = held?.kind === 'outright' && held.facilityIds === null;
  const limited = held?.kind === 'outright' && !mayApprove;
  const mayDraft = permissions.isPermitted(CREATE) === true;
  const name = `${policy.title}, version ${policy.version}`;
  const text = (policy.content as Record<string, unknown>)['text'];
  const command = action === 'approve' ? approve : retire;
  const close = () => {
    setAction(null);
    setReason('');
    approve.reset();
    retire.reset();
  };
  const run = () => {
    const note = reason.trim();
    const request = { path: { id: policy.id } };
    const done =
      action === 'approve'
        ? approve
            .submit({
              ...request,
              body: { expectedRevision: policy.revision, ...(note ? { reason: note } : {}) },
            })
            .then(() => onChanged(`${name} is approved.`))
        : retire
            .submit({ ...request, body: { expectedRevision: policy.revision, reason: note } })
            .then(() => onChanged(`${name} is retired.`));
    done.then(close).catch(() => undefined);
  };
  return (
    <li aria-label={name}>
      <div className="row-text">
        <span className="row-title">
          {policy.title} <span className="caption">version {policy.version}</span>
        </span>
        <StatusBadge {...STATUS[policy.approvalStatus]} />
        <span className="caption">
          {POLICY_KIND_CHOICE[policy.kind]} · in effect from{' '}
          {formatInstant(policy.effectiveFrom, zone)}
          {policy.effectiveTo ? ` until ${formatInstant(policy.effectiveTo, zone)}` : ''}
        </span>
        {newer ? (
          <span className="caption">
            {policy.kind === 'waiver'
              ? `Version ${newer.version} replaces this one: people sign that one.`
              : `Version ${newer.version} is newer. An offering that names this one keeps it until you change the offering.`}
          </span>
        ) : null}
        {summaryOf(policy).length > 0 ? <span>{summaryOf(policy).join(' ')}</span> : null}
        {policy.retiredReason ? (
          <span className="caption">Retired: {policy.retiredReason}</span>
        ) : null}
        {open ? (
          <>
            {typeof text === 'string' && text ? (
              <blockquote className="policy-text">{text}</blockquote>
            ) : null}
            {isTypedKind(policy.kind) ? null : (
              <pre className="policy-text">{JSON.stringify(policy.content, null, 2)}</pre>
            )}
            {policy.approvalStatus === 'draft' ? null : <Approvals policy={policy} />}
          </>
        ) : null}
        {policy.approvalStatus === 'draft' && !mayApprove ? (
          <span className="caption">
            {limited
              ? `This rule applies to every facility, and your role covers only some of them. Waiting for ${approversOf(policy.kind)} whose role covers all of them to approve it.`
              : `Waiting for ${approversOf(policy.kind)} to approve it.`}
          </span>
        ) : null}
        {action ? (
          <form
            noValidate
            aria-label={action === 'approve' ? `Approve ${name}` : `Retire ${name}`}
            onSubmit={(event) => {
              event.preventDefault();
              if (action === 'approve' || reason.trim()) run();
            }}
          >
            <p>
              {action === 'approve'
                ? 'Read the wording first. An approved version cannot be changed; a correction is a new version.'
                : 'A retired version can no longer be chosen, and an offering that still names it cannot be published. This cannot be undone.'}
            </p>
            <TextField
              label={action === 'approve' ? 'Note for the record' : 'Why it is retired'}
              required={action === 'retire'}
              value={reason}
              onChange={setReason}
              error={fieldErrorsOf(command.error).reason}
            />
            <div className="rf-actions">
              <Button
                type="submit"
                busy={command.isProcessing}
                disabled={!online || (action === 'retire' && reason.trim() === '')}
              >
                {action === 'approve' ? 'Approve this version' : 'Retire this version'}
              </Button>
              <Button variant="secondary" onClick={close}>
                Not now
              </Button>
            </div>
            <CommandError
              error={command.error}
              onRetry={() => void command.resend().catch(() => undefined)}
              onReload={() => {
                command.reset();
                onChanged('');
              }}
            />
          </form>
        ) : null}
      </div>
      <div className="rf-actions">
        <Button
          variant="secondary"
          aria-expanded={open}
          aria-label={`${open ? 'Hide' : 'Read'} ${name}`}
          onClick={() => setOpen((v) => !v)}
        >
          {open ? 'Hide' : 'Read'}
        </Button>
        {policy.approvalStatus === 'draft' && mayApprove && action !== 'approve' ? (
          <Button
            aria-label={`Approve ${name}…`}
            onClick={() => {
              setOpen(true);
              setAction('approve');
            }}
          >
            Approve…
          </Button>
        ) : null}
        {mayDraft ? (
          <Button
            variant="secondary"
            aria-label={`Write a new version of ${policy.title} from version ${policy.version}`}
            onClick={onNewVersion}
          >
            New version
          </Button>
        ) : null}
        {policy.approvalStatus === 'approved' && mayApprove && action !== 'retire' ? (
          <Button
            variant="secondary"
            aria-label={`Retire ${name}…`}
            onClick={() => setAction('retire')}
          >
            Retire…
          </Button>
        ) : null}
      </div>
    </li>
  );
}

/** What publishing needs, answered from the approved versions (offerings publication check). */
function ReadyToPublish({ onWrite }: { onWrite: (kind: PolicyKind) => void }) {
  const permissions = usePermissions();
  const approved = useApiQuery({
    path: '/policy-versions',
    request: { query: { approvalStatus: 'approved', limit: 200 } },
  });
  const drafts = useApiQuery({
    path: '/policy-versions',
    request: { query: { approvalStatus: 'draft', limit: 200 } },
  });
  const waiversOn = permissions.isCapabilityEnabled('liability_waivers') === true;
  if (!approved.data || !drafts.data) return null;
  const has = (kind: PolicyKind) => approved.data?.items.some((p) => p.kind === kind) === true;
  const waiting = (kind: PolicyKind) =>
    !has(kind) && drafts.data?.items.some((p) => p.kind === kind) === true;
  const needs: { kind: PolicyKind; label: string; optional?: true }[] = [
    { kind: 'eligibility', label: 'Who may register' },
    { kind: 'cancellation', label: 'Cancellation terms' },
    ...(waiversOn
      ? [{ kind: 'waiver' as const, label: 'Liability waiver', optional: true as const }]
      : []),
  ];
  if (needs.every((n) => has(n.kind))) return null;
  const mayDraft = permissions.isPermitted(CREATE) === true;
  return (
    <section className="rf-panel" aria-labelledby="ready-title">
      <h3 id="ready-title">Before you can publish an offering</h3>
      <ul className="list" aria-label="What publishing needs">
        {needs.map((need) => (
          <li key={need.kind}>
            <span className="row-title">{need.label}</span>
            <StatusBadge
              tone={has(need.kind) ? 'success' : need.optional ? 'neutral' : 'warning'}
              label={
                has(need.kind)
                  ? 'Approved'
                  : waiting(need.kind)
                    ? 'Written, waiting for approval below'
                    : need.optional
                      ? 'None approved yet'
                      : 'Needs one'
              }
            />
            {!has(need.kind) && !waiting(need.kind) && mayDraft ? (
              <Button
                variant="secondary"
                aria-label={`Write it: ${need.label}`}
                onClick={() => onWrite(need.kind)}
              >
                Write it
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}

export function PoliciesScreen() {
  const permissions = usePermissions();
  const zone = useZone();
  const [params, setParams] = useSearchParams();
  const wanted = params.get('new');
  const [kind, setKind] = useState('');
  const [status, setStatus] = useState('');
  const [form, setForm] = useState<{ from: PolicyVersion | null; kind: PolicyKind | '' } | null>(
    isKind(wanted) ? { from: null, kind: wanted } : null,
  );
  const [notice, setNotice] = useState('');
  const policies = useApiPages({
    path: '/policy-versions',
    request: {
      query: {
        limit: 100,
        ...(kind ? { kind: kind as PolicyKind } : {}),
        ...(status ? { approvalStatus: status as Status } : {}),
      },
    },
  });
  const mayDraft = permissions.isPermitted(CREATE) === true;
  const now = useNow(60_000);
  const ordered = useMemo(
    () =>
      [...(policies.data ?? [])].sort(
        (a, b) =>
          KIND_OPTIONS.findIndex((o) => o.value === a.kind) -
            KIND_OPTIONS.findIndex((o) => o.value === b.kind) ||
          a.key.localeCompare(b.key) ||
          b.version - a.version,
      ),
    [policies.data],
  );
  const write = (next: { from: PolicyVersion | null; kind: PolicyKind | '' }) => {
    setNotice('');
    setForm(next);
  };
  const closeForm = () => {
    setForm(null);
    if (params.has('new')) {
      params.delete('new');
      setParams(params, { replace: true });
    }
  };
  return (
    <section aria-labelledby="policies-title" className="grow">
      <PageHeader
        eyebrow="Grow · Programs and camps"
        title="Policies and waivers"
        titleId="policies-title"
        intro="Who may register, what happens when someone cancels, and what people sign. An offering can be published once its policies are approved."
        actions={
          mayDraft && !form ? (
            <Button onClick={() => write({ from: null, kind: '' })}>Write a policy</Button>
          ) : null
        }
      />
      <SectionNav label="Programs pages" links={PROGRAM_LINKS} />
      <p role="status" className="policy-notice">
        {notice}
      </p>
      {form ? (
        <PolicyForm
          key={`${form.from?.id ?? 'new'}:${form.kind}`}
          from={form.from}
          initialKind={form.kind}
          onClose={closeForm}
          onDone={(created) => {
            closeForm();
            setKind('');
            setStatus('');
            setNotice(
              `${created.title}, version ${created.version}, is saved as a draft. It counts once ${approversOf(created.kind)} approves it.`,
            );
          }}
        />
      ) : (
        <ReadyToPublish onWrite={(next) => write({ from: null, kind: next })} />
      )}
      <section className="rf-panel" aria-labelledby="policy-list-title">
        <h3 id="policy-list-title">All policies</h3>
        <div className="rf-grid">
          <SelectField
            label="Kind"
            placeholder="All kinds"
            value={kind}
            onChange={setKind}
            options={KIND_OPTIONS}
          />
          <SelectField
            label="Status"
            placeholder="All"
            value={status}
            onChange={setStatus}
            options={(Object.keys(STATUS) as Status[]).map((value) => ({
              value,
              label: STATUS[value].label,
            }))}
          />
        </div>
        <QueryBoundary
          query={policies}
          label="policies"
          isEmpty={() => ordered.length === 0}
          empty={{
            title: kind || status ? 'Nothing matches' : 'No policies yet',
            description:
              kind || status
                ? 'Change the filters to see other policies.'
                : 'Write who may register and your cancellation terms first.',
          }}
          unavailableOffline={['writing, approving and retiring policies']}
        >
          {() => (
            <ul className="list" aria-label="Policies">
              {ordered.map((policy) => (
                <PolicyRow
                  key={policy.id}
                  policy={policy}
                  newer={newerOf(policy, ordered, now)}
                  zone={zone}
                  onNewVersion={() => write({ from: policy, kind: policy.kind })}
                  onChanged={(message) => {
                    setNotice(message);
                    if (!message) void policies.refetch();
                  }}
                />
              ))}
            </ul>
          )}
        </QueryBoundary>
        <LoadMore pages={policies} label="policies" />
      </section>
    </section>
  );
}
