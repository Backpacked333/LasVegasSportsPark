import { waitFor } from '@testing-library/react';

/**
 * The error codes a refusal keeps on its element (`data-error-code`, `ErrorReference`), never in
 * its words (walkthrough wording): "STALE_REVISION", or "ACCESS_DENIED (CAPABILITY_DISABLED)" with
 * the detail code.
 */
export function errorCodesIn(root: ParentNode = document.body): string[] {
  const own = root instanceof Element && root.hasAttribute('data-error-code') ? [root] : [];
  return [...own, ...root.querySelectorAll('[data-error-code]')].map((e) => {
    const code = e.getAttribute('data-error-code') ?? '';
    const detail = e.getAttribute('data-error-detail');
    return detail ? `${code} (${detail})` : code;
  });
}

/** The element under `root` that keeps this code ("X", or "X (DETAIL)"), or null. */
export function queryErrorCode(root: ParentNode, code: string): HTMLElement | null {
  const own = root instanceof Element && root.hasAttribute('data-error-code') ? [root] : [];
  const all = [...own, ...root.querySelectorAll('[data-error-code]')] as HTMLElement[];
  return (
    all.find((e) => {
      const kept = e.getAttribute('data-error-code') ?? '';
      const detail = e.getAttribute('data-error-detail');
      return kept === code || (detail !== null && `${kept} (${detail})` === code);
    }) ?? null
  );
}

export function getErrorCode(root: ParentNode, code: string): HTMLElement {
  const found = queryErrorCode(root, code);
  if (!found) {
    throw new Error(
      `No refusal keeps the error code ${code}; found: ${errorCodesIn(root).join(', ') || 'none'}`,
    );
  }
  return found;
}

export function findErrorCode(root: ParentNode, code: string): Promise<HTMLElement> {
  return waitFor(() => getErrorCode(root, code));
}
