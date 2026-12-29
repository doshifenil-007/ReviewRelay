import Redis from 'ioredis';
import { config } from './env';

export interface RedactedRedisMetadata {
  connected: boolean;
  protocol: string | null;
  tlsEnabled: boolean;
  mode: 'redis' | 'memory-fallback' | 'unavailable';
}

const LUA_GET_DEL = `
  local val = redis.call('GET', KEYS[1])
  if val then
    redis.call('DEL', KEYS[1])
  end
  return val
`;

const LUA_DEL_IF_MATCH = `
  if redis.call('GET', KEYS[1]) == ARGV[1] then
    return redis.call('DEL', KEYS[1])
  else
    return 0
  end
`;

const LUA_FIXED_WINDOW_INCR = `
  local count = redis.call('INCR', KEYS[1])
  if count == 1 then
    redis.call('EXPIRE', KEYS[1], ARGV[1])
  end
  return count
`;

class RedisManager {
  private client: Redis | null = null;
  private isConnected = false;
  private connectPromise: Promise<void> | null = null;
  // Local dev/test fallback map ONLY when !config.isStrictEnv
  private inMemoryStore = new Map<string, { value: string; expiresAt: number }>();

  public getClient(): Redis | null {
    return this.client;
  }

  public getMetadata(): RedactedRedisMetadata {
    let protocol: string | null = null;
    let tlsEnabled = false;
    try {
      const parsed = new URL(config.redis.url);
      protocol = parsed.protocol.replace(/:$/, '');
      tlsEnabled = parsed.protocol === 'rediss:';
    } catch {
      // Ignore parse failures in redacted metadata
    }

    const mode: RedactedRedisMetadata['mode'] = this.isConnected
      ? 'redis'
      : config.isStrictEnv
      ? 'unavailable'
      : 'memory-fallback';

    return {
      connected: this.isConnected,
      protocol,
      tlsEnabled,
      mode,
    };
  }

  private assertStrictAvailable(): void {
    if (config.isStrictEnv && (!this.isConnected || !this.client)) {
      throw new Error('Redis is unavailable in a hosted environment');
    }
  }

  private pruneIfExpired(key: string): { value: string; expiresAt: number } | null {
    const existing = this.inMemoryStore.get(key);
    if (!existing) return null;
    if (existing.expiresAt <= Date.now()) {
      this.inMemoryStore.delete(key);
      return null;
    }
    return existing;
  }

  public async connect(): Promise<void> {
    if (this.isConnected && this.client) {
      return;
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }

    this.connectPromise = (async () => {
      try {
        const parsed = new URL(config.redis.url);
        const useTls = parsed.protocol === 'rediss:';

        if (!this.client) {
          this.client = new Redis(config.redis.url, {
            maxRetriesPerRequest: 1,
            connectTimeout: 5000,
            commandTimeout: 3000,
            enableOfflineQueue: !config.isStrictEnv,
            lazyConnect: true,
            ...(useTls && {
              tls: {
                rejectUnauthorized: true,
                servername: parsed.hostname,
              },
            }),
            retryStrategy: (times) => {
              if (times > 3) {
                return null;
              }
              return Math.min(times * 150, 1000);
            },
          });

          this.client.on('error', () => {
            this.isConnected = false;
          });
          this.client.on('ready', () => {
            this.isConnected = true;
          });
          this.client.on('close', () => {
            this.isConnected = false;
          });
        }

        if (this.client.status === 'wait' || this.client.status === 'end' || this.client.status === 'close') {
          await this.client.connect();
        }
        await this.client.ping();
        this.isConnected = true;

        const meta = this.getMetadata();
        console.log(`[Redis] Connected (protocol=${meta.protocol}, tls=${meta.tlsEnabled}).`);
      } catch {
        this.isConnected = false;
        if (config.isStrictEnv) {
          throw new Error('Redis connection failed in hosted environment');
        }
        console.warn('[Redis] Not reachable; using local-only memory fallback (disabled in hosted environments).');
      } finally {
        this.connectPromise = null;
      }
    })();

    return this.connectPromise;
  }

  public async ping(): Promise<boolean> {
    if (!this.client || !this.isConnected) {
      return false;
    }
    try {
      const pong = await this.client.ping();
      return pong === 'PONG';
    } catch {
      this.isConnected = false;
      return false;
    }
  }

  public async setEx(key: string, value: string, ttlSeconds: number): Promise<void> {
    this.assertStrictAvailable();
    if (this.isConnected && this.client) {
      try {
        await this.client.set(key, value, 'EX', ttlSeconds);
        return;
      } catch {
        this.isConnected = false;
        if (config.isStrictEnv) {
          throw new Error('Redis setEx failed');
        }
      }
    }
    this.inMemoryStore.set(key, {
      value,
      expiresAt: Date.now() + ttlSeconds * 1000,
    });
  }

  public async get(key: string): Promise<string | null> {
    this.assertStrictAvailable();
    if (this.isConnected && this.client) {
      try {
        return await this.client.get(key);
      } catch {
        this.isConnected = false;
        if (config.isStrictEnv) {
          throw new Error('Redis get failed');
        }
      }
    }
    const existing = this.pruneIfExpired(key);
    return existing ? existing.value : null;
  }

  public async getDel(key: string): Promise<string | null> {
    this.assertStrictAvailable();
    if (this.isConnected && this.client) {
      try {
        const result = await this.client.eval(LUA_GET_DEL, 1, key);
        return typeof result === 'string' ? result : null;
      } catch {
        this.isConnected = false;
        if (config.isStrictEnv) {
          throw new Error('Redis atomic getDel failed');
        }
      }
    }
    const existing = this.pruneIfExpired(key);
    this.inMemoryStore.delete(key);
    return existing ? existing.value : null;
  }

  public async setNxEx(key: string, value: string, ttlSeconds: number): Promise<boolean> {
    this.assertStrictAvailable();
    if (this.isConnected && this.client) {
      try {
        const result = await this.client.set(key, value, 'EX', ttlSeconds, 'NX');
        return result === 'OK';
      } catch {
        this.isConnected = false;
        if (config.isStrictEnv) {
          throw new Error('Redis setNxEx failed');
        }
      }
    }

    const existing = this.pruneIfExpired(key);
    if (existing) {
      return false;
    }

    this.inMemoryStore.set(key, {
      value,
      expiresAt: Date.now() + ttlSeconds * 1000,
    });
    return true;
  }

  public async delIfValueMatches(key: string, expectedValue: string): Promise<boolean> {
    this.assertStrictAvailable();
    if (this.isConnected && this.client) {
      try {
        const deleted = await this.client.eval(LUA_DEL_IF_MATCH, 1, key, expectedValue);
        return Number(deleted) === 1;
      } catch {
        this.isConnected = false;
        if (config.isStrictEnv) {
          throw new Error('Redis conditional delete failed');
        }
      }
    }
    const existing = this.pruneIfExpired(key);
    if (existing && existing.value === expectedValue) {
      this.inMemoryStore.delete(key);
      return true;
    }
    return false;
  }

  public async del(key: string): Promise<void> {
    this.assertStrictAvailable();
    if (this.isConnected && this.client) {
      try {
        await this.client.del(key);
        return;
      } catch {
        this.isConnected = false;
        if (config.isStrictEnv) {
          throw new Error('Redis del failed');
        }
      }
    }
    this.inMemoryStore.delete(key);
  }

  public async incrWithExpiry(key: string, ttlSeconds: number): Promise<number> {
    this.assertStrictAvailable();
    if (this.isConnected && this.client) {
      try {
        const result = await this.client.eval(LUA_FIXED_WINDOW_INCR, 1, key, String(ttlSeconds));
        return Number(result);
      } catch {
        this.isConnected = false;
        if (config.isStrictEnv) {
          throw new Error('Redis rate-limit increment failed');
        }
      }
    }

    const existing = this.pruneIfExpired(key);
    if (!existing) {
      this.inMemoryStore.set(key, { value: '1', expiresAt: Date.now() + ttlSeconds * 1000 });
      return 1;
    }

    const currentCount = parseInt(existing.value, 10) + 1;
    this.inMemoryStore.set(key, { value: currentCount.toString(), expiresAt: existing.expiresAt });
    return currentCount;
  }

  public async disconnect(): Promise<void> {
    if (this.client) {
      try {
        await this.client.quit();
      } catch {
        this.client.disconnect();
      } finally {
        this.client = null;
        this.isConnected = false;
      }
    }
  }
}

export const redisService = new RedisManager();
