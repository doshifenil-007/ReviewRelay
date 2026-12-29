import { Request, Response, NextFunction } from 'express';
import { redisService } from '../config/redis';
import { config } from '../config/env';

export function createRateLimiter(
  maxRequests: number = config.rateLimit.maxRequests,
  windowSeconds: number = config.rateLimit.windowSeconds,
  namespace: string = 'global'
) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    // Express req.ip safely honors `app.set('trust proxy', config.trustProxyHops)`
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown-ip';
    const windowBucket = Math.floor(Date.now() / (windowSeconds * 1000));
    const key = `rl:${namespace}:${clientIp}:${windowBucket}`;

    try {
      const currentCount = await redisService.incrWithExpiry(key, windowSeconds);

      res.setHeader('X-RateLimit-Limit', String(maxRequests));
      res.setHeader('X-RateLimit-Remaining', String(Math.max(0, maxRequests - currentCount)));

      if (currentCount > maxRequests) {
        res.setHeader('Retry-After', String(windowSeconds));
        res.status(429).json({
          error: 'Too many requests. Please slow down.',
          retryAfterSeconds: windowSeconds,
        });
        return;
      }

      next();
    } catch {
      console.error(`[RateLimiter:${namespace}] Redis rate-limit check failed.`);
      if (config.isStrictEnv || namespace === 'auth') {
        res.status(503).json({
          error: 'Rate limiting service temporarily unavailable.',
          code: 'RATE_LIMIT_UNAVAILABLE',
        });
        return;
      }
      next();
    }
  };
}
