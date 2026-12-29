import type { IncomingMessage, ServerResponse } from 'http';

// Disable Vercel's default body parser so Express captures exact raw bytes for HMAC webhook verification.
export const config = {
  api: {
    bodyParser: false,
  },
};

type VercelHandler = (req: any, res: any) => Promise<void>;
let cachedHandler: VercelHandler | null = null;

async function loadHandler(): Promise<VercelHandler> {
  if (cachedHandler) {
    return cachedHandler;
  }
  // Load pre-compiled workspace bundle built during Vercel's buildCommand.
  // Lazy import ensures config validation errors are logged cleanly without crashing module load.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const mod = require('../apps/api/dist/vercel.js');
  cachedHandler = (mod.handleVercelRequest || mod.default) as VercelHandler;
  return cachedHandler;
}

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    const appHandler = await loadHandler();
    await appHandler(req, res);
  } catch (error: any) {
    // Error messages from env.ts/db.ts/redis.ts are intentionally redacted (no secrets or full URIs).
    const safeReason =
      error instanceof Error ? error.message.slice(0, 240) : 'Service initialization failed';
    console.error(`[ReviewRelay API] Startup/request error: ${safeReason}`);
    if (!res.headersSent) {
      res.statusCode = 503;
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          error: 'Service temporarily unavailable',
          code: 'SERVICE_UNAVAILABLE',
        })
      );
    }
  }
}
