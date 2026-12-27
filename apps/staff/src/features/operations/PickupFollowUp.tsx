/**
 * What a pickup follow-up on Today is about (SPK-ENTRY-007, SPK-AT-016): the child, who came for
 * them, why they were not handed over and who decided, with the family's phone numbers at hand.
 * The exception itself names nobody, so it is read from the release record, by the roles that may
 * (`entry.read_release`); nothing is shown to anyone else.
 */
import type { Schema } from '@sportspark/api-client';
import { Link } from 'react-router';
import { usePermissions } from '../../api/permissions';
import { usePersonName } from '../../api/person-names';
import { useApiQuery } from '../../api/useApiQuery';
import { StatusBadge } from '../../ui/StatusBadge';
import { formatDateTime } from '../../ui/time';
import { activityFromDetail } from './activity';
import { ActorName } from './ActorName';
import { CallFamilyButton } from './FamilyContacts';

type Release = Schema<'ReleaseRecord'>;

export function PickupFollowUp({
  exception,
  zone,
}: {
  exception: Schema<'OperationalException'>;
  zone: string | null;
}) {
  const releaseId = exception.affected?.type === 'release_record' ? exception.affected.id : null;
  const mayRead = usePermissions().isPermitted('entry.read_release') === true;
  const release = useApiQuery({
    path: '/releases/{id}',
    request: { path: { id: releaseId ?? '' } },
    enabled: releaseId !== null && mayRead,
  });
  if (!release.data) return null;
  return <PickupFacts release={release.data} zone={zone} />;
}

function PickupFacts({ release, zone }: { release: Release; zone: string | null }) {
  const childName = usePersonName(release.childPersonId).data;
  const collectorName = usePersonName(release.collectorPersonId).data;
  const child = childName ? `${childName.givenName} ${childName.familyName}` : 'the child';
  const collector = collectorName
    ? `${collectorName.givenName} ${collectorName.familyName}`
    : (release.collectorDescription ?? 'an adult whose name is not shown');
  const activity = release.activity ? activityFromDetail(release.activity) : null;
  const released = release.outcome === 'released';
  return (
    <section className="panel" aria-labelledby="pickup-title">
      <h3 id="pickup-title">Who came for whom</h3>
      <p>
        <StatusBadge
          tone={released ? 'warning' : 'danger'}
          label={released ? 'Handed over' : 'Not handed over'}
        />
      </p>
      <p>
        <Link to={`/people/${release.childPersonId}`}>{child}</Link>, asked for by {collector}
        <br />
        {formatDateTime(release.decidedAt, zone)}, decided by{' '}
        <ActorName actor={release.staffActor} />
      </p>
      {release.denialReason ? <p>{release.denialReason}</p> : null}
      {release.restrictionNotes ? <p>Restriction: {release.restrictionNotes}</p> : null}
      {release.escalationNotes ? <p>Notes: {release.escalationNotes}</p> : null}
      {activity ? (
        <CallFamilyButton activity={activity} personId={release.childPersonId} name={child} />
      ) : null}
    </section>
  );
}
