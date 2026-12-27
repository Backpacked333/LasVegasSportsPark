/**
 * The app from the phone's store, offered to somebody who just registered in a browser (SPK-UX-001
 * as PA-23 proposes, section 3.1 of its specification): after the registration and never before it,
 * and only where the build names a store page for this phone. Nothing on a computer or in the app.
 */
import { useState } from 'react';
import { Linking, Platform } from 'react-native';
import { useApp } from '../../../providers/AppProviders';
import { Button } from '../../../ui/Button';
import { InfoCard } from '../../../ui/InfoCard';

export function StoreAppOffer() {
  const { storeUrl } = useApp().services.config;
  const [notOpened, setNotOpened] = useState(false);
  if (Platform.OS !== 'web' || !storeUrl) return null;
  return (
    <InfoCard
      icon="install_mobile"
      title="Get the app"
      message={
        notOpened
          ? "This page could not be opened. Look for the app in your phone's app store."
          : 'With the app your pass opens without a connection. Everything you did here is in it.'
      }
      testID="store-app-offer"
    >
      <Button
        label="Open the app store"
        variant="secondary"
        onPress={() => {
          setNotOpened(false);
          Linking.openURL(storeUrl).catch(() => setNotOpened(true));
        }}
      />
    </InfoCard>
  );
}
