# ReviewRelay — Engineering Intelligence Platform

> Pull request intelligence and review velocity analytics for engineering organizations.

For the step-by-step **Windows PowerShell Runbook** from a clean clone, see [docs/RUNBOOK_WINDOWS.md](docs/RUNBOOK_WINDOWS.md).
For the **Redacted Ownership Audit, Environment Reference Table, Provider Setup Guide, and Verification Matrix**, see [docs/DEPLOYMENT_AND_SECURITY.md](docs/DEPLOYMENT_AND_SECURITY.md).

---

## 1. Overview & Architecture

ReviewRelay connects to GitHub repositories you explicitly select via **per-repository HMAC-SHA256 signed webhooks**, maintains pull request lifecycles in MongoDB, tracks review latency (average, median, P90), detects stale PRs against a configurable SLA threshold, and displays reviewer workload balance.

```mermaid
flowchart TD
    GH[GitHub Repository Webhook] -->|HMAC-SHA256 Signed POST| API[ReviewRelay API / Express]
    subgraph Ingestion Pipeline
        API --> RAW[Exact Raw Body Capture]
        RAW --> SIG[Per-Repo Encrypted Secret Verification]
        SIG -->|Invalid| REJECT[401 Unauthorized]
        SIG -->|Valid| LOCK[Redis Short-Lived Processing Lock]
        LOCK --> CLAIM[(MongoDB WebhookEvent Durable Claim)]
        CLAIM -->|Duplicate| DUP[200 OK: Durable Duplicate Ignored]
        CLAIM -->|Claimed| PROCESSOR[EventProcessorService]
        PROCESSOR --> PR_STORE[(MongoDB PullRequest Collection)]
    end
    subgraph Dashboard
        WEB[React + Vite SPA] -->|HttpOnly Secure Same-Origin Cookies + CSRF| API
        API --> RBAC[Tenant RBAC Middleware]
        RBAC --> METRICS[MetricsService]
    end
```

---

## 2. Tech Stack

- **Frontend**: React 18, TypeScript, Vite, React Router v6, Tailwind CSS, Recharts, TanStack Query, Lucide Icons.
- **Backend**: Node.js 20+, Express, TypeScript, Mongoose (MongoDB), ioredis (Redis), Zod, `jsonwebtoken`.
- **Security**:
  - Same-origin `HttpOnly`, `Secure` (production/HTTPS), `SameSite=Lax` session cookies + double-submit CSRF protection (`X-CSRF-Token` + Origin check).
  - Browser-bound, single-use OAuth `state` + **PKCE S256**.
  - Minimal default GitHub OAuth scopes (`read:user user:email public_repo`; opt-in `repo` scope for private repos).
  - Atomic O(1) SHA-256 refresh token rotation with family reuse detection.
  - HKDF domain-separated AES-256-GCM encryption for stored GitHub OAuth tokens and per-repository webhook secrets.
  - Durable MongoDB webhook delivery claiming (`repositoryId` + `deliveryId` unique index) with Redis short-lived locks and safe retry for failed deliveries.
  - Explicit allowlist enforcement (`GITHUB_ALLOWED_USER_IDS`) in hosted environments. No demo login endpoint.
- **Hosting (recommended)**: Single HTTPS origin on Vercel (static Vite SPA + `api/index.ts` wrapping compiled `@reviewrelay/api`) with dedicated MongoDB Atlas (`reviewrelay_prod`) and TLS-authenticated Redis (`rediss://`).

---

## 3. Quick Start (Windows PowerShell)

```powershell
npm ci
Copy-Item .env.example .env
# Populate .env privately with unique random secrets (see docs/RUNBOOK_WINDOWS.md)
docker compose up -d mongodb redis
npm run build --workspace=@reviewrelay/shared
npm run dev:api   # Terminal 1 (http://127.0.0.1:4000)
npm run dev:web   # Terminal 2 (http://localhost:5173)
```

---

## 4. Build, Typecheck & Test

```powershell
npm run build --workspace=@reviewrelay/shared
npm run typecheck
npm run test
npm run build --workspace=@reviewrelay/api
npm run build --workspace=@reviewrelay/web
```

---

## 5. Key API Endpoints

| Method | Endpoint | Purpose | Access |
|---|---|---|---|
| `GET` | `/api/health` / `/api/health/live` | Liveness check | Public |
| `GET` | `/api/health/ready` | Readiness check (MongoDB & Redis, redacted metadata) | Public |
| `POST` | `/api/webhooks/github` | Raw-body HMAC-SHA256 verified GitHub webhook ingestion | Per-repo HMAC |
| `GET` | `/api/auth/github` | Initiates browser-bound OAuth + PKCE S256 flow | Public (rate limited) |
| `GET` | `/api/auth/github/callback` | Exchanges code, sets HttpOnly cookies, clean redirect | Public (rate limited) |
| `POST` | `/api/auth/refresh` | Atomic refresh token rotation (cookie or API body) | Rate limited |
| `POST` | `/api/auth/logout` | Revokes refresh token and clears cookies | CSRF-protected for cookies |
| `GET` | `/api/auth/me` | Current user + workspaces | Authenticated |
| `GET` / `POST` | `/api/organizations` | List / create workspaces | Authenticated |
| `GET` / `PATCH` | `/api/organizations/:id` | Read / update SLA threshold & name | Member / Owner |
| `GET` | `/api/organizations/:id/members` | List workspace members | Member |
| `GET` | `/api/repositories/github/accessible` | List accessible GitHub repositories | Authenticated |
| `GET` / `POST` | `/api/repositories` | List / connect verified repo (returns webhook secret once) | Member / Owner |
| `POST` | `/api/repositories/sync-github` | Sync **connected** repositories & review history | Owner |
| `POST` | `/api/repositories/:repositoryId/sync` | Sync one connected repository | Owner |
| `POST` | `/api/repositories/:repositoryId/rotate-secret` | Rotate encrypted per-repo webhook secret (returned once) | Owner |
| `DELETE` | `/api/repositories/:repositoryId` | Disconnect repo and remove its stored PR/webhook data | Owner |
| `GET` | `/api/pull-requests` | Paginated, searchable PR list (`all`/`open`/`stale`/`merged`/`closed`) | Member |
| `GET` | `/api/pull-requests/:id` | PR details, metrics, and event timeline | Member |
| `GET` | `/api/analytics/overview` | KPIs, health counts, daily time series | Member |
| `GET` | `/api/analytics/review-speed` | Avg, median, and P90 first-review time | Member |
| `GET` | `/api/analytics/reviewer-workload` | Reviewer completed/pending counts and share | Member |

---

## 6. Security Notes

- Never commit `.env`, certificates, private keys, or provider tokens.
- Per-repository webhook secrets are generated uniquely on connect/rotation, encrypted at rest with AES-256-GCM, and never returned on subsequent reads.
- Hosted environments (`preview`, `staging`, `production`, Vercel) reject placeholder values, reused secrets, missing credentials, disabled TLS, and certificate-validation bypass flags.
- `scripts/simulate-webhook.js` refuses non-loopback targets so test simulations cannot hit remote or production deployments.
