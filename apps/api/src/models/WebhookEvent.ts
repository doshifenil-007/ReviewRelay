import mongoose, { Schema, Document, Types } from 'mongoose';
import { WebhookProcessingStatus } from '@reviewrelay/shared';

export interface IWebhookEventDocument extends Document {
  deliveryId: string;
  eventType: string;
  action?: string;
  repositoryId: Types.ObjectId;
  organizationId?: Types.ObjectId;
  githubRepositoryId?: number;
  receivedAt: Date;
  payloadSummary: Record<string, unknown>;
  processedAt?: Date | null;
  processingStatus: WebhookProcessingStatus;
  attempts: number;
  lockExpiresAt?: Date | null;
  errorMessage?: string | null;
}

const WebhookEventSchema = new Schema<IWebhookEventDocument>(
  {
    deliveryId: { type: String, required: true, index: true },
    eventType: { type: String, required: true, index: true },
    action: { type: String },
    repositoryId: { type: Schema.Types.ObjectId, ref: 'Repository', required: true, index: true },
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', index: true },
    githubRepositoryId: { type: Number, index: true },
    receivedAt: { type: Date, default: Date.now },
    payloadSummary: { type: Schema.Types.Mixed, required: true, default: {} },
    processedAt: { type: Date, default: null },
    processingStatus: {
      type: String,
      enum: Object.values(WebhookProcessingStatus),
      default: WebhookProcessingStatus.PENDING,
      required: true,
      index: true,
    },
    attempts: { type: Number, default: 1, min: 1 },
    lockExpiresAt: { type: Date, default: null },
    errorMessage: { type: String, default: null },
  },
  { timestamps: true }
);

// Compound unique index allows multiple workspaces monitoring the same GitHub repo
// to record and process their own verified delivery independently and idempotently.
WebhookEventSchema.index({ repositoryId: 1, deliveryId: 1 }, { unique: true });

export const WebhookEvent = mongoose.model<IWebhookEventDocument>('WebhookEvent', WebhookEventSchema);
