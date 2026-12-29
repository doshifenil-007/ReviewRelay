import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import jsonwebtoken from 'jsonwebtoken';
import mongoose, { Types } from 'mongoose';
import { OrgRole, PRState, ReviewStatus } from '@reviewrelay/shared';
import { createApp } from '../src/app';
import { config } from '../src/config/env';
import { User } from '../src/models/User';
import { Organization } from '../src/models/Organization';
import { Membership } from '../src/models/Membership';
import { Repository } from '../src/models/Repository';
import { PullRequest } from '../src/models/PullRequest';
import { RefreshToken } from '../src/models/RefreshToken';
import { WebhookEvent } from '../src/models/WebhookEvent';
import { AuthService } from '../src/services/auth.service';
import { WebhookPersistenceService } from '../src/services/webhook-persistence.service';
import { hashOpaqueToken } from '../src/utils/crypto';

function signTestToken(userId: string, githubId = 48291736, username = 'fenil-test') {
  return jsonwebtoken.sign(
    { sub: userId, githubId, githubUsername: username, type: 'access' },
    config.jwt.accessSecret,
    { algorithm: 'HS256', expiresIn: '15m' }
  );
}

describe('Auth, RBAC, PR filtering, and durable webhook regression tests', () => {
  const app = createApp();

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('persists encrypted GitHub OAuth token on FIRST login and creates exactly one default org + OWNER membership', async () => {
    const userId = new Types.ObjectId();
    const orgId = new Types.ObjectId();

    const userDoc: any = {
      _id: userId,
      githubId: 91827364,
      githubUsername: 'new-owner',
      displayName: 'New Owner',
      githubTokenEncrypted: undefined,
      githubTokenIv: undefined,
      githubTokenAuthTag: undefined,
    };

    const userUpdateSpy = vi.spyOn(User, 'findOneAndUpdate').mockImplementation(((_filter: any, update: any) => {
      Object.assign(userDoc, update.$set);
      return {
        select: vi.fn().mockResolvedValue(userDoc),
      } as any;
    }) as any);

    vi.spyOn(Organization, 'findOne').mockResolvedValue(null);
    const orgCreateSpy = vi.spyOn(Organization, 'create').mockResolvedValue({
      _id: orgId,
      name: "new-owner's Org",
      ownerId: userId,
      staleThresholdHours: 48,
      isDefault: true,
    } as any);

    const membershipSpy = vi.spyOn(Membership, 'findOneAndUpdate').mockResolvedValue({
      _id: new Types.ObjectId(),
      userId,
      organizationId: orgId,
      role: OrgRole.OWNER,
    } as any);

    const result = await AuthService.findOrCreateUser({
      githubId: 91827364,
      githubUsername: 'new-owner',
      displayName: 'New Owner',
      accessToken: 'gho_first_login_secret_token_value',
      tokenScope: 'read:user user:email public_repo',
    });

    expect(userUpdateSpy).toHaveBeenCalledTimes(1);
    const sentSet = userUpdateSpy.mock.calls[0][1] as any;
    expect(sentSet.$set.githubTokenEncrypted).toBeTruthy();
    expect(sentSet.$set.githubTokenIv).toBeTruthy();
    expect(sentSet.$set.githubTokenAuthTag).toBeTruthy();
    expect(sentSet.$set.githubTokenEncrypted).not.toContain('gho_first_login_secret_token_value');

    expect(orgCreateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ ownerId: userId, isDefault: true })
    );
    expect(membershipSpy).toHaveBeenCalledWith(
      { userId, organizationId: orgId },
      { $setOnInsert: { role: OrgRole.OWNER } },
      { upsert: true, new: true }
    );
    expect(result.githubUsername).toBe('new-owner');

    // Immediate decryption works without requiring a second login
    vi.spyOn(User, 'findById').mockReturnValue({
      select: vi.fn().mockResolvedValue(userDoc),
    } as any);
    const decrypted = await AuthService.getGitHubAccessTokenForUser(userId.toString());
    expect(decrypted).toBe('gho_first_login_secret_token_value');
  });

  it('atomically rotates refresh tokens via O(1) indexed hash lookup and revokes token family on reuse', async () => {
    const rawOld = 'old-opaque-refresh-token-value-1234567890';
    const expectedHash = hashOpaqueToken(rawOld);
    const userId = new Types.ObjectId();

    // First rotation succeeds atomically
    const rotateSpy = vi.spyOn(RefreshToken, 'findOneAndUpdate').mockResolvedValueOnce({
      _id: new Types.ObjectId(),
      userId,
      familyId: 'fam-1',
      tokenHash: expectedHash,
      revokedAt: null,
    } as any);

    vi.spyOn(User, 'findById').mockResolvedValueOnce({
      _id: userId,
      githubId: 48291736,
      githubUsername: 'owner',
      displayName: 'Owner',
    } as any);
    vi.spyOn(RefreshToken, 'create').mockResolvedValueOnce({} as any);

    const rotated = await AuthService.rotateRefreshToken(rawOld);
    expect(rotateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ tokenHash: expectedHash, revokedAt: null }),
      expect.objectContaining({ $set: expect.any(Object) }),
      { new: false }
    );
    expect(rotated?.accessToken).toBeTruthy();
    expect(rotated?.refreshToken).toBeTruthy();
    expect(rotated?.refreshToken).not.toBe(rawOld);

    // Reusing the already-revoked token triggers family-wide revocation
    rotateSpy.mockResolvedValueOnce(null);
    vi.spyOn(RefreshToken, 'findOne').mockResolvedValueOnce({
      _id: new Types.ObjectId(),
      familyId: 'fam-1',
      revokedAt: new Date(),
    } as any);
    const revokeFamilySpy = vi
      .spyOn(RefreshToken, 'updateMany')
      .mockResolvedValueOnce({ modifiedCount: 1 } as any);

    const reused = await AuthService.rotateRefreshToken(rawOld);
    expect(reused).toBeNull();
    expect(revokeFamilySpy).toHaveBeenCalledWith(
      { familyId: 'fam-1', revokedAt: null },
      expect.objectContaining({ $set: expect.any(Object) })
    );
  });

  it('rejects conflicting organization/repository IDs and enforces OWNER vs MEMBER vs unrelated user RBAC', async () => {
    const ownerId = new Types.ObjectId().toString();
    const memberId = new Types.ObjectId().toString();
    const outsiderId = new Types.ObjectId().toString();
    const orgA = new Types.ObjectId().toString();
    const orgB = new Types.ObjectId().toString();
    const repoB = new Types.ObjectId().toString();

    // Conflicting organizationId in path vs body -> 400
    const conflictRes = await request(app)
      .patch(`/api/organizations/${orgA}`)
      .set('Authorization', `Bearer ${signTestToken(ownerId)}`)
      .send({ organizationId: orgB, staleThresholdHours: 24 });
    expect(conflictRes.status).toBe(400);
    expect(conflictRes.body.error).toContain('Conflicting organization');

    // Cross-tenant repositoryId in query vs orgA -> 403
    vi.spyOn(Repository, 'findById').mockResolvedValueOnce({
      _id: new Types.ObjectId(repoB),
      organizationId: new Types.ObjectId(orgB),
    } as any);
    const crossTenantRes = await request(app)
      .get(`/api/pull-requests?organizationId=${orgA}&repositoryId=${repoB}`)
      .set('Authorization', `Bearer ${signTestToken(ownerId)}`);
    expect(crossTenantRes.status).toBe(403);

    // MEMBER attempting OWNER-only settings PATCH -> 403
    vi.spyOn(Membership, 'findOne').mockResolvedValueOnce({
      role: OrgRole.MEMBER,
    } as any);
    const memberPatchRes = await request(app)
      .patch(`/api/organizations/${orgA}`)
      .set('Authorization', `Bearer ${signTestToken(memberId)}`)
      .send({ staleThresholdHours: 12 });
    expect(memberPatchRes.status).toBe(403);

    // Unrelated user attempting to view org -> 403
    vi.spyOn(Membership, 'findOne').mockResolvedValueOnce(null);
    const outsiderRes = await request(app)
      .get(`/api/organizations/${orgA}`)
      .set('Authorization', `Bearer ${signTestToken(outsiderId)}`);
    expect(outsiderRes.status).toBe(403);

    // OWNER attempting valid update -> 200
    const orgDoc = {
      _id: new Types.ObjectId(orgA),
      name: 'Fenil Org',
      ownerId: new Types.ObjectId(ownerId),
      staleThresholdHours: 48,
      updatedAt: new Date(),
      save: vi.fn().mockResolvedValue(undefined),
    };
    vi.spyOn(Membership, 'findOne').mockResolvedValueOnce({ role: OrgRole.OWNER } as any);
    vi.spyOn(Organization, 'findById').mockResolvedValueOnce(orgDoc as any);
    const ownerPatchRes = await request(app)
      .patch(`/api/organizations/${orgA}`)
      .set('Authorization', `Bearer ${signTestToken(ownerId)}`)
      .send({ staleThresholdHours: 24 });
    expect(ownerPatchRes.status).toBe(200);
    expect(ownerPatchRes.body.staleThresholdHours).toBe(24);
  });

  it('supports state=all, pagination, search, and stale filters on /api/pull-requests', async () => {
    const ownerId = new Types.ObjectId().toString();
    const orgId = new Types.ObjectId();
    const repoId = new Types.ObjectId();

    vi.spyOn(Membership, 'findOne').mockResolvedValue({ role: OrgRole.OWNER } as any);
    vi.spyOn(Organization, 'findById').mockResolvedValue({
      _id: orgId,
      staleThresholdHours: 48,
    } as any);
    vi.spyOn(Repository, 'find').mockResolvedValue([
      { _id: repoId, name: 'demo', fullName: 'owner/demo', organizationId: orgId },
    ] as any);

    const fakePr = {
      _id: new Types.ObjectId(),
      githubPrId: 123,
      repositoryId: repoId,
      number: 7,
      title: 'Merged PR for pagination check',
      url: 'https://github.com/owner/demo/pull/7',
      author: { githubUsername: 'octocat' },
      state: PRState.MERGED,
      draft: false,
      openedAt: new Date('2026-10-01T10:00:00Z'),
      updatedAt: new Date('2026-10-01T12:00:00Z'),
      firstReviewAt: new Date('2026-10-01T11:30:00Z'),
      mergedAt: new Date('2026-10-01T12:00:00Z'),
      closedAt: new Date('2026-10-01T12:00:00Z'),
      reviewers: ['reviewer1'],
      reviewStatus: ReviewStatus.MERGED,
      isStale: false,
      timeToFirstReviewMinutes: 90,
      latestReviewState: 'APPROVED',
    };

    const findSpy = vi.spyOn(PullRequest, 'find').mockReturnValue({
      sort: vi.fn().mockReturnThis(),
      skip: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      lean: vi.fn().mockResolvedValue([fakePr]),
    } as any);
    vi.spyOn(PullRequest, 'countDocuments').mockResolvedValue(42);

    const res = await request(app)
      .get(`/api/pull-requests?organizationId=${orgId.toString()}&state=all&page=2&limit=10&search=pagination`)
      .set('Authorization', `Bearer ${signTestToken(ownerId)}`);

    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].state).toBe('merged');
    expect(res.body.data[0].timeToFirstReviewMinutes).toBe(90);
    expect(res.body.pagination).toEqual({
      page: 2,
      limit: 10,
      total: 42,
      totalPages: 5,
    });
    // Ensure state=all did NOT restrict the MongoDB filter to state='open'
    const filterUsed = JSON.stringify(findSpy.mock.calls[0][0]);
    expect(filterUsed).not.toContain('"state":"open"');
  });

  it('reclaims FAILED webhook deliveries for safe retry and marks PROCESSED deliveries as durable duplicates', async () => {
    const repoId = new Types.ObjectId();
    const deliveryId = 'deliv-retry-1';

    // Simulate unique index conflict on insert
    vi.spyOn(WebhookEvent, 'create').mockRejectedValueOnce({ code: 11000 });
    vi.spyOn(WebhookEvent, 'findOne').mockResolvedValueOnce({
      _id: new Types.ObjectId(),
      processingStatus: 'failed',
    } as any);
    vi.spyOn(WebhookEvent, 'findOneAndUpdate').mockResolvedValueOnce({
      _id: new Types.ObjectId(),
      processingStatus: 'pending',
      attempts: 2,
    } as any);

    const retryClaim = await WebhookPersistenceService.claimDelivery({
      repositoryId: repoId,
      deliveryId,
      eventType: 'pull_request',
      action: 'opened',
      payloadSummary: {},
    });
    expect(retryClaim.outcome).toBe('claimed');

    // Once processed, a replay is durably deduplicated even after Redis expiry
    vi.spyOn(WebhookEvent, 'create').mockRejectedValueOnce({ code: 11000 });
    vi.spyOn(WebhookEvent, 'findOne').mockResolvedValueOnce({
      _id: new Types.ObjectId(),
      processingStatus: 'processed',
    } as any);

    const dupClaim = await WebhookPersistenceService.claimDelivery({
      repositoryId: repoId,
      deliveryId,
      eventType: 'pull_request',
      action: 'opened',
      payloadSummary: {},
    });
    expect(dupClaim.outcome).toBe('duplicate');
  });

  it('never leaks mongoose internals or invalid cast errors on malformed IDs', async () => {
    const res = await request(app)
      .get('/api/pull-requests/not-a-valid-object-id')
      .set('Authorization', `Bearer ${signTestToken(new Types.ObjectId().toString())}`);
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('Invalid');
    expect(mongoose.isValidObjectId('not-a-valid-object-id')).toBe(false);
  });
});
