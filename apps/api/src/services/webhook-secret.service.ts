import { generateRandomBase64Url, decryptSecret, encryptSecret } from '../utils/crypto';
import { IRepositoryDocument } from '../models/Repository';

export function generateWebhookSecret(): string {
  return generateRandomBase64Url(32);
}

export function encryptWebhookSecret(plaintext: string) {
  return encryptSecret(plaintext, 'repository-webhook-secret');
}

export function decryptRepositoryWebhookSecret(repo: IRepositoryDocument): string | null {
  return decryptSecret(
    {
      encrypted: repo.webhookSecretEncrypted,
      iv: repo.webhookSecretIv,
      authTag: repo.webhookSecretAuthTag,
    },
    'repository-webhook-secret'
  );
}
