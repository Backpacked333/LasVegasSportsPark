/**
 * Writing down that somebody asked at the desk, by phone or by email for their account, or one
 * child's record, to be deleted or copied (§4.14): `POST /v1/privacy-requests`, for the roles that
 * hold `identity.record_privacy_request`. The children they are a parent or guardian of are offered
 * by name to the roles that may read who acts for whom; the API checks it again. A manager handles
 * it from there; nothing is deleted here.
 * The person can ask in the app too, which is quicker: they are signed in, so nobody has to check
 * who they are.
 */
import { useState } from 'react';
import { Link } from 'react-router';
import { usePermissions } from '../../api/permissions';
import { useApiCommand } from '../../api/useApiCommand';
import { useApiQuery } from '../../api/useApiQuery';
import {
  HANDLE_PRIVACY_ACTION,
  PRIVACY_REQUESTS_KEY,
  RECORD_PRIVACY_ACTION,
} from '../../features/people/privacy';
import { useApp } from '../../providers/AppProviders';
import { Button } from '../../ui/Button';
import { CommandError, CommandSuccess } from '../../ui/CommandFeedback';
import { RadioGroup, TextAreaField } from '../../ui/FormFields';

const CHILD = 'child:';

export function RecordPrivacyRequest({ personId, name }: { personId: string; name: string }) {
  const { online } = useApp();
  const permissions = usePermissions();
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState('');
  const [reason, setReason] = useState('');
  const [errors, setErrors] = useState<{ kind?: string; reason?: string }>({});
  const [recorded, setRecorded] = useState<string | null>(null);
  const record = useApiCommand('post', '/privacy-requests', { invalidate: [PRIVACY_REQUESTS_KEY] });
  const mayRecord = permissions.isPermitted(RECORD_PRIVACY_ACTION) === true;
  const authority = useApiQuery({
    path: '/people/{id}/authority',
    request: { path: { id: personId } },
    enabled: mayRecord && open && permissions.mayRead('identity.read_authority'),
  });
  if (!mayRecord) return null;
  const children = (authority.data?.grants ?? []).filter(
    (g) =>
      g.status === 'effective' &&
      g.permission === 'view' &&
      g.relationshipKind === 'guardian' &&
      g.actorPersonId === personId &&
      g.subjectDisplayName,
  );
  const submit = () => {
    const problems = {
      ...(kind ? {} : { kind: 'Choose what they asked for.' }),
      ...(reason.trim() ? {} : { reason: 'Write how they asked and how you knew it was them.' }),
    };
    setErrors(problems);
    if (Object.keys(problems).length > 0) return;
    void record
      .submit({
        body: {
          personId,
          kind: kind === 'export' ? 'export' : 'delete',
          ...(kind.startsWith(CHILD) ? { childPersonId: kind.slice(CHILD.length) } : {}),
          reason: reason.trim(),
        },
      })
      .then((request) => {
        setRecorded(request.id);
        setOpen(false);
        setKind('');
        setReason('');
      })
      .catch(() => undefined);
  };
  return (
    <section className="card" aria-labelledby="privacy-ask-title">
      <h4 id="privacy-ask-title">Privacy</h4>
      <p className="caption">
        {name} can ask for a copy of their data, or for their account to be deleted, in the app
        under You, Privacy. If they ask you, write it down here.
      </p>
      <CommandSuccess message={recorded ? 'Written down. A manager answers it.' : null} />
      {recorded && permissions.isPermitted(HANDLE_PRIVACY_ACTION) === true ? (
        <p>
          <Link to={`/people/privacy-requests/${recorded}`}>Open the request</Link>
        </p>
      ) : null}
      {!online ? (
        <p className="caption">Offline: a request cannot be written down until you reconnect.</p>
      ) : open ? (
        <form
          noValidate
          className="form"
          aria-label="Write down a privacy request"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <RadioGroup
            legend="They asked for"
            name="privacy-kind"
            required
            options={[
              { value: 'export', label: 'A copy of their data' },
              { value: 'delete', label: 'Their account to be deleted' },
              ...children.map((g) => ({
                value: `${CHILD}${g.subjectPersonId}`,
                label: `Only ${g.subjectDisplayName}'s record to be deleted`,
              })),
            ]}
            value={kind}
            onChange={setKind}
            error={errors.kind}
          />
          <TextAreaField
            label="How they asked"
            required
            hint="At the desk, by phone or by email, and how you knew it was them."
            value={reason}
            onChange={setReason}
            error={errors.reason}
          />
          <div className="actions-row">
            <Button type="submit" busy={record.isProcessing}>
              Write it down
            </Button>
            <Button
              variant="secondary"
              disabled={record.isProcessing}
              onClick={() => setOpen(false)}
            >
              Not now
            </Button>
          </div>
          <CommandError error={record.error} onRetry={submit} />
        </form>
      ) : (
        <Button
          variant="secondary"
          onClick={() => {
            setRecorded(null);
            setOpen(true);
          }}
        >
          They asked me
        </Button>
      )}
    </section>
  );
}
