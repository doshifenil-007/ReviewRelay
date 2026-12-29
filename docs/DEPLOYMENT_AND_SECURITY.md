# ReviewRelay — Security Audit, Environment Table & Deployment Guide

> **Owner:** Fenil Doshi (derived from verified GitHub account ID via `GITHUB_ALLOWED_USER_IDS`, never hardcoded by name)  
> **Repository:** `https://github.com/doshifenil-007/ReviewRelay`  
> **Base Snapshot Audited:** `806be348abaf043e4443dd384d45ababf69ba65a`  
> **Important:** No secrets, connection strings, passwords, or `.env` values are included in this document.

---

## 1. Redacted Ownership & Connection Audit

| Service / Target | Purpose | File(s) | Variable Name(s) | Ownership Evidence | Action Required |
|---|---|---|---|---|---|
| GitHub Repo (`doshifenil-007/ReviewRelay`) | Source code & CI | `.git/config`, `.github/workflows/ci.yml` | N/A | Origin remote matches `doshifenil-007/ReviewRelay.git`; sole commit `806be348` authored by `Fenil Doshi <fenildoshiwork07@gmail.com>` | Review collaborators, deploy keys, Actions secrets, webhooks, branch protections in GitHub UI |
| MongoDB (`reviewrelay_prod`) | Primary DB (users, orgs, repos, PRs, refresh tokens, webhook events) | `apps/api/src/config/db.ts`, `apps/api/src/config/env.ts` | `MONGODB_URI` | Local `.env` points to `mongodb://localhost:27017/reviewrelay` (redacted). No external Atlas URI in repo | Provision **new empty** MongoDB Atlas cluster & `reviewrelay_prod` DB in **your** account with dedicated least-privilege user |
| Redis (`rediss://`) | OAuth state, rate limits, short-lived webhook locks | `apps/api/src/config/redis.ts`, `apps/api/src/config/env.ts` | `REDIS_URL` | Local `.env` points to `redis://localhost:6379` (redacted). No external Redis URI in repo | Provision **new** TLS-authenticated Redis (`rediss://`) in **your** account (e.g., Upstash Free/Pay-as-you-go) |
| GitHub OAuth API | User login & verified repo listing/sync | `apps/api/src/services/auth.service.ts`, `apps/api/src/services/github.service.ts` | `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `GITHUB_CALLBACK_URL`, `GITHUB_ALLOWED_USER_IDS` | Local `.env` has empty `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `GITHUB_ALLOWED_USER_IDS` | Create **new** GitHub OAuth App under your GitHub account; enter credentials privately in `.env` and Vercel |
| GitHub Webhooks | Inbound signed PR & review events | `apps/api/src/controllers/webhook.controller.ts` | Per-repo encrypted secret (`repository.webhookSecretEncrypted`) | No shared secret required in hosted envs | Generate unique secret when connecting each repo in Settings; install on your repo with `application/json` + SSL verification |
| Vercel Hosting | Single-origin HTTPS SPA + Express API function | `vercel.json`, `api/index.ts`, `apps/api/src/vercel.ts` | All hosted env vars | No `.vercel/` folder or deploy hooks found in repo | Create **new** Vercel project in your team; disable previews until isolated preview DB/Redis/OAuth exist |
| Previous Contributor References | Removed personal infrastructure/defaults | Entire tracked repo scanned | N/A | Local redacting scan found **0** references to `divya`, `langlia`, old `mongodb+srv://`, old `rediss://`, old `vercel.app`, `onrender.com`, `railway.app`, or exposed tokens | Confirm in GitHub/Vercel/Atlas/Redis dashboards that no prior collaborator retains access |
| Unrelated Local Files | Untracked scratch files | `temp.exe`, `temp.py` | N/A | Preserved untouched; `temp.py` is an unrelated Flask/SQLite snippet | Review and remove or ignore manually before committing (do not push to GitHub) |

---

## 2. Reconciled Environment Variable Reference Table

Every variable below matches the final code in `apps/api/src/config/env.ts`, `docker-compose*.yml`, and `.env.example`.

| Variable | Consumer | Environments | Where to Obtain | Validation Rules | Restart / Redeploy |
|---|---|---|---|---|---|
| `APP_ENV` | API (`env.ts`) | All | Set explicitly (`development`, `test`, `preview`, `staging`, `production`) | Must match `NODE_ENV` / `VERCEL_ENV` without conflict | Yes |
| `NODE_ENV` | API, Node runtime | All | `development` / `test` / `production` | Cannot be `production` while `APP_ENV` is `development`/`test` | Yes |
| `PORT` | API (`server.ts`) | Local / Docker | Default `4000` | Positive integer | Yes |
| `HOST` | API (`server.ts`) | Local / Docker | `127.0.0.1` local, `0.0.0.0` in Docker | Default `127.0.0.1` | Yes |
| `TRUST_PROXY_HOPS` | API (`app.ts`) | All | `0` local, `1` on Vercel/nginx | Non-negative integer; controls `req.ip` for rate limiting | Yes |
| `CORS_ORIGIN` | API (`app.ts`, `auth.controller.ts`) | All | Exact origin, e.g. `https://<your-domain>` (no trailing slash) | Hosted: exact `https://` origin, no path/query/hash | Yes |
| `MONGODB_URI` | API (`db.ts`) | All | Atlas Connect → Drivers (`mongodb+srv://...`) | Hosted: auth required, TLS required, no bypass flags, explicit DB name (`reviewrelay_prod`), no placeholders | Yes |
| `REDIS_URL` | API (`redis.ts`) | All | Upstash / managed Redis TLS URL | Hosted: `rediss://` required, password required, no placeholders | Yes |
| `JWT_ACCESS_SECRET` | API (`auth.service.ts`, `auth.middleware.ts`) | All | `crypto.randomBytes(32).toString('base64url')` | Hosted: ≥32 chars, non-placeholder, unique (no reuse) | Yes |
| `JWT_REFRESH_SECRET` | API (`env.ts`) | All | Separate `crypto.randomBytes(32).toString('base64url')` | Hosted: ≥32 chars, non-placeholder, unique (no reuse) | Yes |
| `JWT_ACCESS_EXPIRY` | API (`auth.service.ts`, `cookies.ts`) | All | Default `15m` | Short-lived duration (e.g., `15m`) | Yes |
| `JWT_REFRESH_EXPIRY_DAYS` | API (`auth.service.ts`, `cookies.ts`) | All | Default `7` | Positive integer | Yes |
| `GITHUB_TOKEN_ENCRYPTION_KEY` | API (`utils/crypto.ts`) | All | Third unique `crypto.randomBytes(32).toString('base64url')` | Hosted: ≥32 chars, non-placeholder, unique (HKDF derives separate keys for OAuth tokens & webhook secrets) | Yes (re-encrypt required if changed) |
| `GITHUB_CLIENT_ID` | API (`auth.service.ts`) | All | GitHub → Settings → Developer settings → OAuth Apps | Required in hosted envs | Yes |
| `GITHUB_CLIENT_SECRET` | API (`auth.service.ts`) | All | Same GitHub OAuth App (generated privately) | Required in hosted envs | Yes |
| `GITHUB_CALLBACK_URL` | API (`auth.service.ts`) | All | `https://<your-domain>/api/auth/github/callback` (local: `http://localhost:4000/api/auth/github/callback`) | Hosted: HTTPS and same origin as `CORS_ORIGIN` | Yes |
| `GITHUB_ALLOWED_USER_IDS` | API (`auth.service.ts`) | All | Numeric ID from `https://api.github.com/users/<login>` | Positive numeric IDs (comma-separated). Fail-closed when `GITHUB_REQUIRE_ALLOWLIST=true` | Yes |
| `GITHUB_REQUIRE_ALLOWLIST` | API (`auth.service.ts`) | All | `true` (default in hosted) / `false` (CI only) | Boolean | Yes |
| `GITHUB_INCLUDE_PRIVATE_REPOS` | API (`auth.service.ts`) | All | `false` default (`public_repo`); `true` enables `repo` scope by default | Boolean; users can also opt in on landing page checkbox | Yes |
| `GITHUB_API_TIMEOUT_MS` | API (`github.service.ts`) | All | Default `15000` | Positive integer | Yes |
| `GITHUB_WEBHOOK_SECRET` | **Local simulator only** | Local only | One-time secret copied from Settings UI for your test repo | **Ignored in hosted envs** (all hosted webhooks use encrypted per-repo secrets) | N/A |
| `RATE_LIMIT_MAX_REQUESTS` | API (`app.ts`) | All | Default `100` | Positive integer | Yes |
| `RATE_LIMIT_WINDOW_SECONDS` | API (`app.ts`) | All | Default `60` | Positive integer | Yes |
| `AUTH_RATE_LIMIT_MAX_REQUESTS` | API (`auth.routes.ts`) | All | Default `20` | Positive integer | Yes |
| `AUTH_RATE_LIMIT_WINDOW_SECONDS` | API (`auth.routes.ts`) | All | Default `60` | Positive integer | Yes |
| `MONGO_ROOT_USERNAME` / `MONGO_ROOT_PASSWORD` / `MONGO_APP_USERNAME` / `MONGO_APP_PASSWORD` / `REDIS_PASSWORD` | Local `docker-compose.yml` | Local Docker only | Unique random values in `.env` | Required by Compose; never used in Vercel | Restart Compose |

> **Frontend (`VITE_*`) check:** Zero secrets are placed in `VITE_*` variables or browser bundles.

---

## 3. Hosting Feasibility, Runtime Limits & Costs

| Component | Recommended Plan | Key Limits & Considerations | Cost |
|---|---|---|---|
| **Vercel** (Frontend + `api/index.ts`) | Hobby (personal non-commercial) or Pro | Request/response body limit: **4.5 MB** default (sufficient for GitHub PR/review webhooks, typically <1 MB). Node.js Fluid Compute caches warm DB/Redis connections (`maxPoolSize: 5`). Explicit `/api/(.*)` → `/api/index` rewrite; SPA rewrite excludes `/api/*`. `bodyParser: false` preserves raw HMAC bytes. | \$0 Hobby (non-commercial) / \$20/mo Pro (includes static egress IPs option on Pro/Enterprise) |
| **MongoDB Atlas** (`reviewrelay_prod`) | M0 Free (sandbox/personal) or M10+ (production/private networking) | M0: 512 MB storage, 500 max connections, TLS 1.2+ enforced via `mongodb+srv://`. **Network access tradeoff:** M0 does not support VPC peering/PrivateLink, and Vercel Hobby uses dynamic egress IPs. On M0+Hobby, Atlas IP Access List requires `0.0.0.0/0` protected by a strong dedicated DB user scoped only to `readWrite` on `reviewrelay_prod`. For strict IP allowlisting, upgrade to **Vercel Pro (Static IPs)** + Atlas IP list (or Atlas Flex/M10 + PrivateLink). | \$0 M0 / paid for M10+ |
| **Managed Redis** (Upstash Redis) | Free or Pay-as-you-go | TLS `rediss://` required. Compatible with all commands used (`GET`, `SET EX NX`, `DEL`, `EVAL` Lua scripts). Free tier ~500K commands/month & 250 MB storage. | \$0 Free / usage-based |

> **Smallest working alternative if `0.0.0.0/0` on Atlas M0 is unacceptable:** Deploy `docker-compose.prod.yml` behind a TLS reverse proxy (e.g., Caddy) on a single VPS with a fixed outbound IPv4 address, and allowlist only that single IP in Atlas.

---

## 4. Account-Owner Setup Steps (Enter Values Privately)

### Step A — MongoDB Atlas (New Empty Database)
1. Log in to **MongoDB Atlas** → create a **new Project** (e.g., `ReviewRelay-Prod`) and verify **Project Access** lists only you.
2. Deploy a new cluster (**M0** or higher) in a region near your Vercel region.
3. **Database Access** → **Add New Database User**:
   - Auth: Password (auto-generate a strong random password; do not paste in chat).
   - Privileges: **Specific Privileges** → `readWrite` on database **`reviewrelay_prod`** only.
4. **Network Access** → Add only your current dev IP first. Add Vercel Static IPs if on Pro (or review the `0.0.0.0/0` tradeoff documented in Section 3 before enabling it).
5. **Database → Connect → Drivers (Node.js)** → copy the `mongodb+srv://...` URI and append `/reviewrelay_prod?retryWrites=true&w=majority`. Confirm zero existing collections/documents exist before first login.

### Step B — Upstash Redis (New TLS Instance)
1. Log in to **Upstash Console** → **Redis → Create Database** (region near Vercel).
2. Enable **TLS** (default).
3. Copy the **`ioredis` / `rediss://` TCP URL** (starts with `rediss://default:...`).

### Step C — GitHub OAuth App
1. **GitHub → Settings → Developer settings → OAuth Apps → New OAuth App**.
2. Application name: `ReviewRelay`
3. Homepage URL: `https://<your-domain>`
4. Authorization callback URL: `https://<your-domain>/api/auth/github/callback`
5. Register, copy **Client ID**, generate a new **Client Secret** privately.
6. Confirm your numeric GitHub ID by visiting `https://api.github.com/users/<your-github-username>` (`id` field) and put it in `GITHUB_ALLOWED_USER_IDS`.

### Step D — Vercel Project (Single HTTPS Origin)
1. **Vercel → Add New → Project** → import `doshifenil-007/ReviewRelay`.
2. **Root Directory**: repository root (`.`).
3. **Node.js Version**: `20.x` (Project Settings → General).
4. Build Command & Output Directory are auto-loaded from `vercel.json` (`apps/web/dist`).
5. **Environment Variables → Scope: `Production` only** (keep **Preview** disabled/unconfigured until isolated preview Atlas/Redis/OAuth exist):
   Enter every variable from Section 2 marked Hosted/All.
6. Deploy and verify:
   - `GET https://<your-domain>/api/health/live` → `200 {"status":"alive",...}`
   - `GET https://<your-domain>/api/health/ready` → `200 {"status":"ready",...}` with `mongodb.dbName: "reviewrelay_prod"`, `mongodb.tlsEnabled: true`, `redis.tlsEnabled: true`, `redis.mode: "redis"`.
   - `GET https://<your-domain>/overview` → serves SPA HTML (deep link works, does not 404).
   - `GET https://<your-domain>/api/nonexistent` → `404 {"error":"API route not found"}` (proves SPA rewrite does **not** swallow `/api/*`).

### Step E — Per-Repository GitHub Webhook (Disposable Test Repo First)
1. Sign in to `https://<your-domain>` with your GitHub account.
2. **Settings → Connect Repository** → select your disposable test repo → click **Connect**.
3. Copy the **one-time webhook secret** shown on screen (never shown again).
4. In GitHub: **`<test-repo>` → Settings → Webhooks → Add webhook**:
   - **Payload URL**: `https://<your-domain>/api/webhooks/github`
   - **Content type**: `application/json`
   - **Secret**: paste the one-time secret
   - **SSL verification**: **Enable SSL verification**
   - **Events**: **Let me select individual events** → check **Pull requests** and **Pull request reviews**
   - **Active**: checked → **Add webhook**.
5. Verify the `ping` delivery turns green (`200`) in **Recent Deliveries** and Settings displays `● Webhook Active`.

### Step F — GitHub & Provider Access Audit Checklist
- [ ] GitHub repo → Settings → Collaborators & teams: confirm no former contributor has access.
- [ ] GitHub repo → Settings → Deploy keys, GitHub Apps, Actions secrets, Environments, Webhooks, Branch protection rules.
- [ ] Vercel → Team Members, Integrations, Project Environment Variable scopes, Domains.
- [ ] MongoDB Atlas → Project Access, Database Users, Network Access List, API Keys, Backup policy.
- [ ] Upstash Redis → Team Members, Access Controls, Usage Alerts.
- [ ] If any old credential was previously committed or shared: revoke/rotate at provider and invalidate affected sessions.

---

## 5. Complete Feature & Verification Matrix

Results are strictly separated between **automated unit/mocked tests** (run in this session) and **live/deployed tests** (awaiting your accounts & approval).

| Area / Route / Feature | Expected Behavior | Unit / Mocked | Local Live (Docker) | Preview | Production |
|---|---|---|---|---|---|
| `packages/shared` build & typecheck | Clean TS build & declarations | **PASS** | N/A | NOT RUN | NOT RUN |
| `@reviewrelay/api` typecheck & build | Zero TS errors, `dist/` built | **PASS** | N/A | NOT RUN | NOT RUN |
| `@reviewrelay/web` typecheck & build | Zero TS errors, `apps/web/dist` built | **PASS** | N/A | NOT RUN | NOT RUN |
| Env validation (`env.ts`) | Rejects placeholders, reused secrets, `redis://`, TLS bypass, conflicting modes | **PASS** | N/A | NOT RUN | NOT RUN |
| `SignatureService` (HMAC-SHA256) | Valid passes; invalid, wrong secret, tampered, malformed rejected | **PASS** | NOT RUN | NOT RUN | NOT RUN |
| `WebhookController` raw body + per-repo routing | Rejects non-JSON (415), missing headers (400), forged sig (401); routes only to matching secret connection; ignores unsupported events; marks failures retryable (500) | **PASS** | NOT RUN | NOT RUN | NOT RUN |
| Durable idempotency (`WebhookPersistenceService`) | Reclaims `FAILED` deliveries; deduplicates `PROCESSED` even after Redis expiry | **PASS** | NOT RUN | NOT RUN | NOT RUN |
| Deterministic 90m TTFR (`10:00 UTC → 11:30 UTC`) | Reports exactly `90` min; unchanged after redelivery, later review, delayed `opened`, and GitHub sync | **PASS** | NOT RUN | NOT RUN | NOT RUN |
| Out-of-order earlier review | Recomputes TTFR against earliest review timestamp | **PASS** | NOT RUN | NOT RUN | NOT RUN |
| First-login encrypted GitHub token + single default workspace | Encrypts token via HKDF AES-256-GCM on first login; creates 1 default org + `OWNER` membership; immediately decryptable | **PASS** | NOT RUN | NOT RUN | NOT RUN |
| OAuth single-use browser-bound `state` + PKCE S256 | Rejects wrong nonce & replay; challenge matches verifier; minimal `public_repo` default scope | **PASS** | NOT RUN | NOT RUN | NOT RUN |
| CSRF double-submit + Origin check | Blocks cookie-authenticated mutations missing/mismatching `X-CSRF-Token` | **PASS** | NOT RUN | NOT RUN | NOT RUN |
| Atomic O(1) refresh rotation & reuse revocation | Single atomic `findOneAndUpdate` by SHA-256 hash; revokes token family on replay | **PASS** | NOT RUN | NOT RUN | NOT RUN |
| Tenant RBAC (`OWNER` / `MEMBER` / outsider) & conflicting IDs | Rejects conflicting path/query/body IDs (400), cross-tenant repo (403), `MEMBER` patch (403), outsider (403); allows `OWNER` (200) | **PASS** | NOT RUN | NOT RUN | NOT RUN |
| `PullRequestController` (`state=all`, search, pagination) | Honors `all`/`open`/`stale`/`merged`/`closed`, regex-escaped search, `page`/`limit` | **PASS** | NOT RUN | NOT RUN | NOT RUN |
| `GitHubService` pagination, access verification & rate-limit partial sync | Verifies repo access; preserves newer webhook updates; stops on 429/403 rate limit and reports `partial: true` | **PASS** | NOT RUN | NOT RUN | NOT RUN |
| `/api/health/live` & `/api/health/ready` | Clean liveness/readiness responses with redacted metadata | **PASS** (live) | NOT RUN | NOT RUN | NOT RUN |
| Landing page (`/`) + private repo checkbox + theme toggle | Clean UI, no demo login, optional `repo` scope opt-in | Build PASS | NOT RUN | NOT RUN | BLOCKED (needs OAuth App) |
| `/auth/callback` clean redirect, denied/expired/replayed UI | No tokens in URL or browser storage; friendly error cards | Build PASS | NOT RUN | NOT RUN | BLOCKED (needs OAuth App) |
| Overview (`/overview`), PRs (`/pull-requests`), PR Details (`/pull-requests/:id`), Analytics (`/analytics`), Reviewers (`/reviewers`), Settings (`/settings`), 404 (`/*`) | Full interactive browser flows, reload, workspace switching, SLA persistence, connect/sync/rotate/disconnect, responsive nav | Build PASS | BLOCKED (needs local Docker daemon + OAuth) | BLOCKED (isolated preview env not yet provisioned) | BLOCKED (needs user accounts: Atlas, Redis, OAuth, Vercel) |
| Live GitHub PR lifecycle + real signed webhook + redelivery + 90m verification | Open PR → request reviewer → review → merge → redeliver → reload without duplicates | N/A | N/A | NOT RUN | BLOCKED (needs deployed HTTPS URL & disposable test repo) |

---

## 6. Release Decision

**Decision: READY FOR ISOLATED PROVISIONING — NOT YET CLEARED FOR PRODUCTION TRAFFIC**

All code-level security hardening, unit/integration regression tests, typechecks, and production builds must pass before provisioning. Live production release remains **BLOCKED** pending:
1. New empty **MongoDB Atlas** (`reviewrelay_prod`), **TLS Redis** (`rediss://`), **GitHub OAuth App**, and **Vercel** project created in Fenil's accounts.
2. Entering secrets privately in Vercel **Production** environment scope (with Previews disabled until isolated).
3. Verifying GitHub/Vercel/Atlas/Redis collaborator access audit checklist (Section 4F).
4. Running the live end-to-end verification on a disposable test repository you own (including real signed webhook delivery, redelivery, and dashboard reload).
5. Resolving local `.git` directory ownership/ACL so you can commit and push on a branch (`harden/reviewrelay-fenil`).
