import { createApp } from './app';
import { connectDatabase, disconnectDatabase } from './config/db';
import { redisService } from './config/redis';
import { config, getPublicWebhookBaseUrl } from './config/env';

async function bootstrap() {
  console.log('--- ReviewRelay Backend Starting ---');

  await Promise.all([redisService.connect(), connectDatabase()]);

  const app = createApp();

  const server = app.listen(config.port, config.host, () => {
    console.log(`[ReviewRelay API] Listening on ${config.host}:${config.port}`);
    console.log(`[ReviewRelay API] Environment: ${config.env} (strict=${config.isStrictEnv})`);
    console.log(`[ReviewRelay API] Webhook URL: ${getPublicWebhookBaseUrl()}/api/webhooks/github`);
  });

  const shutdown = async () => {
    console.log('\n[ReviewRelay API] Shutting down gracefully...');
    server.close(async () => {
      await redisService.disconnect();
      await disconnectDatabase();
      console.log('[ReviewRelay API] Resources released. Goodbye.');
      process.exit(0);
    });
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

bootstrap().catch((err) => {
  console.error('[ReviewRelay API] Fatal startup error:', err?.message || err);
  process.exit(1);
});
