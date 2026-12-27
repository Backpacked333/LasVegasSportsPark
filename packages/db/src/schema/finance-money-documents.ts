import type { GeneratedTimestamp, Json, Timestamp } from './core';

/**
 * Links to money documents (migration 0699; SPK-PAY-019, proposed amendment PA-17; capability
 * `money_documents`, DEC-118). A row says which document a signed-in person may open until when,
 * and holds only the SHA-256 of the link's secret. The document itself is never stored.
 */
export type MoneyDocumentKindValue = 'receipt' | 'year_summary';

export interface MoneyDocumentLinksTable {
  id: string;
  organization_id: string;
  kind: MoneyDocumentKindValue;
  payment_attempt_id: string | null;
  subject_person_id: string | null;
  summary_year: number | null;
  token_hash: string;
  requested_by_person_id: string;
  requested_by: Json<Record<string, unknown>>;
  expires_at: Timestamp;
  created_at: GeneratedTimestamp;
}

export interface FinanceMoneyDocumentsTables {
  money_document_links: MoneyDocumentLinksTable;
}
