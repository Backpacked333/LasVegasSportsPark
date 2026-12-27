import {
  Inject,
  Injectable,
  SetMetadata,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { errors } from '@sportspark/contracts';
import type { Db } from '@sportspark/db';
import type { Request } from 'express';
import { sql } from 'kysely';
import type { Clock } from '../clock';
import type { AppConfig } from '../config';
import { APP_CONFIG, CLOCK, DATABASE } from '../tokens';

/** A fixed window: at most `limit` requests per key per `windowSeconds`. */
export interface RateLimitRule {
  limit: number;
  windowSeconds: number;
}

export interface RateLimitDecision {
  allowed: boolean;
  /** Requests left in this window after this one (0 when refused). */
  remaining: number;
  /** Seconds until the window resets. */
  retryAfterSeconds: number;
}

/**
 * Counts requests per key in fixed windows (§4.14 rate-limited recovery). The memory store counts
 * per process; the PostgreSQL store shares one count between every API instance.
 */
export interface RateLimiterPort {
  consume(key: string, rule: RateLimitRule, now: Date): Promise<RateLimitDecision>;
}

export const RATE_LIMITER = Symbol('RATE_LIMITER');

function windowOf(now: Date, rule: RateLimitRule): { start: Date; retryAfterSeconds: number } {
  const ms = rule.windowSeconds * 1000;
  const start = Math.floor(now.getTime() / ms) * ms;
  return {
    start: new Date(start),
    retryAfterSeconds: Math.max(1, Math.ceil((start + ms - now.getTime()) / 1000)),
  };
}

function decide(count: number, rule: RateLimitRule, retryAfterSeconds: number): RateLimitDecision {
  return {
    allowed: count <= rule.limit,
    remaining: Math.max(0, rule.limit - count),
    retryAfterSeconds,
  };
}

/** Per-process counters (development, tests, a single instance). */
export class MemoryRateLimiter implements RateLimiterPort {
  private readonly counts = new Map<string, { windowStart: number; count: number }>();

  async consume(key: string, rule: RateLimitRule, now: Date): Promise<RateLimitDecision> {
    const { start, retryAfterSeconds } = windowOf(now, rule);
    const current = this.counts.get(key);
    const count = current && current.windowStart === start.getTime() ? current.count + 1 : 1;
    this.counts.set(key, { windowStart: start.getTime(), count });
    if (this.counts.size > 10_000) {
      for (const [k, v] of this.counts) if (v.windowStart < start.getTime()) this.counts.delete(k);
    }
    return decide(count, rule, retryAfterSeconds);
  }
}

/** One shared count per window in `rate_limit_buckets` (migration 0019). */
export class PostgresRateLimiter implements RateLimiterPort {
  private lastPrune = 0;

  constructor(private readonly db: Db) {}

  async consume(key: string, rule: RateLimitRule, now: Date): Promise<RateLimitDecision> {
    const { start, retryAfterSeconds } = windowOf(now, rule);
    const { rows } = await sql<{ count: number }>`
      insert into rate_limit_buckets (bucket_key, window_start, count)
      values (${key}, ${start}, 1)
      on conflict (bucket_key, window_start) do update set count = rate_limit_buckets.count + 1
      returning count
    `.execute(this.db);
    if (now.getTime() - this.lastPrune > 3_600_000) {
      this.lastPrune = now.getTime();
      await sql`delete from rate_limit_buckets where window_start < ${new Date(now.getTime() - 86_400_000)}`.execute(
        this.db,
      );
    }
    return decide(Number(rows[0]?.count ?? 1), rule, retryAfterSeconds);
  }
}

/** The routes' named limits; `RATE_LIMITS` overrides them (`dev_tokens=10/60,claims=20/600`). */
export const DEFAULT_RATE_LIMITS = {
  /** Development token minting on a protected staging host (passcode guessing). */
  dev_tokens: { limit: 10, windowSeconds: 60 },
  /**
   * Claim token acceptance (token guessing, SPK-IAM-002). The count is per network address and
   * successful requests count too, and everyone on the facility's network (and many phones behind
   * one carrier) shares an address. A code is 32 random bytes, so no reachable number of guesses
   * finds one; the ceiling only stops a flood, and is set well above a registration evening.
   */
  claims: { limit: 300, windowSeconds: 600 },
  /**
   * Invitation acceptance by token: account, staff, team and rental-roster invitations share this
   * bucket (SPK-IAM-004, SPK-CAP-001, SPK-COND-005). Same tokens and same shared address as
   * `claims`, and whole teams accept on one evening.
   */
  invitations: { limit: 600, windowSeconds: 600 },
  /** Account relink, the staff-assisted recovery path (§4.14 rate-limited recovery). */
  account_recovery: { limit: 10, windowSeconds: 600 },
  /**
   * Public and lobby views read without sign-in (SPK-SCHED-010, proposed amendment PA-06): every
   * read under `/v1/public` counts here per client address, against scraping and code guessing.
   * A lobby display re-reads a few views a minute; the default leaves room for several displays
   * behind one address.
   */
  public_views: { limit: 120, windowSeconds: 60 },
  /**
   * Self-registration of a login account (SPK-IAM-002, §4.14). Only requests that would create an
   * account count (`RateLimits.enforce`, called by the command): both apps send the request at
   * every sign-in, and a person who already has an account signs in whatever the count is. Each
   * request already carries a token the identity provider signed; the limit is per address and
   * leaves room for a registration evening on the facility network (Proposed value).
   */
  account_registration: { limit: 300, windowSeconds: 600 },
  /**
   * Failure reports from the apps (§5.11), sent without signing in. One phone keeps at most 20 to
   * send; past the limit a building's reports are only samples of the same fault.
   */
  client_reports: { limit: 60, windowSeconds: 600 },
  /**
   * The program list, a program and its sessions, which anyone may read without signing in
   * (SPK-CAT-004). Every reader inside the building shares one address (the guest Wi-Fi), so the
   * limit leaves room for several hundred people browsing at once and still stops a scraper.
   */
  public_catalog: { limit: 1200, windowSeconds: 60 },
  /**
   * "Has my payment gone through?", asked by the payer after the payment provider's page
   * (SPK-PAY-007). Each one is a question to the provider; the address is shared like above.
   */
  payment_checks: { limit: 300, windowSeconds: 60 },
  /**
   * Sign-in, renewal and sign-out of the browser app (ADR-010, §4.14). Each one is a question to
   * the sign-in service, and every reload of a signed-in page asks once. The address is shared by
   * everyone in the building, so the limit stops a flood, not a busy evening (proposed value).
   */
  web_sessions: { limit: 600, windowSeconds: 60 },
  /** Private calendar feeds, whose address is the credential: against token guessing. */
  calendar_feeds: { limit: 120, windowSeconds: 60 },
  /**
   * Promo codes asked for in a price (SPK-PAY-003). People choose these words, so they can be
   * guessed: this one counts per login, not per address.
   */
  discount_codes: { limit: 60, windowSeconds: 600 },
} as const satisfies Record<string, RateLimitRule>;
export type RateLimitName = keyof typeof DEFAULT_RATE_LIMITS;

const RATE_LIMIT_KEY = 'sportspark:rate-limit';

/** Limits a route per client address under the named rule (§4.14). */
export const RateLimited = (name: RateLimitName) => SetMetadata(RATE_LIMIT_KEY, name);

/**
 * Counts one request under a named rule per client address (`discount_codes`: per login), and
 * refuses it past the limit with 429 RATE_LIMITED (`Retry-After` is written by the exception
 * filter). For a command that counts only some of its requests; a route that counts every one uses
 * `@RateLimited`.
 */
@Injectable()
export class RateLimits {
  constructor(
    @Inject(RATE_LIMITER) private readonly limiter: RateLimiterPort,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /** Never inside a transaction: the count is kept whatever becomes of the command. */
  async enforce(name: RateLimitName, caller: string): Promise<void> {
    const rule = this.config.RATE_LIMITS[name] ?? DEFAULT_RATE_LIMITS[name];
    const decision = await this.limiter.consume(`${name}:${caller}`, rule, this.clock.now());
    if (!decision.allowed) throw errors.rateLimited(decision.retryAfterSeconds);
  }
}

/** The client address the limits key on: the one Express reports, which follows `TRUST_PROXY`. */
export function clientAddress(request: Request): string {
  return request.ip ?? request.socket?.remoteAddress ?? 'unknown';
}

/**
 * Applies `@RateLimited` before authentication (§4.14), so an anonymous caller cannot guess
 * passcodes or tokens at speed. A refused request answers 429 RATE_LIMITED with `Retry-After`.
 * The client address is the one Express reports, which follows `TRUST_PROXY` behind a proxy: a
 * hop count or the proxies' own addresses, so the address is the one the trusted proxy saw and
 * never one a caller wrote into `X-Forwarded-For`. Production refuses to boot when `TRUST_PROXY`
 * is unset (behind a proxy every visitor would share the proxy's address and one bucket) or
 * believes every sender (a caller would choose its own key); see `ConfigSchema`.
 */
@Injectable()
export class RateLimitGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly limits: RateLimits,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') return true;
    const name = this.reflector.getAllAndOverride<RateLimitName | undefined>(RATE_LIMIT_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!name) return true;
    await this.limits.enforce(name, clientAddress(context.switchToHttp().getRequest<Request>()));
    return true;
  }
}

/** The configured store: PostgreSQL in production unless set, memory elsewhere. */
export function rateLimiterFor(config: AppConfig, db: Db): RateLimiterPort {
  const store =
    config.RATE_LIMIT_STORE ?? (config.NODE_ENV === 'production' ? 'postgres' : 'memory');
  return store === 'postgres' ? new PostgresRateLimiter(db) : new MemoryRateLimiter();
}

/** Wires the limiter (`RATE_LIMITER`) from configuration and the database. */
export const rateLimiterProvider = {
  provide: RATE_LIMITER,
  inject: [APP_CONFIG, DATABASE],
  useFactory: (config: AppConfig, db: Db): RateLimiterPort => rateLimiterFor(config, db),
};
