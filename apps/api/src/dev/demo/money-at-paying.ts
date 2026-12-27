/**
 * Money at the point of paying, for the demo parent (handoff M 2b, M 3b, M 4a, M 4b; SPK-PAY-017
 * **Proposed**, PA-16; ADR-007: synthetic data only, built through the finance module's own
 * commands as the parent herself).
 *
 * - **Saved cards**: Dana Ortiz saves "Visa ending 4242" (her default) and "Mastercard ending
 *   8810" through the same command the app uses, with the fake provider's set-up tokens. No card
 *   number exists: the fake provider's vault holds an invented reference and display facts.
 *
 * The demo seeds in one process and serves from another, and the fake provider keeps its vault
 * in memory. Its references say which card they are and which customer they were vaulted for, so
 * the serving process honours a card saved here (`FakePaymentProvider.heldMethod`); nothing has
 * to be repeated when the stage runs again.
 */
import type { Principal } from '@sportspark/contracts';
import { FakeSetupTokens, PaymentMethodsService } from '../../modules/finance';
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
  const held = (await methods.list(dana, { include: 'usable' })).items;
  for (const card of CARDS) {
    const existing = held.find((m) => m.status === 'active' && m.last4 === card.last4);
    if (existing) continue;
    await methods.add(
      dana,
      { setupToken: card.token, makeDefault: card.makeDefault, policyReferences: [] },
      null,
    );
  }
}
