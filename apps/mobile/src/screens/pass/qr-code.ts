/**
 * The QR Code symbol of the pass (SPK-ENTRY-010 **Proposed**): the shared encoder of the API client
 * package, which the staff site uses for claim codes. Its tests are in `__tests__/qr-code.test.ts`.
 */
export {
  errorCorrection,
  formatBits,
  QR_MAX_BYTES,
  qrMatrix,
  qrPath,
  utf8Bytes,
  versionFor,
  type QrMatrix,
} from '@sportspark/api-client';
