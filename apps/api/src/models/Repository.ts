import mongoose, { Schema, Document, Types } from 'mongoose';

export interface IRepositoryDocument extends Document {
  githubRepositoryId: number;
  organizationId: Types.ObjectId;
  name: string;
  fullName: string;
  owner: string;
  webhookConfigured: boolean;
  // Encrypted per-repository webhook secret (AES-256-GCM via HKDF-derived subkey).
  webhookSecretEncrypted?: string;
  webhookSecretIv?: string;
  webhookSecretAuthTag?: string;
  lastSyncedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const RepositorySchema = new Schema<IRepositoryDocument>(
  {
    githubRepositoryId: { type: Number, required: true, index: true },
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    name: { type: String, required: true, trim: true },
    fullName: { type: String, required: true, trim: true },
    owner: { type: String, required: true, trim: true },
    webhookConfigured: { type: Boolean, default: false },
    webhookSecretEncrypted: { type: String, select: false },
    webhookSecretIv: { type: String, select: false },
    webhookSecretAuthTag: { type: String, select: false },
    lastSyncedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

RepositorySchema.index({ organizationId: 1, githubRepositoryId: 1 }, { unique: true });

export const Repository = mongoose.model<IRepositoryDocument>('Repository', RepositorySchema);
