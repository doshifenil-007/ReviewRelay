import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import crypto from 'crypto';
import mongoose from 'mongoose';
import { createApp } from '../src/app';
import { SignatureService } from '../src/services/signature.service';
import { encryptWebhookSecret } from '../src/services/webhook-secret.service';
import { Repository } from '../src/models/Repository';
import { WebhookPersistenceService } from '../src/services/webhook-persistence.service';
import { PrStateService } from '../src/services/pr-state.service';
import { WebhookProcessingStatus } from '@reviewrelay/shared';

describe('Webhook API Endpoint (/api/webhooks/github)', () => {
  const app = createApp();
  const repoSecretA = 'repo-secret-alpha-unique-32-chars-minimum-1';
  const repoSecretB = 'repo-secret-beta-unique-32-chars-minimum-2';

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('rejects non-JSON Content-Type with 415', async () => {
    const res = await request(app)
      .post('/api/webhooks/github')
      .set('X-GitHub-Delivery', crypto.randomUUID())
      .set('X-GitHub-Event', 'pull_request')
      .set('X-Hub-Signature-256', 'sha256=' + '0'.repeat(64))
      .set('Content-Type', 'text/plain')
      .send('not-json');

    expect(res.status).toBe(415);
  });

  it('rejects requests missing required GitHub headers with 400', async () => {
    const res = await request(app)
      .post('/api/webhooks/github')
      .set('X-GitHub-Delivery', crypto.randomUUID())
      .set('X-GitHub-Event', 'pull_request')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ action: 'opened', repository: { id: 1001 } }));

    expect(res.status).toBe(400);
    expect(res.body.error).toContain('headers');
  });

  it('rejects forged HMAC signature without business writes', async () => {
    const originalReadyState = mongoose.connection.readyState;
    Object.defineProperty(mongoose.connection, 'readyState', { value: 1, configurable: true });

    const encrypted = encryptWebhookSecret(repoSecretA);
    vi.spyOn(Repository, 'find').mockReturnValue({
      select: vi.fn().mockResolvedValue([
        {
          _id: new mongoose.Types.ObjectId(),
          organizationId: new mongoose.Types.ObjectId(),
          githubRepositoryId: 88888,
          webhookSecretEncrypted: encrypted.encrypted,
          webhookSecretIv: encrypted.iv,
          webhookSecretAuthTag: encrypted.authTag,
          webhookConfigured: false,
        },
      ]),
    } as any);

    const processSpy = vi.spyOn(PrStateService, 'processWebhookEvent');

    const payload = JSON.stringify({ action: 'opened', repository: { id: 88888 } });
    const forgedSignature = 'sha256=' + '1'.repeat(64);

    const res = await request(app)
      .post('/api/webhooks/github')
      .set('X-GitHub-Delivery', crypto.randomUUID())
      .set('X-GitHub-Event', 'pull_request')
      .set('X-Hub-Signature-256', forgedSignature)
      .set('Content-Type', 'application/json')
      .send(payload);

    expect(res.status).toBe(401);
    expect(processSpy).not.toHaveBeenCalled();

    Object.defineProperty(mongoose.connection, 'readyState', {
      value: originalReadyState,
      configurable: true,
    });
  });

  it('routes verified delivery ONLY to the matching workspace connection and deduplicates durably', async () => {
    const originalReadyState = mongoose.connection.readyState;
    Object.defineProperty(mongoose.connection, 'readyState', { value: 1, configurable: true });

    const repoIdA = new mongoose.Types.ObjectId();
    const repoIdB = new mongoose.Types.ObjectId();
    const encA = encryptWebhookSecret(repoSecretA);
    const encB = encryptWebhookSecret(repoSecretB);

    vi.spyOn(Repository, 'find').mockReturnValue({
      select: vi.fn().mockResolvedValue([
        {
          _id: repoIdA,
          organizationId: new mongoose.Types.ObjectId(),
          githubRepositoryId: 99999,
          webhookSecretEncrypted: encA.encrypted,
          webhookSecretIv: encA.iv,
          webhookSecretAuthTag: encA.authTag,
          webhookConfigured: true,
        },
        {
          _id: repoIdB,
          organizationId: new mongoose.Types.ObjectId(),
          githubRepositoryId: 99999,
          webhookSecretEncrypted: encB.encrypted,
          webhookSecretIv: encB.iv,
          webhookSecretAuthTag: encB.authTag,
          webhookConfigured: true,
        },
      ]),
    } as any);

    const claimSpy = vi
      .spyOn(WebhookPersistenceService, 'claimDelivery')
      .mockResolvedValueOnce({ outcome: 'claimed', event: null })
      .mockResolvedValueOnce({ outcome: 'duplicate', event: null });

    const statusSpy = vi
      .spyOn(WebhookPersistenceService, 'updateProcessingStatus')
      .mockResolvedValue(undefined);

    const processSpy = vi
      .spyOn(PrStateService, 'processWebhookEvent')
      .mockResolvedValue({ pr: {} as any });

    const deliveryId = crypto.randomUUID();
    const payload = JSON.stringify({
      action: 'opened',
      repository: { id: 99999, full_name: 'acme/test-repo' },
      pull_request: {
        id: 7771,
        number: 10,
        title: 'Integration Test PR',
        html_url: 'https://github.com/acme/test-repo/pull/10',
        user: { login: 'octocat' },
        created_at: '2026-10-01T10:00:00Z',
      },
    });

    // Signed specifically for workspace B!
    const signatureB = SignatureService.signPayload(payload, repoSecretB);

    const res = await request(app)
      .post('/api/webhooks/github')
      .set('X-GitHub-Delivery', deliveryId)
      .set('X-GitHub-Event', 'pull_request')
      .set('X-Hub-Signature-256', signatureB)
      .set('Content-Type', 'application/json')
      .send(payload);

    expect(res.status).toBe(200);
    expect(res.body.matchedConnections).toBe(1);
    expect(res.body.processed).toBe(true);
    expect(claimSpy).toHaveBeenCalledWith(expect.objectContaining({ repositoryId: repoIdB }));
    expect(processSpy).toHaveBeenCalledTimes(1);
    expect(processSpy.mock.calls[0][0]._id.toString()).toBe(repoIdB.toString());
    expect(statusSpy).toHaveBeenCalledWith(
      repoIdB,
      deliveryId,
      WebhookProcessingStatus.PROCESSED
    );

    // Durable replay -> duplicate even if Redis lock already released!
    const dupRes = await request(app)
      .post('/api/webhooks/github')
      .set('X-GitHub-Delivery', deliveryId)
      .set('X-GitHub-Event', 'pull_request')
      .set('X-Hub-Signature-256', signatureB)
      .set('Content-Type', 'application/json')
      .send(payload);

    expect(dupRes.status).toBe(200);
    expect(dupRes.body.duplicate).toBe(true);
    expect(processSpy).toHaveBeenCalledTimes(1);

    Object.defineProperty(mongoose.connection, 'readyState', {
      value: originalReadyState,
      configurable: true,
    });
  });

  it('ignores unsupported event types without modifying PR state', async () => {
    const originalReadyState = mongoose.connection.readyState;
    Object.defineProperty(mongoose.connection, 'readyState', { value: 1, configurable: true });

    const repoId = new mongoose.Types.ObjectId();
    const enc = encryptWebhookSecret(repoSecretA);

    vi.spyOn(Repository, 'find').mockReturnValue({
      select: vi.fn().mockResolvedValue([
        {
          _id: repoId,
          organizationId: new mongoose.Types.ObjectId(),
          githubRepositoryId: 77777,
          webhookSecretEncrypted: enc.encrypted,
          webhookSecretIv: enc.iv,
          webhookSecretAuthTag: enc.authTag,
          webhookConfigured: true,
        },
      ]),
    } as any);

    vi.spyOn(WebhookPersistenceService, 'claimDelivery').mockResolvedValue({
      outcome: 'claimed',
      event: null,
    });
    const statusSpy = vi
      .spyOn(WebhookPersistenceService, 'updateProcessingStatus')
      .mockResolvedValue(undefined);
    const processSpy = vi.spyOn(PrStateService, 'processWebhookEvent');

    const deliveryId = crypto.randomUUID();
    const payload = JSON.stringify({
      action: 'created',
      repository: { id: 77777, full_name: 'acme/test-repo' },
    });
    const signature = SignatureService.signPayload(payload, repoSecretA);

    const res = await request(app)
      .post('/api/webhooks/github')
      .set('X-GitHub-Delivery', deliveryId)
      .set('X-GitHub-Event', 'issues')
      .set('X-Hub-Signature-256', signature)
      .set('Content-Type', 'application/json')
      .send(payload);

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ignored');
    expect(res.body.ignored).toBe(true);
    expect(processSpy).not.toHaveBeenCalled();
    expect(statusSpy).toHaveBeenCalledWith(repoId, deliveryId, WebhookProcessingStatus.IGNORED);

    Object.defineProperty(mongoose.connection, 'readyState', {
      value: originalReadyState,
      configurable: true,
    });
  });

  it('marks failed processing as FAILED and returns 500 so delivery can be retried', async () => {
    const originalReadyState = mongoose.connection.readyState;
    Object.defineProperty(mongoose.connection, 'readyState', { value: 1, configurable: true });

    const repoId = new mongoose.Types.ObjectId();
    const enc = encryptWebhookSecret(repoSecretA);

    vi.spyOn(Repository, 'find').mockReturnValue({
      select: vi.fn().mockResolvedValue([
        {
          _id: repoId,
          organizationId: new mongoose.Types.ObjectId(),
          githubRepositoryId: 55555,
          webhookSecretEncrypted: enc.encrypted,
          webhookSecretIv: enc.iv,
          webhookSecretAuthTag: enc.authTag,
          webhookConfigured: true,
        },
      ]),
    } as any);

    vi.spyOn(WebhookPersistenceService, 'claimDelivery').mockResolvedValue({
      outcome: 'claimed',
      event: null,
    });
    const statusSpy = vi
      .spyOn(WebhookPersistenceService, 'updateProcessingStatus')
      .mockResolvedValue(undefined);
    vi.spyOn(PrStateService, 'processWebhookEvent').mockRejectedValue(
      new Error('transient db timeout')
    );

    const deliveryId = crypto.randomUUID();
    const payload = JSON.stringify({
      action: 'opened',
      repository: { id: 55555, full_name: 'acme/test-repo' },
      pull_request: { id: 1, number: 1, title: 'Retry test', created_at: '2026-10-01T10:00:00Z' },
    });
    const signature = SignatureService.signPayload(payload, repoSecretA);

    const res = await request(app)
      .post('/api/webhooks/github')
      .set('X-GitHub-Delivery', deliveryId)
      .set('X-GitHub-Event', 'pull_request')
      .set('X-Hub-Signature-256', signature)
      .set('Content-Type', 'application/json')
      .send(payload);

    expect(res.status).toBe(500);
    expect(statusSpy).toHaveBeenCalledWith(
      repoId,
      deliveryId,
      WebhookProcessingStatus.FAILED,
      'transient db timeout'
    );

    Object.defineProperty(mongoose.connection, 'readyState', {
      value: originalReadyState,
      configurable: true,
    });
  });
});
