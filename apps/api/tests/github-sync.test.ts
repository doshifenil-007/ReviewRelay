import { describe, it, expect, vi, beforeEach } from 'vitest';
import axios from 'axios';
import { Types } from 'mongoose';
import { PRState, ReviewStatus } from '@reviewrelay/shared';
import { Organization } from '../src/models/Organization';
import { Repository } from '../src/models/Repository';
import { PullRequest } from '../src/models/PullRequest';
import { GitHubService } from '../src/services/github.service';

vi.mock('axios', () => ({
  default: {
    get: vi.fn(),
    isAxiosError: (err: any) => Boolean(err?.isAxiosError),
  },
}));

describe('GitHubService.syncConnectedRepositories', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
  });

  it('imports review history, computes exact 90m TTFR, and preserves existing webhook events without duplication', async () => {
    const orgId = new Types.ObjectId();
    const repoId = new Types.ObjectId();

    vi.spyOn(Organization, 'findById').mockResolvedValueOnce({
      _id: orgId,
      staleThresholdHours: 48,
    } as any);

    vi.spyOn(Repository, 'find').mockResolvedValueOnce([
      { _id: repoId, organizationId: orgId, fullName: 'owner/demo-repo', githubRepositoryId: 1001 },
    ] as any);
    vi.spyOn(Repository, 'updateOne').mockReturnValue({
      exec: vi.fn().mockResolvedValue({}),
    } as any);

    // Existing PR already updated by a webhook with reviewId 5001 at 11:30 UTC
    const existingPr = {
      _id: new Types.ObjectId(),
      repositoryId: repoId,
      number: 1,
      openedAt: new Date('2026-10-01T10:00:00.000Z'),
      updatedAt: new Date('2026-10-01T12:30:00.000Z'), // newer than GitHub snapshot!
      firstReviewAt: new Date('2026-10-01T11:30:00.000Z'),
      latestReviewState: 'APPROVED',
      reviewers: ['reviewer1'],
      timeline: [
        {
          eventType: 'approved',
          timestamp: '2026-10-01T11:30:00.000Z',
          actor: { githubUsername: 'reviewer1' },
          details: { state: 'APPROVED', reviewId: 5001 },
        },
        {
          eventType: 'synchronize',
          timestamp: '2026-10-01T12:30:00.000Z',
          actor: { githubUsername: 'author1' },
          details: { before: 'aaa', after: 'bbb' },
        },
      ],
    };

    vi.spyOn(PullRequest, 'findOne').mockResolvedValueOnce(existingPr as any);
    const upsertSpy = vi.spyOn(PullRequest, 'findOneAndUpdate').mockResolvedValueOnce({} as any);

    vi.mocked(axios.get)
      // Pull requests response
      .mockResolvedValueOnce({
        data: [
          {
            id: 777,
            number: 1,
            title: '90m TTFR PR',
            html_url: 'https://github.com/owner/demo-repo/pull/1',
            state: 'open',
            draft: false,
            created_at: '2026-10-01T10:00:00.000Z',
            updated_at: '2026-10-01T11:45:00.000Z', // older than webhook updatedAt
            user: { login: 'author1' },
            requested_reviewers: [{ login: 'reviewer2' }],
          },
        ],
        headers: { 'x-ratelimit-remaining': '4950' },
      })
      // Reviews response
      .mockResolvedValueOnce({
        data: [
          {
            id: 5001,
            state: 'APPROVED',
            submitted_at: '2026-10-01T11:30:00.000Z',
            user: { login: 'reviewer1' },
          },
        ],
        headers: { 'x-ratelimit-remaining': '4949' },
      });

    const result = await GitHubService.syncConnectedRepositories({
      accessToken: 'gho_token',
      organizationId: orgId.toString(),
    });

    expect(result.repositoriesSynced).toBe(1);
    expect(result.repositoriesFailed).toBe(0);
    expect(result.pullRequestsSynced).toBe(1);
    expect(result.reviewsSynced).toBe(1);
    expect(result.partial).toBe(false);
    expect(result.rateLimitRemaining).toBe(4949);

    const savedSet = (upsertSpy.mock.calls[0][1] as any).$set;
    expect(savedSet.timeToFirstReviewMinutes).toBe(90);
    expect(savedSet.firstReviewAt.toISOString()).toBe('2026-10-01T11:30:00.000Z');
    expect(savedSet.reviewStatus).toBe(ReviewStatus.APPROVED);
    expect(savedSet.state).toBe(PRState.OPEN);
    expect(savedSet.updatedAt.toISOString()).toBe('2026-10-01T12:30:00.000Z');
    expect(savedSet.reviewers).toEqual(expect.arrayContaining(['reviewer1', 'reviewer2']));
    // Review 5001 must NOT be duplicated, and webhook synchronize event must be preserved
    expect(savedSet.timeline.filter((e: any) => e.details?.reviewId === 5001)).toHaveLength(1);
    expect(savedSet.timeline.some((e: any) => e.eventType === 'synchronize')).toBe(true);
  });

  it('reports partial failure and halts immediately on GitHub API rate limit (429/403)', async () => {
    const orgId = new Types.ObjectId();

    vi.spyOn(Organization, 'findById').mockResolvedValueOnce({
      _id: orgId,
      staleThresholdHours: 48,
    } as any);

    vi.spyOn(Repository, 'find').mockResolvedValueOnce([
      { _id: new Types.ObjectId(), organizationId: orgId, fullName: 'owner/repo-1' },
      { _id: new Types.ObjectId(), organizationId: orgId, fullName: 'owner/repo-2' },
    ] as any);

    vi.mocked(axios.get).mockRejectedValueOnce({
      isAxiosError: true,
      response: {
        status: 403,
        headers: { 'x-ratelimit-remaining': '0', 'retry-after': '120' },
        data: { message: 'API rate limit exceeded' },
      },
    });

    const result = await GitHubService.syncConnectedRepositories({
      accessToken: 'gho_token',
      organizationId: orgId.toString(),
    });

    expect(result.partial).toBe(true);
    expect(result.repositoriesSynced).toBe(0);
    expect(result.repositoriesFailed).toBe(1);
    expect(result.errors[0].reason).toContain('rate limit');
    // Must stop immediately instead of hammering repo-2
    expect(axios.get).toHaveBeenCalledTimes(1);
  });
});
