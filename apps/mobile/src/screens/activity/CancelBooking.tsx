/**
 * Giving up a booked session (SPK-YOUTH-004, SPK-PLACE-004; SCR-C-20): a makeup, a pickup or a
 * session from a class pack that the family cannot use after all, or booked by mistake. Asked
 * once more before `POST /v1/session-bookings/{id}/cancel` is sent; the API frees the seat and
 * gives a makeup back while the session has not started.
 */
import type { ApiError, Schema } from '@sportspark/api-client';
import { useState } from 'react';
import { View } from 'react-native';
import { useApiCommand } from '../../api/useApiCommand';
import { PERSON_WAIVERS_KEY } from '../../features/waivers/waivers';
import { useConnectivity } from '../../providers/AppProviders';
import { Button } from '../../ui/Button';
import { CommandError } from '../../ui/CommandError';
import { Section } from '../../ui/Section';
import { Text } from '../../ui/Text';
import { layout, spacing } from '../../ui/theme';

/**
 * A makeup comes back while it lasts. A class pack credit or a membership session comes back only
 * where the activity's cancellation rule says so (POL-007, POL-039), so it is never promised.
 */
function whatComesBack(booking: Schema<'SessionBooking'>): string {
  if (booking.kind === 'makeup')
    return ', and the makeup can be used for another session until it expires.';
  if (booking.entitlementBasis === 'package')
    return '. The credit you used from your class pack may not come back: ask the front desk before you cancel.';
  if (booking.entitlementBasis === 'membership')
    return '. It may still count as a session of your membership: ask the front desk before you cancel.';
  return '.';
}

export function CancelBooking({
  booking,
  reload,
}: {
  booking: Schema<'SessionBooking'>;
  reload: () => void;
}) {
  const { reachable } = useConnectivity();
  const [asking, setAsking] = useState(false);
  const [failure, setFailure] = useState<ApiError | null>(null);
  const cancel = useApiCommand('post', '/session-bookings/{id}/cancel', {
    invalidate: [
      ['api', '/session-bookings'],
      ['api', '/session-bookings/{id}'],
      ['api', '/makeup-entitlements'],
      ['api', '/makeup-entitlements/{id}'],
      ['api', '/me/family-calendar'],
      PERSON_WAIVERS_KEY,
    ],
  });
  const send = async () => {
    setFailure(null);
    try {
      await cancel.submit({
        path: { id: booking.id },
        body: { reason: 'Canceled by the family in the app', expectedRevision: booking.revision },
      });
      setAsking(false);
    } catch (error) {
      setFailure(error as ApiError);
    }
  };
  return (
    <Section variant="carousel" title="Can't come?" testID="cancel-booking">
      <View style={{ paddingHorizontal: layout.gutter, gap: spacing.sm }}>
        {asking ? (
          <>
            <Text variant="body">
              {`Cancel this session? The place is given up${whatComesBack(booking)}`}
            </Text>
            <Button
              label="Yes, cancel this session"
              onPress={() => void send()}
              busy={cancel.isProcessing}
              disabled={reachable === false}
            />
            <Button
              label="Keep it"
              variant="secondary"
              onPress={() => {
                setAsking(false);
                setFailure(null);
              }}
            />
            {reachable === false ? (
              <Text variant="caption" tone="muted">
                Needs a connection.
              </Text>
            ) : null}
            {failure ? (
              <CommandError
                error={failure}
                what="the cancellation"
                onRetry={() => void send()}
                onReload={() => {
                  setFailure(null);
                  cancel.reset();
                  reload();
                }}
              />
            ) : null}
          </>
        ) : (
          <Button label="Cancel this session" variant="secondary" onPress={() => setAsking(true)} />
        )}
      </View>
    </Section>
  );
}
