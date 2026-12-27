/**
 * Registration intents (SPK-REG-001) as the customer sees them on SCR-C-09: the registration
 * types, in the customer vocabulary (PA-11, `src/copy/vocabulary.ts`: "Register a child", "Join as
 * a player", "Enter a new team", "Class pack").
 *
 * Which intents an offering accepts is the API's answer: `GET /v1/offerings/{id}/registration-options`
 * `availableIntents` (ENR-05). Nothing here decides that; this file only says how the app carries
 * an intent the API offers, and which capability switch (DEC-016) a Package G intent sits behind,
 * so a switch reported off reads "turned off" before anything is sent. The API still checks every
 * command (CAPABILITY_DISABLED, eligibility on the line, PARTICIPANT_AUTHORITY_REQUIRED).
 */
import type { CapabilityId } from '@sportspark/api-client';
import type { RegistrationIntent } from './format';

/**
 * How the app can carry an intent:
 * - `basket`: a household basket line (SPK-REG-004), then quote, forms, hold and checkout.
 *   Memberships and session packages are basket lines too (ENR-10, ENR-11, ENR-12).
 * - `booking`: a rental or party exists only with its reservation (`POST /v1/bookings`,
 *   SPK-COND-003); the chooser hands over to the Package G booking route.
 * - `makeup`: a makeup is redeemed from the participant's makeup entitlement (SCR-C-35).
 * - `team_invitation`: joining a known team needs the team's invitation (SCR-C-17).
 * - `session`: a trial or a pickup session is one participant in one session, with its own
 *   command (`POST /v1/trial-participations`, `POST /v1/session-bookings`; `SessionBooking.tsx`).
 * - `team_entry`: a new team is entered with its own form (SCR-C-27, `POST /v1/team-entries`): a
 *   basket line creates no team, so nobody is sent to pay for one.
 */
export type IntentHandling =
  'basket' | 'booking' | 'makeup' | 'team_invitation' | 'session' | 'team_entry';

export const INTENT_HANDLING: Record<RegistrationIntent, IntentHandling> = {
  individual_league: 'basket',
  youth: 'basket',
  create_team_entry: 'team_entry',
  membership: 'basket',
  package_purchase: 'basket',
  rental_request: 'booking',
  party_request: 'booking',
  makeup: 'makeup',
  join_team: 'team_invitation',
  trial: 'session',
  pickup: 'session',
};

/**
 * The capability switch a new commitment of a Package G intent needs (§3.16, DEC-016; DEC-072,
 * DEC-074, DEC-076, DEC-077, DEC-082). Used only to show "turned off" from `GET /v1/me/permissions`.
 */
export const INTENT_CAPABILITY: Partial<Record<RegistrationIntent, CapabilityId>> = {
  membership: 'memberships',
  package_purchase: 'session_packages',
  rental_request: 'rentals',
  party_request: 'parties',
  pickup: 'pickup_sessions',
};

export const INTENT_LABELS: Record<RegistrationIntent, { title: string; description: string }> = {
  individual_league: {
    title: 'Join as a player',
    description: 'Register one adult player; staff place individual players on a team.',
  },
  join_team: {
    title: 'Join a known team',
    description: 'Join a team that has invited you.',
  },
  create_team_entry: {
    title: 'Enter a new team',
    description: 'Enter a team in this league as its organizer.',
  },
  youth: {
    title: 'Register a child',
    description: 'Register a child in this program.',
  },
  trial: { title: 'Trial', description: 'Try one session before registering.' },
  makeup: { title: 'Makeup session', description: 'Use a makeup for a missed session.' },
  pickup: { title: 'Pickup session', description: 'Book a place in one pickup session.' },
  rental_request: { title: 'Rental request', description: 'Request this rental.' },
  membership: { title: 'Membership', description: 'Join this membership.' },
  package_purchase: { title: 'Class pack', description: 'Buy this class pack.' },
  party_request: { title: 'Party booking', description: 'Book this party.' },
};

/** What the chooser says for an intent it does not carry as a basket line. */
export const HANDLING_NOTE: Record<Exclude<IntentHandling, 'basket'>, string> = {
  booking: 'Choose a time and what you need on the next screen.',
  makeup: 'A makeup is booked from the makeup sessions you have (You, credits and makeups).',
  team_invitation: 'Joining a team uses the invitation the team sends you (You, invitations).',
  session: 'Choose the participant and the session on this screen.',
  team_entry: 'Name the team on the next screen. No payment is taken then.',
};
