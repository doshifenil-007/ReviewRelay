import axios, { AxiosError } from 'axios';
import { Types } from 'mongoose';
import { PRState, ReviewStatus, ISyncResult, ITimelineEvent } from '@reviewrelay/shared';
import { Repository, IRepositoryDocument } from '../models/Repository';
import { PullRequest } from '../models/PullRequest';
import { Organization } from '../models/Organization';
import { config } from '../config/env';
import { MetricsService } from './metrics.service';
import { appendUniqueTimelineEvent } from './event-processor.service';

export interface GitHubRepo {
  id: number;
  name: string;
  full_name: string;
  private?: boolean;
  owner: {
    login: string;
  };
}

export interface GitHubPullRequest {
  id: number;
  number: number;
  title: string;
  html_url: string;
  state: 'open' | 'closed';
  draft: boolean;
  created_at: string;
  updated_at: string;
  closed_at?: string | null;
  merged_at?: string | null;
  user?: {
    login: string;
    avatar_url?: string;
  };
  requested_reviewers?: Array<{
    login: string;
  }>;
}

export interface GitHubPullRequestReview {
  id: number;
  state: 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' | 'DISMISSED' | 'PENDING' | string;
  submitted_at?: string | null;
  user?: {
    login: string;
    avatar_url?: string;
  };
}

const SAFE_REPO_FULL_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function assertSafeRepoFullName(fullName: string): void {
  if (!SAFE_REPO_FULL_NAME.test(fullName) || fullName.includes('..')) {
    const err = new Error('Invalid GitHub repository name format') as Error & { status?: number };
    err.status = 400;
    throw err;
  }
}

function extractRateLimitRemaining(headers: Record<string, any> | undefined): number | null {
  if (!headers) return null;
  const val = headers['x-ratelimit-remaining'];
  if (val === undefined || val === null) return null;
  const parsed = Number(val);
  return Number.isFinite(parsed) ? parsed : null;
}

function formatGitHubError(err: unknown): { message: string; isRateLimit: boolean; status?: number } {
  if (!axios.isAxiosError(err)) {
    return {
      message: err instanceof Error ? err.message : 'GitHub request failed',
      isRateLimit: false,
    };
  }
  const axiosErr = err as AxiosError<any>;
  const status = axiosErr.response?.status;
  const headers = axiosErr.response?.headers || {};
  const remaining = extractRateLimitRemaining(headers);
  const isRateLimit = status === 429 || (status === 403 && remaining === 0);

  if (isRateLimit) {
    const resetHeader = headers['x-ratelimit-reset'];
    const retryAfter = headers['retry-after'];
    const hint = retryAfter
      ? `Retry after ${retryAfter}s.`
      : resetHeader
      ? `Resets at ${new Date(Number(resetHeader) * 1000).toISOString()}.`
      : 'Please retry shortly.';
    return {
      message: `GitHub API rate limit reached. ${hint}`,
      isRateLimit: true,
      status,
    };
  }

  if (axiosErr.code === 'ECONNABORTED' || axiosErr.code === 'ETIMEDOUT') {
    return {
      message: 'GitHub API request timed out.',
      isRateLimit: false,
      status: 504,
    };
  }

  const ghMsg = axiosErr.response?.data?.message || axiosErr.message;
  return {
    message: `GitHub API error${status ? ` (${status})` : ''}: ${ghMsg}`,
    isRateLimit: false,
    status,
  };
}

export class GitHubService {
  private static readonly perPage = 100;
  private static readonly maxPages = 10;

  private static authHeaders(accessToken: string) {
    return {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'ReviewRelay-App',
    };
  }

  private static async fetchPaginated<T>(
    accessToken: string,
    url: string,
    params: Record<string, string | number> = {}
  ): Promise<{ items: T[]; rateLimitRemaining: number | null }> {
    const results: T[] = [];
    let page = 1;
    let rateLimitRemaining: number | null = null;

    while (page <= this.maxPages) {
      const response = await axios.get<T[]>(url, {
        headers: this.authHeaders(accessToken),
        timeout: config.github.apiTimeoutMs,
        params: {
          ...params,
          per_page: this.perPage,
          page,
        },
      });

      rateLimitRemaining = extractRateLimitRemaining(response.headers);
      const data = response.data || [];
      results.push(...data);

      if (data.length < this.perPage) {
        break;
      }

      page += 1;
    }

    return { items: results, rateLimitRemaining };
  }

  public static async fetchAccessibleRepositories(accessToken: string): Promise<GitHubRepo[]> {
    const { items } = await this.fetchPaginated<GitHubRepo>(
      accessToken,
      'https://api.github.com/user/repos',
      {
        affiliation: 'owner,collaborator,organization_member',
        sort: 'updated',
        direction: 'desc',
      }
    );
    return items;
  }

  /**
   * Verifies that the authenticated user's GitHub OAuth grant can access the specified
   * repository and returns canonical metadata directly from GitHub.
   */
  public static async verifyRepositoryAccess(
    accessToken: string,
    githubRepositoryId: number
  ): Promise<GitHubRepo> {
    try {
      const response = await axios.get<GitHubRepo>(
        `https://api.github.com/repositories/${githubRepositoryId}`,
        {
          headers: this.authHeaders(accessToken),
          timeout: config.github.apiTimeoutMs,
        }
      );

      const repo = response.data;
      if (!repo || typeof repo.id !== 'number' || !repo.full_name || !repo.owner?.login) {
        const err = new Error('GitHub returned invalid repository metadata') as Error & { status?: number };
        err.status = 502;
        throw err;
      }
      return repo;
    } catch (err) {
      const formatted = formatGitHubError(err);
      const wrapped = new Error(formatted.message) as Error & { status?: number };
      wrapped.status = formatted.status === 404 || formatted.status === 403 ? 403 : formatted.status || 502;
      throw wrapped;
    }
  }

  public static async fetchPullRequests(
    accessToken: string,
    fullName: string,
    state: 'open' | 'closed' | 'all' = 'all'
  ): Promise<{ items: GitHubPullRequest[]; rateLimitRemaining: number | null }> {
    assertSafeRepoFullName(fullName);
    return this.fetchPaginated<GitHubPullRequest>(
      accessToken,
      `https://api.github.com/repos/${fullName}/pulls`,
      { state, sort: 'updated', direction: 'desc' }
    );
  }

  public static async fetchPullRequestReviews(
    accessToken: string,
    fullName: string,
    prNumber: number
  ): Promise<{ items: GitHubPullRequestReview[]; rateLimitRemaining: number | null }> {
    assertSafeRepoFullName(fullName);
    if (!Number.isSafeInteger(prNumber) || prNumber <= 0) {
      throw new Error('Invalid pull request number');
    }
    return this.fetchPaginated<GitHubPullRequestReview>(
      accessToken,
      `https://api.github.com/repos/${fullName}/pulls/${prNumber}/reviews`
    );
  }

  /**
   * Syncs ONLY explicitly connected repositories in the organization (optionally filtered
   * to specific repositoryIds or githubRepositoryIds selected by the owner).
   * Never bulk-imports every accessible private repository by default.
   * Imports review history and merges carefully so subsequent webhook updates are preserved.
   */
  public static async syncConnectedRepositories(params: {
    accessToken: string;
    organizationId: string;
    repositoryIds?: string[];
    githubRepositoryIds?: number[];
  }): Promise<ISyncResult> {
    const organization = await Organization.findById(params.organizationId);
    if (!organization) {
      const err = new Error('Organization not found') as Error & { status?: number };
      err.status = 404;
      throw err;
    }

    const repoFilter: Record<string, unknown> = {
      organizationId: new Types.ObjectId(params.organizationId),
    };
    if (params.repositoryIds && params.repositoryIds.length > 0) {
      repoFilter._id = { $in: params.repositoryIds.map((id) => new Types.ObjectId(id)) };
    }
    if (params.githubRepositoryIds && params.githubRepositoryIds.length > 0) {
      repoFilter.githubRepositoryId = { $in: params.githubRepositoryIds };
    }

    const repos: IRepositoryDocument[] = await Repository.find(repoFilter);
    const staleThreshold = organization.staleThresholdHours ?? 48;

    let repositoriesSynced = 0;
    let repositoriesFailed = 0;
    let pullRequestsSynced = 0;
    let reviewsSynced = 0;
    let rateLimitRemaining: number | null = null;
    const errors: Array<{ fullName: string; reason: string }> = [];

    for (const repo of repos) {
      try {
        const prResult = await this.fetchPullRequests(params.accessToken, repo.fullName, 'all');
        rateLimitRemaining = prResult.rateLimitRemaining ?? rateLimitRemaining;

        for (const ghPr of prResult.items) {
          const prState = ghPr.merged_at
            ? PRState.MERGED
            : ghPr.state === 'closed'
            ? PRState.CLOSED
            : PRState.OPEN;
          const openedAt = new Date(ghPr.created_at);
          const updatedAt = ghPr.updated_at ? new Date(ghPr.updated_at) : new Date();

          const existing = await PullRequest.findOne({
            repositoryId: repo._id,
            number: ghPr.number,
          });

          // Fetch review history for accurate first-review time and timeline
          const reviewsResult = await this.fetchPullRequestReviews(
            params.accessToken,
            repo.fullName,
            ghPr.number
          );
          rateLimitRemaining = reviewsResult.rateLimitRemaining ?? rateLimitRemaining;

          const submittedReviews = reviewsResult.items
            .filter((r) => Boolean(r.submitted_at) && r.state !== 'PENDING')
            .sort(
              (a, b) =>
                new Date(a.submitted_at!).getTime() - new Date(b.submitted_at!).getTime()
            );

          reviewsSynced += submittedReviews.length;

          // Merge timeline without duplicates and preserve existing webhook events
          let timeline: ITimelineEvent[] = existing?.timeline ? [...existing.timeline] : [];
          timeline = appendUniqueTimelineEvent(timeline, {
            eventType: 'opened',
            timestamp: openedAt.toISOString(),
            actor: {
              githubUsername: ghPr.user?.login || 'unknown',
              avatarUrl: ghPr.user?.avatar_url,
            },
            details: { draft: Boolean(ghPr.draft) },
          });

          const reviewersSet = new Set<string>(existing?.reviewers || []);
          for (const reqReviewer of ghPr.requested_reviewers || []) {
            if (reqReviewer.login) reviewersSet.add(reqReviewer.login);
          }

          let firstReviewAt: Date | null = existing?.firstReviewAt
            ? new Date(existing.firstReviewAt)
            : null;
          let latestReviewState: 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' | null =
            existing?.latestReviewState ?? null;

          for (const review of submittedReviews) {
            const submittedAt = new Date(review.submitted_at!);
            if (review.user?.login) reviewersSet.add(review.user.login);

            if (!firstReviewAt || submittedAt.getTime() < firstReviewAt.getTime()) {
              firstReviewAt = submittedAt;
            }

            const normalizedState = (review.state || '').toUpperCase();
            if (
              normalizedState === 'APPROVED' ||
              normalizedState === 'CHANGES_REQUESTED' ||
              normalizedState === 'COMMENTED'
            ) {
              latestReviewState = normalizedState;
            }

            timeline = appendUniqueTimelineEvent(timeline, {
              eventType:
                normalizedState === 'APPROVED'
                  ? 'approved'
                  : normalizedState === 'CHANGES_REQUESTED'
                  ? 'changes_requested'
                  : 'review_submitted',
              timestamp: submittedAt.toISOString(),
              actor: {
                githubUsername: review.user?.login || 'unknown',
                avatarUrl: review.user?.avatar_url,
              },
              details: {
                state: normalizedState,
                reviewId: review.id,
              },
            });
          }

          if (ghPr.merged_at) {
            timeline = appendUniqueTimelineEvent(timeline, {
              eventType: 'merged',
              timestamp: new Date(ghPr.merged_at).toISOString(),
              actor: { githubUsername: ghPr.user?.login || 'unknown' },
              details: { merged: true },
            });
          } else if (ghPr.closed_at && prState === PRState.CLOSED) {
            timeline = appendUniqueTimelineEvent(timeline, {
              eventType: 'closed',
              timestamp: new Date(ghPr.closed_at).toISOString(),
              actor: { githubUsername: ghPr.user?.login || 'unknown' },
              details: { merged: false },
            });
          }

          const timeToFirstReviewMinutes = firstReviewAt
            ? MetricsService.calculateTimeToFirstReview(openedAt, firstReviewAt).minutes
            : null;

          const isStale = MetricsService.calculateIsStale({
            state: prState,
            draft: Boolean(ghPr.draft),
            openedAt,
            firstReviewAt,
            staleThresholdHours: staleThreshold,
          });

          let reviewStatus: ReviewStatus;
          if (prState === PRState.MERGED) {
            reviewStatus = ReviewStatus.MERGED;
          } else if (prState === PRState.CLOSED) {
            reviewStatus = ReviewStatus.CLOSED;
          } else if (latestReviewState === 'APPROVED') {
            reviewStatus = ReviewStatus.APPROVED;
          } else if (latestReviewState === 'CHANGES_REQUESTED') {
            reviewStatus = ReviewStatus.CHANGES_REQUESTED;
          } else if (firstReviewAt) {
            reviewStatus = ReviewStatus.REVIEWED;
          } else if (isStale) {
            reviewStatus = ReviewStatus.STALE;
          } else if (ghPr.draft) {
            reviewStatus = ReviewStatus.HEALTHY;
          } else {
            reviewStatus = ReviewStatus.WAITING;
          }

          // Preserve newer local webhook timestamp if webhooks updated this PR after GitHub snapshot
          const finalUpdatedAt =
            existing && existing.updatedAt && existing.updatedAt.getTime() > updatedAt.getTime()
              ? existing.updatedAt
              : updatedAt;

          await PullRequest.findOneAndUpdate(
            { repositoryId: repo._id, number: ghPr.number },
            {
              $set: {
                githubPrId: ghPr.id,
                repositoryId: repo._id,
                number: ghPr.number,
                title: ghPr.title,
                url: ghPr.html_url,
                author: {
                  githubUsername: ghPr.user?.login || 'unknown',
                  avatarUrl: ghPr.user?.avatar_url,
                },
                state: prState,
                draft: Boolean(ghPr.draft),
                openedAt,
                updatedAt: finalUpdatedAt,
                firstReviewAt,
                closedAt: ghPr.closed_at ? new Date(ghPr.closed_at) : null,
                mergedAt: ghPr.merged_at ? new Date(ghPr.merged_at) : null,
                reviewers: Array.from(reviewersSet),
                reviewStatus,
                isStale,
                timeToFirstReviewMinutes,
                timeline,
                latestReviewState,
              },
            },
            { upsert: true, new: true, setDefaultsOnInsert: true }
          );

          pullRequestsSynced += 1;
        }

        await Repository.updateOne(
          { _id: repo._id },
          { $set: { lastSyncedAt: new Date() } }
        ).exec();

        repositoriesSynced += 1;
      } catch (err) {
        const formatted = formatGitHubError(err);
        repositoriesFailed += 1;
        errors.push({ fullName: repo.fullName, reason: formatted.message });
        if (formatted.isRateLimit) {
          // Stop further requests immediately when rate-limited
          break;
        }
      }
    }

    return {
      repositoriesSynced,
      repositoriesFailed,
      pullRequestsSynced,
      reviewsSynced,
      errors,
      rateLimitRemaining,
      partial: repositoriesFailed > 0,
    };
  }
}
