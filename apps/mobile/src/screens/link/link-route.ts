/**
 * Where a link leads in the app; shared by the landing page and a pasted link.
 */
import { holdLinkSecret } from '../../links/link-secrets';
import { type LinkTarget } from '../../links/link-targets';

/** The in-app route for a redirect target; `null` for targets shown on the landing itself. */
export function routeForTarget(target: LinkTarget): string | null {
  switch (target.to) {
    case 'invitation':
      return `/invitations/${target.id}?type=family`;
    case 'team-invitation':
      return `/invitations/${target.id}?type=team`;
    case 'invitations':
      return '/invitations';
    case 'claim':
      return '/onboarding';
    case 'inbox':
      return '/inbox';
    case 'activity':
      return `/registration/offering/${target.id}`;
    case 'waitlist':
      return `/registration/waitlist/${target.id}`;
    case 'account':
      return '/account';
    case 'family':
      return '/family';
    case 'preferences':
      return '/preferences';
    case 'operation':
      return null;
  }
}

/** Moves a link's token into memory before navigating, so no route carries it. */
export function holdSecretOf(target: LinkTarget): void {
  if (target.to === 'invitation' || target.to === 'team-invitation') {
    holdLinkSecret(target.to, target.token, target.id);
  } else if (target.to === 'claim') {
    holdLinkSecret('claim', target.token);
  }
}
