/**
 * An area's address without a section opens its first section (SPK-UX-005), replacing the entry so
 * Back leaves the area instead of bouncing.
 *
 * The router's `<Navigate>` redirects once per mount. A second navigation to the same address that
 * arrives while the first redirect has been asked for and not yet rendered (the sidebar link, then
 * the demo tour's Next) leaves it mounted with nothing changed, so it never redirects again and
 * the area stays at its bare address with no section below the tabs. This redirects for every
 * arrival: each navigation has its own `location.key`, also to an address already shown.
 */
import { useEffect } from 'react';
import { useLocation, useNavigate } from 'react-router';

export function SectionRedirect({ to }: { to: string }) {
  const navigate = useNavigate();
  const { key } = useLocation();
  useEffect(() => {
    void navigate(to, { replace: true });
  }, [navigate, to, key]);
  return null;
}
