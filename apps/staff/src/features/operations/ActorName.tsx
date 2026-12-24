/**
 * Who did something, in words (tour issue 2-6, SPK-UX-010): the person's name when the record keeps
 * their person and the viewer may read it (`GET /v1/person-names`), else the role or kind from the
 * recorded actor label (`actorWords`). Never the account reference the label carries.
 */
import { actorWords } from '../../ui/codes';
import { usePersonNames } from './context';

export function ActorName({
  actor,
}: {
  actor: { actorLabel: string; personId?: string | null } | null | undefined;
}) {
  const personId = actor?.personId ?? null;
  const names = usePersonNames(personId ? [personId] : [], personId !== null);
  const entry = personId ? names.get(personId) : undefined;
  if (entry && entry.status === 'ok') return <>{entry.name}</>;
  return <>{actorWords(actor?.actorLabel)}</>;
}
