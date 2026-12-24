/**
 * Signing in on this site's own page (§4.13, §4.14; SPK-IAM-001; DEC-018, pending): sign in, make an
 * account, confirm the address with a typed code, and set a new password. One set of forms for the
 * customer's sign-in page (`AccountPage`) and for staff (`DirectSignInPanel`); which service answers
 * them is behind `AccountService`.
 *
 * What it says and does not say: nobody learns whether an address has an account. A new address, a
 * known one and one that waits for its code all lead to the same page with the same words. A wrong
 * password and an unknown address are one answer.
 *
 * Whoever proves an address with a code sets the password in the same step: an account somebody
 * else began with this address, with a password of their own, is never handed over with it. The
 * service forgets that first password by itself (`AccountService.confirmAddress`), because this page
 * can be closed, or lose its connection, between the two.
 *
 * States (SPK-UX-008): ready; processing; offline (submitting is disabled); validation failure per
 * field; refused, in words that say what to do. Passwords and codes live in this component's state
 * and are gone with it.
 */
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Button } from '../ui/Button';
import { TextField } from '../ui/FormFields';
import {
  accountErrorCode,
  type AccountErrorCode,
  type AccountService,
  type AccountSession,
} from './account-service';
import './account.css';

/** The shortest password asked for here; the service has its own rule and the last word. */
export const PASSWORD_MIN = 10;
/** The service sends one email a minute to an address, so the button waits as long. */
export const RESEND_AFTER_MS = 60_000;

const TOO_MANY = 'Too many tries. Wait a few minutes, then try again.';
const NOT_REACHED =
  'The sign-in service could not be reached. Check your connection, then try again.';
const FAULT = 'Something went wrong on our side. Nothing was changed. Try again.';

/** What each refusal means to the person reading it. */
const WORDS: Record<AccountErrorCode, string> = {
  wrong_password: 'The email address or the password is not right.',
  not_confirmed: 'This email address is not confirmed yet.',
  wrong_code:
    'This code is not right, or it is too old. Use the code from the newest email, or send a new one.',
  weak_password: `Choose a stronger password: at least ${PASSWORD_MIN} characters, and not one that many people use.`,
  same_password: 'This is already your password.',
  address_refused: 'This email address cannot be used. Check it for a typing mistake.',
  sign_up_closed: 'New accounts cannot be made at the moment. Ask the park for help.',
  too_many: TOO_MANY,
  second_step_needed: 'Enter the code from your authenticator app first.',
  session_ended: 'This took too long. Start again.',
  request_ended: 'This sign-in has ended. Go back to the app and start again.',
  unavailable: NOT_REACHED,
  unexpected: FAULT,
};
export const WRONG_AUTHENTICATOR_CODE =
  'This code is not right. Codes change every 30 seconds: enter the one your app shows now.';

export const accountWords = (error: unknown): string => WORDS[accountErrorCode(error)];

/** Digits only: people paste codes with spaces, and some keyboards add one. */
export const codeDigits = (value: string): string => value.replace(/\D/g, '');
/** An emailed code has 6 digits as set up in production.md; a service may be set to send up to 10. */
const isEmailCode = (value: string) => /^\d{6,10}$/.test(value);
const isAddress = (value: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);

type Step =
  | { name: 'sign_in' }
  | { name: 'create' }
  | { name: 'confirm'; password: string }
  | { name: 'forgot' }
  | { name: 'reset_code' }
  | { name: 'authenticator'; session: AccountSession; id: string }
  | { name: 'new_password'; session: AccountSession; error?: string };

export interface AccountStepsProps {
  accounts: AccountService;
  online: boolean;
  /** The person is signed in. What it throws is shown under the form it came from. */
  onSignedIn: (session: AccountSession) => Promise<void> | void;
  /** The heading of a step: `h1` where the page has no other title. */
  heading?: 'h1' | 'h2';
  /** Said above the sign-in form, e.g. who is asking. */
  intro?: ReactNode;
}

export function AccountSteps({
  accounts,
  online,
  onSignedIn,
  heading = 'h2',
  intro,
}: AccountStepsProps) {
  const [email, setEmail] = useState('');
  const [step, setStep] = useState<Step>({ name: 'sign_in' });
  const moved = useRef(false);
  const go = useCallback((next: Step) => {
    moved.current = true;
    setStep(next);
  }, []);
  const shared = { accounts, online, email, setEmail, go, onSignedIn };
  const startAgain = () => go({ name: 'sign_in' });
  /** Leaves a step that already had a session: nobody uses it, so it ends at the service too. */
  const giveUp = (session: AccountSession) => {
    void accounts.signOut(session).catch(() => undefined);
    startAgain();
  };

  const title: Record<Step['name'], string> = {
    sign_in: 'Sign in',
    create: 'Create your account',
    confirm: 'Check your email',
    forgot: 'Set a new password',
    reset_code: 'Check your email',
    authenticator: 'Enter the code from your app',
    new_password: 'Choose a new password',
  };
  return (
    <section className="account-steps" aria-label="Sign in">
      <StepHeading key={step.name} as={heading} focus={moved.current}>
        {title[step.name]}
      </StepHeading>
      {step.name === 'sign_in' ? (
        <SignInStep {...shared} intro={intro} />
      ) : step.name === 'create' ? (
        <CreateStep {...shared} />
      ) : step.name === 'confirm' ? (
        <EmailCodeStep
          {...shared}
          intro={
            <>
              If <strong>{email}</strong> is new here, a code is on its way to it. Enter the code to
              confirm the address.
            </>
          }
          hint="You already have an account? Then no code comes: sign in, or set a new password."
          submitLabel="Confirm and continue"
          resend={() => accounts.sendConfirmationCode(email)}
          onCode={async (code) => {
            const session = await accounts.confirmAddress(email, code);
            try {
              await setPassword(accounts, session, step.password);
            } catch (error) {
              // The address is proven and the code is used up, so only the password is left to set.
              go({ name: 'new_password', session, error: accountWords(error) });
              return;
            }
            await onSignedIn(session);
          }}
        >
          <Button variant="secondary" onClick={startAgain}>
            Sign in instead
          </Button>
          <Button variant="secondary" onClick={() => go({ name: 'forgot' })}>
            Set a new password
          </Button>
        </EmailCodeStep>
      ) : step.name === 'forgot' ? (
        <ForgotStep {...shared} />
      ) : step.name === 'reset_code' ? (
        <EmailCodeStep
          {...shared}
          intro={
            <>
              If <strong>{email}</strong> has an account here, a code is on its way to it.
            </>
          }
          hint="Nothing there after a minute? Look in your junk mail, or check the address."
          submitLabel="Continue"
          resend={() => accounts.sendPasswordCode(email)}
          onCode={async (code) => {
            const session = await accounts.checkPasswordCode(email, code);
            go(
              session.authenticatorId
                ? { name: 'authenticator', session, id: session.authenticatorId }
                : { name: 'new_password', session },
            );
          }}
        >
          <Button variant="secondary" onClick={() => go({ name: 'forgot' })}>
            Use another address
          </Button>
        </EmailCodeStep>
      ) : step.name === 'authenticator' ? (
        <AuthenticatorCodeForm
          accounts={accounts}
          online={online}
          session={step.session}
          id={step.id}
          intro="Your account has a second step. Enter the code your authenticator app shows for this account."
          onChecked={(session) => go({ name: 'new_password', session })}
        >
          <Button variant="secondary" onClick={() => giveUp(step.session)}>
            Back to sign-in
          </Button>
        </AuthenticatorCodeForm>
      ) : (
        <NewPasswordStep
          {...shared}
          session={step.session}
          problem={step.error}
          onGiveUp={() => giveUp(step.session)}
        />
      )}
    </section>
  );
}

/** A new step is announced and reached by the keyboard from its title. */
function StepHeading({
  as: Tag,
  focus,
  children,
}: {
  as: 'h1' | 'h2';
  focus: boolean;
  children: ReactNode;
}) {
  const ref = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (focus) ref.current?.focus();
    // Only when the step appears.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <Tag ref={ref} tabIndex={-1} className="account-title">
      {children}
    </Tag>
  );
}

/** The password the person typed is the one in force afterwards, also when it already was. */
async function setPassword(accounts: AccountService, session: AccountSession, password: string) {
  try {
    await accounts.setPassword(session, password);
  } catch (error) {
    if (accountErrorCode(error) !== 'same_password') throw error;
  }
}

/** One request at a time; what it throws becomes words under the form. */
export function useStepRequest(words: (error: unknown) => string = accountWords) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const run = useCallback(
    async (work: () => Promise<void>) => {
      setBusy(true);
      setProblem(null);
      try {
        await work();
      } catch (error) {
        if (mounted.current) setProblem(words(error));
      } finally {
        if (mounted.current) setBusy(false);
      }
    },
    [words],
  );
  return { busy, problem, setProblem, run };
}

export function StepProblem({ online, problem }: { online: boolean; problem: string | null }) {
  return (
    <p className="error-text account-problem" role="alert">
      {online ? (problem ?? '') : 'You are offline. This needs a connection.'}
    </p>
  );
}

interface StepProps {
  accounts: AccountService;
  online: boolean;
  email: string;
  setEmail: (value: string) => void;
  go: (step: Step) => void;
  onSignedIn: (session: AccountSession) => Promise<void> | void;
}

function EmailField({
  value,
  onChange,
  error,
}: {
  value: string;
  onChange: (value: string) => void;
  error?: string | null;
}) {
  return (
    <TextField
      label="Email address"
      type="email"
      autoComplete="username"
      input={{
        name: 'username',
        inputMode: 'email',
        autoCapitalize: 'none',
        spellCheck: false,
      }}
      value={value}
      onChange={onChange}
      error={error}
    />
  );
}

function PasswordField({
  label,
  use,
  value,
  onChange,
  hint,
  error,
}: {
  label: string;
  use: 'current-password' | 'new-password';
  value: string;
  onChange: (value: string) => void;
  hint?: string;
  error?: string | null;
}) {
  const [shown, setShown] = useState(false);
  return (
    <>
      <TextField
        label={label}
        type={shown ? 'text' : 'password'}
        autoComplete={use}
        input={{ name: 'password', autoCapitalize: 'none', spellCheck: false }}
        value={value}
        onChange={onChange}
        hint={hint}
        error={error}
      />
      <label className="choice account-show">
        <input type="checkbox" checked={shown} onChange={(e) => setShown(e.target.checked)} />
        Show password
      </label>
    </>
  );
}

/** Tells a password manager which account a new password or a code belongs to. */
function AccountName({ email }: { email: string }) {
  return (
    <input
      className="visually-hidden"
      type="email"
      name="username"
      autoComplete="username"
      value={email}
      readOnly
      tabIndex={-1}
      aria-hidden="true"
    />
  );
}

function SignInStep({
  accounts,
  online,
  email,
  setEmail,
  go,
  onSignedIn,
  intro,
}: StepProps & { intro?: ReactNode }) {
  const [password, setPasswordText] = useState('');
  const [errors, setErrors] = useState<{ email?: string; password?: string }>({});
  const { busy, problem, run } = useStepRequest();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const address = email.trim();
    const next = {
      ...(isAddress(address) ? {} : { email: 'Enter your email address.' }),
      ...(password ? {} : { password: 'Enter your password.' }),
    };
    setErrors(next);
    if (Object.keys(next).length > 0) return;
    setEmail(address);
    void run(async () => {
      let session: AccountSession;
      try {
        session = await accounts.signIn(address, password);
      } catch (error) {
        if (accountErrorCode(error) !== 'not_confirmed') throw error;
        await accounts.sendConfirmationCode(address);
        go({ name: 'confirm', password });
        return;
      }
      await onSignedIn(session);
    });
  };
  return (
    <form
      className="form signin-form account-form"
      onSubmit={submit}
      noValidate
      aria-label="Sign in"
    >
      {intro}
      <EmailField value={email} onChange={setEmail} error={errors.email} />
      <PasswordField
        label="Password"
        use="current-password"
        value={password}
        onChange={setPasswordText}
        error={errors.password}
      />
      <Button type="submit" busy={busy} disabled={!online}>
        Sign in
      </Button>
      <StepProblem online={online} problem={problem} />
      <div className="account-other">
        <Button variant="secondary" onClick={() => go({ name: 'create' })}>
          Create an account
        </Button>
        <Button variant="secondary" onClick={() => go({ name: 'forgot' })}>
          Forgot your password?
        </Button>
      </div>
    </form>
  );
}

function CreateStep({ accounts, online, email, setEmail, go }: StepProps) {
  const [password, setPasswordText] = useState('');
  const [errors, setErrors] = useState<{ email?: string; password?: string }>({});
  const { busy, problem, run } = useStepRequest();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const address = email.trim();
    const next = {
      ...(isAddress(address) ? {} : { email: 'Enter your email address.' }),
      ...(password.length >= PASSWORD_MIN
        ? {}
        : { password: `Use at least ${PASSWORD_MIN} characters.` }),
    };
    setErrors(next);
    if (Object.keys(next).length > 0) return;
    setEmail(address);
    void run(async () => {
      await accounts.createAccount(address, password);
      go({ name: 'confirm', password });
    });
  };
  return (
    <form
      className="form signin-form account-form"
      onSubmit={submit}
      noValidate
      aria-label="Create your account"
    >
      <EmailField value={email} onChange={setEmail} error={errors.email} />
      <PasswordField
        label="Password"
        use="new-password"
        hint={`At least ${PASSWORD_MIN} characters. A few words together are easy to remember.`}
        value={password}
        onChange={setPasswordText}
        error={errors.password}
      />
      <Button type="submit" busy={busy} disabled={!online}>
        Create account
      </Button>
      <StepProblem online={online} problem={problem} />
      <Button variant="secondary" onClick={() => go({ name: 'sign_in' })}>
        I already have an account
      </Button>
    </form>
  );
}

function ForgotStep({ accounts, online, email, setEmail, go }: StepProps) {
  const [error, setError] = useState<string | null>(null);
  const { busy, problem, run } = useStepRequest();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const address = email.trim();
    setError(isAddress(address) ? null : 'Enter your email address.');
    if (!isAddress(address)) return;
    setEmail(address);
    void run(async () => {
      await accounts.sendPasswordCode(address);
      go({ name: 'reset_code' });
    });
  };
  return (
    <form
      className="form signin-form account-form"
      onSubmit={submit}
      noValidate
      aria-label="Set a new password"
    >
      <p>We send a code to your email address. With it you choose a new password.</p>
      <EmailField value={email} onChange={setEmail} error={error} />
      <Button type="submit" busy={busy} disabled={!online}>
        Send me a code
      </Button>
      <StepProblem online={online} problem={problem} />
      <Button variant="secondary" onClick={() => go({ name: 'sign_in' })}>
        Back to sign-in
      </Button>
    </form>
  );
}

function CodeField({
  value,
  onChange,
  error,
}: {
  value: string;
  onChange: (value: string) => void;
  error?: string | null;
}) {
  return (
    <TextField
      label="Code"
      autoComplete="one-time-code"
      input={{ name: 'code', inputMode: 'numeric', autoCapitalize: 'none', spellCheck: false }}
      value={value}
      onChange={onChange}
      error={error}
    />
  );
}

function EmailCodeStep({
  online,
  email,
  intro,
  hint,
  submitLabel,
  resend,
  onCode,
  children,
}: StepProps & {
  intro: ReactNode;
  hint: string;
  submitLabel: string;
  resend: () => Promise<void>;
  onCode: (code: string) => Promise<void>;
  children: ReactNode;
}) {
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState(0);
  const [waiting, setWaiting] = useState(true);
  const { busy, problem, run } = useStepRequest();
  useEffect(() => {
    setWaiting(true);
    const timer = setTimeout(() => setWaiting(false), RESEND_AFTER_MS);
    return () => clearTimeout(timer);
  }, [sent]);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const digits = codeDigits(code);
    setError(isEmailCode(digits) ? null : 'Enter the code from the email.');
    if (!isEmailCode(digits)) return;
    void run(() => onCode(digits));
  };
  const again = () =>
    void run(async () => {
      await resend();
      setCode('');
      setSent((n) => n + 1);
    });
  return (
    <form
      className="form signin-form account-form"
      onSubmit={submit}
      noValidate
      aria-label="Code from your email"
    >
      <p>{intro}</p>
      <AccountName email={email} />
      <CodeField value={code} onChange={setCode} error={error} />
      <Button type="submit" busy={busy} disabled={!online}>
        {submitLabel}
      </Button>
      <StepProblem online={online} problem={problem} />
      <p className="caption">{hint}</p>
      <Button variant="secondary" onClick={again} disabled={!online || waiting || busy}>
        Send a new code
      </Button>
      <p className="caption" role="status">
        {sent > 0
          ? 'Asked for a new code. Only the newest code works.'
          : waiting
            ? 'You can ask for a new code after a minute.'
            : ''}
      </p>
      <div className="account-other">{children}</div>
    </form>
  );
}

/** The code of the authenticator app, as the second step of a sign-in or before a new password. */
export function AuthenticatorCodeForm({
  accounts,
  online,
  session,
  id,
  intro,
  submitLabel = 'Continue',
  onChecked,
  children,
}: {
  accounts: AccountService;
  online: boolean;
  session: AccountSession;
  id: string;
  intro: ReactNode;
  submitLabel?: string;
  onChecked: (session: AccountSession) => Promise<void> | void;
  children?: ReactNode;
}) {
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const { busy, problem, run } = useStepRequest(authenticatorWords);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const digits = codeDigits(code);
    setError(digits.length === 6 ? null : 'Enter the 6 digits your app shows.');
    if (digits.length !== 6) return;
    void run(async () => {
      const checked = await accounts.checkAuthenticator(session, id, digits);
      await onChecked(checked);
    });
  };
  return (
    <form
      className="form signin-form account-form"
      onSubmit={submit}
      noValidate
      aria-label="Code from your authenticator app"
    >
      <p>{intro}</p>
      <CodeField value={code} onChange={setCode} error={error} />
      <Button type="submit" busy={busy} disabled={!online}>
        {submitLabel}
      </Button>
      <StepProblem online={online} problem={problem} />
      {children ? <div className="account-other">{children}</div> : null}
    </form>
  );
}

export const authenticatorWords = (error: unknown): string =>
  accountErrorCode(error) === 'wrong_code' ? WRONG_AUTHENTICATOR_CODE : accountWords(error);

function NewPasswordStep({
  accounts,
  online,
  email,
  onSignedIn,
  session,
  problem: before,
  onGiveUp,
}: StepProps & { session: AccountSession; problem?: string; onGiveUp: () => void }) {
  const [password, setPasswordText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const { busy, problem, setProblem, run } = useStepRequest();
  useEffect(() => {
    if (before) setProblem(before);
  }, [before, setProblem]);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const long = password.length >= PASSWORD_MIN;
    setError(long ? null : `Use at least ${PASSWORD_MIN} characters.`);
    if (!long) return;
    void run(async () => {
      await setPassword(accounts, session, password);
      await onSignedIn(session);
    });
  };
  return (
    <form
      className="form signin-form account-form"
      onSubmit={submit}
      noValidate
      aria-label="Choose a new password"
    >
      <AccountName email={email} />
      <PasswordField
        label="New password"
        use="new-password"
        hint={`At least ${PASSWORD_MIN} characters. A few words together are easy to remember.`}
        value={password}
        onChange={setPasswordText}
        error={error}
      />
      <Button type="submit" busy={busy} disabled={!online}>
        Save and sign in
      </Button>
      <StepProblem online={online} problem={problem} />
      <Button variant="secondary" onClick={onGiveUp}>
        Back to sign-in
      </Button>
    </form>
  );
}
