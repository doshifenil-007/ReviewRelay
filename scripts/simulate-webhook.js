#!/usr/bin/env node
const crypto = require('crypto');
const http = require('http');

/**
 * ReviewRelay Local Webhook Simulator
 * Dispatches HMAC-SHA256 signed webhook events ONLY to loopback localhost servers.
 * Never targets remote or production hosts.
 */
const WEBHOOK_SECRET = process.env.GITHUB_WEBHOOK_SECRET || '';
const TARGET_HOST = process.env.TARGET_HOST || '127.0.0.1';
const TARGET_PORT = Number(process.env.PORT || 4000);
const REPO_ID = Number(process.env.GITHUB_REPO_ID || 1001);
const REPO_FULL_NAME = process.env.GITHUB_REPO_FULL_NAME || 'acme/core-engine';

const ALLOWED_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
if (!ALLOWED_HOSTS.has(TARGET_HOST)) {
  console.error(`[Simulator] Refusing to send simulated webhooks to non-loopback host "${TARGET_HOST}".`);
  process.exit(1);
}

if (!WEBHOOK_SECRET || WEBHOOK_SECRET.length < 16) {
  console.error('[Simulator] Set GITHUB_WEBHOOK_SECRET (at least 16 chars) matching your local connected test repository.');
  process.exit(1);
}

function sendEvent(eventType, payload) {
  const deliveryId = crypto.randomUUID();
  const rawBody = JSON.stringify(payload);
  const signature = 'sha256=' + crypto.createHmac('sha256', WEBHOOK_SECRET).update(rawBody).digest('hex');

  const options = {
    hostname: TARGET_HOST,
    port: TARGET_PORT,
    path: '/api/webhooks/github',
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(rawBody),
      'X-GitHub-Delivery': deliveryId,
      'X-GitHub-Event': eventType,
      'X-Hub-Signature-256': signature,
      'User-Agent': 'GitHub-Hookshot/local-simulator',
    },
  };

  const req = http.request(options, (res) => {
    let data = '';
    res.on('data', (chunk) => (data += chunk));
    res.on('end', () => {
      console.log(`[Simulator] ${eventType}.${payload.action || 'event'} -> Status: ${res.statusCode}`);
      console.log(`[Simulator] Response:`, data);
    });
  });

  req.on('error', (err) => {
    console.error('[Simulator] Failed to send webhook:', err.message);
    process.exitCode = 1;
  });

  req.write(rawBody);
  req.end();
}

const action = process.argv[2] || 'pr-opened';
const repoName = REPO_FULL_NAME.split('/')[1] || 'core-engine';

console.log('\n========================================');
console.log(' ReviewRelay Local Webhook Simulator');
console.log(` Action: ${action}`);
console.log(` Repo: ${REPO_FULL_NAME} (id=${REPO_ID})`);
console.log(` Secret: configured (${WEBHOOK_SECRET.length} chars)`);
console.log(` Target: http://${TARGET_HOST}:${TARGET_PORT}/api/webhooks/github`);
console.log('========================================\n');

switch (action) {
  case 'pr-opened':
    sendEvent('pull_request', {
      action: 'opened',
      repository: { id: REPO_ID, full_name: REPO_FULL_NAME, name: repoName },
      pull_request: {
        id: 501,
        number: 142,
        title: 'Add payment retry logic with exponential backoff',
        html_url: `https://github.com/${REPO_FULL_NAME}/pull/142`,
        draft: false,
        created_at: new Date(Date.now() - 51 * 3600 * 1000).toISOString(),
        user: { login: 'rahul', avatar_url: 'https://avatars.githubusercontent.com/u/101?v=4' },
      },
      sender: { login: 'rahul', avatar_url: 'https://avatars.githubusercontent.com/u/101?v=4' },
    });
    break;

  case 'pr-stale-2':
    sendEvent('pull_request', {
      action: 'opened',
      repository: { id: REPO_ID, full_name: REPO_FULL_NAME, name: repoName },
      pull_request: {
        id: 502,
        number: 137,
        title: 'Database migration for partitioned audit logs',
        html_url: `https://github.com/${REPO_FULL_NAME}/pull/137`,
        draft: false,
        created_at: new Date(Date.now() - 74 * 3600 * 1000).toISOString(),
        user: { login: 'amit', avatar_url: 'https://avatars.githubusercontent.com/u/102?v=4' },
      },
      sender: { login: 'amit', avatar_url: 'https://avatars.githubusercontent.com/u/102?v=4' },
    });
    break;

  case 'pr-fresh':
    sendEvent('pull_request', {
      action: 'opened',
      repository: { id: REPO_ID, full_name: REPO_FULL_NAME, name: repoName },
      pull_request: {
        id: 503,
        number: 155,
        title: 'Optimize Redis connection pooling and timeout handling',
        html_url: `https://github.com/${REPO_FULL_NAME}/pull/155`,
        draft: false,
        created_at: new Date(Date.now() - 4 * 3600 * 1000).toISOString(),
        user: { login: 'neha', avatar_url: 'https://avatars.githubusercontent.com/u/103?v=4' },
      },
      sender: { login: 'neha', avatar_url: 'https://avatars.githubusercontent.com/u/103?v=4' },
    });
    break;

  case 'review-requested':
    sendEvent('pull_request', {
      action: 'review_requested',
      repository: { id: REPO_ID, full_name: REPO_FULL_NAME, name: repoName },
      pull_request: {
        id: 501,
        number: 142,
        title: 'Add payment retry logic with exponential backoff',
        html_url: `https://github.com/${REPO_FULL_NAME}/pull/142`,
        draft: false,
        created_at: new Date(Date.now() - 51 * 3600 * 1000).toISOString(),
        user: { login: 'rahul', avatar_url: 'https://avatars.githubusercontent.com/u/101?v=4' },
      },
      requested_reviewer: { login: 'priya' },
      sender: { login: 'rahul' },
    });
    break;

  case 'review-submitted':
    sendEvent('pull_request_review', {
      action: 'submitted',
      repository: { id: REPO_ID, full_name: REPO_FULL_NAME, name: repoName },
      pull_request: {
        id: 501,
        number: 142,
        title: 'Add payment retry logic with exponential backoff',
        html_url: `https://github.com/${REPO_FULL_NAME}/pull/142`,
        draft: false,
        created_at: new Date(Date.now() - 51 * 3600 * 1000).toISOString(),
        user: { login: 'rahul' },
      },
      review: {
        id: 9001,
        state: 'APPROVED',
        submitted_at: new Date().toISOString(),
        user: { login: 'priya', avatar_url: 'https://avatars.githubusercontent.com/u/104?v=4' },
      },
      sender: { login: 'priya' },
    });
    break;

  default:
    console.log(`Unknown action "${action}". Available actions:`);
    console.log('  pr-opened, pr-stale-2, pr-fresh, review-requested, review-submitted');
    process.exitCode = 1;
}
