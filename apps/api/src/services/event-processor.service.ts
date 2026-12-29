import { PRState, ReviewStatus, ITimelineEvent } from '@reviewrelay/shared';
import { MetricsService } from './metrics.service';

export interface PrStateData {
  githubPrId: number;
  repositoryId?: string;
  number: number;
  title: string;
  url: string;
  author: {
    githubUsername: string;
    avatarUrl?: string;
  };
  state: PRState;
  draft: boolean;
  openedAt: Date;
  updatedAt: Date;
  firstReviewAt?: Date | null;
  closedAt?: Date | null;
  mergedAt?: Date | null;
  reviewers: string[];
  reviewStatus: ReviewStatus;
  isStale: boolean;
  timeToFirstReviewMinutes?: number | null;
  timeline: ITimelineEvent[];
  latestReviewState?: 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' | null;
}

function timelineEventKey(event: ITimelineEvent): string {
  const details = event.details || {};
  if (event.eventType === 'opened') {
    return 'opened';
  }
  if (details.reviewId !== undefined && details.reviewId !== null) {
    return `review:${details.reviewId}`;
  }
  if (event.eventType === 'synchronize' && details.after) {
    return `sync:${details.after}`;
  }
  if (event.eventType === 'reviewer_requested' && details.requested_reviewer) {
    return `req:${details.requested_reviewer}:${event.timestamp}`;
  }
  if (event.eventType === 'github_sync') {
    return 'github_sync';
  }
  return `${event.eventType}:${event.actor?.githubUsername || 'unknown'}:${event.timestamp}`;
}

export function appendUniqueTimelineEvent(
  timeline: ITimelineEvent[],
  event: ITimelineEvent
): ITimelineEvent[] {
  const key = timelineEventKey(event);
  if (timeline.some((existing) => timelineEventKey(existing) === key)) {
    return timeline;
  }
  return [...timeline, event].sort(
    (a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime()
  );
}

export class EventProcessorService {
  /**
   * Pure, idempotent, out-of-order-safe state transition function.
   */
  public static applyEvent(
    prState: PrStateData,
    eventType: string,
    action: string | undefined,
    payload: any,
    staleThresholdHours: number = 48
  ): PrStateData {
    const state: PrStateData = {
      ...prState,
      reviewers: [...prState.reviewers],
      timeline: [...prState.timeline],
      updatedAt: payload?.pull_request?.updated_at
        ? new Date(payload.pull_request.updated_at)
        : new Date(),
    };

    if (eventType === 'pull_request') {
      switch (action) {
        case 'opened':
          return this.applyPullRequestOpened(state, payload, staleThresholdHours);
        case 'reopened':
          return this.applyPullRequestReopened(state, payload, staleThresholdHours);
        case 'closed':
          return this.applyPullRequestClosed(state, payload);
        case 'edited':
          return this.applyPullRequestEdited(state, payload);
        case 'synchronize':
          return this.applyPullRequestSynchronize(state, payload);
        case 'converted_to_draft':
          return this.applyPullRequestDraftChange(state, true, payload, staleThresholdHours);
        case 'ready_for_review':
          return this.applyPullRequestDraftChange(state, false, payload, staleThresholdHours);
        case 'review_requested':
          return this.applyReviewRequested(state, payload);
        case 'review_request_removed':
          return this.applyReviewRequestRemoved(state, payload);
        default:
          return state;
      }
    }

    if (eventType === 'pull_request_review') {
      if (action === 'submitted') {
        return this.applyReviewSubmitted(state, payload, staleThresholdHours);
      }
    }

    return state;
  }

  public static applyPullRequestOpened(
    state: PrStateData,
    payload: any,
    staleThresholdHours: number
  ): PrStateData {
    const pr = payload.pull_request;
    const openedAt = pr?.created_at ? new Date(pr.created_at) : state.openedAt;
    const isDraft = Boolean(pr?.draft);

    state.title = pr?.title || state.title;
    state.url = pr?.html_url || state.url;
    if (pr?.user?.login) {
      state.author = {
        githubUsername: pr.user.login,
        avatarUrl: pr.user.avatar_url,
      };
    }

    state.openedAt = openedAt;

    // Out-of-order safety: do NOT revert a PR that has already been closed/merged or reviewed.
    if (state.state !== PRState.MERGED && state.state !== PRState.CLOSED) {
      state.state = PRState.OPEN;
      state.draft = isDraft;
      if (!state.firstReviewAt) {
        state.reviewStatus = isDraft ? ReviewStatus.HEALTHY : ReviewStatus.WAITING;
      }
    }

    // If a review arrived out-of-order before 'opened', recompute TTFR accurately against true openedAt.
    if (state.firstReviewAt) {
      const { minutes } = MetricsService.calculateTimeToFirstReview(
        state.openedAt,
        state.firstReviewAt
      );
      state.timeToFirstReviewMinutes = minutes;
    }

    state.isStale = MetricsService.calculateIsStale({
      state: state.state,
      draft: state.draft,
      openedAt: state.openedAt,
      firstReviewAt: state.firstReviewAt,
      staleThresholdHours,
    });

    state.timeline = appendUniqueTimelineEvent(state.timeline, {
      eventType: 'opened',
      timestamp: openedAt.toISOString(),
      actor: {
        githubUsername: pr?.user?.login || 'unknown',
        avatarUrl: pr?.user?.avatar_url,
      },
      details: { draft: isDraft },
    });

    return state;
  }

  public static applyPullRequestEdited(state: PrStateData, payload: any): PrStateData {
    const pr = payload.pull_request;
    if (pr?.title) state.title = pr.title;
    if (pr?.html_url) state.url = pr.html_url;
    return state;
  }

  public static applyPullRequestClosed(state: PrStateData, payload: any): PrStateData {
    const pr = payload.pull_request;
    const isMerged = Boolean(pr?.merged || pr?.merged_at);
    const closedAt = pr?.closed_at ? new Date(pr.closed_at) : new Date();

    state.state = isMerged ? PRState.MERGED : PRState.CLOSED;
    state.closedAt = closedAt;
    state.mergedAt = isMerged ? (pr?.merged_at ? new Date(pr.merged_at) : closedAt) : null;
    state.reviewStatus = isMerged ? ReviewStatus.MERGED : ReviewStatus.CLOSED;
    state.isStale = false;

    state.timeline = appendUniqueTimelineEvent(state.timeline, {
      eventType: isMerged ? 'merged' : 'closed',
      timestamp: closedAt.toISOString(),
      actor: {
        githubUsername: payload.sender?.login || pr?.user?.login || 'unknown',
        avatarUrl: payload.sender?.avatar_url,
      },
      details: { merged: isMerged },
    });

    return state;
  }

  public static applyPullRequestReopened(
    state: PrStateData,
    payload: any,
    staleThresholdHours: number
  ): PrStateData {
    const timestamp = payload?.pull_request?.updated_at
      ? new Date(payload.pull_request.updated_at)
      : new Date();
    state.state = PRState.OPEN;
    state.closedAt = null;
    state.mergedAt = null;
    state.reviewStatus = state.firstReviewAt
      ? state.latestReviewState === 'APPROVED'
        ? ReviewStatus.APPROVED
        : state.latestReviewState === 'CHANGES_REQUESTED'
        ? ReviewStatus.CHANGES_REQUESTED
        : ReviewStatus.REVIEWED
      : state.draft
      ? ReviewStatus.HEALTHY
      : ReviewStatus.WAITING;

    state.isStale = MetricsService.calculateIsStale({
      state: state.state,
      draft: state.draft,
      openedAt: state.openedAt,
      firstReviewAt: state.firstReviewAt,
      staleThresholdHours,
    });

    state.timeline = appendUniqueTimelineEvent(state.timeline, {
      eventType: 'reopened',
      timestamp: timestamp.toISOString(),
      actor: {
        githubUsername: payload.sender?.login || 'unknown',
        avatarUrl: payload.sender?.avatar_url,
      },
    });

    return state;
  }

  public static applyPullRequestSynchronize(state: PrStateData, payload: any): PrStateData {
    const timestamp = payload?.pull_request?.updated_at
      ? new Date(payload.pull_request.updated_at)
      : new Date();
    state.timeline = appendUniqueTimelineEvent(state.timeline, {
      eventType: 'synchronize',
      timestamp: timestamp.toISOString(),
      actor: {
        githubUsername: payload.sender?.login || 'unknown',
        avatarUrl: payload.sender?.avatar_url,
      },
      details: { before: payload.before, after: payload.after },
    });

    return state;
  }

  public static applyPullRequestDraftChange(
    state: PrStateData,
    isDraft: boolean,
    payload: any,
    staleThresholdHours: number = 48
  ): PrStateData {
    // Do not change status of closed/merged PRs on out-of-order draft events
    if (state.state === PRState.CLOSED || state.state === PRState.MERGED) {
      return state;
    }

    state.draft = isDraft;
    const timestamp = payload?.pull_request?.updated_at
      ? new Date(payload.pull_request.updated_at)
      : new Date();

    if (isDraft) {
      state.isStale = false;
      if (!state.firstReviewAt) {
        state.reviewStatus = ReviewStatus.HEALTHY;
      }
    } else {
      state.isStale = MetricsService.calculateIsStale({
        state: state.state,
        draft: false,
        openedAt: state.openedAt,
        firstReviewAt: state.firstReviewAt,
        staleThresholdHours,
      });
      if (!state.firstReviewAt) {
        state.reviewStatus = ReviewStatus.WAITING;
      }
    }

    state.timeline = appendUniqueTimelineEvent(state.timeline, {
      eventType: isDraft ? 'converted_to_draft' : 'ready_for_review',
      timestamp: timestamp.toISOString(),
      actor: {
        githubUsername: payload.sender?.login || 'unknown',
        avatarUrl: payload.sender?.avatar_url,
      },
    });

    return state;
  }

  public static applyReviewRequested(state: PrStateData, payload: any): PrStateData {
    const reviewer = payload.requested_reviewer?.login;
    if (reviewer && !state.reviewers.includes(reviewer)) {
      state.reviewers.push(reviewer);
    }

    const timestamp = payload?.pull_request?.updated_at
      ? new Date(payload.pull_request.updated_at)
      : new Date();

    state.timeline = appendUniqueTimelineEvent(state.timeline, {
      eventType: 'reviewer_requested',
      timestamp: timestamp.toISOString(),
      actor: {
        githubUsername: payload.sender?.login || 'unknown',
        avatarUrl: payload.sender?.avatar_url,
      },
      details: { requested_reviewer: reviewer },
    });

    return state;
  }

  public static applyReviewRequestRemoved(state: PrStateData, payload: any): PrStateData {
    const reviewer = payload.requested_reviewer?.login;
    if (reviewer) {
      state.reviewers = state.reviewers.filter((r) => r !== reviewer);
    }
    return state;
  }

  public static applyReviewSubmitted(
    state: PrStateData,
    payload: any,
    staleThresholdHours: number = 48
  ): PrStateData {
    const review = payload.review;
    const reviewSubmittedAt = review?.submitted_at ? new Date(review.submitted_at) : new Date();
    const reviewerLogin = review?.user?.login;
    const reviewState = (review?.state || '').toUpperCase();

    if (reviewerLogin && !state.reviewers.includes(reviewerLogin)) {
      state.reviewers.push(reviewerLogin);
    }

    // Track earliest valid review timestamp (safe for out-of-order deliveries and redeliveries)
    if (
      !state.firstReviewAt ||
      reviewSubmittedAt.getTime() < new Date(state.firstReviewAt).getTime()
    ) {
      state.firstReviewAt = reviewSubmittedAt;
      const { minutes } = MetricsService.calculateTimeToFirstReview(
        state.openedAt,
        reviewSubmittedAt
      );
      state.timeToFirstReviewMinutes = minutes;
    }

    state.isStale = MetricsService.calculateIsStale({
      state: state.state,
      draft: state.draft,
      openedAt: state.openedAt,
      firstReviewAt: state.firstReviewAt,
      staleThresholdHours,
    });

    // Only update disposition if the PR is still open (don't overwrite merged/closed badge)
    if (state.state === PRState.OPEN) {
      if (reviewState === 'APPROVED') {
        state.reviewStatus = ReviewStatus.APPROVED;
        state.latestReviewState = 'APPROVED';
      } else if (reviewState === 'CHANGES_REQUESTED') {
        state.reviewStatus = ReviewStatus.CHANGES_REQUESTED;
        state.latestReviewState = 'CHANGES_REQUESTED';
      } else {
        if (
          state.reviewStatus !== ReviewStatus.APPROVED &&
          state.reviewStatus !== ReviewStatus.CHANGES_REQUESTED
        ) {
          state.reviewStatus = ReviewStatus.REVIEWED;
        }
        if (!state.latestReviewState) {
          state.latestReviewState = 'COMMENTED';
        }
      }
    }

    state.timeline = appendUniqueTimelineEvent(state.timeline, {
      eventType:
        reviewState === 'APPROVED'
          ? 'approved'
          : reviewState === 'CHANGES_REQUESTED'
          ? 'changes_requested'
          : 'review_submitted',
      timestamp: reviewSubmittedAt.toISOString(),
      actor: {
        githubUsername: reviewerLogin || 'unknown',
        avatarUrl: review?.user?.avatar_url,
      },
      details: {
        state: reviewState,
        reviewId: review?.id,
      },
    });

    return state;
  }
}
