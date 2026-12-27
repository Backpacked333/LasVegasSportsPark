import { errors } from '@sportspark/contracts';
import type { NextFunction, Request, RequestHandler, Response } from 'express';

/**
 * Refuses a body larger than `limitBytes` for one route, before the body parser reads it (§4.14).
 * For a route a stranger may call whose bodies are always small; every route also has the general
 * `HTTP_BODY_LIMIT_BYTES`. A body whose size is not declared (`Transfer-Encoding: chunked`) is
 * refused as well: no client of ours sends one here.
 */
export function bodySizeMiddleware(limitBytes: number): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const declared = Number(req.headers['content-length'] ?? Number.NaN);
    const undeclared = req.headers['transfer-encoding'] !== undefined;
    if (undeclared || declared > limitBytes) {
      next(
        errors.validation('The request body is larger than this service accepts.', {
          code: 'body_too_large',
          limitBytes,
        }),
      );
      return;
    }
    next();
  };
}
