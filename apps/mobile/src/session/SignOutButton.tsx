/**
 * "Sign out", wherever the app offers it: on Account, on the account gate and in account setup.
 * Signing out tells the API first (this phone's notices end), so it can take a few seconds; the
 * button says it is under way meanwhile (SPK-UX-008).
 */
import { useState } from 'react';
import { useApp } from '../providers/AppProviders';
import { Button } from '../ui/Button';

export function SignOutButton() {
  const { signOut } = useApp();
  const [leaving, setLeaving] = useState(false);
  return (
    <Button
      label="Sign out"
      variant="secondary"
      busy={leaving}
      onPress={() => {
        setLeaving(true);
        void signOut().finally(() => setLeaving(false));
      }}
    />
  );
}
