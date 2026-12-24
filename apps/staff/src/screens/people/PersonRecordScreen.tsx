/**
 * SCR-S-20 Person record (SPK-IAM-001, SPK-IAM-002, SPK-SUPPORT-001, SPK-SUPPORT-002, §4.14).
 * A scoped record staff open without customer credentials: the person and contact points from
 * `GET /v1/people/{id}`, then the scoped customer timeline from `GET /v1/customers/{id}/timeline`
 * (registration, participation, orders, payments, refunds, credits, schedule changes, messages
 * and support cases), older entries page by page. A child is shown as the API minimizes it; the
 * timeline names no one outside the person's scope. Timeline sources the viewer may not read are
 * listed as not available (field-level restriction), never hidden silently. A protected NOT_FOUND
 * shows "not available" without saying whether the person exists.
 *
 * - Contact points: "Make primary" and "Remove" (`POST /v1/people/{id}/contact-points/{cp}/
 *   make-primary` and `/remove`), each with the person's expected revision and an idempotency key
 *   per intent, offered to roles holding `identity.add_contact_point` while online; removing asks
 *   for confirmation; the API refuses removing the only verified contact of a person with an
 *   account (VALIDATION_FAILED `LAST_VERIFIED_CONTACT`), shown with that reason; STALE_REVISION
 *   offers "Reload". A child's contacts are kept, not shown, so none is offered.
 * - The timeline, the money entries taken from it and the activities are asked for only when the
 *   viewer's role may read them (`support.read_timeline`, `enrollment.read_participant_activity`):
 *   league and finance staff get the record without a refused request.
 * - Corrections (PersonEditing): "Edit details", "Add phone or email" and "Confirmed with the
 *   customer", each for the roles holding its action.
 * - Account and claims (`GET /v1/people/{id}/authority`, `identity.read_authority`): whether an
 *   active login account represents the person, and each claim with its effective status, expiry
 *   and masked recipient, so a staff-entered person shows as claimable or claimed (SPK-IAM-002).
 *   "Give a claim code" makes one, shown once; an open code can be withdrawn (ClaimCode).
 *   Staff who may recover login accounts re-link one to a new sign-in there (`RelinkSignIn.tsx`,
 *   SPK-AT-025).
 * - Times are facility-local where the entry names a facility (`GET /v1/facilities`).
 * - Audit history of the person (`GET /v1/audit-records`) for roles that may read the audit log.
 * - Waivers (`WaiversCard`, SPK-REG-011 proposed): only while liability waivers are turned on.
 * - A request to delete the account or copy the data, asked at the desk (`RecordPrivacyRequest`,
 *   §4.14): for an adult with an active record.
 */
import { presentationForError, type Schema } from '@sportspark/api-client';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useLocation, useParams } from 'react-router';
import { usePermissions } from '../../api/permissions';
import { useApiCommand } from '../../api/useApiCommand';
import { useApiQuery } from '../../api/useApiQuery';
import { EmailClaimAgain, GiveClaimCode, WithdrawClaim } from '../../features/people/ClaimCode';
import { emailWords } from '../../features/people/CodeEmail';
import { CREATE_PERSON_ACTION } from '../../features/people/new-person';
import { PeopleNav } from '../../features/people/PeopleNav';
import { feeLabel, useOwedFees } from '../package-g/point-of-sale/desk-owed';
import { displayName, formatMoney, KEPT_NOT_SHOWN } from '../../features/people/people';
import {
  useGuardianPermissions,
  useSupervisedPickup,
} from '../../features/operations/supervised-pickup';
import { useApp } from '../../providers/AppProviders';
import { Button } from '../../ui/Button';
import { CommandError, CommandSuccess } from '../../ui/CommandFeedback';
import { Facts } from '../../ui/FormFields';
import { QueryBoundary } from '../../ui/QueryBoundary';
import { RecordRef, isUuid } from '../../ui/RecordRef';
import { StateView } from '../../ui/StateView';
import { StatusBadge, plainWords } from '../../ui/StatusBadge';
import { formatDateTime } from '../../ui/time';
import { Icon } from '../../ui/Icon';
import { Avatar } from '../../features/grow/Grow';
import type { GrantPermission } from '../../features/people/people';
import './people.css';
import { AuditHistory } from '../today/AuditHistory';
import { CareNotesCard } from './CareNotesCard';
import { EmergencyContactsCard } from './EmergencyContactsCard';
import { AddContact, ConfirmContact, EditDetails } from './PersonEditing';
import { RecordPrivacyRequest } from './RecordPrivacyRequest';
import { WaiversCard } from './WaiversCard';
import { ActivitiesCard } from './ActivitiesCard';
import { RelinkSignIn } from './RelinkSignIn';
import { useFacilityDirectory } from '../today/useFacilityDirectory';

type PersonDetail = Schema<'PersonDetail'>;
type ContactPoint = PersonDetail['contactPoints'][number];
type CustomerTimeline = Schema<'CustomerTimeline'>;
type PersonAuthority = Schema<'PersonAuthority'>;

export const PERSON_KEY = ['api', '/people/{id}'] as const;
export const AUTHORITY_KEY = ['api', '/people/{id}/authority'] as const;
export const CONTACT_POINT_ACTION = 'identity.add_contact_point';
export const READ_AUTHORITY_ACTION = 'identity.read_authority';

const RELATE_ACTION = 'identity.create_relationship';

export const TIMELINE_PAGE_SIZE = 50;

const SOURCE_STATUS: Record<'ok' | 'not_permitted' | 'unavailable', string> = {
  ok: 'Included',
  not_permitted: 'Not available to you',
  unavailable: 'Unavailable right now',
};

function lastVerifiedRefusal(error: { code: string; details: unknown } | null): boolean {
  if (!error || error.code !== 'VALIDATION_FAILED') return false;
  const details = error.details as { code?: unknown } | null | undefined;
  return details?.code === 'LAST_VERIFIED_CONTACT';
}

/** Make primary and remove, each one intent with its own idempotency key (§4.9). */
function ContactPointActions({
  person,
  contact,
  onDone,
}: {
  person: PersonDetail;
  contact: ContactPoint;
  /** The outcome, shown above the list (a removed row leaves the list on the next read). */
  onDone: (message: string | null) => void;
}) {
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const setSuccess = onDone;
  const path = { id: person.id, contactPointId: contact.id };
  const makePrimary = useApiCommand(
    'post',
    '/people/{id}/contact-points/{contactPointId}/make-primary',
    { invalidate: [PERSON_KEY] },
  );
  const remove = useApiCommand('post', '/people/{id}/contact-points/{contactPointId}/remove', {
    invalidate: [PERSON_KEY],
  });
  const reload = () => {
    makePrimary.reset();
    remove.reset();
    void queryClient.invalidateQueries({ queryKey: PERSON_KEY });
  };
  const doMakePrimary = () => {
    setSuccess(null);
    void makePrimary
      .submit({ path, body: { expectedRevision: person.revision } })
      .then((cp) => setSuccess(`Now the primary ${cp.kind}.`))
      .catch(() => undefined);
  };
  const doRemove = () => {
    setSuccess(null);
    void remove
      .submit({ path, body: { expectedRevision: person.revision } })
      .then(() => {
        setConfirming(false);
        setSuccess('Contact point removed.');
      })
      .catch(() => undefined);
  };
  const busy = makePrimary.isProcessing || remove.isProcessing;
  const label = `${contact.kind} ${contact.value}`;
  return (
    <div className="form">
      <div className="actions-row">
        {!contact.isPrimary ? (
          <Button
            variant="secondary"
            busy={makePrimary.isProcessing}
            disabled={busy}
            aria-label={`Make primary: ${label}`}
            onClick={doMakePrimary}
          >
            Make primary
          </Button>
        ) : null}
        {confirming ? (
          <>
            <Button
              variant="secondary"
              busy={remove.isProcessing}
              disabled={busy}
              aria-label={`Confirm removing ${label}`}
              onClick={doRemove}
            >
              Confirm removal
            </Button>
            <Button variant="secondary" disabled={busy} onClick={() => setConfirming(false)}>
              Keep it
            </Button>
          </>
        ) : (
          <Button
            variant="secondary"
            disabled={busy}
            aria-label={`Remove: ${label}`}
            onClick={() => setConfirming(true)}
          >
            Remove
          </Button>
        )}
      </div>
      {confirming ? (
        <p className="caption">
          Removing {label} deletes it from the record; the audit record keeps a masked copy.
        </p>
      ) : null}
      <CommandError error={makePrimary.error} onRetry={doMakePrimary} onReload={reload} />
      {lastVerifiedRefusal(remove.error) ? (
        <p className="error-text" role="alert">
          This is the only verified contact of a person with an account, so it stays. Verify another
          contact first (code LAST_VERIFIED_CONTACT).
        </p>
      ) : (
        <CommandError error={remove.error} onRetry={doRemove} onReload={reload} />
      )}
    </div>
  );
}

function PersonFacts({ person }: { person: PersonDetail }) {
  const { online } = useApp();
  const permissions = usePermissions();
  const child = person.kind === 'child';
  const [contactOutcome, setContactOutcome] = useState<string | null>(null);
  const [detailsOutcome, setDetailsOutcome] = useState<string | null>(null);
  // Opened from a screen that needs a detail corrected (a registration waiting for a date of birth).
  const location = useLocation();
  const canChangeContacts =
    online && person.status !== 'merged' && permissions.isPermitted(CONTACT_POINT_ACTION) === true;
  return (
    <>
      {person.mergedIntoPersonId ? (
        <p>
          This record was merged. Its history now belongs to{' '}
          <Link to={`/people/${person.mergedIntoPersonId}`}>the surviving record</Link>.
        </p>
      ) : null}
      <Facts
        label="Person"
        items={
          child
            ? [
                // §4.14: a child's record is shown by given name only.
                ['Given name', person.givenName],
                ['Family name, date of birth and contacts', KEPT_NOT_SHOWN],
                ['Reference', <code key="ref">{person.id}</code>],
                ['Revision', String(person.revision)],
              ]
            : [
                ['Given name', person.givenName],
                ['Family name', person.familyName],
                ['Date of birth', person.dateOfBirth ?? 'Not recorded'],
                ['Reference', <code key="ref">{person.id}</code>],
                ['Revision', String(person.revision)],
              ]
        }
      />
      <CommandSuccess message={detailsOutcome} />
      <EditDetails
        person={person}
        startOpen={(location.state as { edit?: unknown } | null)?.edit === 'details'}
        onSaved={setDetailsOutcome}
      />
      <section aria-labelledby="contacts-title">
        <h4 id="contacts-title">Contact points</h4>
        <CommandSuccess message={contactOutcome} />
        {!online && !child ? (
          <p className="caption">Offline: contact points cannot be changed until you reconnect.</p>
        ) : null}
        {child ? (
          <p>{KEPT_NOT_SHOWN}.</p>
        ) : person.contactPoints.length === 0 ? (
          <p>No contact points are recorded.</p>
        ) : (
          <ul className="list" aria-label="Contact points">
            {person.contactPoints.map((c) => (
              <li key={c.id}>
                <div className="row-text">
                  <span>
                    {c.kind}: {c.value}
                  </span>
                  {canChangeContacts ? (
                    <>
                      <ConfirmContact person={person} contact={c} onSaved={setContactOutcome} />
                      <ContactPointActions person={person} contact={c} onDone={setContactOutcome} />
                    </>
                  ) : null}
                </div>
                <span className="actions-row">
                  {c.isPrimary ? <StatusBadge tone="info" label="Primary" /> : null}
                  <StatusBadge
                    tone={c.verifiedAt ? 'success' : 'neutral'}
                    label={c.verifiedAt ? 'Verified' : 'Not verified'}
                  />
                </span>
              </li>
            ))}
          </ul>
        )}
        {child ? null : <AddContact person={person} onSaved={setContactOutcome} />}
      </section>
    </>
  );
}

const CLAIM_TONE = {
  pending: 'pending',
  accepted: 'success',
  revoked: 'neutral',
  expired: 'neutral',
} as const;

const permissionWords = (
  list: readonly GrantPermission[],
  spoken: ReturnType<typeof useGuardianPermissions>,
) =>
  spoken
    .filter((p) => list.includes(p.value))
    .map((p) => p.label.charAt(0).toLowerCase() + p.label.slice(1))
    .join(', ');

/** The address a self claim's code can also go to: this person's own, confirmed, primary first. */
function confirmedEmailOf(person: PersonDetail): string | null {
  const own = person.contactPoints.filter((c) => c.kind === 'email' && c.verifiedAt);
  return (own.find((c) => c.isPrimary) ?? own[0])?.value ?? null;
}

function AccountAndClaims({
  authority,
  person,
}: {
  authority: PersonAuthority;
  person: PersonDetail;
}) {
  const spoken = useGuardianPermissions();
  // An adult whose account is linked has nothing left to claim; a child has no account of its own.
  const claimable =
    person.status === 'active' && (person.kind === 'child' || !authority.accountLinked);
  return (
    <>
      <p>
        <StatusBadge
          tone={authority.accountLinked ? 'success' : 'neutral'}
          label={authority.accountLinked ? 'Account: linked' : 'Account: none'}
        />{' '}
        {authority.accountLinked
          ? 'An active login account represents this person.'
          : person.kind === 'child'
            ? 'A child has no account of their own: a parent or guardian sees them in theirs.'
            : 'No login account represents this person. Give them a claim code to link theirs.'}
      </p>
      {claimable ? (
        <GiveClaimCode
          person={{
            id: person.id,
            name: displayName(person),
            kind: person.kind,
            confirmedEmail: confirmedEmailOf(person),
          }}
        />
      ) : null}
      {authority.account ? (
        // Keyed by the account, not its revision: the confirmation stays after the record is read again.
        <RelinkSignIn key={authority.account.id} account={authority.account} />
      ) : null}
      {authority.claims.length === 0 ? (
        <p className="caption">No claim has been issued for this person.</p>
      ) : (
        <ul className="list" aria-label="Claims">
          {authority.claims.map((c) => (
            <li key={c.id}>
              <div className="row-text">
                <span className="row-title">Claim: {c.kind}</span>
                <span className="caption">
                  issued {formatDateTime(c.createdAt)} · open until {formatDateTime(c.expiresAt)}
                  {c.issuedBy ? ` · by ${c.issuedBy.displayName}` : ''}
                  {c.recipientHint ? ` · works for ${c.recipientHint}` : ''}
                </span>
                {c.requestedPermissions.length > 0 ? (
                  <span className="caption">
                    Gives: {permissionWords(c.requestedPermissions, spoken)}
                  </span>
                ) : null}
                {c.effectiveStatus === 'pending' ? (
                  <>
                    <span className="caption">
                      Email: {emailWords(c.emailDelivery, c.emailedTo)}
                    </span>
                    <EmailClaimAgain claim={c} />
                    <WithdrawClaim claim={c} />
                  </>
                ) : null}
              </div>
              <StatusBadge
                tone={CLAIM_TONE[c.effectiveStatus]}
                label={`Claim status: ${c.effectiveStatus}`}
              />
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function AccountSection({ person }: { person: PersonDetail }) {
  const personId = person.id;
  const permissions = usePermissions();
  const permitted = permissions.isPermitted(READ_AUTHORITY_ACTION);
  const authority = useApiQuery({
    path: '/people/{id}/authority',
    request: { path: { id: personId } },
    enabled: permissions.mayRead(READ_AUTHORITY_ACTION),
  });
  return (
    <section className="card" aria-labelledby="account-title">
      <h4 id="account-title">Account and claims</h4>
      {permitted === false ? (
        <p className="caption">The account and claims of a person are not available to you.</p>
      ) : (
        <QueryBoundary
          query={authority}
          label="the account and claims"
          empty={{ title: '', description: '' }}
        >
          {(data) => <AccountAndClaims authority={data} person={person} />}
        </QueryBoundary>
      )}
    </section>
  );
}

function TimelinePage({
  personId,
  cursor,
  onOlder,
  isLast,
}: {
  personId: string;
  cursor: string | undefined;
  onOlder: (cursor: string) => void;
  isLast: boolean;
}) {
  const facilities = useFacilityDirectory();
  const permissions = usePermissions();
  const page = useApiQuery({
    path: '/customers/{personId}/timeline',
    request: {
      path: { personId },
      query: { limit: TIMELINE_PAGE_SIZE, ...(cursor ? { cursor } : {}) },
    },
    enabled: permissions.mayRead(READ_TIMELINE_ACTION),
  });
  return (
    <QueryBoundary
      query={page}
      label="the customer timeline"
      empty={{ title: '', description: '' }}
      unavailableOffline={[]}
    >
      {(data: CustomerTimeline) => (
        <>
          {cursor === undefined ? <TimelineScope timeline={data} /> : null}
          {data.entries.length === 0 && cursor === undefined ? (
            <p>Nothing in this person’s scope has happened yet.</p>
          ) : (
            <ol className="list" aria-label={cursor ? 'Older timeline entries' : 'Timeline'}>
              {data.entries.map((e) => (
                <li key={e.id}>
                  <div className="row-text">
                    <span className="row-title">{e.title}</span>
                    <span className="caption">
                      {formatDateTime(e.occurredAt, facilities.timezone(e.facilityId))} ·{' '}
                      {e.category} · {e.kind}
                      {e.amount ? ` · ${formatMoney(e.amount.amountMinor, e.amount.currency)}` : ''}
                    </span>
                    <span className="caption">
                      <RecordRef type={e.record.type} id={e.record.id} />
                    </span>
                  </div>
                  {e.status ? <StatusBadge tone="neutral" label={`Status: ${e.status}`} /> : null}
                </li>
              ))}
            </ol>
          )}
          {isLast && data.nextCursor ? (
            <Button variant="secondary" onClick={() => onOlder(data.nextCursor as string)}>
              Show older entries
            </Button>
          ) : null}
        </>
      )}
    </QueryBoundary>
  );
}

function TimelineScope({ timeline }: { timeline: CustomerTimeline }) {
  const limited = timeline.sources.filter((s) => s.status !== 'ok');
  return (
    <>
      {timeline.person.minimized ? (
        <p className="caption">
          This is a child’s record: it is shown by given name only, without date of birth or
          contacts.
        </p>
      ) : null}
      {timeline.scope.dependents.length > 0 ? (
        <section aria-labelledby="dependents-title">
          <h4 id="dependents-title">Also covers</h4>
          <ul className="list" aria-label="People in this timeline’s scope">
            {timeline.scope.dependents.map((d) => (
              <li key={d.id}>
                <Link to={`/people/${d.id}`}>{d.displayName}</Link>
                <span className="caption">
                  {d.kind} · status {plainWords(d.status)}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {limited.length > 0 ? (
        <section aria-label="Timeline sources not included">
          <h4>Not included</h4>
          <ul className="list">
            {limited.map((s) => (
              <li key={s.source}>
                <span>{s.source}</span>
                <StatusBadge
                  tone={s.status === 'unavailable' ? 'warning' : 'neutral'}
                  label={SOURCE_STATUS[s.status]}
                />
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </>
  );
}

function CustomerTimelineSection({ personId }: { personId: string }) {
  const permissions = usePermissions();
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  if (permissions.isPermitted(READ_TIMELINE_ACTION) === false) return null;
  return (
    <section className="card person-timeline" aria-labelledby="timeline-title">
      <h3 id="timeline-title">Customer timeline</h3>
      {cursors.map((cursor, i) => (
        <TimelinePage
          key={cursor ?? 'first'}
          personId={personId}
          cursor={cursor}
          isLast={i === cursors.length - 1}
          onOlder={(next) => setCursors((list) => [...list, next])}
        />
      ))}
    </section>
  );
}

const PERMISSION_WORDS: Record<GrantPermission, string> = {
  view: 'view',
  register: 'register',
  pay: 'pay',
  receive_messages: 'messages',
  complete_forms: 'forms',
  collect: 'pickup',
};

const KIND_WORDS: Record<string, string> = {
  guardian: 'guardian',
  delegate: 'delegate',
  caregiver: 'caregiver',
  self_managed: 'self-managed',
};

function kindWords(kinds: ReadonlySet<string>): string {
  return [...kinds].map((k) => KIND_WORDS[k] ?? k.replaceAll('_', ' ')).join(', ');
}

interface AuthorityPerson {
  personId: string;
  name: string;
  kinds: Set<string>;
  permissions: Set<GrantPermission>;
  underReview: boolean;
}

/** Effective grants grouped by the other person, in one direction. */
function groupGrants(
  authority: PersonAuthority,
  personId: string,
  direction: 'for' | 'by',
): AuthorityPerson[] {
  const map = new Map<string, AuthorityPerson>();
  for (const g of authority.grants) {
    if (g.status !== 'effective') continue;
    const mine = direction === 'for' ? g.subjectPersonId : g.actorPersonId;
    if (mine !== personId) continue;
    const otherId = direction === 'for' ? g.actorPersonId : g.subjectPersonId;
    const otherName =
      (direction === 'for' ? g.actorDisplayName : g.subjectDisplayName) ??
      'A person not available to you';
    const entry = map.get(otherId) ?? {
      personId: otherId,
      name: otherName,
      kinds: new Set<string>(),
      permissions: new Set<GrantPermission>(),
      underReview: false,
    };
    entry.kinds.add(g.relationshipKind);
    entry.permissions.add(g.permission);
    entry.underReview ||= g.underReview;
    map.set(otherId, entry);
  }
  return [...map.values()];
}

function AuthorityRow({ person, mode }: { person: AuthorityPerson; mode: 'for' | 'by' }) {
  const checked = useSupervisedPickup();
  const pickup = person.permissions.has('collect');
  return (
    <li>
      <Avatar name={person.name} size="sm" />
      <div className="row-text">
        <Link className="row-title" to={`/people/${person.personId}`}>
          {person.name}
        </Link>
        <span className="caption">
          {/* The relationship kind is the actor's role toward the subject: on a row of someone
              this person acts for, this person holds it (tour issue 9: never "guardian of this
              person" on the guardian's own record). */}
          {mode === 'by'
            ? `this person is their ${kindWords(person.kinds)}`
            : kindWords(person.kinds)}{' '}
          ·{' '}
          {[...person.permissions]
            .filter((p) => checked || p !== 'collect')
            .map((p) => PERMISSION_WORDS[p])
            .join(', ')}
        </span>
      </div>
      <span className="actions-row">
        {person.underReview ? <StatusBadge tone="warning" label="Under review" /> : null}
        {!checked ? null : mode === 'for' ? (
          <StatusBadge
            tone={pickup ? 'success' : 'neutral'}
            label={pickup ? 'Can pick up' : 'No pickup authority'}
          />
        ) : pickup ? (
          <StatusBadge tone="info" label="Picks up" />
        ) : null}
      </span>
    </li>
  );
}

/**
 * Household and pickup authority (SPK-IAM-003, SPK-IAM-005): who holds an effective grant for this
 * person, and, while staff check who collects a child (`supervised_pickup`, DEC-075), whether it
 * includes pickup (`collect`); whom this person acts for; the households
 * (grouping only, never authority). From `GET /v1/people/{id}/authority`.
 */
function HouseholdCard({ personId }: { personId: string }) {
  const permissions = usePermissions();
  const permitted = permissions.isPermitted(READ_AUTHORITY_ACTION);
  const pickup = useSupervisedPickup();
  const subject = pickup ? 'Household and pickup authority' : 'Household and guardians';
  const authority = useApiQuery({
    path: '/people/{id}/authority',
    request: { path: { id: personId } },
    enabled: permissions.mayRead(READ_AUTHORITY_ACTION),
  });
  let body;
  if (permitted === false) {
    body = <p className="caption">{subject} are not available to you.</p>;
  } else if (!authority.data) {
    body = (
      <p className="caption">
        {authority.error
          ? presentationForError(authority.error) === 'unavailable'
            ? `${subject} are not available to you.`
            : `Authority could not load (${authority.error.code}).`
          : `Loading ${subject.toLowerCase()}…`}
      </p>
    );
  } else {
    const holders = groupGrants(authority.data, personId, 'for');
    const actsFor = groupGrants(authority.data, personId, 'by');
    const households = authority.data.households;
    body = (
      <>
        {holders.length === 0 && actsFor.length === 0 ? (
          <p className="caption">
            {pickup
              ? 'No effective guardian, delegate or pickup grant is recorded.'
              : 'No effective guardian or delegate is recorded.'}
          </p>
        ) : (
          <ul className="list" aria-label={subject}>
            {holders.map((h) => (
              <AuthorityRow key={`for-${h.personId}`} person={h} mode="for" />
            ))}
            {actsFor.map((h) => (
              <AuthorityRow key={`by-${h.personId}`} person={h} mode="by" />
            ))}
          </ul>
        )}
        {households.length > 0 ? (
          <p className="caption">
            Household{households.length > 1 ? 's' : ''}:{' '}
            {households
              .map((h) => `${h.name} (${h.memberCount} member${h.memberCount === 1 ? '' : 's'})`)
              .join('; ')}
            . A household groups people; it gives no authority.
          </p>
        ) : null}
      </>
    );
  }
  return (
    <section className="card card-flush person-card" aria-labelledby="household-title">
      <div className="card-head">
        <h4 id="household-title">{pickup ? 'Household and pickup' : 'Household and guardians'}</h4>
        <Link to={`/people/${personId}/relationships`}>Manage</Link>
      </div>
      {body}
    </section>
  );
}

const MONEY_CATEGORIES = new Set(['payment', 'refund', 'credit', 'obligation', 'order']);

const READ_TIMELINE_ACTION = 'support.read_timeline';
const READ_PERSON_MONEY = 'finance.read_person_money';
const READ_OBLIGATION = 'finance.read_obligation';

const amounts = (list: readonly { amountMinor: number; currency: string }[], none: string) =>
  list.length === 0 ? none : list.map((a) => formatMoney(a.amountMinor, a.currency)).join(' + ');

/**
 * The person's money summary (`GET /v1/people/{id}/money-summary`, finance.read_person_money,
 * protected household money, §4.10): open balance, credits and receipts this year, per currency as
 * the API states them. A role that may not read it, or a person it does not show, says so; nothing
 * is summed or shown as zero that the API did not state. A child pays nothing, so instead of
 * "Nothing yet" beside a paid order it says whose record has the payments.
 */
function MoneySummary({ personId, child }: { personId: string; child: boolean }) {
  const permissions = usePermissions();
  const permitted = permissions.isPermitted(READ_PERSON_MONEY);
  const summary = useApiQuery({
    path: '/people/{id}/money-summary',
    request: { path: { id: personId } },
    enabled: permissions.mayRead(READ_PERSON_MONEY),
  });
  if (permitted === false) {
    return <p className="caption">The account balance is not available to you.</p>;
  }
  if (!summary.data) {
    return (
      <p className="caption">
        {summary.error
          ? presentationForError(summary.error) === 'unavailable'
            ? 'The account balance is not available to you.'
            : `The account balance could not load (${summary.error.code}).`
          : 'Loading the account balance…'}
      </p>
    );
  }
  const m = summary.data;
  return (
    <dl className="money-summary" aria-label="Account summary">
      <div>
        <dt>Account balance</dt>
        <dd>{amounts(m.accountBalance, 'Nothing owed')}</dd>
        {m.pastDueObligations > 0 ? (
          <dd className="caption">
            {m.pastDueObligations} of {m.openObligations} open past due
          </dd>
        ) : null}
      </div>
      <div>
        <dt>Credits</dt>
        <dd>{amounts(m.creditsAvailable, 'None')}</dd>
        {m.creditsPendingApproval.length > 0 ? (
          <dd className="caption">{amounts(m.creditsPendingApproval, '')} awaiting approval</dd>
        ) : null}
      </div>
      <div>
        <dt>Paid this year</dt>
        <dd>
          {child && m.paidThisYear.length === 0
            ? 'See the adult who pays'
            : amounts(m.paidThisYear, 'Nothing yet')}
        </dd>
        {m.refundedThisYear.length > 0 ? (
          <dd className="caption">{amounts(m.refundedThisYear, '')} refunded</dd>
        ) : null}
      </div>
    </dl>
  );
}

/**
 * What this person may pay for now (SPK-PAY-004, SPK-PAY-012): their own fees, the fee of a team
 * they pay for or captain, and a share asked of them. Each opens the fee, where the desk takes the
 * money. Nothing is said when the read is not theirs or fails: the balance above stands alone.
 */
function OpenFees({ person }: { person: Schema<'Person'> }) {
  const permissions = usePermissions();
  const { fees } = useOwedFees(permissions.mayRead(READ_OBLIGATION) ? [person] : null);
  if (fees.length === 0) return null;
  return (
    <ul className="money-list" aria-label="To pay">
      {fees.map((fee) => (
        <li key={fee.key}>
          <span className="money-row">
            <Link to={`/finance/obligations/${fee.obligation.id}`}>{feeLabel(fee)}</Link>
            <span className="money-amount">
              {formatMoney(fee.amountMinor, fee.obligation.totals.currency)}
            </span>
          </span>
          <span className="caption">
            {fee.share ? 'Share asked by the team' : 'Still to pay'}
            {fee.onItsWay ? ' · a payment is on its way' : ''}
          </span>
        </li>
      ))}
    </ul>
  );
}

/**
 * Money: the account summary (MoneySummary) and the latest money entries of the person's scoped
 * timeline (the same read the timeline below makes; without it the summary stands alone).
 */
function MoneyCard({ person }: { person: Schema<'Person'> }) {
  const personId = person.id;
  const facilities = useFacilityDirectory();
  const permissions = usePermissions();
  const page = useApiQuery({
    path: '/customers/{personId}/timeline',
    request: { path: { personId }, query: { limit: TIMELINE_PAGE_SIZE } },
    enabled: permissions.mayRead(READ_TIMELINE_ACTION),
  });
  const money = (page.data?.entries ?? []).filter((e) => MONEY_CATEGORIES.has(e.category));
  return (
    <section className="card card-flush person-card" aria-labelledby="money-title">
      <div className="card-head">
        <h4 id="money-title">Money</h4>
        <Link to="/finance">Finance</Link>
      </div>
      <MoneySummary personId={personId} child={person.kind === 'child'} />
      <OpenFees person={person} />
      {permissions.isPermitted(READ_TIMELINE_ACTION) === false ? null : !page.data ? (
        <p className="caption">
          {page.error ? 'Money entries are shown with the timeline.' : 'Loading money entries…'}
        </p>
      ) : money.length === 0 ? (
        <p className="caption">No payments, refunds or credits in this person’s recent history.</p>
      ) : (
        <ul className="money-list" aria-label="Recent money">
          {money.slice(0, 4).map((e) => (
            <li key={e.id}>
              <span className="money-row">
                <span>{e.title}</span>
                <span className="money-amount">
                  {e.amount ? formatMoney(e.amount.amountMinor, e.amount.currency) : '–'}
                </span>
              </span>
              <span className="caption">
                {formatDateTime(e.occurredAt, facilities.timezone(e.facilityId))}
                {e.status ? ` · ${plainWords(e.status)}` : ''}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function PersonRecord({ personId }: { personId: string }) {
  const permissions = usePermissions();
  const mayAddChildren =
    permissions.isPermitted(CREATE_PERSON_ACTION) === true &&
    permissions.isPermitted(RELATE_ACTION) === true;
  const person = useApiQuery({ path: '/people/{id}', request: { path: { id: personId } } });
  return (
    <QueryBoundary
      query={person}
      label="the person"
      empty={{ title: '', description: '' }}
      unavailableOffline={['changing this person’s record']}
    >
      {(data) => (
        <>
          <section className="card person-hero" aria-label="Person summary">
            <Avatar name={displayName(data)} seed={data.id} size="lg" />
            <div className="person-hero-text">
              <span className="eyebrow">
                {data.kind === 'child' ? 'Participant · child' : 'Adult'}
                {data.kind !== 'child' && data.dateOfBirth ? ` · born ${data.dateOfBirth}` : ''}
              </span>
              <h3>{displayName(data)}</h3>
              <span className="actions-row">
                <StatusBadge
                  tone={data.status === 'active' ? 'success' : 'neutral'}
                  label={`Status: ${data.status}`}
                />
                <StatusBadge tone="info" label={`Kind: ${data.kind}`} />
              </span>
            </div>
            <span className="actions-row">
              <Link className="button button-primary" to="/registrations/assisted">
                <Icon name="person_add" size={18} />
                Register for…
              </Link>
            </span>
          </section>
          <nav aria-label="Work with this person">
            <ul className="subnav">
              <li>
                <Link to={`/people/${personId}/relationships`}>
                  Household, relationships and grants
                </Link>
              </li>
              {mayAddChildren && data.kind === 'adult' && data.status === 'active' ? (
                <li>
                  <Link
                    to="/people/new"
                    state={{ adult: { id: data.id, name: displayName(data) } }}
                  >
                    Add a child
                  </Link>
                </li>
              ) : null}
              <li>
                <Link to={`/people/access-reviews/new?subject=${personId}`}>
                  Open an access review
                </Link>
              </li>
              <li>
                <Link to={`/people/duplicates?personA=${personId}`}>Check for a duplicate</Link>
              </li>
              <li>
                <Link to={`/admin/cases/new?subject=${personId}`}>Open a support case</Link>
              </li>
            </ul>
          </nav>
          <div className="person-grid">
            <HouseholdCard personId={personId} />
            <ActivitiesCard personId={personId} />
            <MoneyCard person={data} />
            <section className="card" aria-label="Details and contacts">
              <PersonFacts person={data} />
            </section>
            <CareNotesCard personId={personId} merged={data.status === 'merged'} />
            {data.kind === 'child' ? (
              <EmergencyContactsCard personId={personId} merged={data.status === 'merged'} />
            ) : null}
            <WaiversCard personId={personId} merged={data.status === 'merged'} />
            <AccountSection person={data} />
            {data.kind === 'adult' && data.status === 'active' ? (
              <RecordPrivacyRequest personId={personId} name={displayName(data)} />
            ) : null}
          </div>
          <CustomerTimelineSection personId={personId} />
          <AuditHistory targetType="person" targetId={personId} />
        </>
      )}
    </QueryBoundary>
  );
}

export function PersonRecordScreen() {
  const { personId = '' } = useParams();
  return (
    <section aria-labelledby="person-title" className="grow">
      <div className="page-head">
        <div className="page-head-text">
          <span className="eyebrow">Grow · People and families</span>
          <h2 id="person-title">Person record</h2>
        </div>
      </div>
      <PeopleNav />
      {isUuid(personId) ? (
        <PersonRecord personId={personId} />
      ) : (
        <StateView variant="unavailable" />
      )}
    </section>
  );
}
