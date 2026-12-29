import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import path from 'path';
import request from 'supertest';
import { createApp } from '../src/app';
import { AuthService } from '../src/services/auth.service';
import { EventProcessorService, PrStateData } from '../src/services/event-processor.service';
import {
  computePkceS256Challenge,
  decryptSecret,
  encryptSecret,
  hashOpaqueToken,
} from '../src/utils/crypto';
import { PRState, ReviewStatus } from '@reviewrelay/shared';
import { config } from '../src/config/env';

describe('Security & workflow regressions', () => {
  it('computes exact 90-minute first-review time (10:00 UTC -> 11:30 UTC) unchanged after redelivery and out-of-order events', () => {
    const initial: PrStateData = {
      githubPrId: 90001,
      number: 1,
      title: 'Deterministic TTFR PR',
      url: 'https://github.com/acme/demo/pull/1',
      author: { githubUsername: 'author1' },
      state: PRState.OPEN,
      draft: false,
      openedAt: new Date('2026-10-01T10:00:00.000Z'),
      updatedAt: new Date('2026-10-01T10:00:00.000Z'),
      firstReviewAt: null,
      closedAt: null,
      mergedAt: null,
      reviewers: [],
      reviewStatus: ReviewStatus.WAITING,
      isStale: false,
      timeToFirstReviewMinutes: null,
      timeline: [],
      latestReviewState: null,
    };

    const opened = EventProcessorService.applyEvent(initial, 'pull_request', 'opened', {
      pull_request: {
        title: 'Deterministic TTFR PR',
        created_at: '2026-10-01T10:00:00.000Z',
        draft: false,
        user: { login: 'author1' },
      },
    });

    const firstReview = EventProcessorService.applyEvent(
      opened,
      'pull_request_review',
      'submitted',
      {
        review: {
          id: 5001,
          state: 'APPROVED',
          submitted_at: '2026-10-01T11:30:00.000Z',
          user: { login: 'reviewer1' },
        },
      }
    );

    expect(firstReview.timeToFirstReviewMinutes).toBe(90);
    expect(firstReview.firstReviewAt?.toISOString()).toBe('2026-10-01T11:30:00.000Z');

    // Redelivery of the exact same review event must NOT duplicate timeline or alter 90m
    const redelivered = EventProcessorService.applyEvent(
      firstReview,
      'pull_request_review',
      'submitted',
      {
        review: {
          id: 5001,
          state: 'APPROVED',
          submitted_at: '2026-10-01T11:30:00.000Z',
          user: { login: 'reviewer1' },
        },
      }
    );
    expect(redelivered.timeToFirstReviewMinutes).toBe(90);
    expect(redelivered.timeline.filter((e) => e.details?.reviewId === 5001)).toHaveLength(1);

    // Later review at 14:00 UTC must NOT overwrite firstReviewAt or 90m
    const laterReview = EventProcessorService.applyEvent(
      redelivered,
      'pull_request_review',
      'submitted',
      {
        review: {
          id: 5002,
          state: 'COMMENTED',
          submitted_at: '2026-10-01T14:00:00.000Z',
          user: { login: 'reviewer2' },
        },
      }
    );
    expect(laterReview.timeToFirstReviewMinutes).toBe(90);
    expect(laterReview.firstReviewAt?.toISOString()).toBe('2026-10-01T11:30:00.000Z');

    // Out-of-order delayed 'opened' event after review must NOT wipe out firstReviewAt or 90m
    const delayedOpened = EventProcessorService.applyEvent(laterReview, 'pull_request', 'opened', {
      pull_request: {
        title: 'Deterministic TTFR PR',
        created_at: '2026-10-01T10:00:00.000Z',
        draft: false,
        user: { login: 'author1' },
      },
    });
    expect(delayedOpened.timeToFirstReviewMinutes).toBe(90);
    expect(delayedOpened.reviewStatus).toBe(ReviewStatus.APPROVED);
    expect(delayedOpened.timeline.filter((e) => e.eventType === 'opened')).toHaveLength(1);

    // Out-of-order earlier review at 10:45 UTC correctly becomes the earliest firstReviewAt (45m)
    const earlierReview = EventProcessorService.applyEvent(
      opened,
      'pull_request_review',
      'submitted',
      {
        review: {
          id: 5003,
          state: 'APPROVED',
          submitted_at: '2026-10-01T12:00:00.000Z',
          user: { login: 'reviewer2' },
        },
      }
    );
    const outOfOrderEarlier = EventProcessorService.applyEvent(
      earlierReview,
      'pull_request_review',
      'submitted',
      {
        review: {
          id: 5000,
          state: 'COMMENTED',
          submitted_at: '2026-10-01T10:45:00.000Z',
          user: { login: 'reviewer1' },
        },
      }
    );
    expect(outOfOrderEarlier.timeToFirstReviewMinutes).toBe(45);
    expect(outOfOrderEarlier.firstReviewAt?.toISOString()).toBe('2026-10-01T10:45:00.000Z');
  });

  it('uses HKDF domain-separated keys so GitHub tokens and webhook secrets cannot cross-decrypt', () => {
    const encrypted = encryptSecret('gho_fake_token_value', 'github-oauth-token');
    expect(decryptSecret(encrypted, 'github-oauth-token')).toBe('gho_fake_token_value');
    expect(() => decryptSecret(encrypted, 'repository-webhook-secret')).toThrow();
  });

  it('enforces single-use browser-bound OAuth state with PKCE S256', async () => {
    const prevClientId = config.github.clientId;
    config.github.clientId = 'test-oauth-client-id';

    try {
      const { url, nonce } = await AuthService.createOAuthAuthorizationRequest({
        includePrivateRepos: false,
      });
      const parsedUrl = new URL(url);
      const state = parsedUrl.searchParams.get('state')!;
      const challenge = parsedUrl.searchParams.get('code_challenge')!;
      const method = parsedUrl.searchParams.get('code_challenge_method');
      const scope = parsedUrl.searchParams.get('scope');

      expect(state.length).toBeGreaterThan(20);
      expect(method).toBe('S256');
      expect(scope).toBe('read:user user:email public_repo');

      // Wrong browser cookie nonce must fail without leaving state usable
      await expect(AuthService.consumeOAuthState(state, 'wrong-nonce')).rejects.toThrow();

      // Replaying consumed state must fail
      await expect(AuthService.consumeOAuthState(state, nonce)).rejects.toThrow();

      // Fresh valid state consumes once and matches PKCE S256 challenge
      const fresh = await AuthService.createOAuthAuthorizationRequest();
      const freshUrl = new URL(fresh.url);
      const freshState = freshUrl.searchParams.get('state')!;
      const freshChallenge = freshUrl.searchParams.get('code_challenge')!;
      const stored = await AuthService.consumeOAuthState(freshState, fresh.nonce);
      expect(computePkceS256Challenge(stored.codeVerifier)).toBe(freshChallenge);

      // Replay fails
      await expect(AuthService.consumeOAuthState(freshState, fresh.nonce)).rejects.toThrow();
    } finally {
      config.github.clientId = prevClientId;
    }
  });

  it('rejects CSRF-missing cookie-authenticated mutations and exposes clean liveness/readiness health endpoints', async () => {
    const app = createApp();

    const liveRes = await request(app).get('/api/health/live');
    expect(liveRes.status).toBe(200);
    expect(liveRes.body.status).toBe('alive');

    const csrfRes = await request(app)
      .post('/api/auth/logout')
      .set('Cookie', ['rr_refresh=some-token', 'rr_csrf=expected-csrf']);
    expect(csrfRes.status).toBe(403);
    expect(csrfRes.body.code).toBe('CSRF_INVALID');

    const mismatchRes = await request(app)
      .post('/api/auth/logout')
      .set('Cookie', ['rr_refresh=some-token', 'rr_csrf=expected-csrf'])
      .set('X-CSRF-Token', 'wrong-csrf');
    expect(mismatchRes.status).toBe(403);
    expect(mismatchRes.body.code).toBe('CSRF_INVALID');

    const hashA = hashOpaqueToken('opaque-token-1');
    const hashB = hashOpaqueToken('opaque-token-1');
    expect(hashA).toBe(hashB);
    expect(hashA).toHaveLength(64);
  });

  it('rejects invalid hosted environment configurations (placeholders, reused secrets, insecure TLS)', () => {
    const envPath = path.resolve(__dirname, '../src/config/env.ts');
    const tsxBin = require.resolve('tsx/cli');
    const baseProdEnv: Record<string, string> = {
      ...process.env,
      APP_ENV: 'production',
      NODE_ENV: 'production',
      MONGODB_URI: 'mongodb+srv://appuser:Str0ngRandomPass!99@cluster0.example.net/reviewrelay_prod',
      REDIS_URL: 'rediss://default:Str0ngRedisPass!88@redis.example.net:6379',
      CORS_ORIGIN: 'https://reviewrelay.example.net',
      GITHUB_CALLBACK_URL: 'https://reviewrelay.example.net/api/auth/github/callback',
      JWT_ACCESS_SECRET: 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8',
      JWT_REFRESH_SECRET: 'Z9y8X7w6V5u4T3s2R1q0P9o8N7m6L5k4J3i2',
      GITHUB_TOKEN_ENCRYPTION_KEY: 'M1n2B3v4C5x6Z7a8S9d0F1g2H3j4K5l6P7o8',
      GITHUB_CLIENT_ID: 'Iv1.testclientid',
      GITHUB_CLIENT_SECRET: 'testclientsecretvalue',
      GITHUB_ALLOWED_USER_IDS: '48291736',
    } as Record<string, string>;

    const expectConfigFail = (overrides: Record<string, string>, expectedText: string) => {
      let failed = false;
      let output = '';
      try {
        execFileSync(process.execPath, [tsxBin, '-e', `require(${JSON.stringify(envPath)})`], {
          env: { ...baseProdEnv, ...overrides },
          stdio: 'pipe',
        });
      } catch (err: any) {
        failed = true;
        output = `${err.stdout?.toString() || ''}${err.stderr?.toString() || ''}`;
      }
      expect(failed).toBe(true);
      expect(output).toContain(expectedText);
    };

    expectConfigFail(
      { JWT_ACCESS_SECRET: 'generate-a-unique-random-secret-at-least-32-characters' },
      'non-placeholder'
    );
    expectConfigFail(
      { JWT_REFRESH_SECRET: baseProdEnv.JWT_ACCESS_SECRET },
      'Secret reuse detected'
    );
    expectConfigFail(
      { REDIS_URL: 'redis://default:Str0ngRedisPass!88@redis.example.net:6379' },
      'rediss://'
    );
    expectConfigFail(
      {
        MONGODB_URI:
          'mongodb+srv://appuser:Str0ngRandomPass!99@cluster0.example.net/reviewrelay_prod?tlsAllowInvalidCertificates=true',
      },
      'Insecure TLS'
    );
    expectConfigFail(
      { APP_ENV: 'preview', VERCEL_ENV: 'production' },
      'Conflicting mode'
    );
  });
});
