import { Request, Response, NextFunction } from 'express';
import { Types } from 'mongoose';
import {
  ConnectRepositorySchema,
  RotateWebhookSecretSchema,
  SyncRepositoriesSchema,
} from '@reviewrelay/shared';
import { Repository } from '../models/Repository';
import { PullRequest } from '../models/PullRequest';
import { WebhookEvent } from '../models/WebhookEvent';
import { getPublicWebhookBaseUrl } from '../config/env';
import { AuthService } from '../services/auth.service';
import { GitHubService } from '../services/github.service';
import {
  encryptWebhookSecret,
  generateWebhookSecret,
} from '../services/webhook-secret.service';

export class RepositoryController {
  public static async listAccessibleGitHubRepositories(
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    try {
      const userId = req.user?.id;
      if (!userId) {
        res.status(401).json({ error: 'Authentication required' });
        return;
      }

      const accessToken = await AuthService.getGitHubAccessTokenForUser(userId);
      if (!accessToken) {
        res.status(409).json({
          error: 'GitHub OAuth connection is required before listing repositories',
        });
        return;
      }

      const repos = await GitHubService.fetchAccessibleRepositories(accessToken);
      res.json(
        repos.map((repo) => ({
          githubRepositoryId: repo.id,
          name: repo.name,
          fullName: repo.full_name,
          owner: repo.owner.login,
          private: Boolean(repo.private),
        }))
      );
    } catch (err) {
      next(err);
    }
  }

  /**
   * Syncs ONLY explicitly connected repositories in this workspace (never imports
   * all accessible private repositories automatically).
   */
  public static async syncGitHubRepositories(
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    try {
      const userId = req.user?.id;
      const organizationId = req.organizationId;
      if (!userId || !organizationId) {
        res.status(400).json({ error: 'organizationId is required' });
        return;
      }

      const parsed = SyncRepositoriesSchema.parse(req.body || {});
      const accessToken = await AuthService.getGitHubAccessTokenForUser(userId);
      if (!accessToken) {
        res.status(409).json({
          error: 'GitHub OAuth connection is required before syncing repositories',
        });
        return;
      }

      const result = await GitHubService.syncConnectedRepositories({
        accessToken,
        organizationId,
        repositoryIds: req.repository ? [req.repository._id.toString()] : parsed.repositoryIds,
        githubRepositoryIds: parsed.githubRepositoryIds,
      });

      const statusCode =
        result.repositoriesFailed > 0 && result.repositoriesSynced === 0
          ? 502
          : result.partial
          ? 207
          : 200;

      res.status(statusCode).json({
        message: result.partial
          ? 'Sync completed with errors on one or more repositories'
          : result.repositoriesSynced === 0
          ? 'No connected repositories selected for sync'
          : 'Connected repositories synced from GitHub',
        ...result,
      });
    } catch (err) {
      next(err);
    }
  }

  public static async listRepositories(
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    try {
      const repos = await Repository.find({
        organizationId: new Types.ObjectId(req.organizationId),
      })
        .select('+webhookSecretEncrypted')
        .sort({ createdAt: -1 });

      const webhookUrl = `${getPublicWebhookBaseUrl()}/api/webhooks/github`;

      res.json(
        repos.map((r) => ({
          id: r._id.toString(),
          githubRepositoryId: r.githubRepositoryId,
          organizationId: r.organizationId.toString(),
          name: r.name,
          fullName: r.fullName,
          owner: r.owner,
          webhookConfigured: r.webhookConfigured,
          hasWebhookSecret: Boolean(r.webhookSecretEncrypted),
          webhookUrl,
          lastSyncedAt: r.lastSyncedAt ? r.lastSyncedAt.toISOString() : null,
          createdAt: r.createdAt,
          updatedAt: r.updatedAt,
        }))
      );
    } catch (err) {
      next(err);
    }
  }

  public static async connectRepository(
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    try {
      const parsed = ConnectRepositorySchema.parse({
        ...req.body,
        organizationId: req.organizationId,
      });

      const userId = req.user?.id;
      if (!userId) {
        res.status(401).json({ error: 'Authentication required' });
        return;
      }

      // Verify GitHub access BEFORE connecting the repository and use canonical metadata
      const accessToken = await AuthService.getGitHubAccessTokenForUser(userId);
      if (!accessToken) {
        res.status(409).json({
          error: 'GitHub OAuth connection is required before connecting a repository',
        });
        return;
      }

      const verifiedRepo = await GitHubService.verifyRepositoryAccess(
        accessToken,
        parsed.githubRepositoryId
      );

      const existing = await Repository.findOne({
        organizationId: new Types.ObjectId(req.organizationId),
        githubRepositoryId: verifiedRepo.id,
      });

      if (existing) {
        res.status(409).json({ error: 'Repository is already connected to this organization' });
        return;
      }

      const plaintextSecret = parsed.webhookSecret?.trim() || generateWebhookSecret();
      const encrypted = encryptWebhookSecret(plaintextSecret);

      const repo = await Repository.create({
        githubRepositoryId: verifiedRepo.id,
        organizationId: new Types.ObjectId(req.organizationId),
        name: verifiedRepo.name,
        fullName: verifiedRepo.full_name,
        owner: verifiedRepo.owner.login,
        webhookConfigured: false,
        webhookSecretEncrypted: encrypted.encrypted,
        webhookSecretIv: encrypted.iv,
        webhookSecretAuthTag: encrypted.authTag,
      });

      // Return plaintext secret ONLY ONCE on creation so the owner can install it in GitHub.
      res.status(201).json({
        id: repo._id.toString(),
        githubRepositoryId: repo.githubRepositoryId,
        organizationId: repo.organizationId.toString(),
        name: repo.name,
        fullName: repo.fullName,
        owner: repo.owner,
        webhookConfigured: repo.webhookConfigured,
        hasWebhookSecret: true,
        webhookSecret: plaintextSecret,
        webhookUrl: `${getPublicWebhookBaseUrl()}/api/webhooks/github`,
        createdAt: repo.createdAt,
      });
    } catch (err) {
      next(err);
    }
  }

  public static async rotateWebhookSecret(
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    try {
      const repo = req.repository;
      if (!repo) {
        res.status(404).json({ error: 'Repository not found' });
        return;
      }

      const parsed = RotateWebhookSecretSchema.parse(req.body || {});
      const plaintextSecret = parsed.webhookSecret?.trim() || generateWebhookSecret();
      const encrypted = encryptWebhookSecret(plaintextSecret);

      repo.webhookSecretEncrypted = encrypted.encrypted;
      repo.webhookSecretIv = encrypted.iv;
      repo.webhookSecretAuthTag = encrypted.authTag;
      await repo.save();

      // Return newly rotated secret ONLY ONCE; never persisted in plaintext or returned on reads.
      res.json({
        id: repo._id.toString(),
        fullName: repo.fullName,
        webhookSecret: plaintextSecret,
        webhookUrl: `${getPublicWebhookBaseUrl()}/api/webhooks/github`,
        rotatedAt: new Date().toISOString(),
      });
    } catch (err) {
      next(err);
    }
  }

  public static async getRepository(
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    try {
      const repo = req.repository;
      if (!repo) {
        res.status(404).json({ error: 'Repository not found' });
        return;
      }

      res.json({
        id: repo._id.toString(),
        githubRepositoryId: repo.githubRepositoryId,
        organizationId: repo.organizationId.toString(),
        name: repo.name,
        fullName: repo.fullName,
        owner: repo.owner,
        webhookConfigured: repo.webhookConfigured,
        webhookUrl: `${getPublicWebhookBaseUrl()}/api/webhooks/github`,
        lastSyncedAt: repo.lastSyncedAt ? repo.lastSyncedAt.toISOString() : null,
        createdAt: repo.createdAt,
      });
    } catch (err) {
      next(err);
    }
  }

  public static async disconnectRepository(
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    try {
      const repo = req.repository;
      if (!repo) {
        res.status(404).json({ error: 'Repository not found' });
        return;
      }

      await Promise.all([
        PullRequest.deleteMany({ repositoryId: repo._id }),
        WebhookEvent.deleteMany({ repositoryId: repo._id }),
        repo.deleteOne(),
      ]);

      res.json({ message: 'Repository disconnected successfully' });
    } catch (err) {
      next(err);
    }
  }
}
