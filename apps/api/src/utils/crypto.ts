import crypto from 'crypto';
import { config } from '../config/env';

export interface EncryptedValue {
  encrypted: string;
  iv: string;
  authTag: string;
}

function deriveSubkey(purpose: 'github-oauth-token' | 'repository-webhook-secret'): Buffer {
  const masterKey = Buffer.from(config.github.tokenEncryptionKey, 'utf8');
  const salt = Buffer.from('reviewrelay-key-derivation-v1', 'utf8');
  const info = Buffer.from(`reviewrelay:${purpose}:aes-256-gcm`, 'utf8');
  const derived = crypto.hkdfSync('sha256', masterKey, salt, info, 32);
  return Buffer.from(derived);
}

export function encryptSecret(
  plaintext: string,
  purpose: 'github-oauth-token' | 'repository-webhook-secret'
): EncryptedValue {
  const key = deriveSubkey(purpose);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return {
    encrypted: encrypted.toString('base64'),
    iv: iv.toString('base64'),
    authTag: cipher.getAuthTag().toString('base64'),
  };
}

export function decryptSecret(
  value: Partial<EncryptedValue>,
  purpose: 'github-oauth-token' | 'repository-webhook-secret'
): string | null {
  if (!value.encrypted || !value.iv || !value.authTag) {
    return null;
  }
  const key = deriveSubkey(purpose);
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    key,
    Buffer.from(value.iv, 'base64')
  );
  decipher.setAuthTag(Buffer.from(value.authTag, 'base64'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(value.encrypted, 'base64')),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}

export function hashOpaqueToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

export function generateRandomBase64Url(bytes: number = 32): string {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function computePkceS256Challenge(verifier: string): string {
  return crypto.createHash('sha256').update(verifier, 'ascii').digest('base64url');
}

export function safeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}
