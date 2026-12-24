/**
 * A currency field that starts from what is already known: the record's own currency, else the
 * organization's default (`GET /v1/organization`, SPK-PAY-001). Without either it stays empty:
 * none is assumed.
 */
import { useState } from 'react';
import { useApiQuery } from '../../api/useApiQuery';

export function useDefaultCurrency(): string {
  return useApiQuery({ path: '/organization', staleTime: 60_000 }).data?.defaultCurrency ?? '';
}

export function useCurrencyField(known?: string | null): [string, (value: string) => void] {
  const fallback = useDefaultCurrency();
  const [typed, setTyped] = useState<string | null>(known ?? null);
  return [typed ?? fallback, setTyped];
}
