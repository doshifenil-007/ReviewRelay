import { Request, Response, NextFunction } from 'express';
import { AuthService } from '../services/auth.service';
import { Membership } from '../models/Membership';
import { User } from '../models/User';
import { config } from '../config/env';
import {
  COOKIE_NAMES,
  clearAuthCookies,
  clearOAuthNonceCookie,
  parseCookies,
  setAuthCookies,
  setOAuthNonceCookie,
} from '../utils/cookies';
import { generateRandomBase64Url } from '../utils/crypto';

export class AuthController {
  /**
   * Generates a browser-bound, single-use GitHub OAuth authorization URL with PKCE S256.
   */
  public static async getGitHubAuthUrl(
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    try {
      const includePrivateRepos = req.query.privateRepos === 'true';
      const { url, nonce } = await AuthService.createOAuthAuthorizationRequest({
        includePrivateRepos,
      });

      setOAuthNonceCookie(res, nonce);
      res.json({ url });
    } catch (err) {
      next(err);
    }
  }

  /**
   * Handles GitHub OAuth callback: verifies single-use state + browser binding + PKCE,
   * sets Secure HttpOnly session cookies, and redirects with NO tokens in URL.
   */
  public static async handleCallback(
    req: Request,
    res: Response
  ): Promise<void> {
    const cookies = parseCookies(req);
    const browserNonce = cookies[COOKIE_NAMES.OAUTH_NONCE];
    clearOAuthNonceCookie(res);

    const oauthError = typeof req.query.error === 'string' ? req.query.error : undefined;
    if (oauthError) {
      const safeError = oauthError === 'access_denied' ? 'access_denied' : 'oauth_failed';
      res.redirect(`${config.corsOrigin}/auth/callback?status=error&reason=${safeError}`);
      return;
    }

    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const state = typeof req.query.state === 'string' ? req.query.state : '';

    if (!code || !state) {
      res.redirect(`${config.corsOrigin}/auth/callback?status=error&reason=invalid_callback`);
      return;
    }

    try {
      const stateData = await AuthService.consumeOAuthState(state, browserNonce);
      const user = await AuthService.handleGitHubOAuth(code, stateData.codeVerifier);
      const session = await AuthService.issueSessionTokens(user);

      setAuthCookies(res, {
        accessToken: session.accessToken,
        refreshToken: session.refreshToken,
        csrfToken: session.csrfToken,
      });

      res.redirect(`${config.corsOrigin}/auth/callback?status=ok`);
    } catch (err: any) {
      const status = Number(err?.status) || 500;
      const reason =
        status === 403
          ? 'unauthorized_account'
          : status === 400
          ? 'invalid_state'
          : 'auth_failed';
      console.error(`[GitHub OAuth] Callback failed (reason=${reason})`);
      res.redirect(`${config.corsOrigin}/auth/callback?status=error&reason=${reason}`);
    }
  }

  /**
   * Atomically rotates refresh token via HttpOnly cookie (or body fallback for API tests).
   */
  public static async refreshTokens(
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    try {
      const cookies = parseCookies(req);
      const cookieToken = cookies[COOKIE_NAMES.REFRESH_TOKEN];
      const bodyToken = typeof req.body?.refreshToken === 'string' ? req.body.refreshToken : undefined;
      const refreshToken = cookieToken || bodyToken;

      if (!refreshToken) {
        clearAuthCookies(res);
        res.status(401).json({ error: 'Refresh token is required' });
        return;
      }

      const session = await AuthService.rotateRefreshToken(refreshToken);
      if (!session) {
        clearAuthCookies(res);
        res.status(401).json({ error: 'Invalid, expired, or revoked refresh token' });
        return;
      }

      setAuthCookies(res, {
        accessToken: session.accessToken,
        refreshToken: session.refreshToken,
        csrfToken: session.csrfToken,
      });

      // Never return raw tokens to browser cookie clients; return only user metadata.
      if (cookieToken) {
        res.json({ ok: true, user: session.user });
      } else {
        res.json({
          accessToken: session.accessToken,
          refreshToken: session.refreshToken,
          user: session.user,
        });
      }
    } catch (err) {
      next(err);
    }
  }

  /**
   * Revokes refresh token atomically and clears all session cookies.
   */
  public static async logout(
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    try {
      const cookies = parseCookies(req);
      const refreshToken =
        cookies[COOKIE_NAMES.REFRESH_TOKEN] ||
        (typeof req.body?.refreshToken === 'string' ? req.body.refreshToken : undefined);

      if (refreshToken) {
        await AuthService.revokeRefreshToken(refreshToken);
      }

      clearAuthCookies(res);
      res.json({ message: 'Logged out successfully' });
    } catch (err) {
      clearAuthCookies(res);
      next(err);
    }
  }

  /**
   * Returns current authenticated user and organizations.
   */
  public static async getMe(
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    try {
      const userId = req.user?.id;
      const user = await User.findById(userId);
      if (!user) {
        clearAuthCookies(res);
        res.status(404).json({ error: 'User not found' });
        return;
      }

      // Ensure browser sessions always hold a CSRF double-submit cookie
      const cookies = parseCookies(req);
      if (req.authSource === 'cookie' && !cookies[COOKIE_NAMES.CSRF_TOKEN]) {
        res.cookie(COOKIE_NAMES.CSRF_TOKEN, generateRandomBase64Url(24), {
          httpOnly: false,
          secure: config.isCookieSecure,
          sameSite: 'lax',
          path: '/',
          maxAge: config.jwt.refreshExpiresInDays * 24 * 60 * 60 * 1000,
        });
      }

      const memberships = await Membership.find({ userId: user._id }).populate('organizationId');

      const organizations = memberships
        .filter((m) => m.organizationId)
        .map((m: any) => ({
          id: m.organizationId._id.toString(),
          name: m.organizationId.name,
          role: m.role,
          staleThresholdHours: m.organizationId.staleThresholdHours,
        }));

      res.json({
        user: {
          id: user._id.toString(),
          githubId: user.githubId,
          githubUsername: user.githubUsername,
          displayName: user.displayName,
          avatarUrl: user.avatarUrl,
          email: user.email,
        },
        organizations,
      });
    } catch (err) {
      next(err);
    }
  }
}
