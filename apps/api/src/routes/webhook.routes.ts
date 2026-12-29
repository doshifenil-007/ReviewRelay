import { Router } from 'express';
import { WebhookController } from '../controllers/webhook.controller';
import { webhookRawBodyParser } from '../middleware/raw-body.middleware';
import { createRateLimiter } from '../middleware/rate-limiter.middleware';

const router = Router();
const webhookLimiter = createRateLimiter(300, 60, 'webhook');

// Raw body parser applied exclusively to GitHub Webhooks for precise HMAC validation
router.post(
  '/github',
  webhookLimiter,
  webhookRawBodyParser,
  WebhookController.handleGitHubWebhook
);

export const webhookRouter = router;
