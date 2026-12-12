/**
 * Money at the point of paying, for the demo parent (handoff M 2b, M 3b, M 4a, M 4b; SPK-PAY-017
 * **Proposed**, PA-16; ADR-007: synthetic data only, built through the finance module's own
 * commands as the parent herself).
 *
 * - **Saved cards**: Dana Ortiz saves "Visa ending 4242" (her default) and "Mastercard ending
 *   8810" through the same command the app uses, with the fake provider's set-up tokens. No card
 *   number exists: the fake provider's vault holds an invented reference and display facts.
 *
 * The fake provider keeps its vault in memory while the demo database is kept on disk, so a demo
 * started again without `--fresh` would hold saved cards its provider no longer knows. The fake
 * provider answers the same set-up key with the same reference, so the stage repeats the set-up
 * of each card it finds under the card's own id: nothing is written, and the cards can be charged
 * again. (A real provider keeps its vault; this step exists for the fake one only.)
 */
import type { Principal } from '@sportspark/contracts';
import {
  FakePaymentProvider,
  FakeSetupTokens,
  PAYMENT_PROVIDER_PORT,
  PaymentMethodsService,
} from '../../modules/finance';
import { optional, requirePrincipal, settle, type DemoContext } from './context';

/** The demo parent's cards: the set-up token and the last four the fake provider gives it. */
const CARDS = [
  { token: FakeSetupTokens.visa, last4: '4242', makeDefault: true },
  { token: FakeSetupTokens.mastercard, last4: '8810', makeDefault: false },
] as const;

export async function seedMoneyAtPaying(ctx: DemoContext): Promise<void> {
  const dana = await optional(ctx, 'the demo parent for saved cards', () =>
    requirePrincipal(ctx, 'dev-parent'),
  );
  if (!dana?.personId) return;
  await optional(ctx, "Dana's saved cards", () => saveCards(ctx, dana));
  await settle(ctx);
}

async function saveCards(ctx: DemoContext, dana: Principal): Promise<void> {
  const methods = ctx.app.get(PaymentMethodsService, { strict: false });
  const provider: unknown = ctx.app.get(PAYMENT_PROVIDER_PORT, { strict: false });
  const held = (await methods.list(dana, { include: 'usable' })).items;
  for (const card of CARDS) {
    const existing = held.find((m) => m.status === 'active' && m.last4 === card.last4);
    if (!existing) {
      await methods.add(
        dana,
        { setupToken: card.token, makeDefault: card.makeDefault, policyReferences: [] },
        null,
      );
      continue;
    }
    // The fake vault is in memory: repeat the card's set-up under its own key (see the header).
    if (provider instanceof FakePaymentProvider && dana.personId) {
      await provider.saveMethod({
        idempotencyKey: existing.id,
        setupToken: card.token,
        customerKey: dana.personId,
        metadata: { organizationId: ctx.organizationId, paymentMethodId: existing.id },
      });
    }
  }
}
