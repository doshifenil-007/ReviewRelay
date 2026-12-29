import { Request, Response, NextFunction } from 'express';
import { Types } from 'mongoose';
import { PRState, DateRangeQuerySchema } from '@reviewrelay/shared';
import { PullRequest } from '../models/PullRequest';
import { Repository } from '../models/Repository';
import { Organization } from '../models/Organization';
import { MetricsService } from '../services/metrics.service';

async function resolveTenantRepoIds(req: Request): Promise<Types.ObjectId[]> {
  if (req.repository) {
    return [req.repository._id];
  }
  const repos = await Repository.find({ organizationId: new Types.ObjectId(req.organizationId) });
  return repos.map((r) => r._id);
}

function resolveDateRange(query: ReturnType<typeof DateRangeQuerySchema.parse>) {
  const endDate = query.endDate ? new Date(query.endDate) : new Date();
  const sinceDate = query.startDate
    ? new Date(query.startDate)
    : new Date(endDate.getTime() - query.days * 24 * 60 * 60 * 1000);
  return { sinceDate, endDate, days: query.days };
}

export class AnalyticsController {
  public static async getOverview(
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    try {
      const org = await Organization.findById(req.organizationId);
      if (!org) {
        res.status(404).json({ error: 'Organization not found' });
        return;
      }

      const query = DateRangeQuerySchema.parse(req.query);
      const { sinceDate, endDate, days } = resolveDateRange(query);
      const repoIds = await resolveTenantRepoIds(req);

      const allPrs = await PullRequest.find({
        repositoryId: { $in: repoIds },
      }).lean();

      const openPrs = allPrs.filter((pr) => pr.state === PRState.OPEN);
      const stalePrs = openPrs.filter((pr) =>
        MetricsService.calculateIsStale({
          state: pr.state,
          draft: pr.draft,
          openedAt: pr.openedAt,
          firstReviewAt: pr.firstReviewAt,
          staleThresholdHours: org.staleThresholdHours,
        })
      );

      const reviewedPrsInPeriod = allPrs.filter((pr) => {
        if (!pr.firstReviewAt) return false;
        const t = new Date(pr.firstReviewAt);
        return t >= sinceDate && t <= endDate;
      });

      const reviewTimesHours = reviewedPrsInPeriod
        .filter((pr) => pr.timeToFirstReviewMinutes != null)
        .map((pr) => Number((pr.timeToFirstReviewMinutes! / 60).toFixed(2)));

      const aggregates = MetricsService.calculateSpeedAggregates(reviewTimesHours);

      const mergedPrs = allPrs.filter((pr) => pr.state === PRState.MERGED);
      const closedPrs = allPrs.filter((pr) => pr.state === PRState.CLOSED);

      const kpis = {
        openPrs: openPrs.length,
        stalePrs: stalePrs.length,
        avgFirstReviewHours: aggregates.avg,
        medianFirstReviewHours: aggregates.median,
        p90FirstReviewHours: aggregates.p90,
        prsReviewedInPeriod: reviewedPrsInPeriod.length,
        stalePercentage:
          openPrs.length > 0 ? Number(((stalePrs.length / openPrs.length) * 100).toFixed(1)) : 0,
      };

      const prHealth = {
        totalPrs: allPrs.length,
        openPrs: openPrs.length,
        stalePrs: stalePrs.length,
        mergedPrs: mergedPrs.length,
        closedPrs: closedPrs.length,
      };

      const timeSeriesMap = new Map<
        string,
        { date: string; openedCount: number; mergedCount: number; reviewTimes: number[] }
      >();

      for (let i = days - 1; i >= 0; i--) {
        const d = new Date(endDate);
        d.setUTCDate(d.getUTCDate() - i);
        const dateKey = d.toISOString().split('T')[0];
        timeSeriesMap.set(dateKey, {
          date: dateKey,
          openedCount: 0,
          mergedCount: 0,
          reviewTimes: [],
        });
      }

      for (const pr of allPrs) {
        const openKey = new Date(pr.openedAt).toISOString().split('T')[0];
        if (timeSeriesMap.has(openKey)) {
          timeSeriesMap.get(openKey)!.openedCount += 1;
        }
        if (pr.mergedAt) {
          const mergeKey = new Date(pr.mergedAt).toISOString().split('T')[0];
          if (timeSeriesMap.has(mergeKey)) {
            timeSeriesMap.get(mergeKey)!.mergedCount += 1;
          }
        }
        if (pr.firstReviewAt && pr.timeToFirstReviewMinutes != null) {
          const reviewKey = new Date(pr.firstReviewAt).toISOString().split('T')[0];
          if (timeSeriesMap.has(reviewKey)) {
            timeSeriesMap.get(reviewKey)!.reviewTimes.push(pr.timeToFirstReviewMinutes / 60);
          }
        }
      }

      const timeSeries = Array.from(timeSeriesMap.values()).map((item) => ({
        date: item.date,
        openedCount: item.openedCount,
        mergedCount: item.mergedCount,
        avgFirstReviewHours:
          item.reviewTimes.length > 0
            ? Number(
                (item.reviewTimes.reduce((acc, v) => acc + v, 0) / item.reviewTimes.length).toFixed(1)
              )
            : 0,
      }));

      res.json({
        kpis,
        prHealth,
        timeSeries,
        staleThresholdHours: org.staleThresholdHours,
      });
    } catch (err) {
      next(err);
    }
  }

  public static async getReviewSpeed(
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    try {
      const query = DateRangeQuerySchema.parse(req.query);
      const { sinceDate, endDate } = resolveDateRange(query);
      const repoIds = await resolveTenantRepoIds(req);

      const prs = await PullRequest.find({
        repositoryId: { $in: repoIds },
        firstReviewAt: { $ne: null, $gte: sinceDate, $lte: endDate },
      }).lean();

      const hoursList = prs
        .filter((pr) => pr.timeToFirstReviewMinutes != null)
        .map((pr) => pr.timeToFirstReviewMinutes! / 60);

      const { avg, median, p90 } = MetricsService.calculateSpeedAggregates(hoursList);

      res.json({
        avgFirstReviewHours: avg,
        medianFirstReviewHours: median,
        p90FirstReviewHours: p90,
        totalPrsEvaluated: hoursList.length,
      });
    } catch (err) {
      next(err);
    }
  }

  public static async getReviewerWorkload(
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    try {
      const query = DateRangeQuerySchema.parse(req.query);
      const { sinceDate, endDate } = resolveDateRange(query);
      const repoIds = await resolveTenantRepoIds(req);

      const allPrs = await PullRequest.find({
        repositoryId: { $in: repoIds },
      }).lean();

      const reviewersMap = new Map<
        string,
        {
          reviewer: string;
          avatarUrl?: string;
          reviewsCompleted: number;
          pendingReviews: number;
          reviewTimes: number[];
          oldestPendingHours: number | null;
        }
      >();

      const getOrCreate = (username: string, avatarUrl?: string) => {
        if (!reviewersMap.has(username)) {
          reviewersMap.set(username, {
            reviewer: username,
            avatarUrl,
            reviewsCompleted: 0,
            pendingReviews: 0,
            reviewTimes: [],
            oldestPendingHours: null,
          });
        }
        const record = reviewersMap.get(username)!;
        if (!record.avatarUrl && avatarUrl) {
          record.avatarUrl = avatarUrl;
        }
        return record;
      };

      const now = Date.now();

      for (const pr of allPrs) {
        const prOpenedMs = new Date(pr.openedAt).getTime();
        const reviewersWhoSubmittedOnPr = new Set<string>();

        for (const event of pr.timeline || []) {
          if (
            event.eventType === 'review_submitted' ||
            event.eventType === 'approved' ||
            event.eventType === 'changes_requested'
          ) {
            const username = event.actor?.githubUsername;
            if (!username || username === 'unknown') continue;

            reviewersWhoSubmittedOnPr.add(username);

            const eventDate = new Date(event.timestamp);
            if (eventDate >= sinceDate && eventDate <= endDate) {
              const record = getOrCreate(username, event.actor?.avatarUrl);
              record.reviewsCompleted += 1;
              const elapsedHours = Math.max(0, (eventDate.getTime() - prOpenedMs) / (1000 * 60 * 60));
              record.reviewTimes.push(elapsedHours);
            }
          }
        }

        // Only count as pending if the PR is OPEN and this assigned reviewer has NOT yet reviewed it.
        if (pr.state === PRState.OPEN && pr.reviewers && pr.reviewers.length > 0) {
          const waitingHours = Number(Math.max(0, (now - prOpenedMs) / (1000 * 60 * 60)).toFixed(1));
          for (const reviewer of pr.reviewers) {
            if (reviewersWhoSubmittedOnPr.has(reviewer)) {
              continue;
            }
            const record = getOrCreate(reviewer);
            record.pendingReviews += 1;
            if (record.oldestPendingHours === null || waitingHours > record.oldestPendingHours) {
              record.oldestPendingHours = waitingHours;
            }
          }
        }
      }

      const totalCompletedReviews = Array.from(reviewersMap.values()).reduce(
        (acc, r) => acc + r.reviewsCompleted,
        0
      );

      const workloadList = Array.from(reviewersMap.values())
        .map((r) => ({
          reviewer: r.reviewer,
          avatarUrl: r.avatarUrl,
          reviewsCompleted: r.reviewsCompleted,
          pendingReviews: r.pendingReviews,
          avgReviewTimeHours:
            r.reviewTimes.length > 0
              ? Number(
                  (r.reviewTimes.reduce((acc, v) => acc + v, 0) / r.reviewTimes.length).toFixed(1)
                )
              : 0,
          oldestPendingHours: r.oldestPendingHours,
          percentageOfTeamReviews:
            totalCompletedReviews > 0
              ? Number(((r.reviewsCompleted / totalCompletedReviews) * 100).toFixed(1))
              : 0,
        }))
        .sort((a, b) => b.reviewsCompleted - a.reviewsCompleted);

      res.json(workloadList);
    } catch (err) {
      next(err);
    }
  }
}
