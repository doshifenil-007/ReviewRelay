import { Router } from 'express';
import { AuthController } from '../controllers/auth.controller';
import { authenticate } from '../middleware/auth.middleware';
import { createRateLimiter } from '../middleware/rate-limiter.middleware';
import { config } from '../config/env';

const router = Router();
const authLimiter = createRateLimiter(
  config.rateLimit.authMaxRequests,
  config.rateLimit.authWindowSeconds,
  'auth'
);

router.get('/github', authLimiter, AuthController.getGitHubAuthUrl);
router.get('/github/callback', authLimiter, AuthController.handleCallback);
router.post('/refresh', authLimiter, AuthController.refreshTokens);
router.post('/logout', authLimiter, AuthController.logout);
router.get('/me', authenticate, AuthController.getMe);

export const authRouter = router;
