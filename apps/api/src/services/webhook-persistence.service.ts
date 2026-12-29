import { Types } from 'mongoose';
import { WebhookProcessingStatus } from '@reviewrelay/shared';
import { WebhookEvent, IWebhookEventDocument } from '../models/WebhookEvent';

export interface ClaimDeliveryResult {
  outcome: 'claimed' | 'duplicate' | 'in_flight';
  event: IWebhookEventDocument | null;
}

export class WebhookPersistenceService {
  private static readonly LEASE_MS = 60 * 1000;

  /**
   * Builds a minimal, sanitized payload summary safe for durable audit storage.
   */
  public static buildPayloadSummary(payload: any): Record<string, unknown> {
    return {
      action: payload?.action ?? null,
      repositoryId: payload?.repository?.id ?? null,
      repositoryFullName: payload?.repository?.full_name ?? null,
      pullRequestNumber: payload?.pull_request?.number ?? null,
      pullRequestId: payload?.pull_request?.id ?? null,
      reviewId: payload?.review?.id ?? null,
      reviewState: payload?.review?.state ?? null,
      senderLogin: payload?.sender?.login ?? null,
    };
  }

  /**
   * Durably records a verified webhook delivery BEFORE acknowledging success.
   * - If already processed or ignored in MongoDB -> returns 'duplicate' even after Redis expiry.
   * - If previously failed, or stuck pending past its lease -> atomically reclaims for safe retry.
   * - If currently pending with an active lease -> returns 'in_flight'.
   */
  public static async claimDelivery(params: {
    repositoryId: Types.ObjectId;
    organizationId?: Types.ObjectId;
    deliveryId: string;
    eventType: string;
    action?: string;
    githubRepositoryId?: number;
    payloadSummary: Record<string, unknown>;
  }): Promise<ClaimDeliveryResult> {
    const now = new Date();
    const lockExpiresAt = new Date(now.getTime() + this.LEASE_MS);

    try {
      const event = await WebhookEvent.create({
        deliveryId: params.deliveryId,
        eventType: params.eventType,
        action: params.action,
        repositoryId: params.repositoryId,
        organizationId: params.organizationId,
        githubRepositoryId: params.githubRepositoryId,
        receivedAt: now,
        payloadSummary: params.payloadSummary,
        processingStatus: WebhookProcessingStatus.PENDING,
        attempts: 1,
        lockExpiresAt,
      });
      return { outcome: 'claimed', event };
    } catch (err: any) {
      if (err?.code !== 11000) {
        throw err;
      }
    }

    // Existing durable record exists; inspect status atomically
    const existing = await WebhookEvent.findOne({
      repositoryId: params.repositoryId,
      deliveryId: params.deliveryId,
    });

    if (!existing) {
      // Transient race; let caller retry cleanly
      return { outcome: 'in_flight', event: null };
    }

    if (
      existing.processingStatus === WebhookProcessingStatus.PROCESSED ||
      existing.processingStatus === WebhookProcessingStatus.IGNORED ||
      existing.processingStatus === WebhookProcessingStatus.DUPLICATE
    ) {
      return { outcome: 'duplicate', event: existing };
    }

    // Attempt atomic reclaim if FAILED or lease expired
    const reclaimed = await WebhookEvent.findOneAndUpdate(
      {
        _id: existing._id,
        $or: [
          { processingStatus: WebhookProcessingStatus.FAILED },
          {
            processingStatus: WebhookProcessingStatus.PENDING,
            $or: [{ lockExpiresAt: null }, { lockExpiresAt: { $lte: now } }],
          },
        ],
      },
      {
        $set: {
          processingStatus: WebhookProcessingStatus.PENDING,
          lockExpiresAt,
          errorMessage: null,
        },
        $inc: { attempts: 1 },
      },
      { new: true }
    );

    if (reclaimed) {
      return { outcome: 'claimed', event: reclaimed };
    }

    return { outcome: 'in_flight', event: existing };
  }

  public static async updateProcessingStatus(
    repositoryId: Types.ObjectId,
    deliveryId: string,
    status: WebhookProcessingStatus,
    errorMessage?: string
  ): Promise<void> {
    await WebhookEvent.updateOne(
      { repositoryId, deliveryId },
      {
        $set: {
          processingStatus: status,
          processedAt: status === WebhookProcessingStatus.FAILED ? null : new Date(),
          lockExpiresAt: null,
          errorMessage: errorMessage ? errorMessage.slice(0, 500) : null,
        },
      }
    ).exec();
  }
}
