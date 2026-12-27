/**
 * Shows the content only with a session; otherwise the sign-in prompt, including the
 * "session ended" case after the API rejected the stored token (§4.13 session expiry and
 * recovery, §6.2 "Expired session").
 */
import { useRouter } from 'expo-router';
import type { ReactNode } from 'react';
import { useApp } from '../providers/AppProviders';
import { StateView } from '../ui/StateView';

export function RequireSession({ what, children }: { what: string; children: ReactNode }) {
  const { session, services } = useApp();
  const router = useRouter();
  if (session.status === 'loading') return <StateView variant="loading" label="your account" />;
  if (session.status === 'signed_out') {
    // ADR-010, §4.12: an outage is not a sign-out, so nobody is told to sign in again.
    if (session.undecided) {
      return (
        <StateView
          variant="unavailable"
          title="We can't check your sign-in right now"
          description="You may still be signed in. This page asks again by itself."
          actionLabel="Try again"
          onAction={() => void services.browser?.session.retry()}
        />
      );
    }
    return (
      <StateView
        variant="empty"
        title={session.expired ? 'Your session ended' : 'Sign in'}
        description={session.expired ? `Sign in again to see ${what}.` : `Sign in to see ${what}.`}
        actionLabel="Sign in"
        onAction={() => router.push('/sign-in')}
      />
    );
  }
  return <>{children}</>;
}
