import type { Schema } from '@sportspark/api-client';
import { useApiQuery } from '../../api/useApiQuery';
import { useNow } from '../../providers/AppProviders';

type Session = Pick<Schema<'OfferingSession'>, 'id' | 'offeringId' | 'scheduledEnd'>;

/**
 * Who hears about it when a session is canceled (SPK-AT-009, SPK-COMMS-004), said before the
 * cancel button is pressed: how many people get the message, and how many of them cannot see it
 * yet because they have no account. When that could not be counted it says so, and never implies that
 * everyone hears of it. Nothing is said about a session that is already over.
 */
export function SessionCancelNotice({ session }: { session: Session }) {
  const over = Date.parse(session.scheduledEnd) <= useNow().getTime();
  const preview = useApiQuery({
    path: '/offerings/{id}/sessions/{sessionId}/cancel-preview',
    request: { path: { id: session.offeringId, sessionId: session.id } },
    enabled: !over,
  });
  if (over) return null;
  return (
    <p className="caption" role="status">
      {preview.data
        ? toldWhenCanceled(preview.data)
        : preview.error
          ? 'We could not count who will be told. Families with an account see it in the app; call the others.'
          : 'Counting who will be told…'}{' '}
      Your reason stays with staff.
    </p>
  );
}

/** "12 people will be told in the app that it is canceled. 2 of them have no account yet…" */
export function toldWhenCanceled(preview: Schema<'SessionCancelPreview'>): string {
  const { participants, people, withoutAccount } = preview;
  if (participants === 0) return 'Nobody is registered for this session, so nobody is told.';
  if (people === 0) {
    return 'Nobody can be told about this session: no one receives messages for its participants.';
  }
  const told = `${people === 1 ? '1 person' : `${people} people`} will be told in the app that it is canceled.`;
  if (withoutAccount === 0) return told;
  const cannot =
    withoutAccount === people
      ? people === 1
        ? 'They have no account yet'
        : 'None of them has an account yet'
      : `${withoutAccount} of them ${withoutAccount === 1 ? 'has' : 'have'} no account yet`;
  return `${told} ${cannot}, so call them as well: Today lists who to call.`;
}
