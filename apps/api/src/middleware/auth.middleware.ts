import { Request, Response, NextFunction } from 'express';
import jsonwebtoken from 'jsonwebtoken';
import { config } from '../config/env';
import { COOKIE_NAMES, parseCookies } from '../utils/cookies';

export interface AuthUserPayload {
  id: string;
  githubId: number;
  githubUsername: string;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthUserPayload;
      authSource?: 'cookie' | 'bearer';
    }
  }
}

export function authenticate(req: Request, res: Response, next: NextFunction): void {
  const cookies = parseCookies(req);
  const cookieToken = cookies[COOKIE_NAMES.ACCESS_TOKEN];
  const authHeader = req.headers.authorization;

  let token: string | undefined;
  let source: 'cookie' | 'bearer' | undefined;

  if (cookieToken) {
    token = cookieToken;
    source = 'cookie';
  } else if (authHeader && authHeader.startsWith('Bearer ')) {
    token = authHeader.slice(7).trim();
    source = 'bearer';
  }

  if (!token || !source) {
    res.status(401).json({ error: 'Authentication required.', code: 'AUTH_REQUIRED' });
    return;
  }

  try {
    const decoded = jsonwebtoken.verify(token, config.jwt.accessSecret, {
      algorithms: ['HS256'],
    }) as {
      sub?: string;
      githubId?: number;
      githubUsername?: string;
      type?: string;
    };

    if (!decoded.sub || typeof decoded.githubId !== 'number' || !decoded.githubUsername) {
      res.status(401).json({ error: 'Invalid access token.', code: 'TOKEN_INVALID' });
      return;
    }

    req.user = {
      id: decoded.sub,
      githubId: decoded.githubId,
      githubUsername: decoded.githubUsername,
    };
    req.authSource = source;
    next();
  } catch (err: any) {
    if (err?.name === 'TokenExpiredError') {
      res.status(401).json({ error: 'Access token expired.', code: 'TOKEN_EXPIRED' });
      return;
    }
    res.status(401).json({ error: 'Invalid access token.', code: 'TOKEN_INVALID' });
  }
}
