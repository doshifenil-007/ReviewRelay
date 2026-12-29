import { Request, Response, NextFunction } from 'express';
import { config } from '../config/env';
import { COOKIE_NAMES, parseCookies } from '../utils/cookies';
import { safeEqualStrings } from '../utils/crypto';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function isOriginAllowed(req: Request): boolean {
  const originHeader = req.headers.origin;
  const refererHeader = req.headers.referer;

  if (originHeader) {
    return originHeader === config.corsOrigin;
  }

  if (refererHeader) {
    try {
      return new URL(refererHeader).origin === config.corsOrigin;
    } catch {
      return false;
    }
  }

  // In strict hosted environments, require Origin or Referer on cookie-authenticated mutations.
  return !config.isStrictEnv;
}

/**
 * Enforces CSRF protection (Origin check + double-submit token) for state-changing
 * requests authenticated via browser cookies.
 */
export function requireCsrfForCookies(req: Request, res: Response, next: NextFunction): void {
  if (SAFE_METHODS.has(req.method.toUpperCase())) {
    next();
    return;
  }

  // Webhooks are authenticated via HMAC-SHA256 signature, never cookies.
  if (req.originalUrl.startsWith('/api/webhooks')) {
    next();
    return;
  }

  const cookies = parseCookies(req);
  const hasAuthCookie = Boolean(
    cookies[COOKIE_NAMES.ACCESS_TOKEN] || cookies[COOKIE_NAMES.REFRESH_TOKEN]
  );

  // If the request does not carry session cookies (e.g., Bearer-authenticated test client), skip CSRF.
  if (!hasAuthCookie) {
    next();
    return;
  }

  if (!isOriginAllowed(req)) {
    res.status(403).json({ error: 'Cross-origin request rejected.', code: 'CSRF_ORIGIN_MISMATCH' });
    return;
  }

  const csrfCookie = cookies[COOKIE_NAMES.CSRF_TOKEN];
  const csrfHeader = req.headers['x-csrf-token'];
  const headerValue = Array.isArray(csrfHeader) ? csrfHeader[0] : csrfHeader;

  if (!csrfCookie || !headerValue || !safeEqualStrings(csrfCookie, headerValue)) {
    res.status(403).json({ error: 'Missing or invalid CSRF token.', code: 'CSRF_INVALID' });
    return;
  }

  next();
}
