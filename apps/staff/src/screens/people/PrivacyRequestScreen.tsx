/**
 * One request to delete an account or copy a person's data (§4.13, §4.14), from
 * `GET /v1/privacy-requests/{id}`: who asked, about whom, by when it is answered, and what has to be
 * settled first. How staff work with it: docs/runbooks/privacy-requests.md.
 *
 * - Start, decline (with the answer the person reads) and, for a copy, "Download the copy" and
 *   finish, for the roles that hold `identity.handle_privacy_request`. Each download is a read the
 *   API records.
 * - "Delete for good", only for `identity.erase_person`, only once started and with nothing left to
 *   settle; it asks for a reason and says that it cannot be undone. The answer names the sign-ins to
 *   remove at the sign-in service, once: they are kept nowhere, so a repeated command says the
 *   deletion is done without them (IDEMPOTENCY_SECRET_WITHHELD).
 * - Every command carries the request's revision; a stale one offers "Reload" and keeps the text.
 *   Offline the page is read-only.
 */
import type { Schema } from '@sportspark/api-client';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useParams } from 'react-router';
import { usePermissions } from '../../api/permissions';
import { useApiCommand } from '../../api/useApiCommand';
import { useApiQuery } from '../../api/useApiQuery';
import { copyAsPage } from '../../features/people/data-copy';
import { PeopleNav } from '../../features/people/PeopleNav';
import {
  askedBy,
  dayInWords,
  ERASE_PERSON_ACTION,
  HANDLE_PRIVACY_ACTION,
  isOpenRequest,
  PRIVACY_REQUEST_KEY,
  PRIVACY_REQUESTS_KEY,
  PRIVACY_STATUS,
  privacyRequestTitle,
  type PrivacyRequestDetail,
} from '../../features/people/privacy';
import { saveFile } from '../../features/insight-admin/download';
import { useApi, useApp } from '../../providers/AppProviders';
import { Button } from '../../ui/Button';
import { CommandError, CommandSuccess } from '../../ui/CommandFeedback';
import { Dialog } from '../../ui/Dialog';
import { Facts, TextAreaField } from '../../ui/FormFields';
import { QueryBoundary } from '../../ui/QueryBoundary';
import { isUuid } from '../../ui/RecordRef';
import { StateView } from '../../ui/StateView';
import { StatusBadge } from '../../ui/StatusBadge';
import { formatDateTime } from '../../ui/time';
import { AuditHistory } from '../today/AuditHistory';
import '../../features/grow/grow.css';

type Erased = Schema<'PersonErased'>;
/** What to do next after a deletion; `null`: done, but its sign-ins were shown before. */
type Outcome = Pick<Erased, 'signIns' | 'confirmation'> | null;

const INVALIDATE = [PRIVACY_REQUEST_KEY, PRIVACY_REQUESTS_KEY];

function RequestFacts({ request }: { request: PrivacyRequestDetail }) {
  return (
    <>
      <span className="actions-row">
        <StatusBadge {...PRIVACY_STATUS[request.status]} />
      </span>
      <Facts
        label="Request"
        items={[
          [
            'Asked by',
            request.requestedBy && request.status !== 'completed' ? (
              <Link key="by" to={`/people/${request.requestedBy.personId}`}>
                {request.requestedBy.name}
              </Link>
            ) : (
              askedBy(request)
            ),
          ],
          ['How', request.source === 'app' ? 'In the app, signed in' : 'Written down by staff'],
          ['Asked', formatDateTime(request.requestedAt)],
          ['Answer by', formatDateTime(request.dueAt)],
          ...(request.closedAt
            ? [['Finished', formatDateTime(request.closedAt)] as [string, string]]
            : []),
          [
            'About',
            request.people.length > 0
              ? request.people.map((p) => p.name).join(', ')
              : 'Only the sign-in: there is no record',
          ],
          ['What they wrote', request.note ?? 'Nothing'],
          ...(request.answer ? [['Our answer', request.answer] as [string, string]] : []),
          ...(request.paymentsKeptUntil
            ? [
                ['Payment records kept until', dayInWords(request.paymentsKeptUntil)] as [
                  string,
                  string,
                ],
              ]
            : []),
          ...(request.formsKeptUntil
            ? [
                ['Waivers and injury reports kept until', dayInWords(request.formsKeptUntil)] as [
                  string,
                  string,
                ],
              ]
            : []),
        ]}
      />
    </>
  );
}

/** What has to be settled before the data can be deleted, in the API's words. */
function SettleFirst({ request }: { request: PrivacyRequestDetail }) {
  if (request.kind !== 'delete' || !isOpenRequest(request)) return null;
  return (
    <section aria-labelledby="settle-title">
      <h3 id="settle-title">Settle first</h3>
      {request.blockers.length === 0 ? (
        <p>Nothing is in the way.</p>
      ) : (
        <ul className="list" aria-label="Settle first">
          {request.blockers.map((blocker, index) => (
            <li key={`${blocker.code}-${index}`}>
              <div className="row-text">
                <span>{blocker.text}</span>
                {blocker.person ? (
                  <Link to={`/people/${blocker.person.personId}`} className="caption">
                    {blocker.person.name}
                  </Link>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** SPK-IAM-005: children whose data is not handed out, because the asker may not see them now. */
function LeftOut({ request }: { request: PrivacyRequestDetail }) {
  if (request.leftOut.length === 0) return null;
  return (
    <section aria-labelledby="left-out-title">
      <h3 id="left-out-title">Left out of the copy</h3>
      <p>
        The person who asked may not see this child now: an access review paused it, or it has
        ended. Settle that first if the copy has to hold the child, and do not tell them more than
        the review allows.
      </p>
      <ul className="list" aria-label="Left out of the copy">
        {request.leftOut.map((child) => (
          <li key={child.personId}>
            <Link to={`/people/${child.personId}`}>{child.name}</Link>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** "Download the copy": one page to hand over, opened in any browser. */
function DownloadCopy({ request }: { request: PrivacyRequestDetail }) {
  const api = useApi();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Parameters<typeof CommandError>[0]['error']>(null);
  const [saved, setSaved] = useState(false);
  const download = async () => {
    setBusy(true);
    setError(null);
    try {
      const { data } = await api.request('get', '/privacy-requests/{id}/data', {
        path: { id: request.id },
      });
      saveFile({
        content: copyAsPage(data),
        contentType: 'text/html;charset=utf-8',
        filename: `data-copy-${request.id.slice(0, 8)}.html`,
        correlationId: null,
      });
      setSaved(true);
    } catch (failure) {
      setError(failure as typeof error);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="form">
      <p>
        One page with what they could read themselves: details, registrations, payments, waivers and
        messages. Injury reports, staff notes and another adult&apos;s messages are not in it: if
        they ask for those, a manager answers separately. Give it to them in person, or in a way
        only they can open, then delete your own copy. Each download is recorded.
      </p>
      <Button onClick={() => void download()} busy={busy}>
        Download the copy
      </Button>
      <CommandSuccess message={saved ? 'Downloaded' : null} />
      <CommandError error={error} onRetry={() => void download()} />
    </div>
  );
}

/** Finish or decline, each with the answer the person reads. */
function Answer({
  request,
  how,
  onDone,
}: {
  request: PrivacyRequestDetail;
  how: 'complete' | 'decline';
  onDone: (message: string) => void;
}) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [answer, setAnswer] = useState('');
  const [missing, setMissing] = useState(false);
  const complete = useApiCommand('post', '/privacy-requests/{id}/complete', {
    invalidate: INVALIDATE,
  });
  const decline = useApiCommand('post', '/privacy-requests/{id}/decline', {
    invalidate: INVALIDATE,
  });
  const command = how === 'complete' ? complete : decline;
  const words =
    how === 'complete'
      ? { open: 'Finish', send: 'Finish the request', done: 'Finished. They see your answer.' }
      : { open: 'Decline', send: 'Decline the request', done: 'Declined. They see your answer.' };
  const submit = () => {
    setMissing(!answer.trim());
    if (!answer.trim()) return;
    void command
      .submit({
        path: { id: request.id },
        body: { answer: answer.trim(), expectedRevision: request.revision },
      })
      .then(() => onDone(words.done))
      .catch(() => undefined);
  };
  if (!open) {
    return (
      <Button variant="secondary" onClick={() => setOpen(true)}>
        {words.open}
      </Button>
    );
  }
  return (
    <form
      noValidate
      className="form"
      aria-label={words.send}
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <TextAreaField
        label="Answer"
        required
        hint={
          how === 'complete'
            ? 'They read this in the app and in an email: how and when they get, or got, the copy.'
            : 'They read this: say plainly why, and what they can do.'
        }
        value={answer}
        onChange={setAnswer}
        error={missing ? 'Write the answer they will read.' : null}
      />
      <div className="actions-row">
        <Button type="submit" busy={command.isProcessing}>
          {words.send}
        </Button>
        <Button variant="secondary" disabled={command.isProcessing} onClick={() => setOpen(false)}>
          Back
        </Button>
      </div>
      <CommandError
        error={command.error}
        onRetry={submit}
        onReload={() => {
          command.reset();
          void queryClient.invalidateQueries({ queryKey: PRIVACY_REQUEST_KEY });
        }}
      />
    </form>
  );
}

function DeleteForGood({
  request,
  onDone,
}: {
  request: PrivacyRequestDetail;
  onDone: (outcome: Outcome) => void;
}) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [missing, setMissing] = useState(false);
  const erase = useApiCommand('post', '/privacy-requests/{id}/erase', { invalidate: INVALIDATE });
  const submit = () => {
    setMissing(!reason.trim());
    if (!reason.trim()) return;
    void erase
      .submit({
        path: { id: request.id },
        body: { reason: reason.trim(), expectedRevision: request.revision },
      })
      .then((erased) => onDone(erased))
      .catch((error: { code?: string }) => {
        // It ran, and its answer never arrived: done, but the sign-ins are not shown again.
        if (error.code === 'IDEMPOTENCY_SECRET_WITHHELD') {
          for (const queryKey of INVALIDATE) void queryClient.invalidateQueries({ queryKey });
          onDone(null);
        }
      });
  };
  return (
    <>
      <Button disabled={request.blockers.length > 0} onClick={() => setOpen(true)}>
        Delete for good
      </Button>
      {request.blockers.length > 0 ? (
        <p className="caption">Settle what is listed above first.</p>
      ) : null}
      {open ? (
        <Dialog
          labelledBy="erase-title"
          onClose={() => setOpen(false)}
          locked={erase.isProcessing}
          header={<h3 id="erase-title">Delete for good</h3>}
          testId="erase-dialog"
          footer={
            <div className="actions-row">
              <Button busy={erase.isProcessing} onClick={submit}>
                Delete for good now
              </Button>
              <Button
                variant="secondary"
                disabled={erase.isProcessing}
                onClick={() => setOpen(false)}
              >
                Not now
              </Button>
            </div>
          }
        >
          <p>
            {request.people.length > 0
              ? `This deletes the names, contacts, care notes, messages and sign-ins of ${request.people
                  .map((p) => p.name)
                  .join(', ')} everywhere. It cannot be undone.`
              : 'This deletes the sign-in. It cannot be undone.'}
          </p>
          <p>
            Payment records stay without a name. Signed waivers and injury reports stay as they are,
            for the time the park has to keep them.
          </p>
          <TextAreaField
            label="Reason"
            required
            hint="Do not write names or contact details here."
            value={reason}
            onChange={setReason}
            error={missing ? 'Say why it is deleted.' : null}
          />
          <CommandError
            error={erase.error}
            onRetry={submit}
            onReload={() => {
              erase.reset();
              setOpen(false);
              void queryClient.invalidateQueries({ queryKey: PRIVACY_REQUEST_KEY });
            }}
          />
        </Dialog>
      ) : null}
    </>
  );
}

function AfterDeletion({ outcome }: { outcome: Outcome }) {
  return (
    <section className="panel" aria-labelledby="after-title" data-testid="after-deletion">
      <h3 id="after-title">Deleted. What is left to do</h3>
      {outcome === null ? (
        <p>
          The deletion was already carried out, and its sign-ins are not shown a second time. Look
          for the person at the sign-in service by the email they used, and remove them there.
        </p>
      ) : outcome.signIns.length > 0 ? (
        <>
          <p>
            Remove these sign-ins at the sign-in service. This list is shown once and kept nowhere:
            copy it before you leave this page.
          </p>
          <ul className="list" aria-label="Sign-ins to remove">
            {outcome.signIns.map((signIn) => (
              <li key={`${signIn.issuer} ${signIn.subject}`}>
                <div className="row-text">
                  <code>{signIn.subject}</code>
                  <span className="caption">at {signIn.issuer}</span>
                </div>
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p>There was no sign-in to remove.</p>
      )}
      {outcome === null ? null : outcome.confirmation === 'not_sent' ? (
        <p>No email was sent. Tell them yourself that it is done and what is kept.</p>
      ) : (
        <p>They are told by email that it is done and what is kept.</p>
      )}
    </section>
  );
}

function Request({ request }: { request: PrivacyRequestDetail }) {
  const { online } = useApp();
  const permissions = usePermissions();
  const queryClient = useQueryClient();
  const [message, setMessage] = useState<string | null>(null);
  const [erased, setErased] = useState<{ outcome: Outcome } | null>(null);
  const start = useApiCommand('post', '/privacy-requests/{id}/start', { invalidate: INVALIDATE });
  const mayHandle = permissions.isPermitted(HANDLE_PRIVACY_ACTION) === true;
  const mayErase = permissions.isPermitted(ERASE_PERSON_ACTION) === true;
  const doStart = () => {
    setMessage(null);
    void start
      .submit({ path: { id: request.id }, body: { expectedRevision: request.revision } })
      .then(() => setMessage('Started. They see that it is being handled.'))
      .catch(() => undefined);
  };
  return (
    <>
      <section className="panel" aria-label="Request">
        <RequestFacts request={request} />
        <SettleFirst request={request} />
        <LeftOut request={request} />
      </section>
      {erased ? <AfterDeletion outcome={erased.outcome} /> : null}
      {isOpenRequest(request) ? (
        <section className="panel" aria-labelledby="handle-title">
          <h3 id="handle-title">Handle it</h3>
          <CommandSuccess message={message} />
          {!online ? (
            <p>Offline: this request is read-only until you reconnect.</p>
          ) : !mayHandle ? (
            <p>Nothing here is available to you.</p>
          ) : request.status === 'received' ? (
            <>
              <p>
                Check first that it is really from them. A request made in the app came from their
                own sign-in.
              </p>
              <Button onClick={doStart} busy={start.isProcessing}>
                Start
              </Button>
              <CommandError
                error={start.error}
                onRetry={doStart}
                onReload={() => {
                  start.reset();
                  void queryClient.invalidateQueries({ queryKey: PRIVACY_REQUEST_KEY });
                }}
              />
            </>
          ) : request.kind === 'export' ? (
            <>
              <DownloadCopy request={request} />
              <Answer request={request} how="complete" onDone={setMessage} />
            </>
          ) : mayErase ? (
            <DeleteForGood
              request={request}
              onDone={(outcome) => {
                setMessage(null);
                setErased({ outcome });
              }}
            />
          ) : (
            <p>Reviewed. A system administrator carries the deletion out.</p>
          )}
          {online && mayHandle ? (
            <Answer request={request} how="decline" onDone={setMessage} />
          ) : null}
        </section>
      ) : (
        <CommandSuccess message={message} />
      )}
      <AuditHistory targetType="privacy_request" targetId={request.id} />
    </>
  );
}

export function PrivacyRequestScreen() {
  const { requestId = '' } = useParams();
  const known = isUuid(requestId);
  const request = useApiQuery({
    path: '/privacy-requests/{id}',
    request: { path: { id: requestId } },
    enabled: known,
  });
  return (
    <section aria-labelledby="privacy-request-title" className="grow">
      <span className="eyebrow">Grow · People and families</span>
      <h2 id="privacy-request-title">
        {request.data ? privacyRequestTitle(request.data) : 'Privacy request'}
      </h2>
      <PeopleNav />
      <p>
        <Link to="/people/privacy-requests">All privacy requests</Link>
      </p>
      {known ? (
        <QueryBoundary query={request} label="the request" empty={{ title: '', description: '' }}>
          {(data) => <Request request={data} />}
        </QueryBoundary>
      ) : (
        <StateView variant="unavailable" />
      )}
    </section>
  );
}
