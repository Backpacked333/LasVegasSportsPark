/**
 * Where a new colleague takes the staff access they were invited to (SPK-IAM-001, SPK-IAM-002,
 * SPK-IAM-004, §4.14). It is also where a signed-in account without a staff role lands, so nobody
 * reaches a page that only says no.
 *
 * One step at a time: sign in with the invited address; say who you are (`POST /v1/me/person`) or,
 * when the park already has a record of you, enter its claim code (`POST /v1/claims/accept`); then
 * accept (`POST /v1/staff-invitations/{id}/accept`) and open the dashboard. The invitation comes
 * from the link's fragment (`session/pending-invitation.ts`) or is pasted here.
 *
 * States (SPK-UX-008): loading; offline (commands disabled); each refusal in words the person can
 * act on: wrong address, expired, already used, withdrawn, not found.
 */
import type { ApiError, Session } from '@sportspark/api-client';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Link, Navigate, useNavigate } from 'react-router';
import { useApiCommand } from '../../api/useApiCommand';
import { useApiQuery } from '../../api/useApiQuery';
import { useApp } from '../../providers/AppProviders';
import {
  ACCEPT_INVITATION_PATH,
  loadPendingInvitation,
  parseStaffInvitation,
  savePendingInvitation,
  type PendingInvitation,
} from '../../session/pending-invitation';
import { Button } from '../../ui/Button';
import { CommandError, fieldErrorsOf } from '../../ui/CommandFeedback';
import { TextField } from '../../ui/FormFields';
import { StateView } from '../../ui/StateView';
import { DirectSignInPanel } from './DirectSignInPanel';
import { ManagedSignInPanel } from './ManagedSignInPanel';
import { SignInFrame } from './SignInFrame';

const ME_KEY = ['api', '/me'] as const;

const detailsOf = (error: ApiError | null): Record<string, unknown> =>
  error && error.details && typeof error.details === 'object' && !Array.isArray(error.details)
    ? (error.details as Record<string, unknown>)
    : {};

/** Why an invitation was not accepted, and whether it can still be used. */
export function invitationProblem(error: ApiError | null): { text: string; spent: boolean } | null {
  if (!error) return null;
  const details = detailsOf(error);
  if (error.code === 'NOT_FOUND') {
    return {
      text: 'This invitation was not found. Open the whole link again, or ask for a new invitation.',
      spent: true,
    };
  }
  if (error.code === 'INVALID_TRANSITION') {
    const from = details.from;
    return {
      spent: true,
      text:
        from === 'expired'
          ? 'This invitation has expired. Ask the person who invited you for a new one.'
          : from === 'accepted'
            ? 'This invitation has already been used.'
            : 'This invitation was withdrawn. Ask the person who invited you for a new one.',
    };
  }
  if (error.code === 'ACCESS_DENIED' && details.reason === 'email_not_verified') {
    return {
      text: 'This invitation was sent to another email address than the one you signed in with. Sign in with the address it was sent to.',
      spent: false,
    };
  }
  if (error.code === 'ACCESS_DENIED' && details.reason === 'inviter_scope_lapsed') {
    return {
      text: 'The person who invited you can no longer give this access. Ask an administrator for a new invitation.',
      spent: true,
    };
  }
  return null;
}

interface OpenInvitation {
  invitation: PendingInvitation | null;
  setInvitation: (next: PendingInvitation | null) => void;
  /** How many links were opened on this page: 0 when it was reached without one. */
  opened: number;
}

const fromAddress = () => parseStaffInvitation(window.location.hash);
const clearAddress = () => {
  if (window.location.hash) {
    window.history.replaceState(window.history.state, '', window.location.pathname);
  }
};

/**
 * Takes the invitation out of the address bar and keeps it for this tab. A second link opened in
 * the same tab changes only the fragment, so the page is not loaded again: it is read as it comes.
 */
function useInvitation(): OpenInvitation {
  const [invitation, setInvitation] = useState<PendingInvitation | null>(
    () => fromAddress() ?? loadPendingInvitation(),
  );
  const [opened, setOpened] = useState(invitation ? 1 : 0);
  useEffect(() => {
    if (invitation) savePendingInvitation(invitation);
    clearAddress();
  }, [invitation]);
  useEffect(() => {
    const read = () => {
      const next = fromAddress();
      if (!next) return;
      savePendingInvitation(next);
      setInvitation(next);
      setOpened((n) => n + 1);
      clearAddress();
    };
    window.addEventListener('hashchange', read);
    return () => window.removeEventListener('hashchange', read);
  }, []);
  const change = (next: PendingInvitation | null) => {
    savePendingInvitation(next);
    setInvitation(next);
  };
  return { invitation, setInvitation: change, opened };
}

export function AcceptInvitationScreen() {
  const { session, services } = useApp();
  const open = useInvitation();
  const managedSignIn = services.managedSignIn ?? null;
  const directSignIn = services.directSignIn ?? null;
  if (session.status === 'loading') {
    return (
      <SignInFrame title="Staff invitation">
        <StateView variant="loading" label="your session" />
      </SignInFrame>
    );
  }
  if (session.status === 'signed_out' || !session.session) {
    return (
      <SignInFrame title="Staff invitation">
        <p className="signin-intro">
          Sign in with the email address the invitation was sent to.{' '}
          {directSignIn
            ? 'If you have no account yet, create one with that address.'
            : 'If you have no sign-in yet, you can create one on the next page.'}
        </p>
        {directSignIn ? (
          <DirectSignInPanel directSignIn={directSignIn} returnTo={ACCEPT_INVITATION_PATH} />
        ) : managedSignIn ? (
          <ManagedSignInPanel managedSignIn={managedSignIn} returnTo={ACCEPT_INVITATION_PATH} />
        ) : (
          <Link
            className="button button-primary"
            to="/sign-in"
            state={{ from: ACCEPT_INVITATION_PATH }}
          >
            Go to sign-in
          </Link>
        )}
      </SignInFrame>
    );
  }
  return <SignedIn session={session.session} open={open} />;
}

function SignedIn({ session, open }: { session: Session; open: OpenInvitation }) {
  const { invitation, setInvitation, opened } = open;
  const me = useApiQuery({ path: '/me' });
  if (!me.data) {
    return (
      <SignInFrame title="Staff invitation">
        {me.error ? (
          <StateView variant="error" error={me.error} onRetry={() => void me.refetch()} />
        ) : (
          <StateView variant="loading" label="your account" />
        )}
        <OtherAccount />
      </SignInFrame>
    );
  }
  const staff = me.data.principal.kind === 'staff';
  // Whoever came with an invitation stays, so a spent one says why nothing changed.
  if (staff && opened === 0) return <Navigate to="/" replace />;
  if (me.data.principal.personId === null) return <OwnRecordStep invited={invitation !== null} />;
  return (
    <AcceptStep
      key={opened}
      session={session}
      name={me.data.person?.givenName ?? null}
      staff={staff}
      invitation={invitation}
      setInvitation={setInvitation}
    />
  );
}

/** Ends this sign-in, here and at the provider, and starts again with another account. */
function OtherAccount() {
  const { signOut } = useApp();
  return (
    <Button variant="secondary" onClick={() => void signOut()}>
      Sign in with another account
    </Button>
  );
}

const isDate = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value);

/** Who the new login is: a new record, or the one the park already has. */
function OwnRecordStep({ invited }: { invited: boolean }) {
  const [claiming, setClaiming] = useState(false);
  return (
    <SignInFrame title={invited ? 'Your details' : 'No staff access yet'}>
      {invited ? null : (
        <p className="signin-intro">
          You are signed in, but this account has no staff role. If you were invited, add your
          details below and then open your invitation.
        </p>
      )}
      {claiming ? (
        <ClaimForm onBack={() => setClaiming(false)} />
      ) : (
        <OwnRecordForm onClaim={() => setClaiming(true)} />
      )}
      <OtherAccount />
    </SignInFrame>
  );
}

function OwnRecordForm({ onClaim }: { onClaim: () => void }) {
  const { online } = useApp();
  const [givenName, setGivenName] = useState('');
  const [familyName, setFamilyName] = useState('');
  const [dateOfBirth, setDateOfBirth] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const create = useApiCommand('post', '/me/person', { invalidate: [ME_KEY] });
  const existing = detailsOf(create.error).resolution === 'claim_existing_record';
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const next: Record<string, string> = {};
    if (!givenName.trim()) next.givenName = 'Enter your first name.';
    if (!familyName.trim()) next.familyName = 'Enter your last name.';
    if (!isDate(dateOfBirth)) next.dateOfBirth = 'Enter your date of birth.';
    setErrors(next);
    if (Object.keys(next).length > 0) return;
    void create
      .submit({
        body: { givenName: givenName.trim(), familyName: familyName.trim(), dateOfBirth },
      })
      .catch(() => undefined);
  };
  if (existing) {
    return (
      <>
        <p role="alert">
          The park already has a record with your email address or phone number. Ask an
          administrator or the front desk for its claim code, then enter it here.
        </p>
        <ClaimForm />
      </>
    );
  }
  const api = fieldErrorsOf(create.error);
  return (
    <form className="form signin-form" onSubmit={submit} noValidate aria-label="Your details">
      <TextField
        label="First name"
        required
        autoComplete="given-name"
        value={givenName}
        onChange={setGivenName}
        error={errors.givenName ?? api.givenName}
      />
      <TextField
        label="Last name"
        required
        autoComplete="family-name"
        value={familyName}
        onChange={setFamilyName}
        error={errors.familyName ?? api.familyName}
      />
      <TextField
        label="Date of birth"
        type="date"
        required
        autoComplete="bday"
        hint="Staff access is for adults."
        value={dateOfBirth}
        onChange={setDateOfBirth}
        error={errors.dateOfBirth ?? api.dateOfBirth}
      />
      <Button type="submit" busy={create.isProcessing} disabled={!online}>
        Save and continue
      </Button>
      <Offline />
      <CommandError error={create.error} onRetry={() => void create.resend()} />
      <Button variant="secondary" onClick={onClaim}>
        I have a claim code from the park
      </Button>
    </form>
  );
}

function ClaimForm({ onBack }: { onBack?: () => void }) {
  const { online } = useApp();
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const claim = useApiCommand('post', '/claims/accept', { invalidate: [ME_KEY] });
  const refused =
    claim.error?.code === 'NOT_FOUND' ||
    claim.error?.code === 'INVALID_TRANSITION' ||
    claim.error?.code === 'VALIDATION_FAILED'
      ? 'This code cannot be used. Check it, or ask for a new one.'
      : null;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const token = code.trim();
    if (token.length < 16) {
      setError('Enter the whole claim code.');
      return;
    }
    setError(null);
    void claim.submit({ body: { token } }).catch(() => undefined);
  };
  return (
    <form className="form signin-form" onSubmit={submit} noValidate aria-label="Claim code">
      <TextField
        label="Claim code"
        required
        hint="From an administrator or the front desk. It links your sign-in to your record."
        value={code}
        onChange={setCode}
        error={error ?? refused}
      />
      <Button type="submit" busy={claim.isProcessing} disabled={!online}>
        Use this code
      </Button>
      <Offline />
      {refused ? null : <CommandError error={claim.error} onRetry={() => void claim.resend()} />}
      {onBack ? (
        <Button variant="secondary" onClick={onBack}>
          I have no claim code
        </Button>
      ) : null}
    </form>
  );
}

function AcceptStep({
  session,
  name,
  staff,
  invitation,
  setInvitation,
}: {
  session: Session;
  name: string | null;
  staff: boolean;
  invitation: PendingInvitation | null;
  setInvitation: (next: PendingInvitation | null) => void;
}) {
  const { online, signIn } = useApp();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [pasted, setPasted] = useState('');
  const [error, setError] = useState<string | null>(null);
  const accept = useApiCommand('post', '/staff-invitations/{id}/accept');
  const problem = invitationProblem(accept.error);
  const run = async (target: PendingInvitation) => {
    try {
      await accept.submit({ path: { id: target.id }, body: { token: target.token } });
    } catch (cause) {
      if (invitationProblem(cause as ApiError)?.spent) setInvitation(null);
      return;
    }
    savePendingInvitation(null);
    // The new role changes what every screen may show: nothing read before is kept.
    queryClient.clear();
    await signIn(session);
    navigate('/', { replace: true });
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const target = parseStaffInvitation(pasted);
    if (!target) {
      setError('Paste the whole link from your invitation.');
      return;
    }
    setError(null);
    setInvitation(target);
    void run(target);
  };
  const hello = name ? `Welcome, ${name}. ` : '';
  let body: ReactNode;
  if (invitation) {
    body = (
      <>
        <p className="signin-intro">
          {hello}
          {staff
            ? 'Accept this invitation to add its access to yours.'
            : 'Accept the invitation to open the dashboard.'}
        </p>
        <div className="signin-return">
          <Button
            onClick={() => void run(invitation)}
            busy={accept.isProcessing}
            disabled={!online}
          >
            Accept the invitation
          </Button>
          <Offline />
        </div>
      </>
    );
  } else {
    body = (
      <>
        <p className="signin-intro">
          {staff ? (
            <>
              {hello}You have staff access. <Link to="/">Open the dashboard</Link>, or paste another
              invitation.
            </>
          ) : (
            <>
              {hello}This account has no staff role yet. Open the link in your invitation, or paste
              it here. If you have none, ask an administrator to invite you.
            </>
          )}
        </p>
        <form
          className="form signin-form"
          onSubmit={submit}
          noValidate
          aria-label="Staff invitation"
        >
          <TextField
            label="Invitation link"
            required
            value={pasted}
            onChange={setPasted}
            error={error}
          />
          <Button type="submit" busy={accept.isProcessing} disabled={!online}>
            Accept the invitation
          </Button>
          <Offline />
        </form>
      </>
    );
  }
  return (
    <SignInFrame title={invitation || staff ? 'Staff invitation' : 'No staff access yet'}>
      {problem ? (
        <p role="alert" className="signin-expired">
          {problem.text}
        </p>
      ) : (
        <CommandError error={accept.error} onRetry={() => void accept.resend()} />
      )}
      {body}
      <OtherAccount />
    </SignInFrame>
  );
}

function Offline() {
  const { online } = useApp();
  return online ? null : <p className="caption">This needs a connection.</p>;
}
