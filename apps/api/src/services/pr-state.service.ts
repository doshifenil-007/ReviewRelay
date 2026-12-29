import { PullRequest, IPullRequestDocument } from '../models/PullRequest';
import { Repository, IRepositoryDocument } from '../models/Repository';
import { Organization } from '../models/Organization';
import { EventProcessorService, PrStateData } from './event-processor.service';
import { PRState, ReviewStatus } from '@reviewrelay/shared';

export class PrStateService {
  /**
   * Processes a verified webhook event scoped explicitly to the authenticated repository connection.
   */
  public static async processWebhookEvent(
    repository: IRepositoryDocument,
    eventType: string,
    action: string | undefined,
    payload: any
  ): Promise<{ pr: IPullRequestDocument | null }> {
    // Mark webhook as confirmed active for this workspace connection
    if (!repository.webhookConfigured) {
      await Repository.updateOne(
        { _id: repository._id },
        { $set: { webhookConfigured: true } }
      ).exec();
      repository.webhookConfigured = true;
    }

    const organization = await Organization.findById(repository.organizationId);
    const staleThreshold = organization?.staleThresholdHours ?? 48;

    const prPayload = payload?.pull_request;
    const prNumber = prPayload?.number;
    const githubPrId = prPayload?.id;

    if (!prPayload || !prNumber || !githubPrId) {
      return { pr: null };
    }

    const applyAndSave = async (): Promise<IPullRequestDocument> => {
      let prDoc = await PullRequest.findOne({
        repositoryId: repository._id,
        number: prNumber,
      });

      const initialOpenedAt = prPayload.created_at ? new Date(prPayload.created_at) : new Date();

      const currentState: PrStateData = prDoc
        ? {
            githubPrId: prDoc.githubPrId,
            repositoryId: prDoc.repositoryId.toString(),
            number: prDoc.number,
            title: prDoc.title,
            url: prDoc.url,
            author: prDoc.author,
            state: prDoc.state,
            draft: prDoc.draft,
            openedAt: prDoc.openedAt,
            updatedAt: prDoc.updatedAt,
            firstReviewAt: prDoc.firstReviewAt,
            closedAt: prDoc.closedAt,
            mergedAt: prDoc.mergedAt,
            reviewers: prDoc.reviewers || [],
            reviewStatus: prDoc.reviewStatus,
            isStale: prDoc.isStale,
            timeToFirstReviewMinutes: prDoc.timeToFirstReviewMinutes,
            timeline: prDoc.timeline || [],
            latestReviewState: prDoc.latestReviewState,
          }
        : {
            githubPrId,
            repositoryId: repository._id.toString(),
            number: prNumber,
            title: prPayload.title || `PR #${prNumber}`,
            url: prPayload.html_url || '',
            author: {
              githubUsername: prPayload.user?.login || 'unknown',
              avatarUrl: prPayload.user?.avatar_url,
            },
            state: prPayload.merged_at
              ? PRState.MERGED
              : prPayload.state === 'closed'
              ? PRState.CLOSED
              : PRState.OPEN,
            draft: Boolean(prPayload.draft),
            openedAt: initialOpenedAt,
            updatedAt: new Date(),
            firstReviewAt: null,
            closedAt: prPayload.closed_at ? new Date(prPayload.closed_at) : null,
            mergedAt: prPayload.merged_at ? new Date(prPayload.merged_at) : null,
            reviewers: (prPayload.requested_reviewers || [])
              .map((r: any) => r?.login)
              .filter(Boolean),
            reviewStatus: prPayload.draft ? ReviewStatus.HEALTHY : ReviewStatus.WAITING,
            isStale: false,
            timeToFirstReviewMinutes: null,
            timeline: [],
            latestReviewState: null,
          };

      const updatedState = EventProcessorService.applyEvent(
        currentState,
        eventType,
        action,
        payload,
        staleThreshold
      );

      if (!prDoc) {
        prDoc = new PullRequest({
          ...updatedState,
          repositoryId: repository._id,
        });
      } else {
        Object.assign(prDoc, {
          title: updatedState.title,
          url: updatedState.url,
          author: updatedState.author,
          state: updatedState.state,
          draft: updatedState.draft,
          openedAt: updatedState.openedAt,
          updatedAt: updatedState.updatedAt,
          firstReviewAt: updatedState.firstReviewAt,
          closedAt: updatedState.closedAt,
          mergedAt: updatedState.mergedAt,
          reviewers: updatedState.reviewers,
          reviewStatus: updatedState.reviewStatus,
          isStale: updatedState.isStale,
          timeToFirstReviewMinutes: updatedState.timeToFirstReviewMinutes,
          timeline: updatedState.timeline,
          latestReviewState: updatedState.latestReviewState,
        });
      }

      await prDoc.save();
      return prDoc;
    };

    try {
      const pr = await applyAndSave();
      return { pr };
    } catch (err: any) {
      // Concurrent creation race on (repositoryId, number) unique index -> retry once cleanly
      if (err?.code === 11000) {
        const pr = await applyAndSave();
        return { pr };
      }
      throw err;
    }
  }
}
