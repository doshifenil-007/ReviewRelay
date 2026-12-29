import { redisService } from '../config/redis';
import { generateRandomBase64Url } from '../utils/crypto';

export class IdempotencyService {
  private static readonly LOCK_TTL_SECONDS = 60;
  private static readonly DEDUP_TTL_SECONDS = 86400; // 24 hours

  /**
   * Acquires a short-lived processing lock in Redis for (scope, deliveryId).
   * Returns a unique lock token if acquired, or null if another worker currently holds it.
   * Durable idempotency across Redis expiry is enforced by MongoDB WebhookEvent.
   */
  public static async acquireLock(
    scope: string,
    deliveryId: string,
    ttlSeconds: number = this.LOCK_TTL_SECONDS
  ): Promise<string | null> {
    if (!deliveryId) return null;
    const token = generateRandomBase64Url(16);
    const key = `whlock:${scope}:${deliveryId}`;
    const acquired = await redisService.setNxEx(key, token, ttlSeconds);
    return acquired ? token : null;
  }

  /**
   * Releases a processing lock only if the caller still owns the token.
   */
  public static async releaseLock(
    scope: string,
    deliveryId: string,
    token: string | null
  ): Promise<void> {
    if (!deliveryId || !token) return;
    const key = `whlock:${scope}:${deliveryId}`;
    try {
      await redisService.delIfValueMatches(key, token);
    } catch {
      // Lock will expire naturally after LOCK_TTL_SECONDS
    }
  }

  /**
   * Legacy helper kept for unit tests and non-DB deduplication checks.
   */
  public static async registerDelivery(deliveryId: string): Promise<boolean> {
    if (!deliveryId) {
      return false;
    }
    const key = `delivery:${deliveryId}`;
    return redisService.setNxEx(key, '1', this.DEDUP_TTL_SECONDS);
  }
}
