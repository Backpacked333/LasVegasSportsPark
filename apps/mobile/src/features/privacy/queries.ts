/**
 * The person's agreements and their requests about their data (SPK-IAM-001, §4.13, §4.14).
 *
 * - `GET /v1/me/agreements`: the owner's privacy notice and terms in force (their web addresses and
 *   version) and which of them this account still has to accept.
 * - `GET /v1/me/privacy-requests`: requests to delete the account or copy its data, their status,
 *   and what is kept afterwards and for how long.
 *
 * Both work for an account that has no record of its own yet.
 */
import type { Schema } from '@sportspark/api-client';
import { useApiQuery } from '../../api/useApiQuery';
import type { DocumentLink } from '../../config/app-config';
import { useApp } from '../../providers/AppProviders';

export type MyAgreements = Schema<'MyAgreements'>;
export type MyPrivacyRequests = Schema<'MyPrivacyRequests'>;
export type PrivacyRequest = Schema<'PrivacyRequest'>;

export const AGREEMENTS_KEY = ['api', '/me/agreements'] as const;
export const PRIVACY_REQUESTS_KEY = ['api', '/me/privacy-requests'] as const;

function useSignedIn(): boolean {
  return useApp().session.status === 'signed_in';
}

export function useAgreements() {
  return useApiQuery({ path: '/me/agreements', enabled: useSignedIn() });
}

export function usePrivacyRequests() {
  return useApiQuery({ path: '/me/privacy-requests', enabled: useSignedIn() });
}

/**
 * The documents this build names an address for, readable before signing in. Empty when it names
 * none: then no link is shown. (What an account agrees to comes from the API, with its version.)
 */
export function useDocuments(): readonly DocumentLink[] {
  return useApp().services.config.documents ?? [];
}
