import dotenv from 'dotenv';
import path from 'path';

// Load from repository root .env or local cwd (never overrides already-set process env)
dotenv.config({ path: path.resolve(__dirname, '../../../../.env') });
dotenv.config();

type AppEnvironment = 'development' | 'test' | 'preview' | 'staging' | 'production';

const VALID_APP_ENVS = new Set<AppEnvironment>([
  'development',
  'test',
  'preview',
  'staging',
  'production',
]);

const PLACEHOLDER_PATTERNS = [
  /generate-a-/i,
  /replace-with-/i,
  /change-me/i,
  /your-/i,
  /placeholder/i,
  /example/i,
  /url_encoded_app_password/i,
  /redis_password/i,
  /^dev-access-secret/i,
  /^dev-refresh-secret/i,
  /^reviewrelay-webhook-secret-token$/i,
  /^secret$/i,
  /^password$/i,
  /^changeme$/i,
  /^123456/,
];

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function isPlaceholderValue(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (PLACEHOLDER_PATTERNS.some((pattern) => pattern.test(trimmed))) {
    return true;
  }
  // Reject trivial repeated characters (e.g., "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
  if (new Set(trimmed).size < 6) {
    return true;
  }
  return false;
}

function parsePositiveInt(raw: string | undefined, fallback: number, name: string): number {
  if (!raw || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return parsed;
}

function parseNonNegativeInt(raw: string | undefined, fallback: number, name: string): number {
  if (!raw || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`${name} must be a non-negative integer`);
  }
  return parsed;
}

function parseBoolean(raw: string | undefined, fallback: boolean): boolean {
  if (!raw || raw.trim() === '') return fallback;
  return raw.trim().toLowerCase() === 'true' || raw.trim() === '1';
}

function parseAllowedGitHubUserIds(raw: string | undefined, strict: boolean): number[] {
  if (!raw || raw.trim() === '') return [];
  const tokens = raw
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);

  const ids: number[] = [];
  for (const token of tokens) {
    if (!/^\d+$/.test(token)) {
      if (strict) {
        throw new Error('GITHUB_ALLOWED_USER_IDS must contain only positive numeric GitHub user IDs');
      }
      continue;
    }
    const num = Number(token);
    if (!Number.isSafeInteger(num) || num <= 0) {
      if (strict) {
        throw new Error('GITHUB_ALLOWED_USER_IDS contains an invalid numeric GitHub user ID');
      }
      continue;
    }
    ids.push(num);
  }
  return Array.from(new Set(ids));
}

const isVercel = Boolean(process.env.VERCEL);
const vercelEnv = (process.env.VERCEL_ENV || '').toLowerCase();
const nodeEnv = (process.env.NODE_ENV || 'development').toLowerCase();
const rawAppEnv = (process.env.APP_ENV || '').toLowerCase();

// Derive canonical APP_ENV
let resolvedEnv: string;
if (rawAppEnv) {
  resolvedEnv = rawAppEnv;
} else if (vercelEnv === 'production' || vercelEnv === 'preview') {
  resolvedEnv = vercelEnv;
} else if (nodeEnv === 'production' || nodeEnv === 'test' || nodeEnv === 'development') {
  resolvedEnv = nodeEnv;
} else {
  resolvedEnv = 'development';
}

if (!VALID_APP_ENVS.has(resolvedEnv as AppEnvironment)) {
  throw new Error(
    `Invalid APP_ENV "${resolvedEnv}". Allowed values: development, test, preview, staging, production`
  );
}

const env = resolvedEnv as AppEnvironment;
const isStrictEnv = env === 'production' || env === 'preview' || env === 'staging' || isVercel;

// Reject conflicting modes in hosted/strict environments
if (isVercel && (env === 'development' || env === 'test')) {
  throw new Error('Conflicting mode: hosted Vercel runtime cannot run with APP_ENV=development or test');
}
if (vercelEnv === 'production' && env !== 'production') {
  throw new Error('Conflicting mode: VERCEL_ENV=production requires APP_ENV=production');
}
if (nodeEnv === 'production' && (env === 'development' || env === 'test')) {
  throw new Error('Conflicting mode: NODE_ENV=production cannot be combined with APP_ENV=development or test');
}

const configuredMongoUri =
  process.env.MONGODB_URI || (isStrictEnv ? '' : 'mongodb://127.0.0.1:27017/reviewrelay');
const configuredRedisUrl =
  process.env.REDIS_URL || (isStrictEnv ? '' : 'redis://127.0.0.1:6379');
const rawCorsOrigin =
  process.env.CORS_ORIGIN || (isStrictEnv ? '' : 'http://localhost:5173');
const rawCallbackUrl =
  process.env.GITHUB_CALLBACK_URL ||
  (isStrictEnv ? '' : 'http://localhost:4000/api/auth/github/callback');

const corsOrigin = rawCorsOrigin.replace(/\/+$/, '');
const githubCallbackUrl = rawCallbackUrl.trim();

const githubAllowedUserIds = parseAllowedGitHubUserIds(
  process.env.GITHUB_ALLOWED_USER_IDS,
  isStrictEnv
);

const validateStrictUrls = () => {
  if (!configuredMongoUri || !configuredRedisUrl || !corsOrigin || !githubCallbackUrl) {
    throw new Error(
      'Hosted environments require MONGODB_URI, REDIS_URL, CORS_ORIGIN, and GITHUB_CALLBACK_URL'
    );
  }

  let mongoUrl: URL;
  let redisUrl: URL;
  let corsUrl: URL;
  let callbackUrl: URL;

  try {
    mongoUrl = new URL(configuredMongoUri);
    redisUrl = new URL(configuredRedisUrl);
    corsUrl = new URL(corsOrigin);
    callbackUrl = new URL(githubCallbackUrl);
  } catch {
    throw new Error('Database, Redis, CORS_ORIGIN, and GITHUB_CALLBACK_URL must be valid URLs');
  }

  if (
    !['mongodb:', 'mongodb+srv:'].includes(mongoUrl.protocol) ||
    !mongoUrl.username ||
    !mongoUrl.password ||
    isPlaceholderValue(safeDecode(mongoUrl.password))
  ) {
    throw new Error(
      'Hosted MONGODB_URI must use an authenticated MongoDB connection string without placeholders'
    );
  }

  // Enforce TLS and reject certificate bypass flags
  const tlsParam = mongoUrl.searchParams.get('tls');
  const sslParam = mongoUrl.searchParams.get('ssl');
  const insecureParams = [
    mongoUrl.searchParams.get('tlsInsecure'),
    mongoUrl.searchParams.get('tlsAllowInvalidCertificates'),
    mongoUrl.searchParams.get('tlsAllowInvalidHostnames'),
    mongoUrl.searchParams.get('sslValidate'),
  ];

  if (tlsParam === 'false' || sslParam === 'false') {
    throw new Error('TLS cannot be disabled on MONGODB_URI in hosted environments');
  }
  if (
    mongoUrl.searchParams.get('tlsInsecure') === 'true' ||
    mongoUrl.searchParams.get('tlsAllowInvalidCertificates') === 'true' ||
    mongoUrl.searchParams.get('tlsAllowInvalidHostnames') === 'true' ||
    mongoUrl.searchParams.get('sslValidate') === 'false'
  ) {
    throw new Error('Insecure TLS verification bypass options are forbidden on MONGODB_URI');
  }
  if (mongoUrl.protocol === 'mongodb:' && tlsParam !== 'true' && sslParam !== 'true') {
    throw new Error('Hosted MONGODB_URI must enable TLS (use mongodb+srv:// or add tls=true)');
  }
  void insecureParams;

  // Ensure explicit non-empty database name
  const dbName = mongoUrl.pathname.replace(/^\//, '').trim();
  if (!dbName) {
    throw new Error('Hosted MONGODB_URI must explicitly specify a database name (e.g., /reviewrelay_prod)');
  }

  if (
    redisUrl.protocol !== 'rediss:' ||
    !redisUrl.password ||
    isPlaceholderValue(safeDecode(redisUrl.password))
  ) {
    throw new Error('Hosted REDIS_URL must use TLS (rediss://) and a non-placeholder password');
  }

  if (corsUrl.protocol !== 'https:' || corsUrl.pathname !== '/' || corsUrl.search || corsUrl.hash) {
    throw new Error('Hosted CORS_ORIGIN must be an exact https:// origin with no path, query, or hash');
  }
  if (callbackUrl.protocol !== 'https:') {
    throw new Error('Hosted GITHUB_CALLBACK_URL must use HTTPS');
  }
  if (callbackUrl.origin !== corsUrl.origin) {
    throw new Error('Hosted GITHUB_CALLBACK_URL must share the same HTTPS origin as CORS_ORIGIN');
  }
};

if (isStrictEnv) {
  validateStrictUrls();
}

const getSecret = (name: string, options: { requiredInStrict: boolean; devFallback?: string }): string => {
  const value = (process.env[name] || '').trim();
  if (isStrictEnv) {
    if (options.requiredInStrict && !value) {
      throw new Error(`${name} is required in ${env} environments`);
    }
    if (value && (value.length < 32 || isPlaceholderValue(value))) {
      throw new Error(`${name} must be a unique, non-placeholder secret of at least 32 characters`);
    }
    return value;
  }
  if (value) {
    return value;
  }
  return options.devFallback || '';
};

const jwtAccessSecret = getSecret('JWT_ACCESS_SECRET', {
  requiredInStrict: true,
  devFallback: 'local-only-access-key-not-for-production-0001',
});
const jwtRefreshSecret = getSecret('JWT_REFRESH_SECRET', {
  requiredInStrict: true,
  devFallback: 'local-only-refresh-key-not-for-production-0002',
});
const githubTokenEncryptionKey = getSecret('GITHUB_TOKEN_ENCRYPTION_KEY', {
  requiredInStrict: true,
  devFallback: 'local-only-encryption-key-not-for-production-0003',
});
// Optional local-only fallback secret for scripts/simulate-webhook.js; NEVER used in hosted environments.
const legacyWebhookSecret = isStrictEnv
  ? ''
  : getSecret('GITHUB_WEBHOOK_SECRET', {
      requiredInStrict: false,
      devFallback: '',
    });

if (isStrictEnv) {
  const secretPairs: Array<[string, string]> = [
    ['JWT_ACCESS_SECRET', jwtAccessSecret],
    ['JWT_REFRESH_SECRET', jwtRefreshSecret],
    ['GITHUB_TOKEN_ENCRYPTION_KEY', githubTokenEncryptionKey],
  ];
  const rawLegacyWebhook = (process.env.GITHUB_WEBHOOK_SECRET || '').trim();
  if (rawLegacyWebhook) {
    secretPairs.push(['GITHUB_WEBHOOK_SECRET', rawLegacyWebhook]);
  }
  const seen = new Map<string, string>();
  for (const [name, value] of secretPairs) {
    const existing = seen.get(value);
    if (existing) {
      throw new Error(`Secret reuse detected: ${name} must not match ${existing}`);
    }
    seen.set(value, name);
  }

  if (!process.env.GITHUB_CLIENT_ID?.trim() || !process.env.GITHUB_CLIENT_SECRET?.trim()) {
    throw new Error('GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET are required in hosted environments');
  }
}

const isHttpsOrigin = (() => {
  try {
    return new URL(corsOrigin).protocol === 'https:';
  } catch {
    return false;
  }
})();

const trustProxyHops = parseNonNegativeInt(
  process.env.TRUST_PROXY_HOPS,
  isVercel || isStrictEnv ? 1 : 0,
  'TRUST_PROXY_HOPS'
);

const githubIncludePrivateRepos = parseBoolean(
  process.env.GITHUB_INCLUDE_PRIVATE_REPOS,
  false
);

const requireAllowlist = parseBoolean(
  process.env.GITHUB_REQUIRE_ALLOWLIST,
  isStrictEnv
);

export const config = {
  env,
  nodeEnv,
  isStrictEnv,
  isVercel,
  isCookieSecure: isStrictEnv || isHttpsOrigin,
  host: process.env.HOST || (process.env.RENDER ? '0.0.0.0' : '127.0.0.1'),
  port: parsePositiveInt(process.env.PORT, 4000, 'PORT'),
  corsOrigin,
  trustProxyHops,

  mongodb: {
    uri: configuredMongoUri,
  },

  redis: {
    url: configuredRedisUrl,
  },

  jwt: {
    accessSecret: jwtAccessSecret,
    refreshSecret: jwtRefreshSecret,
    accessExpiresIn: process.env.JWT_ACCESS_EXPIRY || '15m',
    refreshExpiresInDays: parsePositiveInt(
      process.env.JWT_REFRESH_EXPIRY_DAYS,
      7,
      'JWT_REFRESH_EXPIRY_DAYS'
    ),
  },

  github: {
    clientId: (process.env.GITHUB_CLIENT_ID || '').trim(),
    clientSecret: (process.env.GITHUB_CLIENT_SECRET || '').trim(),
    callbackUrl: githubCallbackUrl,
    allowedUserIds: githubAllowedUserIds,
    requireAllowlist,
    includePrivateRepos: githubIncludePrivateRepos,
    // Strictly empty in hosted environments; per-repository encrypted secrets are mandatory.
    webhookSecret: legacyWebhookSecret,
    tokenEncryptionKey: githubTokenEncryptionKey,
    apiTimeoutMs: parsePositiveInt(process.env.GITHUB_API_TIMEOUT_MS, 15000, 'GITHUB_API_TIMEOUT_MS'),
  },

  rateLimit: {
    maxRequests: parsePositiveInt(process.env.RATE_LIMIT_MAX_REQUESTS, 100, 'RATE_LIMIT_MAX_REQUESTS'),
    windowSeconds: parsePositiveInt(
      process.env.RATE_LIMIT_WINDOW_SECONDS,
      60,
      'RATE_LIMIT_WINDOW_SECONDS'
    ),
    authMaxRequests: parsePositiveInt(process.env.AUTH_RATE_LIMIT_MAX_REQUESTS, 20, 'AUTH_RATE_LIMIT_MAX_REQUESTS'),
    authWindowSeconds: parsePositiveInt(
      process.env.AUTH_RATE_LIMIT_WINDOW_SECONDS,
      60,
      'AUTH_RATE_LIMIT_WINDOW_SECONDS'
    ),
  },
};

export function getPublicWebhookBaseUrl(): string {
  if (isStrictEnv || isHttpsOrigin) {
    return corsOrigin;
  }
  try {
    const callback = new URL(githubCallbackUrl);
    return callback.origin;
  } catch {
    return corsOrigin;
  }
}
