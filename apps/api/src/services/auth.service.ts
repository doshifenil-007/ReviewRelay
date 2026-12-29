import crypto from 'crypto';
import jsonwebtoken, { SignOptions } from 'jsonwebtoken';
import axios, { AxiosError } from 'axios';
import { Types } from 'mongoose';
import { OrgRole } from '@reviewrelay/shared';
import { User, IUserDocument } from '../models/User';
import { Organization } from '../models/Organization';
import { Membership } from '../models/Membership';
import { RefreshToken } from '../models/RefreshToken';
import { config } from '../config/env';
import { redisService } from '../config/redis';
import {
  computePkceS256Challenge,
  decryptSecret,
  encryptSecret,
  generateRandomBase64Url,
  hashOpaqueToken,
  safeEqualStrings,
} from '../utils/crypto';

export interface SessionTokens {
  accessToken: string;
  refreshToken: string;
  csrfToken: string;
  user: {
    id: string;
    githubId: number;
    githubUsername: string;
    displayName?: string;
    avatarUrl?: string;
    email?: string;
  };
}

interface StoredOAuthState {
  codeVerifier: string;
  nonceHash: string;
  includePrivateRepos: boolean;
  createdAt: number;
}

const OAUTH_STATE_TTL_SECONDS = 600; // 10 minutes

export class AuthService {
  private static sanitizeGitHubOAuthError(err: unknown): Error {
    if (!axios.isAxiosError(err)) {
      return err instanceof Error ? err : new Error('Unknown GitHub OAuth error');
    }

    const axiosErr = err as AxiosError<any>;
    const status = axiosErr.response?.status;
    const data = axiosErr.response?.data;
    const githubError = data?.error || data?.message || axiosErr.code || 'request_failed';
    const description = data?.error_description || data?.error_uri || 'GitHub request failed';

    console.error('[GitHub OAuth] Request failed', {
      status,
      error: githubError,
    });

    const error = new Error(
      `GitHub OAuth failed${status ? ` (${status})` : ''}: ${githubError} - ${description}`
    ) as Error & { status?: number };
    error.status = status && status >= 400 && status < 500 ? status : 502;
    return error;
  }

  public static isUserAllowed(githubId: number): boolean {
    if (config.github.allowedUserIds.length > 0) {
      return config.github.allowedUserIds.includes(githubId);
    }
    return !config.github.requireAllowlist;
  }

  public static async createOAuthAuthorizationRequest(options?: {
    includePrivateRepos?: boolean;
  }): Promise<{ url: string; nonce: string }> {
    if (!config.github.clientId) {
      const err = new Error('GitHub OAuth Client ID is not configured') as Error & { status?: number };
      err.status = 400;
      throw err;
    }

    const state = generateRandomBase64Url(32);
    const codeVerifier = generateRandomBase64Url(32);
    const codeChallenge = computePkceS256Challenge(codeVerifier);
    const nonce = generateRandomBase64Url(32);
    const includePrivateRepos = Boolean(
      options?.includePrivateRepos || config.github.includePrivateRepos
    );

    const stateData: StoredOAuthState = {
      codeVerifier,
      nonceHash: hashOpaqueToken(nonce),
      includePrivateRepos,
      createdAt: Date.now(),
    };

    const stateKey = `oauth:state:${hashOpaqueToken(state)}`;
    await redisService.setEx(stateKey, JSON.stringify(stateData), OAUTH_STATE_TTL_SECONDS);

    const scope = includePrivateRepos ? 'read:user user:email repo' : 'read:user user:email public_repo';
    const params = new URLSearchParams({
      client_id: config.github.clientId,
      redirect_uri: config.github.callbackUrl,
      scope,
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
    });

    return {
      url: `https://github.com/login/oauth/authorize?${params.toString()}`,
      nonce,
    };
  }

  public static async consumeOAuthState(
    state: string,
    browserNonce: string | undefined
  ): Promise<StoredOAuthState> {
    if (!state || !browserNonce) {
      const err = new Error('Invalid or missing OAuth state binding') as Error & { status?: number };
      err.status = 400;
      throw err;
    }

    const stateKey = `oauth:state:${hashOpaqueToken(state)}`;
    // Atomic single-use read-and-delete prevents replay attacks and concurrent double consumption.
    const raw = await redisService.getDel(stateKey);
    if (!raw) {
      const err = new Error('OAuth state is invalid, expired, or already used') as Error & { status?: number };
      err.status = 400;
      throw err;
    }

    let parsed: StoredOAuthState;
    try {
      parsed = JSON.parse(raw) as StoredOAuthState;
    } catch {
      const err = new Error('Corrupted OAuth state') as Error & { status?: number };
      err.status = 400;
      throw err;
    }

    if (Date.now() - parsed.createdAt > OAUTH_STATE_TTL_SECONDS * 1000) {
      const err = new Error('OAuth state expired') as Error & { status?: number };
      err.status = 400;
      throw err;
    }

    const providedNonceHash = hashOpaqueToken(browserNonce);
    if (!safeEqualStrings(parsed.nonceHash, providedNonceHash)) {
      const err = new Error('OAuth browser session mismatch') as Error & { status?: number };
      err.status = 400;
      throw err;
    }

    return parsed;
  }

  public static generateAccessToken(user: IUserDocument): string {
    const signOptions: SignOptions = {
      algorithm: 'HS256',
      expiresIn: config.jwt.accessExpiresIn as SignOptions['expiresIn'],
    };
    return jsonwebtoken.sign(
      {
        sub: user._id.toString(),
        githubId: user.githubId,
        githubUsername: user.githubUsername,
        type: 'access',
      },
      config.jwt.accessSecret,
      signOptions
    );
  }

  public static async generateRefreshToken(
    userId: Types.ObjectId,
    familyId?: string
  ): Promise<string> {
    const rawToken = generateRandomBase64Url(48);
    const tokenHash = hashOpaqueToken(rawToken);
    const resolvedFamilyId = familyId || crypto.randomUUID();

    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + config.jwt.refreshExpiresInDays);

    await RefreshToken.create({
      userId,
      familyId: resolvedFamilyId,
      tokenHash,
      expiresAt,
    });

    return rawToken;
  }

  public static async issueSessionTokens(
    user: IUserDocument,
    familyId?: string
  ): Promise<SessionTokens> {
    const accessToken = this.generateAccessToken(user);
    const refreshToken = await this.generateRefreshToken(user._id as Types.ObjectId, familyId);
    const csrfToken = generateRandomBase64Url(24);

    return {
      accessToken,
      refreshToken,
      csrfToken,
      user: {
        id: user._id.toString(),
        githubId: user.githubId,
        githubUsername: user.githubUsername,
        displayName: user.displayName,
        avatarUrl: user.avatarUrl,
        email: user.email,
      },
    };
  }

  /**
   * Idempotently finds or creates a user, persists encrypted GitHub OAuth credentials
   * on BOTH first login and subsequent logins, and guarantees exactly one default
   * workspace Organization + OWNER Membership even under concurrent login requests.
   */
  public static async findOrCreateUser(githubProfile: {
    githubId: number;
    githubUsername: string;
    displayName?: string;
    avatarUrl?: string;
    email?: string;
    accessToken?: string;
    tokenScope?: string;
  }): Promise<IUserDocument> {
    const updateSet: Record<string, unknown> = {
      githubUsername: githubProfile.githubUsername,
    };

    if (githubProfile.displayName) {
      updateSet.displayName = githubProfile.displayName;
    }
    if (githubProfile.avatarUrl) {
      updateSet.avatarUrl = githubProfile.avatarUrl;
    }
    if (githubProfile.email) {
      updateSet.email = githubProfile.email;
    }
    if (githubProfile.accessToken) {
      const encrypted = encryptSecret(githubProfile.accessToken, 'github-oauth-token');
      updateSet.githubTokenEncrypted = encrypted.encrypted;
      updateSet.githubTokenIv = encrypted.iv;
      updateSet.githubTokenAuthTag = encrypted.authTag;
      if (githubProfile.tokenScope !== undefined) {
        updateSet.githubTokenScope = githubProfile.tokenScope;
      }
    }

    const setOnInsert: Record<string, unknown> = {
      githubId: githubProfile.githubId,
    };
    if (!githubProfile.displayName) {
      setOnInsert.displayName = githubProfile.githubUsername;
    }

    let user: IUserDocument | null = null;
    try {
      user = await User.findOneAndUpdate(
        { githubId: githubProfile.githubId },
        { $set: updateSet, $setOnInsert: setOnInsert },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      ).select('+githubTokenEncrypted +githubTokenIv +githubTokenAuthTag');
    } catch (err: any) {
      // Handle rare concurrent upsert unique-key race by retrying as update
      if (err?.code === 11000) {
        user = await User.findOneAndUpdate(
          { githubId: githubProfile.githubId },
          { $set: updateSet },
          { new: true }
        ).select('+githubTokenEncrypted +githubTokenIv +githubTokenAuthTag');
      } else {
        throw err;
      }
    }

    if (!user) {
      throw new Error('Failed to persist GitHub user record');
    }

    // Ensure exactly one default workspace exists for this user (atomic via unique partial index)
    let defaultOrg = await Organization.findOne({ ownerId: user._id, isDefault: true });
    if (!defaultOrg) {
      try {
        defaultOrg = await Organization.create({
          name: `${githubProfile.githubUsername}'s Org`,
          ownerId: user._id,
          staleThresholdHours: 48,
          isDefault: true,
        });
      } catch (err: any) {
        if (err?.code === 11000) {
          defaultOrg = await Organization.findOne({ ownerId: user._id, isDefault: true });
        } else {
          throw err;
        }
      }
    }

    if (defaultOrg) {
      try {
        await Membership.findOneAndUpdate(
          { userId: user._id, organizationId: defaultOrg._id },
          { $setOnInsert: { role: OrgRole.OWNER } },
          { upsert: true, new: true }
        );
      } catch (err: any) {
        if (err?.code !== 11000) {
          throw err;
        }
      }
    }

    return user;
  }

  /**
   * Atomically rotates a refresh token via O(1) indexed SHA-256 lookup.
   * Never scans all users' refresh tokens. Detects reuse of revoked tokens
   * and revokes the entire token family as a defensive measure.
   */
  public static async rotateRefreshToken(rawToken: string): Promise<SessionTokens | null> {
    if (!rawToken || rawToken.length < 16) return null;

    const tokenHash = hashOpaqueToken(rawToken);
    const now = new Date();

    const rotatedDoc = await RefreshToken.findOneAndUpdate(
      {
        tokenHash,
        revokedAt: null,
        expiresAt: { $gt: now },
      },
      { $set: { revokedAt: now } },
      { new: false }
    );

    if (!rotatedDoc) {
      // Reuse detection: if token exists and was already revoked, revoke entire family
      const existing = await RefreshToken.findOne({ tokenHash });
      if (existing && existing.revokedAt) {
        await RefreshToken.updateMany(
          { familyId: existing.familyId, revokedAt: null },
          { $set: { revokedAt: now } }
        );
      }
      return null;
    }

    const user = await User.findById(rotatedDoc.userId);
    if (!user) {
      return null;
    }

    return this.issueSessionTokens(user, rotatedDoc.familyId);
  }

  /**
   * Revokes a refresh token atomically on logout (O(1) indexed lookup).
   */
  public static async revokeRefreshToken(rawToken: string): Promise<boolean> {
    if (!rawToken) return false;
    const tokenHash = hashOpaqueToken(rawToken);
    const updated = await RefreshToken.findOneAndUpdate(
      { tokenHash, revokedAt: null },
      { $set: { revokedAt: new Date() } },
      { new: true }
    );
    return Boolean(updated);
  }

  /**
   * Exchanges GitHub OAuth code (with PKCE code_verifier) for access token and profile.
   */
  public static async handleGitHubOAuth(
    code: string,
    codeVerifier?: string
  ): Promise<IUserDocument> {
    if (!config.github.clientId || !config.github.clientSecret) {
      const err = new Error('GitHub OAuth client ID/secret are not configured') as Error & { status?: number };
      err.status = 400;
      throw err;
    }

    try {
      const bodyPayload: Record<string, string> = {
        client_id: config.github.clientId,
        client_secret: config.github.clientSecret,
        code,
        redirect_uri: config.github.callbackUrl,
      };
      if (codeVerifier) {
        bodyPayload.code_verifier = codeVerifier;
      }

      const tokenResponse = await axios.post(
        'https://github.com/login/oauth/access_token',
        bodyPayload,
        {
          headers: { Accept: 'application/json' },
          timeout: config.github.apiTimeoutMs,
        }
      );

      if (tokenResponse.data?.error) {
        console.error('[GitHub OAuth] Token exchange rejected', {
          error: tokenResponse.data.error,
        });
        const err = new Error(
          `GitHub OAuth failed: ${tokenResponse.data.error}${
            tokenResponse.data.error_description
              ? ` - ${tokenResponse.data.error_description}`
              : ''
          }`
        ) as Error & { status?: number };
        err.status = 400;
        throw err;
      }

      const accessToken = tokenResponse.data?.access_token;
      if (!accessToken || typeof accessToken !== 'string') {
        const err = new Error('Failed to acquire access token from GitHub') as Error & { status?: number };
        err.status = 502;
        throw err;
      }

      const userResponse = await axios.get('https://api.github.com/user', {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'ReviewRelay-App',
        },
        timeout: config.github.apiTimeoutMs,
      });

      const ghUser = userResponse.data;
      if (!ghUser || typeof ghUser.id !== 'number' || typeof ghUser.login !== 'string') {
        const err = new Error('Invalid user profile returned by GitHub') as Error & { status?: number };
        err.status = 502;
        throw err;
      }

      if (!this.isUserAllowed(ghUser.id)) {
        const err = new Error(
          'This GitHub account is not authorized to access this ReviewRelay instance'
        ) as Error & { status?: number };
        err.status = 403;
        throw err;
      }

      const tokenScope =
        (tokenResponse.headers?.['x-oauth-scopes'] as string | undefined) ||
        tokenResponse.data?.scope ||
        '';

      return await this.findOrCreateUser({
        githubId: ghUser.id,
        githubUsername: ghUser.login,
        displayName: ghUser.name || ghUser.login,
        avatarUrl: ghUser.avatar_url,
        email: ghUser.email || undefined,
        accessToken,
        tokenScope,
      });
    } catch (err) {
      throw this.sanitizeGitHubOAuthError(err);
    }
  }

  public static async getGitHubAccessTokenForUser(userId: string): Promise<string | null> {
    const user = await User.findById(userId).select(
      '+githubTokenEncrypted +githubTokenIv +githubTokenAuthTag'
    );
    if (!user) {
      return null;
    }

    return decryptSecret(
      {
        encrypted: user.githubTokenEncrypted,
        iv: user.githubTokenIv,
        authTag: user.githubTokenAuthTag,
      },
      'github-oauth-token'
    );
  }
}
