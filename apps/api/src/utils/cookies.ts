import { Request, Response } from 'express';
import { config } from '../config/env';

export const COOKIE_NAMES = {
  ACCESS_TOKEN: 'rr_access',
  REFRESH_TOKEN: 'rr_refresh',
  CSRF_TOKEN: 'rr_csrf',
  OAUTH_NONCE: 'rr_oauth_nonce',
} as const;

export function parseCookies(req: Request): Record<string, string> {
  const header = req.headers.cookie;
  const cookies: Record<string, string> = {};
  if (!header) return cookies;

  for (const part of header.split(';')) {
    const eqIndex = part.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = part.slice(0, eqIndex).trim();
    const rawValue = part.slice(eqIndex + 1).trim();
    try {
      cookies[key] = decodeURIComponent(rawValue);
    } catch {
      cookies[key] = rawValue;
    }
  }
  return cookies;
}

function getBaseCookieOptions() {
  return {
    secure: config.isCookieSecure,
    sameSite: 'lax' as const,
    path: '/',
  };
}

export function setAuthCookies(
  res: Response,
  params: { accessToken: string; refreshToken: string; csrfToken: string }
): void {
  const base = getBaseCookieOptions();
  const refreshMaxAgeMs = config.jwt.refreshExpiresInDays * 24 * 60 * 60 * 1000;
  const accessMaxAgeMs = parseExpiryToMs(config.jwt.accessExpiresIn, 15 * 60 * 1000);

  res.cookie(COOKIE_NAMES.ACCESS_TOKEN, params.accessToken, {
    ...base,
    httpOnly: true,
    maxAge: accessMaxAgeMs,
  });

  res.cookie(COOKIE_NAMES.REFRESH_TOKEN, params.refreshToken, {
    ...base,
    httpOnly: true,
    maxAge: refreshMaxAgeMs,
  });

  // Double-submit CSRF cookie: readable by same-origin SPA so Axios sends X-CSRF-Token on mutations.
  res.cookie(COOKIE_NAMES.CSRF_TOKEN, params.csrfToken, {
    ...base,
    httpOnly: false,
    maxAge: refreshMaxAgeMs,
  });
}

export function clearAuthCookies(res: Response): void {
  const base = getBaseCookieOptions();
  res.clearCookie(COOKIE_NAMES.ACCESS_TOKEN, { ...base, httpOnly: true });
  res.clearCookie(COOKIE_NAMES.REFRESH_TOKEN, { ...base, httpOnly: true });
  res.clearCookie(COOKIE_NAMES.CSRF_TOKEN, { ...base, httpOnly: false });
}

export function setOAuthNonceCookie(res: Response, nonce: string): void {
  res.cookie(COOKIE_NAMES.OAUTH_NONCE, nonce, {
    ...getBaseCookieOptions(),
    httpOnly: true,
    maxAge: 10 * 60 * 1000, // 10 minutes
  });
}

export function clearOAuthNonceCookie(res: Response): void {
  res.clearCookie(COOKIE_NAMES.OAUTH_NONCE, {
    ...getBaseCookieOptions(),
    httpOnly: true,
  });
}

function parseExpiryToMs(expiry: string, fallbackMs: number): number {
  const match = expiry.trim().match(/^(\d+)([smhd])$/i);
  if (!match) return fallbackMs;
  const amount = Number(match[1]);
  const unit = match[2].toLowerCase();
  const multipliers: Record<string, number> = {
    s: 1000,
    m: 60 * 1000,
    h: 60 * 60 * 1000,
    d: 24 * 60 * 60 * 1000,
  };
  return amount * (multipliers[unit] || 60000);
}
