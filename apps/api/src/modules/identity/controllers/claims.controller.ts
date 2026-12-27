import { Controller, HttpCode, Post } from '@nestjs/common';
import {
  AcceptClaimBody,
  RevokeClaimBody,
  SendCodeEmailBody,
  z,
  type Claim,
  type CodeEmail,
  type Principal,
} from '@sportspark/contracts';
import {
  CurrentPrincipal,
  CurrentVerifiedIdentity,
  Idempotent,
  RateLimited,
  RecordAuthority,
  type VerifiedIdentity,
  ZodBody,
  ZodParams,
} from '../../../kernel';
import { CorrelationId } from '../identity.shared';
import { ClaimsService, type ClaimAccepted } from '../services/claims.service';

const TokenParams = z.object({ token: z.string().min(16).max(512) });
const IdParams = z.object({ id: z.uuid() });

@Controller('claims')
export class ClaimsController {
  constructor(private readonly claims: ClaimsService) {}

  /** §4.14: the claim token travels in the body, never in the URL path (proxies log paths). */
  @Post('accept')
  @RateLimited('claims')
  @HttpCode(200)
  @Idempotent()
  acceptWithBody(
    @CurrentPrincipal() principal: Principal,
    @ZodBody(AcceptClaimBody) body: z.infer<typeof AcceptClaimBody>,
    @CorrelationId() correlationId: string | null,
    @CurrentVerifiedIdentity() identity: VerifiedIdentity | null,
  ): Promise<ClaimAccepted> {
    return this.claims.accept(principal, body.token, correlationId, identity);
  }

  /** Deprecated (token in the path); kept until clients move to `POST /claims/accept`. */
  @Post(':token/accept')
  @RateLimited('claims')
  @HttpCode(200)
  @Idempotent()
  accept(
    @CurrentPrincipal() principal: Principal,
    @ZodParams(TokenParams) params: z.infer<typeof TokenParams>,
    @CorrelationId() correlationId: string | null,
    @CurrentVerifiedIdentity() identity: VerifiedIdentity | null,
  ): Promise<ClaimAccepted> {
    return this.claims.accept(principal, params.token, correlationId, identity);
  }

  /** "Send again": the code of an earlier email stops working. The new code is never returned. */
  @Post(':id/email')
  @RecordAuthority('account')
  @HttpCode(200)
  @Idempotent()
  email(
    @CurrentPrincipal() principal: Principal,
    @ZodParams(IdParams) params: z.infer<typeof IdParams>,
    @ZodBody(SendCodeEmailBody) body: z.infer<typeof SendCodeEmailBody>,
    @CorrelationId() correlationId: string | null,
  ): Promise<CodeEmail> {
    return this.claims.email(principal, params.id, body, correlationId);
  }

  @Post(':id/revoke')
  @HttpCode(200)
  @Idempotent()
  revoke(
    @CurrentPrincipal() principal: Principal,
    @ZodParams(IdParams) params: z.infer<typeof IdParams>,
    @ZodBody(RevokeClaimBody) body: z.infer<typeof RevokeClaimBody>,
    @CorrelationId() correlationId: string | null,
  ): Promise<Claim> {
    return this.claims.revoke(principal, params.id, body, correlationId);
  }
}
