import { Request, Response, NextFunction } from 'express';
import mongoose from 'mongoose';
import { WebhookProcessingStatus } from '@reviewrelay/shared';
import { SignatureService } from '../services/signature.service';
import { IdempotencyService } from '../services/idempotency.service';
import { WebhookPersistenceService } from '../services/webhook-persistence.service';
import { PrStateService } from '../services/pr-state.service';
import { decryptRepositoryWebhookSecret } from '../services/webhook-secret.service';
import { Repository, IRepositoryDocument } from '../models/Repository';
import { config } from '../config/env';

const SUPPORTED_EVENTS = new Set(['ping', 'pull_request', 'pull_request_review']);

export class WebhookController {
  public static async handleGitHubWebhook(
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    try {
      const contentType = (req.headers['content-type'] || '').toLowerCase();
      if (!contentType.includes('application/json')) {
        res.status(415).json({ error: 'Webhook Content-Type must be application/json' });
        return;
      }

      const signature = req.headers['x-hub-signature-256'] as string | undefined;
      const deliveryId = req.headers['x-github-delivery'] as string | undefined;
      const eventType = req.headers['x-github-event'] as string | undefined;

      if (!deliveryId || !eventType || !signature) {
        res.status(400).json({ error: 'Missing required GitHub webhook headers' });
        return;
      }

      if (deliveryId.length > 128 || eventType.length > 64) {
        res.status(400).json({ error: 'Invalid GitHub webhook header format' });
        return;
      }

      const rawBody = req.rawBody;
      if (!rawBody || rawBody.length === 0) {
        res.status(400).json({ error: 'Raw payload missing for signature verification' });
        return;
      }

      let payload: any;
      try {
        payload = JSON.parse(rawBody.toString('utf8'));
      } catch {
        res.status(400).json({ error: 'Invalid JSON payload format' });
        return;
      }

      const repoGithubId = payload?.repository?.id;
      if (typeof repoGithubId !== 'number' || !Number.isSafeInteger(repoGithubId) || repoGithubId <= 0) {
        res.status(400).json({ error: 'Webhook payload missing valid repository.id' });
        return;
      }

      if (mongoose.connection.readyState !== 1) {
        res.status(503).json({ error: 'Database unavailable; retry delivery shortly' });
        return;
      }

      // Load ALL workspace connections monitoring this GitHub repository (with encrypted secret fields).
      const candidates = await Repository.find({
        githubRepositoryId: repoGithubId,
      }).select('+webhookSecretEncrypted +webhookSecretIv +webhookSecretAuthTag');

      // Authenticate exact raw body against EACH connection's unique encrypted secret.
      // Never fall back to a shared global secret in hosted environments.
      const verifiedConnections: IRepositoryDocument[] = [];
      for (const repoDoc of candidates) {
        let secret: string | null = null;
        try {
          secret = decryptRepositoryWebhookSecret(repoDoc);
        } catch {
          console.error(`[Webhook] Failed to decrypt secret for repository ${repoDoc._id.toString()}`);
          continue;
        }
        if (secret && SignatureService.verifySignature(rawBody, signature, secret)) {
          verifiedConnections.push(repoDoc);
        }
      }

      if (verifiedConnections.length === 0) {
        res.status(401).json({ error: 'Webhook signature verification failed' });
        return;
      }

      const payloadSummary = WebhookPersistenceService.buildPayloadSummary(payload);
      const isSupportedEvent = SUPPORTED_EVENTS.has(eventType);

      let processedCount = 0;
      let duplicateCount = 0;
      let ignoredCount = 0;
      let inFlightCount = 0;
      const failedRepoIds: string[] = [];

      for (const repo of verifiedConnections) {
        const repoIdStr = repo._id.toString();
        const lockToken = await IdempotencyService.acquireLock(repoIdStr, deliveryId, 60);
        if (!lockToken) {
          inFlightCount += 1;
          continue;
        }

        try {
          // Durably claim/record delivery in MongoDB BEFORE processing or acknowledging success.
          const claim = await WebhookPersistenceService.claimDelivery({
            repositoryId: repo._id,
            organizationId: repo.organizationId,
            deliveryId,
            eventType,
            action: typeof payload?.action === 'string' ? payload.action : undefined,
            githubRepositoryId: repoGithubId,
            payloadSummary,
          });

          if (claim.outcome === 'duplicate') {
            duplicateCount += 1;
            continue;
          }
          if (claim.outcome === 'in_flight') {
            inFlightCount += 1;
            continue;
          }

          if (!isSupportedEvent) {
            await WebhookPersistenceService.updateProcessingStatus(
              repo._id,
              deliveryId,
              WebhookProcessingStatus.IGNORED
            );
            ignoredCount += 1;
            continue;
          }

          if (eventType === 'ping') {
            if (!repo.webhookConfigured) {
              await Repository.updateOne(
                { _id: repo._id },
                { $set: { webhookConfigured: true } }
              ).exec();
            }
            await WebhookPersistenceService.updateProcessingStatus(
              repo._id,
              deliveryId,
              WebhookProcessingStatus.PROCESSED
            );
            processedCount += 1;
            continue;
          }

          await PrStateService.processWebhookEvent(
            repo,
            eventType,
            typeof payload?.action === 'string' ? payload.action : undefined,
            payload
          );

          await WebhookPersistenceService.updateProcessingStatus(
            repo._id,
            deliveryId,
            WebhookProcessingStatus.PROCESSED
          );
          processedCount += 1;
        } catch (processingErr: any) {
          console.error(
            `[Webhook] Processing error for delivery ${deliveryId} (repo=${repoIdStr}): ${processingErr?.message || 'unknown'}`
          );
          try {
            await WebhookPersistenceService.updateProcessingStatus(
              repo._id,
              deliveryId,
              WebhookProcessingStatus.FAILED,
              processingErr?.message || 'Processing error'
            );
          } catch {
            // Best-effort status update; Redis lock release below allows safe retry
          }
          failedRepoIds.push(repoIdStr);
        } finally {
          await IdempotencyService.releaseLock(repoIdStr, deliveryId, lockToken);
        }
      }

      if (failedRepoIds.length > 0) {
        res.status(500).json({
          error: 'Event processing failed; delivery marked retryable',
          deliveryId,
          failedConnections: failedRepoIds.length,
        });
        return;
      }

      if (inFlightCount > 0 && processedCount === 0 && duplicateCount === 0 && ignoredCount === 0) {
        res.status(409).json({
          error: 'Delivery is currently being processed; retry shortly',
          deliveryId,
        });
        return;
      }

      res.status(200).json({
        status: !isSupportedEvent ? 'ignored' : 'ok',
        deliveryId,
        event: eventType,
        matchedConnections: verifiedConnections.length,
        processed: processedCount > 0,
        duplicate: duplicateCount > 0 && processedCount === 0 && ignoredCount === 0,
        ignored: ignoredCount > 0 && processedCount === 0,
      });
    } catch (err) {
      if (config.isStrictEnv) {
        next(err);
        return;
      }
      next(err);
    }
  }
}
