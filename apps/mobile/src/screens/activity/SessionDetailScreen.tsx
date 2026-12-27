/**
 * SCR-C-20 Activity or fixture detail, activity variant (SPK-UX-004, SPK-COMMS-005,
 * SPK-SCHED-008, SPK-UX-008, SPK-UX-009, §4.14): one program session or booked session for one
 * participant.
 *
 * - The route carries opaque ids only: the session, and the enrollment or the session booking it
 *   belongs to (`/sessions/<sessionId>?enrollmentId=…` or `?bookingId=…`); never a name.
 * - `GET /v1/enrollments/{id}` or `GET /v1/session-bookings/{id}` decides whether the person may
 *   see this at all (the participant, a guardian holding `view`, staff). NOT_FOUND is "not
 *   available" with no hint that anything exists (§4.10).
 * - The card (SCR-C-04) shows participant, activity, place, time, status in journeys.md
 *   vocabulary (payment processing, awaiting placement and confirmed apart), and the latest
 *   change with old and new details. A canceled session says so with the reason.
 * - Times are on the facility clock: the enrollment's `offering.timezone` (ENR-02), else the
 *   facility of the offering (`GET /v1/facilities/{id}`), which also names the place.
 * - The top is the activity's picture with its facts as tags, its status and the change
 *   (`ActivityHero`, ADR-008).
 * - A booked session (makeup, pickup, class pack) that has not started is given up here
 *   (`CancelBooking`).
 * - Arrival guidance is POL-046 (Operations, pending): its plain message, the code in the fold
 *   (PA-11).
 */
import { presentationForError, type Schema } from '@sportspark/api-client';
import { useLocalSearchParams } from 'expo-router';
import { StyleSheet, View } from 'react-native';
import { useApiQuery } from '../../api/useApiQuery';
import { artworkFor } from '../../artwork/artworkFor';
import { pendingMessage } from '../../copy/pending';
import { usePersonNames } from '../../api/person-names';
import { lacks } from '../../features/home/household';
import { joinNames } from '../../features/today/fixture-model';
import { UNNAMED_PERSON, useMe, useSignedIn } from '../../features/today/queries';
import { SectionQueryState } from '../../features/today/read-state';
import { useSessionActivity, type SessionRef } from '../../features/today/session-activity';
import { zoneNotice } from '../../features/today/time';
import { useNow } from '../../providers/AppProviders';
import { RequireSession } from '../../session/RequireSession';
import { LastUpdated } from '../../ui/LastUpdated';
import { Screen } from '../../ui/Screen';
import { Section } from '../../ui/Section';
import { StateView } from '../../ui/StateView';
import { Text } from '../../ui/Text';
import { layout, spacing } from '../../ui/theme';
import { ActivityHero } from './ActivityHero';
import { CancelBooking } from './CancelBooking';

type Enrollment = Schema<'Enrollment'>;
type SessionBooking = Schema<'SessionBooking'>;

export interface SessionDetailProps {
  sessionId: string | undefined;
  enrollmentId?: string;
  bookingId?: string;
}

function refOf(
  sessionId: string,
  enrollment: Enrollment | undefined,
  booking: SessionBooking | undefined,
): SessionRef | null {
  if (booking) {
    return {
      kind: 'session_booking',
      personId: booking.participantPersonId,
      offeringId: booking.offeringId,
      sessionId: booking.sessionId,
      enrollmentId: null,
      sessionBookingId: booking.id,
      title: 'Activity',
      start: booking.scheduledStart,
      end: booking.scheduledEnd,
      status: booking.status,
    };
  }
  if (enrollment) {
    return {
      kind: 'enrollment_session',
      personId: enrollment.participantPersonId,
      offeringId: enrollment.offeringId,
      sessionId,
      enrollmentId: enrollment.id,
      sessionBookingId: null,
      title: enrollment.offering?.name ?? 'Activity',
      start: '',
      end: '',
      status: enrollment.status,
      facilityId: enrollment.offering?.facilityId ?? null,
      timezone: enrollment.offering?.timezone ?? null,
    };
  }
  return null;
}

function SessionContent({
  sessionId,
  enrollmentId,
  bookingId,
}: SessionDetailProps & { sessionId: string }) {
  const now = useNow();
  const signedIn = useSignedIn();
  const me = useMe();
  const enrollment = useApiQuery({
    path: '/enrollments/{id}',
    request: { path: { id: enrollmentId ?? '' } },
    enabled: signedIn && !!enrollmentId,
  });
  const booking = useApiQuery({
    path: '/session-bookings/{id}',
    request: { path: { id: bookingId ?? '' } },
    enabled: signedIn && !!bookingId,
  });
  const owner = bookingId ? booking : enrollment;
  // §4.10, §4.14: once the API answers NOT_FOUND or ACCESS_DENIED for the owning record, its cached
  // copy is no longer shown.
  const revoked = owner.error !== null && presentationForError(owner.error) === 'unavailable';
  const ref = revoked ? null : refOf(sessionId, enrollment.data, booking.data);
  // Whom the session is for: "You", else the child's given name once it is read (family
  // walkthrough: never "For Family member" while the name is still on its way); the neutral word
  // only when the API does not name the person to this account (§4.10, §4.14).
  const selfId = me.data?.principal.personId ?? null;
  // The other people of the family in this same session (family walkthrough: a class both
  // children take reads "For Maya and Leo", as Home's card names them): the family calendar's
  // items of this session at its time, read once the session's time is known (the same public
  // sessions read the card makes).
  const sessions = useApiQuery({
    path: '/offerings/{id}/sessions',
    request: { path: { id: ref?.offeringId ?? '' } },
    enabled: signedIn && !!ref,
  });
  const own = sessions.data?.find((s) => s.id === sessionId);
  const calendar = useApiQuery({
    path: '/me/family-calendar',
    request: { query: { from: own?.scheduledStart ?? '', to: own?.scheduledEnd ?? '' } },
    enabled: signedIn && !!ref && !!own,
  });
  const companions = ref
    ? [
        ...new Set(
          (calendar.data?.items ?? [])
            .filter(
              (item) =>
                item.sessionId === sessionId &&
                item.offeringId === ref.offeringId &&
                item.personId !== ref.personId &&
                item.start === own?.scheduledStart,
            )
            .map((item) => item.personId),
        ),
      ]
    : [];
  const everyone = ref ? [ref.personId, ...companions] : [];
  const other = me.data ? everyone.filter((id) => id !== selfId) : [];
  const names = usePersonNames(other);
  // Each person: "You", else the given name once it is read (never "For Family member" while the
  // name is still on its way); the neutral word only when the API does not name the person to
  // this account (§4.10, §4.14). A companion not named yet is left out until it is.
  const nameOf = (personId: string): string => {
    if (personId === selfId) return 'You';
    const entry = names.get(personId);
    if (entry?.state === 'ready') return entry.name.givenName;
    if (entry?.state === 'unavailable' || entry?.state === 'error') return UNNAMED_PERSON;
    return '';
  };
  const main = ref ? nameOf(ref.personId) : '';
  const participant = main
    ? joinNames([
        main,
        ...companions.map(nameOf).filter((name) => name !== '' && name !== UNNAMED_PERSON),
      ])
    : '';
  const activity = useSessionActivity(ref, participant, {
    sessionBooking: booking.data,
  });

  if (!ref || !activity.model) {
    return (
      <SectionQueryState
        read={owner}
        label="the activity"
        unavailable={{
          description:
            'This activity is not available. Check the link, or contact the front desk if you expected to see it.',
        }}
      />
    );
  }
  if (activity.sessionsRead.data === undefined) {
    return <SectionQueryState read={activity.sessionsRead} label="the activity" />;
  }
  if (activity.session === undefined) {
    // The offering's sessions loaded but this one is not among them.
    return <StateView variant="unavailable" />;
  }

  const session = activity.session;
  const notice = zoneNotice(activity.model.zone, activity.model.start || now);
  // A booked session that has not started is given up here by whoever may register the person.
  const mayCancel =
    !!booking.data &&
    (booking.data.status === 'confirmed' || booking.data.status === 'pending') &&
    session?.status !== 'canceled' &&
    Date.parse(booking.data.scheduledStart) > now.getTime() &&
    !lacks(me.data, booking.data.participantPersonId, 'register');
  return (
    <View testID="session-detail">
      <LastUpdated at={owner.updatedAt} now={now} />
      <View>
        <ActivityHero
          model={activity.model}
          source={artworkFor(activity.offering ?? { title: activity.model.title }, 'wide').source}
          testID="session-card"
        />
        {notice ? (
          <Text variant="caption" tone="muted" style={styles.note}>
            {notice}
          </Text>
        ) : null}
      </View>
      {session?.status === 'canceled' ? (
        <Section variant="carousel" title="Canceled" testID="session-canceled">
          <Text variant="caption" tone="muted" style={styles.note}>
            This session was canceled{session.cancelReason ? `: ${session.cancelReason}` : '.'}
          </Text>
        </Section>
      ) : null}
      {mayCancel && booking.data ? (
        <CancelBooking booking={booking.data} reload={() => void booking.refetch()} />
      ) : null}
      {activity.offering?.description ? (
        <Section variant="carousel" title="About">
          <Text variant="caption" tone="muted" style={styles.note}>
            {activity.offering.description}
          </Text>
        </Section>
      ) : null}
      <Section variant="carousel" title="Arrival guidance">
        <View style={styles.pad}>
          <StateView
            variant="pending-decision"
            subject="Arrival guidance for this activity"
            message={pendingMessage('POL-046')}
            decisions={['POL-046']}
            owner="Operations"
          />
        </View>
      </Section>
    </View>
  );
}

export function SessionDetailScreen({ sessionId, enrollmentId, bookingId }: SessionDetailProps) {
  return (
    <Screen>
      <RequireSession what="this activity">
        {sessionId && (enrollmentId || bookingId) ? (
          <SessionContent sessionId={sessionId} enrollmentId={enrollmentId} bookingId={bookingId} />
        ) : (
          <StateView variant="unavailable" />
        )}
      </RequireSession>
    </Screen>
  );
}

/** Route entry: `/sessions/<sessionId>?enrollmentId=<id>` or `?bookingId=<id>`. */
export function SessionDetailRoute() {
  const params = useLocalSearchParams<{
    sessionId?: string;
    enrollmentId?: string;
    bookingId?: string;
  }>();
  const one = (v: unknown) => (typeof v === 'string' && v.length > 0 ? v : undefined);
  return (
    <SessionDetailScreen
      sessionId={one(params.sessionId)}
      enrollmentId={one(params.enrollmentId)}
      bookingId={one(params.bookingId)}
    />
  );
}

const styles = StyleSheet.create({
  pad: { paddingHorizontal: spacing.lg },
  /** A note at the page's side margin, inside an edge-to-edge section. */
  note: { paddingHorizontal: layout.gutter },
});
