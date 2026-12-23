import { Logger } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import type { RequestWithContext } from './request-context';

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/** A run of characters long enough to be a secret token (a calendar-feed or claim token, a hash). */
const LONG_TOKEN = /[A-Za-z0-9_-]{32,}/;

/** Paths whose next segment is a secret whatever its length (§4.14). */
const SECRET_AFTER = new Set(['calendar-feeds']);

/**
 * The path as the log may hold it (§4.14): no query string (search terms about people, document
 * keys), identifiers as `:id`, and `:secret` for anything that opens something by itself: a
 * calendar-feed token, the token of the deprecated `POST /claims/{token}/accept`, and any other
 * segment that holds 32 or more token characters. Short public codes (a public schedule or
 * tournament page) are not secrets and stay readable.
 */
export function maskPath(url: string): string {
  const segments = (url.split(/[?#]/)[0] ?? '').replace(UUID, ':id').split('/');
  return segments
    .map((segment, i) => {
      if (segment === '') return segment;
      if (SECRET_AFTER.has(segments[i - 1] ?? '')) return ':secret';
      if (segments[i - 1] === 'claims' && segments[i + 1] === 'accept') return ':secret';
      return LONG_TOKEN.test(segment) ? ':secret' : segment;
    })
    .join('/');
}

/**
 * One access line per answered request (§5.11 observability): method, masked path (`maskPath`),
 * status, duration and correlation id. Bodies and headers are never logged.
 */
export function requestLogMiddleware(logger: Pick<Logger, 'log'> = new Logger('HttpAccess')) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const started = process.hrtime.bigint();
    res.on('finish', () => {
      const durationMs = Number(process.hrtime.bigint() - started) / 1e6;
      logger.log({
        message: 'request',
        method: req.method,
        path: maskPath(req.originalUrl ?? req.url),
        status: res.statusCode,
        durationMs: Math.round(durationMs * 10) / 10,
        correlationId: (req as RequestWithContext).correlationId,
      });
    });
    next();
  };
}
