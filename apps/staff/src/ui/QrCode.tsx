/**
 * A QR Code of a short text, made in the page (no network, no library): scanning it is the same as
 * reading the text beside it, which is always shown too (SPK-UX-009). Black on white in both
 * themes, as readers need it.
 */
import { qrMatrix, qrPath } from '@sportspark/api-client';
import { useMemo } from 'react';

const QUIET_ZONE = 4;

export function QrCode({ value, label }: { value: string; label: string }) {
  const { path, side } = useMemo(() => {
    const matrix = qrMatrix(value);
    return { path: qrPath(matrix, QUIET_ZONE), side: matrix.length + 2 * QUIET_ZONE };
  }, [value]);
  return (
    <svg className="qr-code" role="img" aria-label={label} viewBox={`0 0 ${side} ${side}`}>
      <rect width={side} height={side} fill="#fff" />
      <path d={path} fill="#000" />
    </svg>
  );
}
