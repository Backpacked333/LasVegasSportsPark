/**
 * A child's emergency contacts in the app (SPK-IAM-001, §4.14): where the screen is, and what a
 * family is told is missing before it is sent.
 */
import type { Schema } from '@sportspark/api-client';
import type { Href } from 'expo-router';

export type EmergencyContact = Schema<'EmergencyContact'>;

export const EMERGENCY_CONTACTS_KEY = ['api', '/people/{id}/emergency-contacts'] as const;
/** The API keeps at most two; the first is phoned first. */
export const EMERGENCY_CONTACT_LIMIT = 2;

export interface ContactDraft {
  name: string;
  phone: string;
  relationship: string;
}

export const EMPTY_CONTACT: ContactDraft = { name: '', phone: '', relationship: '' };

/** `after` says the screen is the step that follows adding a child, and where it goes next. */
export function emergencyContactsRoute(personId: string, after?: 'added' | 'added_care'): Href {
  return {
    pathname: '/people/[id]/emergency-contacts',
    params: { id: personId, ...(after ? { after } : {}) },
  } as Href;
}

export function isBlank(contact: ContactDraft): boolean {
  return !contact.name.trim() && !contact.phone.trim() && !contact.relationship.trim();
}

/** What is still missing or wrong in a contact somebody started to fill in. */
export function contactProblems(
  contact: ContactDraft,
): Partial<Record<keyof ContactDraft, string>> {
  if (isBlank(contact)) return {};
  const digits = contact.phone.replace(/\D/g, '').length;
  const phoneOk = /^\+?[0-9 ().-]+$/.test(contact.phone.trim()) && digits >= 7 && digits <= 20;
  return {
    ...(contact.name.trim() ? {} : { name: 'Enter their name.' }),
    ...(phoneOk ? {} : { phone: 'Enter a phone number we can call.' }),
    ...(contact.relationship.trim() ? {} : { relationship: 'Say who they are to your child.' }),
  };
}

/** The row's words on a child's profile. */
export function emergencyContactWords(contacts: readonly EmergencyContact[]): string {
  if (contacts.length === 0) return 'Nobody yet. Add someone we can call.';
  return contacts.map((c) => `${c.name}, ${c.relationship}`).join(' · ');
}
