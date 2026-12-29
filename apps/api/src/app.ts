import express from 'express';
import cors from 'cors';
import { apiRouter } from './routes';
import { errorHandler } from './middleware/error.middleware';
import { createRateLimiter } from './middleware/rate-limiter.middleware';
import { requireCsrfForCookies } from './middleware/csrf.middleware';
import { config } from './config/env';
import { getDatabaseMetadata, pingDatabase } from './config/db';
import { redisService } from './config/redis';

export function createApp(): express.Application {
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxyHops);

  // Baseline security headers for API responses
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  // Strict CORS configuration (exact single origin)
  app.use(
    cors({
      origin: [config.corsOrigin],
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: [
        'Content-Type',
        'Authorization',
        'X-CSRF-Token',
        'X-Hub-Signature-256',
        'X-GitHub-Delivery',
        'X-GitHub-Event',
      ],
    })
  );

  // Liveness endpoint (process alive; does not expose infrastructure secrets)
  const livenessHandler = (_req: express.Request, res: express.Response) => {
    res.json({
      status: 'alive',
      service: 'ReviewRelay API',
      env: config.env,
      timestamp: new Date().toISOString(),
      uptime: Math.floor(process.uptime()),
    });
  };
  app.get('/api/health', livenessHandler);
  app.get('/api/health/live', livenessHandler);

  // Readiness endpoint (checks MongoDB & Redis with redacted metadata only)
  app.get('/api/health/ready', async (_req, res) => {
    const [dbOk, redisOk] = await Promise.all([pingDatabase(), redisService.ping()]);
    const dbMeta = getDatabaseMetadata();
    const redisMeta = redisService.getMetadata();

    const ready = dbOk && (redisOk || !config.isStrictEnv);
    res.status(ready ? 200 : 503).json({
      status: ready ? 'ready' : 'unavailable',
      env: config.env,
      dependencies: {
        mongodb: {
          ok: dbOk,
          dbName: dbMeta.dbName,
          protocol: dbMeta.protocol,
          tlsEnabled: dbMeta.tlsEnabled,
        },
        redis: {
          ok: redisOk,
          mode: redisMeta.mode,
          protocol: redisMeta.protocol,
          tlsEnabled: redisMeta.tlsEnabled,
        },
      },
      timestamp: new Date().toISOString(),
    });
  });

  // Separate global limiter (skips webhooks & health checks so they use dedicated rules)
  const globalLimiter = createRateLimiter(
    config.rateLimit.maxRequests,
    config.rateLimit.windowSeconds,
    'global'
  );
  app.use((req, res, next) => {
    if (
      req.path.startsWith('/api/health') ||
      req.path.startsWith('/api/webhooks')
    ) {
      next();
      return;
    }
    globalLimiter(req, res, next);
  });

  // Standard JSON parser for all routes EXCEPT webhooks (which require exact raw bytes)
  app.use((req, res, next) => {
    if (req.originalUrl.startsWith('/api/webhooks')) {
      next();
    } else {
      express.json({ limit: '2mb' })(req, res, next);
    }
  });

  app.use(express.urlencoded({ extended: false, limit: '1mb' }));

  // CSRF defense for cookie-authenticated state-changing requests
  app.use(requireCsrfForCookies);

  // Main API routes
  app.use('/api', apiRouter);

  // Explicit 404 for unknown API paths
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API route not found' });
  });

  // Central error handling
  app.use(errorHandler);

  return app;
}
