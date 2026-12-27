/**
 * SCR-C-36 notifications on this phone and the devices registered for them (SPK-UX-001 "Push
 * notification registration and preferences", SPK-COMMS-003, SPK-COMMS-007, SPK-IAM-006; DEC-061).
 *
 * - This phone (`push/PushProvider`): off with an explanation and "Turn on notifications", which
 *   asks the phone and registers this install; on, with "Turn off on this phone"; refused in the
 *   phone's settings, with the way there. A build that cannot notify (no push project) says what
 *   to do instead. A browser gets none by decision (ADR-010): it says where notices come.
 * - Devices registered: `GET /v1/me/push-devices` (token hints only, never a token) with platform,
 *   app version, dates and state; "Stop push to this device" revokes another one
 *   (`POST /v1/me/push-devices/{id}/revoke` with a reason and its revision; the API erases the
 *   token and sends nothing more).
 *
 * Essential notices always appear in the in-app inbox whatever happens to push (SPK-COMMS-007).
 * The device list is hidden while it is empty and this build cannot add to it.
 */
import type { Schema } from '@sportspark/api-client';
import { useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { Linking, Platform, StyleSheet, View } from 'react-native';
import { useApiCommand } from '../../api/useApiCommand';
import { useApiQuery } from '../../api/useApiQuery';
import { pendingMessageFor } from '../../copy/pending';
import { useConnectivity } from '../../providers/AppProviders';
import { PUSH_EXPLANATION } from '../../push/PushInvite';
import { PUSH_DEVICES_KEY, usePush } from '../../push/PushProvider';
import { Button } from '../../ui/Button';
import { TextField } from '../../ui/Field';
import { ListRow } from '../../ui/ListRow';
import { QueryBoundary } from '../../ui/QueryBoundary';
import { Section } from '../../ui/Section';
import { StateView } from '../../ui/StateView';
import { StatusBadge } from '../../ui/StatusBadge';
import { Text } from '../../ui/Text';
import { spacing } from '../../ui/theme';
import { formatDateTime } from '../account/components/account-data';
import { CommandError } from '../../ui/CommandError';

type PushDevice = Schema<'PushDevice'>;

const PLATFORM_LABELS: Record<PushDevice['platform'], string> = {
  ios: 'iPhone or iPad',
  android: 'Android device',
  web: 'Web browser',
};

export function deviceTitle(device: PushDevice): string {
  return `${PLATFORM_LABELS[device.platform]} ending ${device.tokenHint}`;
}

export function deviceDetail(device: PushDevice): string {
  const parts = [
    device.appVersion ? `App version ${device.appVersion}` : null,
    `Registered ${formatDateTime(device.registeredAt)}`,
    device.status === 'active'
      ? `Last seen ${formatDateTime(device.lastSeenAt)}`
      : device.revokedAt
        ? `Stopped ${formatDateTime(device.revokedAt)}`
        : null,
  ];
  return parts.filter(Boolean).join('. ');
}

export function PushDevicesSection() {
  const push = usePush();
  return (
    <View>
      {Platform.OS === 'web' ? (
        <Section title="Notifications in a browser" variant="plain">
          <View style={styles.box}>
            <Text variant="body">{BROWSER_NOTICES}</Text>
          </View>
        </Section>
      ) : (
        <Section title="Notifications on this phone" variant="plain">
          <ThisPhone />
        </Section>
      )}
      <RegisteredDevices
        thisDeviceId={push.device?.id ?? null}
        hideWhenEmpty={push.status !== 'granted'}
      />
    </View>
  );
}

export const BROWSER_NOTICES =
  'Notices come by email and in the inbox here. A browser shows none while this page is closed.';

const STILL_IN_INBOX = "Essential notices always appear in the app's inbox.";

function ThisPhone() {
  const push = usePush();
  const offline = useConnectivity().reachable === false;
  const [stopFailed, setStopFailed] = useState(false);
  if (push.status === null) return <StateView variant="loading" label="notification settings" />;
  if (push.status === 'unavailable') {
    return (
      <StateView
        variant="pending-decision"
        subject="Push notifications"
        decisions={['DEC-061']}
        owner="Technical lead/operator"
        message={pendingMessageFor(['DEC-061'])}
      />
    );
  }
  if (push.status === 'denied') {
    return (
      <StateView
        variant="unavailable"
        title="Notifications are turned off for this app"
        description={`Your phone's settings block them. To get them, allow notifications for this app there. ${STILL_IN_INBOX}`}
        actionLabel="Open settings"
        onAction={() => void Linking.openSettings()}
      />
    );
  }
  if (push.choice !== 'on' || push.status !== 'granted') {
    return (
      <View style={styles.box}>
        <Text variant="body">{PUSH_EXPLANATION}</Text>
        <Text variant="body" tone="muted">
          {STILL_IN_INBOX}
        </Text>
        <Button
          label="Turn on notifications"
          onPress={() => void push.turnOn()}
          busy={push.busy}
          disabled={offline}
          accessibilityHint={offline ? 'Needs a connection' : 'Your phone may ask you to allow it'}
        />
      </View>
    );
  }
  const turnOff = () => {
    setStopFailed(false);
    push.turnOff().catch(() => setStopFailed(true));
  };
  return (
    <View style={styles.box}>
      {push.device ? (
        <StatusBadge tone="success" label="On for this phone" />
      ) : push.failure?.error ? (
        <CommandError error={push.failure.error} onRetry={push.retry} />
      ) : push.failure ? (
        <>
          <Text variant="body">Your phone could not turn notifications on just now.</Text>
          <Button label="Try again" onPress={push.retry} disabled={offline} />
        </>
      ) : (
        <Text variant="body">
          {offline
            ? 'Notifications turn on when you are back online.'
            : 'Turning on notifications for this phone…'}
        </Text>
      )}
      {stopFailed ? (
        <Text variant="body">
          They could not be turned off just now. Try again, or turn them off for this app in your
          phone's settings.
        </Text>
      ) : null}
      <Button
        label="Turn off on this phone"
        variant="secondary"
        onPress={turnOff}
        busy={push.busy}
        disabled={offline}
        accessibilityHint={offline ? 'Needs a connection' : undefined}
      />
    </View>
  );
}

function RegisteredDevices({
  thisDeviceId,
  hideWhenEmpty,
}: {
  thisDeviceId: string | null;
  /** Nothing can be added to the list from here: an empty one is not shown at all. */
  hideWhenEmpty: boolean;
}) {
  const devices = useApiQuery({ path: '/me/push-devices' });
  // Hidden until the API lists a device, unless push can be set up here.
  if (hideWhenEmpty && (devices.data?.devices.length ?? 0) === 0) return null;
  return (
    <Section
      title="Devices registered for push"
      subtitle="Push notices go to every device listed as receiving push."
      variant="plain"
    >
      <QueryBoundary
        query={devices}
        label="devices registered for push"
        isEmpty={(data) => data.devices.length === 0}
        empty={{
          title: 'No devices registered',
          description:
            'No device receives push notices for your account. Essential notices always appear in the app.',
        }}
        unavailableOffline={['stopping push to a device']}
      >
        {(data) => (
          <View accessibilityRole="list" accessibilityLabel="Devices registered for push">
            {[...data.devices]
              .sort((a, b) => (a.status === b.status ? 0 : a.status === 'active' ? -1 : 1))
              .map((device) => (
                <DeviceRow
                  key={device.id}
                  device={device}
                  thisDevice={device.id === thisDeviceId}
                />
              ))}
          </View>
        )}
      </QueryBoundary>
    </Section>
  );
}

function DeviceRow({ device, thisDevice }: { device: PushDevice; thisDevice: boolean }) {
  const { reachable } = useConnectivity();
  const offline = reachable === false;
  const queryClient = useQueryClient();
  const [stopping, setStopping] = useState(false);
  const [reason, setReason] = useState('');
  const [attempted, setAttempted] = useState(false);
  const revoke = useApiCommand('post', '/me/push-devices/{id}/revoke', {
    invalidate: [PUSH_DEVICES_KEY],
  });
  const sent = useRef<{ reason: string; expectedRevision: number } | null>(null);
  const active = device.status === 'active';
  const title = `${deviceTitle(device)}${thisDevice ? ' (this device)' : ''}`;
  const reasonError = reason.trim().length === 0 ? 'Say why you are stopping push here.' : null;

  const send = async (body: { reason: string; expectedRevision: number }) => {
    sent.current = body;
    try {
      await revoke.submit({ path: { id: device.id }, body });
      sent.current = null;
      setStopping(false);
    } catch {
      // revoke.error is rendered below; the reason is kept.
    }
  };
  const submit = () => {
    setAttempted(true);
    if (reasonError) return;
    void send({ reason: reason.trim(), expectedRevision: device.revision });
  };

  return (
    <View testID={`push-device-${device.id}`}>
      <ListRow
        title={title}
        detail={deviceDetail(device)}
        status={
          active
            ? { tone: 'success', label: 'Receives push' }
            : { tone: 'neutral', label: 'No longer receives push' }
        }
      />
      {/* This phone has its own control above; the others are stopped here. */}
      {active && !stopping && !thisDevice ? (
        <View style={styles.inset}>
          <Button
            label={`Stop push to ${deviceTitle(device)}`}
            variant="secondary"
            onPress={() => setStopping(true)}
            disabled={offline}
            accessibilityHint={offline ? 'Needs a connection' : 'Asks for a reason first'}
          />
        </View>
      ) : null}
      {active && stopping ? (
        <View style={styles.form}>
          <TextField
            label="Reason"
            hint="For example: I no longer use this phone."
            value={reason}
            onChangeText={(next) => {
              setReason(next);
              sent.current = null;
              if (revoke.error) revoke.reset();
            }}
            error={attempted ? reasonError : null}
            editable={!revoke.isProcessing}
            testID={`push-reason-${device.id}`}
          />
          <View style={styles.inset}>
            <Button
              label="Stop push"
              onPress={submit}
              busy={revoke.isProcessing}
              disabled={offline}
              accessibilityHint={offline ? 'Needs a connection' : undefined}
            />
            <Button
              label="Keep receiving push"
              variant="secondary"
              onPress={() => setStopping(false)}
            />
          </View>
        </View>
      ) : null}
      {revoke.error ? (
        <CommandError
          error={revoke.error}
          onRetry={() => {
            if (sent.current) void send(sent.current);
          }}
          onReload={() => {
            revoke.reset();
            sent.current = null;
            setStopping(false);
            void queryClient.invalidateQueries({ queryKey: PUSH_DEVICES_KEY });
          }}
          notFound={{
            title: 'Device not available',
            description: 'This device is no longer registered for your account.',
          }}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  box: { paddingHorizontal: spacing.lg, paddingVertical: spacing.md, gap: spacing.sm },
  inset: { paddingHorizontal: spacing.lg, paddingVertical: spacing.sm, gap: spacing.sm },
  form: { gap: spacing.sm, paddingTop: spacing.sm },
});
