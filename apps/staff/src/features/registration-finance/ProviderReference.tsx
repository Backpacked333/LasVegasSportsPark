/**
 * The provider's own reference for a payment or refund ("fp_…") is for reconciling with the
 * provider, not words for staff (walkthrough wording, SPK-UX-010): the screen says whether one is
 * recorded and the reference stays on the element (`data-provider-reference`, `title`) for support
 * and reconciliation to quote.
 */
export function ProviderReference({ reference }: { reference: string | null | undefined }) {
  if (!reference) return <>None recorded</>;
  return (
    <span data-provider-reference={reference} title={`Provider reference ${reference}`}>
      Recorded by the provider
    </span>
  );
}
