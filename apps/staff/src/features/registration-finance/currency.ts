/**
 * A currency field that starts from what is already known: the record's own currency, else the
 * organization's default (`GET /v1/organization`, SPK-PAY-001). Without either it stays empty:
 * none is assumed, unless the screen names one (`otherwise`).
 */
import { useState } from 'react';
import { useApiQuery } from '../../api/useApiQuery';

/** `otherwise`: the currency where the organization has set none; "" while that is not known. */
export function useDefaultCurrency(otherwise = ''): string {
  const organization = useApiQuery({ path: '/organization', staleTime: 60_000 });
  if (organization.data) return organization.data.defaultCurrency ?? otherwise;
  return organization.error ? otherwise : '';
}

export function useCurrencyField(
  known?: string | null,
  otherwise?: string,
): [string, (value: string) => void] {
  const fallback = useDefaultCurrency(otherwise);
  const [typed, setTyped] = useState<string | null>(known ?? null);
  return [typed ?? fallback, setTyped];
}
