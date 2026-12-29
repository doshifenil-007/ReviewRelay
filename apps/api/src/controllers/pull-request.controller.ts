import { Request, Response, NextFunction } from 'express';
import { Types } from 'mongoose';
import { PRState, ReviewStatus, PrQuerySchema } from '@reviewrelay/shared';
import { PullRequest } from '../models/PullRequest';
import { Repository } from '../models/Repository';
import { Organization } from '../models/Organization';
import { MetricsService } from '../services/metrics.service';

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildStaleClause(staleThresholdHours: number) {
  const cutoff = new Date(Date.now() - staleThresholdHours * 60 * 60 * 1000);
  return {
    state: PRState.OPEN,
    draft: false,
    firstReviewAt: null,
    openedAt: { $lt: cutoff },
  };
}

export class PullRequestController {
  private static async executePrQuery(params: {
    repoIds: Types.ObjectId[];
    repoMap: Map<string, { id: string; name: string; fullName: string }>;
    staleThresholdHours: number;
    query: ReturnType<typeof PrQuerySchema.parse>;
  }) {
    const { repoIds, repoMap, staleThresholdHours, query } = params;
    const andClauses: any[] = [{ repositoryId: { $in: repoIds } }];

    const wantStaleOnly = query.staleOnly === 'true' || query.isStale === 'true';
    const wantNonStaleOnly = query.isStale === 'false';

    if (query.state && query.state !== 'all' && !wantStaleOnly) {
      andClauses.push({ state: query.state });
    }

    if (wantStaleOnly) {
      andClauses.push(buildStaleClause(staleThresholdHours));
    } else if (wantNonStaleOnly) {
      const staleCutoff = new Date(Date.now() - staleThresholdHours * 60 * 60 * 1000);
      andClauses.push({
        $or: [
          { state: { $ne: PRState.OPEN } },
          { draft: true },
          { firstReviewAt: { $ne: null } },
          { openedAt: { $gte: staleCutoff } },
        ],
      });
    }

    if (query.search && query.search.trim().length > 0) {
      const safePattern = escapeRegex(query.search.trim());
      const numericSearch = Number(query.search.trim());
      const orClauses: any[] = [
        { title: { $regex: safePattern, $options: 'i' } },
        { 'author.githubUsername': { $regex: safePattern, $options: 'i' } },
      ];
      if (Number.isSafeInteger(numericSearch) && numericSearch > 0) {
        orClauses.push({ number: numericSearch });
      }
      andClauses.push({ $or: orClauses });
    }

    const filter = andClauses.length === 1 ? andClauses[0] : { $and: andClauses };
    const page = query.page || 1;
    const limit = query.limit || 25;
    const skip = (page - 1) * limit;

    const [prs, total] = await Promise.all([
      PullRequest.find(filter)
        .sort({ updatedAt: -1, openedAt: 1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      PullRequest.countDocuments(filter),
    ]);

    const mappedPrs = prs.map((pr: any) => {
      const repo = repoMap.get(pr.repositoryId.toString());
      const isStale = MetricsService.calculateIsStale({
        state: pr.state,
        draft: pr.draft,
        openedAt: pr.openedAt,
        firstReviewAt: pr.firstReviewAt,
        staleThresholdHours,
      });

      return {
        id: pr._id.toString(),
        githubPrId: pr.githubPrId,
        repositoryId: pr.repositoryId.toString(),
        repository: repo || {
          id: pr.repositoryId.toString(),
          name: 'repo',
          fullName: 'org/repo',
        },
        number: pr.number,
        title: pr.title,
        url: pr.url,
        author: pr.author,
        state: pr.state,
        draft: pr.draft,
        openedAt: new Date(pr.openedAt).toISOString(),
        updatedAt: new Date(pr.updatedAt).toISOString(),
        firstReviewAt: pr.firstReviewAt ? new Date(pr.firstReviewAt).toISOString() : null,
        closedAt: pr.closedAt ? new Date(pr.closedAt).toISOString() : null,
        mergedAt: pr.mergedAt ? new Date(pr.mergedAt).toISOString() : null,
        reviewers: pr.reviewers || [],
        reviewStatus: isStale ? ReviewStatus.STALE : pr.reviewStatus,
        isStale,
        timeToFirstReviewMinutes: pr.timeToFirstReviewMinutes ?? null,
        latestReviewState: pr.latestReviewState ?? null,
      };
    });

    return {
      data: mappedPrs,
      pagination: {
        page,
        limit,
        total,
        totalPages: total === 0 ? 0 : Math.ceil(total / limit),
      },
    };
  }

  public static async listRepositoryPrs(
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

      const query = PrQuerySchema.parse(req.query);
      const org = await Organization.findById(repo.organizationId);
      const staleThreshold = org?.staleThresholdHours ?? 48;

      const repoMap = new Map([
        [repo._id.toString(), { id: repo._id.toString(), name: repo.name, fullName: repo.fullName }],
      ]);

      const result = await PullRequestController.executePrQuery({
        repoIds: [repo._id],
        repoMap,
        staleThresholdHours: staleThreshold,
        query,
      });

      res.json(result);
    } catch (err) {
      next(err);
    }
  }

  public static async getPrDetails(
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    try {
      const prId = req.params.id;
      if (!Types.ObjectId.isValid(prId)) {
        res.status(400).json({ error: 'Invalid PR ID' });
        return;
      }

      const pr = await PullRequest.findById(prId);
      if (!pr || !req.repository || pr.repositoryId.toString() !== req.repository._id.toString()) {
        res.status(404).json({ error: 'Pull request not found' });
        return;
      }

      const repo = req.repository;
      const org = await Organization.findById(repo.organizationId);
      const staleThreshold = org?.staleThresholdHours ?? 48;

      const isStale = MetricsService.calculateIsStale({
        state: pr.state,
        draft: pr.draft,
        openedAt: pr.openedAt,
        firstReviewAt: pr.firstReviewAt,
        staleThresholdHours: staleThreshold,
      });

      const now = Date.now();
      const openTime = new Date(pr.openedAt).getTime();
      const endTime = pr.mergedAt
        ? new Date(pr.mergedAt).getTime()
        : pr.closedAt
        ? new Date(pr.closedAt).getTime()
        : now;

      const lifetimeMinutes = Math.max(0, Math.round((endTime - openTime) / (1000 * 60)));
      const currentWaitingMinutes =
        pr.state === PRState.OPEN && !pr.firstReviewAt
          ? Math.max(0, Math.round((now - openTime) / (1000 * 60)))
          : 0;

      res.json({
        id: pr._id.toString(),
        githubPrId: pr.githubPrId,
        repositoryId: repo._id.toString(),
        repository: {
          id: repo._id.toString(),
          name: repo.name,
          fullName: repo.fullName,
        },
        number: pr.number,
        title: pr.title,
        url: pr.url,
        author: pr.author,
        state: pr.state,
        draft: pr.draft,
        openedAt: pr.openedAt.toISOString(),
        updatedAt: pr.updatedAt.toISOString(),
        firstReviewAt: pr.firstReviewAt ? pr.firstReviewAt.toISOString() : null,
        closedAt: pr.closedAt ? pr.closedAt.toISOString() : null,
        mergedAt: pr.mergedAt ? pr.mergedAt.toISOString() : null,
        reviewers: pr.reviewers || [],
        reviewStatus: isStale ? ReviewStatus.STALE : pr.reviewStatus,
        isStale,
        timeToFirstReviewMinutes: pr.timeToFirstReviewMinutes ?? null,
        latestReviewState: pr.latestReviewState ?? null,
        metrics: {
          lifetimeMinutes,
          currentWaitingMinutes,
          timeToFirstReviewMinutes: pr.timeToFirstReviewMinutes ?? null,
          staleThresholdHours: staleThreshold,
        },
        timeline: [...(pr.timeline || [])].sort(
          (a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime()
        ),
      });
    } catch (err) {
      next(err);
    }
  }

  public static async listOrganizationPrs(
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    try {
      const organizationId = req.organizationId;
      if (!organizationId) {
        res.status(400).json({ error: 'organizationId is required' });
        return;
      }

      const query = PrQuerySchema.parse(req.query);
      const org = await Organization.findById(organizationId);
      if (!org) {
        res.status(404).json({ error: 'Organization not found' });
        return;
      }

      const repos = req.repository
        ? [req.repository]
        : await Repository.find({ organizationId: org._id });

      const repoIds = repos.map((r) => r._id);
      const repoMap = new Map(
        repos.map((r) => [r._id.toString(), { id: r._id.toString(), name: r.name, fullName: r.fullName }])
      );

      const result = await PullRequestController.executePrQuery({
        repoIds,
        repoMap,
        staleThresholdHours: org.staleThresholdHours ?? 48,
        query,
      });

      res.json(result);
    } catch (err) {
      next(err);
    }
  }
}
