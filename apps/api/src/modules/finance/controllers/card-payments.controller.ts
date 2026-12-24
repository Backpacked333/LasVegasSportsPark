import { Controller, Get, Inject, Post, Res } from '@nestjs/common';
import {
  CloseCardPageBody,
  ListPaymentDisputesQuery,
  z,
  type Page,
  type PaymentConfiguration,
  type PaymentDetail,
  type PaymentDispute,
  type Principal,
} from '@sportspark/contracts';
import type { Response } from 'express';
import {
  CurrentPrincipal,
  Idempotent,
  NoRecordAuthority,
  Public,
  RateLimited,
  RefusedDuringRecovery,
  ZodBody,
  ZodParams,
  ZodQuery,
} from '../../../kernel';
import { PAYMENT_PROVIDER_PORT, type PaymentProviderPort } from '../finance.ports';
import { CorrelationId } from '../finance.shared';
import { PaymentDisputesService } from '../services/payment-disputes.service';
import { PaymentsService } from '../services/payments.service';

const IdParams = z.object({ id: z.uuid() });

const ASKS_THE_PROVIDER =
  'Records what the provider answers about a payment already submitted; it starts none (§4.11)';

/** The app's own address for the end of a visit to the provider's page. */
export const PAYMENT_RETURN_APP_LINK = 'sportspark://payment-return';

/**
 * What the apps read before they offer a card (SPK-PAY-007, §5.2), and the page the browser comes
 * back to. Neither needs a sign-in: both hold nothing about a person or a payment.
 */
@Controller()
export class PaymentConfigurationController {
  constructor(@Inject(PAYMENT_PROVIDER_PORT) private readonly provider: PaymentProviderPort) {}

  @Public()
  @RateLimited('public_catalog')
  @Get('payment-configuration')
  configuration(): PaymentConfiguration {
    const { cardEntry, publishableKey, pageOrigin } = this.provider.clientConfiguration;
    return {
      cards: {
        accepted: cardEntry !== 'none',
        entry: cardEntry === 'none' ? null : cardEntry,
        publishableKey,
        pageOrigin,
      },
    };
  }

  /**
   * The browser comes back here from the provider's page. The page hands over to the app and says
   * nothing about the outcome: anyone can open this address, so it proves nothing (§4.11).
   */
  @Public()
  @RateLimited('public_catalog')
  @Get('payment-return')
  returned(@Res() response: Response): void {
    response
      .status(200)
      .setHeader(
        'Content-Security-Policy',
        "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
      )
      .setHeader('Cache-Control', 'no-store')
      .type('html')
      .send(RETURN_PAGE);
  }
}

// A refresh, not a script: the strict policy above allows none, and a phone without the app stays
// on this page with a plain explanation.
const RETURN_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta http-equiv="refresh" content="0;url=${PAYMENT_RETURN_APP_LINK}">
<title>Go back to the app</title>
<style>:root{color-scheme:light dark}body{margin:0;padding:32px 20px;font:17px/26px system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif}main{max-width:480px;margin:0 auto}h1{font-size:24px;line-height:30px;margin:0 0 16px}p{margin:0 0 20px}.button{display:inline-block;box-sizing:border-box;min-height:48px;padding:11px 20px;border:2px solid currentColor;border-radius:10px;color:inherit;font-weight:600;text-decoration:none}.button:focus-visible{outline:3px solid currentColor;outline-offset:3px}</style>
</head>
<body>
<main>
<h1>Go back to the app</h1>
<p>The Sportspark app shows what became of your payment.</p>
<p><a class="button" href="${PAYMENT_RETURN_APP_LINK}">Open the app</a></p>
<p>If nothing happens, open the Sportspark app yourself and look under Payments.</p>
</main>
</body>
</html>
`;

/** The payer's own questions about a card payment, and disputes (SPK-PAY-007/008/011). */
@RefusedDuringRecovery()
@Controller()
export class CardPaymentsController {
  constructor(
    private readonly payments: PaymentsService,
    private readonly disputes: PaymentDisputesService,
  ) {}

  @Post('payments/:id/check')
  @RateLimited('payment_checks')
  @NoRecordAuthority(ASKS_THE_PROVIDER)
  @Idempotent()
  check(
    @CurrentPrincipal() principal: Principal,
    @ZodParams(IdParams) params: z.infer<typeof IdParams>,
    @CorrelationId() correlationId: string | null,
  ): Promise<PaymentDetail> {
    return this.payments.check(principal, params.id, correlationId);
  }

  @Post('payments/:id/close-page')
  @NoRecordAuthority(ASKS_THE_PROVIDER)
  @Idempotent()
  closePage(
    @CurrentPrincipal() principal: Principal,
    @ZodParams(IdParams) params: z.infer<typeof IdParams>,
    @ZodBody(CloseCardPageBody) _body: z.infer<typeof CloseCardPageBody>,
    @CorrelationId() correlationId: string | null,
  ): Promise<PaymentDetail> {
    return this.payments.closePage(principal, params.id, correlationId);
  }

  @Get('payment-disputes')
  listDisputes(
    @CurrentPrincipal() principal: Principal,
    @ZodQuery(ListPaymentDisputesQuery) query: z.infer<typeof ListPaymentDisputesQuery>,
  ): Promise<Page<PaymentDispute>> {
    return this.disputes.list(principal, query);
  }

  @Get('payment-disputes/:id')
  getDispute(
    @CurrentPrincipal() principal: Principal,
    @ZodParams(IdParams) params: z.infer<typeof IdParams>,
  ): Promise<PaymentDispute> {
    return this.disputes.get(principal, params.id);
  }
}
