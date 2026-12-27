/**
 * How to reach the front desk: the phone, email and opening hours the build names
 * (`SPORTSPARK_SUPPORT_PHONE`, `_EMAIL`, `_HOURS`; a preview or production build refuses to go
 * without a phone or an email). `null` in a build that names neither, and then nothing about it is
 * shown and nothing is invented.
 */
import { Linking } from 'react-native';
import type { SupportContact } from '../../config/app-config';
import { useApp } from '../../providers/AppProviders';

export function useFacilityContact(): SupportContact | null {
  return useApp().services.config.supportContact ?? null;
}

/** The dialler with the number in it. A device without one stays where it is: the number is on screen. */
export function callFacility(phone: string): void {
  void Linking.openURL(`tel:${phone.replace(/[^\d+]/gu, '')}`).catch(() => undefined);
}

/** A new message to the desk in the phone's own mail app. */
export function emailFacility(email: string): void {
  void Linking.openURL(`mailto:${email}`).catch(() => undefined);
}
