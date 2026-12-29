# ReviewRelay — Windows PowerShell Runbook (Clean Clone)

This runbook takes you from a clean clone on Windows PowerShell 5.1+ to a verified local development stack, test run, and production deployment build.

> **Safety rule:** Never paste passwords, full connection strings, tokens, `.env` contents, or private keys into chat, issues, or Git commits. Enter secret values privately in `.env` (local) or in your provider's encrypted Environment Variables UI (hosted).

---

## 1. Prerequisites

| Tool | Required Version | Check Command |
|---|---|---|
| Git | Any modern version | `git --version` |
| Node.js | `>=20.0.0 <25.0.0` (LTS recommended) | `node -v` |
| npm | Included with Node.js | `npm -v` |
| Docker Desktop | Required for local MongoDB 7.0 & Redis 7.2 | `docker --version` |

### Official Provider Documentation
- Vercel Functions & Express: https://vercel.com/docs/functions
- Vercel Project Config (`vercel.json`): https://vercel.com/docs/projects/project-configuration
- Vercel Static IPs (Pro/Enterprise): https://vercel.com/docs/security/static-ips
- MongoDB Atlas Get Started (M0 / TLS / Users): https://www.mongodb.com/docs/atlas/getting-started/
- MongoDB Atlas IP Access List: https://www.mongodb.com/docs/atlas/security/ip-access-list/
- Upstash Redis (TLS `rediss://` & `ioredis`): https://upstash.com/docs/redis/sdks/ts/getstarted
- GitHub OAuth Apps & PKCE: https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps
- GitHub Webhooks & Signature Verification: https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries

---

## 2. Clean Clone & Strict Install

Working directory: your chosen parent folder (for example `D:\GITHUB`).

```powershell
git clone https://github.com/doshifenil-007/ReviewRelay.git
Set-Location .\ReviewRelay
git checkout -b harden/reviewrelay-fenil
npm ci
```

If you see `fatal: detected dubious ownership in repository` on an existing folder, inspect folder ACLs or run with a single-command override only after verifying you own the directory:

```powershell
git -c safe.directory="D:/GITHUB/ReviewRelay-main/ReviewRelay-main" status --short --branch
```

---

## 3. Generate Unique Local Secrets & Create `.env`

Working directory: repository root.

```powershell
Copy-Item .env.example .env
```

Generate independent random values privately in PowerShell (do **not** reuse values across variables or environments):

```powershell
# Run once per secret and paste each output directly into your ignored .env file:
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
```

Generate separate values for:
1. `MONGO_ROOT_PASSWORD`
2. `MONGO_APP_PASSWORD`
3. `REDIS_PASSWORD`
4. `JWT_ACCESS_SECRET`
5. `JWT_REFRESH_SECRET`
6. `GITHUB_TOKEN_ENCRYPTION_KEY`

Update `MONGODB_URI` and `REDIS_URL` in `.env` using the URL-encoded passwords for `127.0.0.1` loopback services:
- `MONGODB_URI=mongodb://reviewrelay-app:<URL_ENCODED_MONGO_APP_PASSWORD>@127.0.0.1:27017/reviewrelay?authSource=reviewrelay`
- `REDIS_URL=redis://:<URL_ENCODED_REDIS_PASSWORD>@127.0.0.1:6379`

Verify `.env` is ignored by Git:

```powershell
git check-ignore -v .env
```

Expected output: matches `.gitignore` and never shows `.env` in `git status`.

---

## 4. Start Isolated Local Data Services (Loopback Only)

Working directory: repository root.

```powershell
docker compose up -d mongodb redis
docker compose ps
```

Both `reviewrelay-mongo` (`127.0.0.1:27017`) and `reviewrelay-redis` (`127.0.0.1:6379`) bind **only** to loopback, require authentication, and initialize a dedicated `reviewrelay-app` database user scoped to `readWrite` on `reviewrelay`.

---

## 5. Build, Typecheck & Run Automated Tests

Always build `@reviewrelay/shared` first so TypeScript consumers resolve updated declarations.

Working directory: repository root.

```powershell
npm run build --workspace=@reviewrelay/shared
npm run typecheck --workspace=@reviewrelay/shared
npm run typecheck --workspace=@reviewrelay/api
npm run typecheck --workspace=@reviewrelay/web
npm run test --workspace=@reviewrelay/api
npm run build --workspace=@reviewrelay/api
npm run build --workspace=@reviewrelay/web
```

Verify no secrets leaked into built frontend assets:

```powershell
Select-String -Path .\apps\web\dist\assets\* -Pattern "(MONGODB_URI|REDIS_URL|JWT_ACCESS_SECRET|JWT_REFRESH_SECRET|GITHUB_CLIENT_SECRET|GITHUB_TOKEN_ENCRYPTION_KEY|mongodb\+srv|rediss://)"
```

Expected output: no matches.

---

## 6. Run Local Development Servers

Open **two** PowerShell windows at the repository root:

Window 1 (API on `http://127.0.0.1:4000`):
```powershell
npm run dev:api
```

Window 2 (Web UI on `http://localhost:5173`):
```powershell
npm run dev:web
```

Verify health endpoints (Window 3):
```powershell
Invoke-RestMethod -Uri "http://127.0.0.1:4000/api/health/live"
Invoke-RestMethod -Uri "http://127.0.0.1:4000/api/health/ready"
```

Expected: `status = "alive"` and `status = "ready"` with `mongodb.ok = true` and `redis.ok = true` (no credentials or connection URLs exposed).

---

## 7. Local Webhook Simulation (Loopback Only)

After connecting a test repository in **Settings → Connect Repository**, copy its one-time webhook secret and set it **only in your temporary PowerShell session**:

```powershell
$env:GITHUB_WEBHOOK_SECRET = "<paste-test-repo-secret-privately>"
$env:GITHUB_REPO_ID = "<numeric-repo-id>"
$env:GITHUB_REPO_FULL_NAME = "<owner/repo>"
npm run simulate:pr
npm run simulate:requested
npm run simulate:review
```

The simulator strictly refuses non-loopback `TARGET_HOST` values.

---

## 8. Troubleshooting

| Symptom | Likely Cause | Fix |
|---|---|---|
| `Conflicting mode` on startup | `APP_ENV` mismatches `NODE_ENV` or `VERCEL_ENV` | Set `APP_ENV=production` with `NODE_ENV=production` in prod, or `APP_ENV=development` locally |
| `Secret reuse detected` | Two secret env vars share the same value | Generate a unique 32+ char random value for each secret |
| `non-placeholder secret` | Example string left in env var | Replace with output of `crypto.randomBytes(32).toString('base64url')` |
| `Hosted REDIS_URL must use TLS` | Using `redis://` instead of `rediss://` | Copy the TLS `rediss://` endpoint from your managed Redis dashboard |
| `401 Webhook signature verification failed` | Secret mismatch or body pre-parsed | Verify GitHub webhook uses `application/json`, matches the one-time secret for that repo, and Vercel uses `api/index.ts` with `bodyParser: false` |
| `403 CSRF_INVALID` | Missing `rr_csrf` / `X-CSRF-Token` or wrong `CORS_ORIGIN` | Verify exact HTTPS origin (no trailing slash) and same-origin cookies |
| `403 unauthorized_account` on OAuth callback | Your numeric GitHub user ID is not in `GITHUB_ALLOWED_USER_IDS` | Check your numeric ID via `https://api.github.com/users/<your-login>` and add it privately |
| `EADDRINUSE` on port 4000 or 5173 | Another local process holds the port | Close the previous dev terminal before restarting |

---

## 9. Backup, Restore & Rollback (Your Own Resources Only)

### Backup (MongoDB Atlas / Local)
- **Atlas**: Enable Continuous Backup or M0 scheduled/manual export via `mongodump` (using a dedicated read-only backup user or admin credential entered interactively, never committed or logged).
  ```powershell
  mongodump --uri="<entered-privately>" --db="reviewrelay_prod" --archive=".\reviewrelay_backup.archive" --gzip
  ```
- **Local Docker**:
  ```powershell
  docker exec reviewrelay-mongo sh -c 'mongodump --username "$MONGO_INITDB_ROOT_USERNAME" --password "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin --db reviewrelay --archive --gzip' > .\reviewrelay_local.archive.gz
  ```

### Restore
```powershell
mongorestore --uri="<new-empty-db-entered-privately>" --nsFrom="reviewrelay_prod.*" --nsTo="reviewrelay_restore_test.*" --archive=".\reviewrelay_backup.archive" --gzip
```
Always test restores into a **new separate database** before promoting.

### Rollback
1. **Vercel Deployment Rollback**: In **Vercel → Project → Deployments**, open the previous known-good Production deployment and click **Promote to Production** (or **Instant Rollback**).
2. **Git Rollback**: Create a revert commit on your branch (`git revert <sha>`) — never force-push or rewrite shared history.
3. **Secret Rollback / Rotation**: Rotate any suspected secret in Vercel Environment Variables, redeploy, and update affected GitHub webhook secrets via **Settings → Rotate Secret**.
4. **Redis Recovery**: Redis holds only short-lived locks, OAuth state (10m), and rate-limit counters. Durable webhook deduplication lives in MongoDB `webhookevents`, so flushing/replacing Redis does not lose PR history or re-process completed webhooks.
