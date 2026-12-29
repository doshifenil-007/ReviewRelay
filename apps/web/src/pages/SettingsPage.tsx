import React, { useState, useEffect, useCallback } from 'react';
import { useAuth } from '../context/AuthContext';
import { api } from '../lib/api';
import {
  GitBranch,
  Sliders,
  Plus,
  Trash2,
  Copy,
  Check,
  Zap,
  Info,
  RotateCw,
  RefreshCw,
} from 'lucide-react';

function getDisplayWebhookUrl(repos: any[]): string {
  if (repos.length > 0 && repos[0].webhookUrl) {
    return repos[0].webhookUrl;
  }
  const { origin, hostname, port, protocol } = window.location;
  if (protocol === 'http:' && (hostname === 'localhost' || hostname === '127.0.0.1') && port === '5173') {
    return `${protocol}//${hostname}:4000/api/webhooks/github`;
  }
  return `${origin}/api/webhooks/github`;
}

export const SettingsPage: React.FC = () => {
  const { currentOrg, refetchUser } = useAuth();
  const [staleThreshold, setStaleThreshold] = useState<number>(48);
  const [orgName, setOrgName] = useState<string>('');
  const [repositories, setRepositories] = useState<any[]>([]);
  const [accessibleRepos, setAccessibleRepos] = useState<any[]>([]);
  const [isLoadingAccessible, setIsLoadingAccessible] = useState(false);
  const [isSavingSettings, setIsSavingSettings] = useState(false);
  const [isConnectingRepo, setIsConnectingRepo] = useState(false);
  const [isSyncingGitHub, setIsSyncingGitHub] = useState(false);
  const [syncingRepoId, setSyncingRepoId] = useState<string | null>(null);
  const [rotatingRepoId, setRotatingRepoId] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [oneTimeWebhookSecret, setOneTimeWebhookSecret] = useState<{
    fullName: string;
    secret: string;
  } | null>(null);

  const [repoForm, setRepoForm] = useState({
    githubRepositoryId: '',
    webhookSecret: '',
  });

  const [message, setMessage] = useState<{ type: 'success' | 'error' | 'warning'; text: string } | null>(null);

  const fetchRepositories = useCallback(async () => {
    if (!currentOrg) return;
    try {
      const res = await api.get(`/repositories?organizationId=${currentOrg.id}`);
      setRepositories(res.data || []);
    } catch (err: any) {
      setMessage({
        type: 'error',
        text: err.response?.data?.error || 'Failed to load connected repositories',
      });
    }
  }, [currentOrg]);

  useEffect(() => {
    if (currentOrg) {
      setStaleThreshold(currentOrg.staleThresholdHours ?? 48);
      setOrgName(currentOrg.name);
      fetchRepositories();
    }
  }, [currentOrg, fetchRepositories]);

  const openConnectModal = async () => {
    setIsConnectingRepo(true);
    setRepoForm({ githubRepositoryId: '', webhookSecret: '' });
    setIsLoadingAccessible(true);
    try {
      const res = await api.get('/repositories/github/accessible');
      setAccessibleRepos(res.data || []);
    } catch (err: any) {
      setAccessibleRepos([]);
      setMessage({
        type: 'error',
        text: err.response?.data?.error || 'Could not load accessible GitHub repositories. Check your OAuth sign-in.',
      });
    } finally {
      setIsLoadingAccessible(false);
    }
  };

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentOrg) return;
    try {
      setIsSavingSettings(true);
      setMessage(null);
      await api.patch(`/organizations/${currentOrg.id}`, {
        name: orgName,
        staleThresholdHours: Number(staleThreshold),
      });
      await refetchUser();
      setMessage({ type: 'success', text: 'Organization settings updated successfully.' });
    } catch (err: any) {
      setMessage({
        type: 'error',
        text: err.response?.data?.error || 'Failed to update organization settings',
      });
    } finally {
      setIsSavingSettings(false);
    }
  };

  const handleConnectRepo = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentOrg) return;
    const numericId = Number(repoForm.githubRepositoryId);
    if (!Number.isSafeInteger(numericId) || numericId <= 0) {
      setMessage({ type: 'error', text: 'Select a valid GitHub repository or enter a numeric repository ID.' });
      return;
    }

    try {
      setMessage(null);
      const payload: Record<string, unknown> = {
        organizationId: currentOrg.id,
        githubRepositoryId: numericId,
      };
      if (repoForm.webhookSecret.trim()) {
        payload.webhookSecret = repoForm.webhookSecret.trim();
      }
      const res = await api.post('/repositories', payload);
      setIsConnectingRepo(false);
      if (res.data.webhookSecret) {
        setOneTimeWebhookSecret({ fullName: res.data.fullName, secret: res.data.webhookSecret });
      }
      setMessage({
        type: 'success',
        text: `Connected ${res.data.fullName}. Copy its unique webhook secret now — it will not be shown again.`,
      });
      await fetchRepositories();
    } catch (err: any) {
      setMessage({
        type: 'error',
        text: err.response?.data?.error || 'Failed to connect repository',
      });
    }
  };

  const handleDisconnectRepo = async (id: string, name: string) => {
    if (!confirm(`Disconnect repository ${name} and remove its stored pull requests?`)) return;
    try {
      await api.delete(`/repositories/${id}`);
      setMessage({ type: 'success', text: `Repository ${name} disconnected.` });
      await fetchRepositories();
    } catch (err: any) {
      setMessage({
        type: 'error',
        text: err.response?.data?.error || 'Failed to disconnect repository',
      });
    }
  };

  const handleRotateSecret = async (id: string, fullName: string) => {
    if (!confirm(`Rotate webhook secret for ${fullName}? You must update the secret in GitHub Webhooks immediately.`)) {
      return;
    }
    try {
      setRotatingRepoId(id);
      setMessage(null);
      const res = await api.post(`/repositories/${id}/rotate-secret`, {});
      setOneTimeWebhookSecret({ fullName, secret: res.data.webhookSecret });
      setMessage({
        type: 'success',
        text: `Rotated webhook secret for ${fullName}. Save it now — it will not be shown again.`,
      });
    } catch (err: any) {
      setMessage({
        type: 'error',
        text: err.response?.data?.error || 'Failed to rotate webhook secret',
      });
    } finally {
      setRotatingRepoId(null);
    }
  };

  const handleSyncAllConnected = async () => {
    if (!currentOrg) return;
    try {
      setIsSyncingGitHub(true);
      setMessage(null);
      const res = await api.post('/repositories/sync-github', {
        organizationId: currentOrg.id,
      });
      const partial = Boolean(res.data.partial);
      setMessage({
        type: partial ? 'warning' : 'success',
        text: partial
          ? `Synced ${res.data.repositoriesSynced} repo(s), ${res.data.repositoriesFailed} failed: ${res.data.errors?.[0]?.reason || 'See server logs.'}`
          : `Synced ${res.data.repositoriesSynced} connected repo(s), ${res.data.pullRequestsSynced} PR(s), and ${res.data.reviewsSynced ?? 0} review(s).`,
      });
      await fetchRepositories();
    } catch (err: any) {
      setMessage({
        type: 'error',
        text:
          err.response?.data?.error ||
          'Failed to sync connected repositories from GitHub.',
      });
    } finally {
      setIsSyncingGitHub(false);
    }
  };

  const handleSyncOneRepo = async (repoId: string, fullName: string) => {
    try {
      setSyncingRepoId(repoId);
      setMessage(null);
      const res = await api.post(`/repositories/${repoId}/sync`, {});
      const partial = Boolean(res.data.partial);
      setMessage({
        type: partial ? 'warning' : 'success',
        text: partial
          ? `Sync failed for ${fullName}: ${res.data.errors?.[0]?.reason || 'Unknown error'}`
          : `Synced ${fullName}: ${res.data.pullRequestsSynced} PR(s) and ${res.data.reviewsSynced ?? 0} review(s).`,
      });
      await fetchRepositories();
    } catch (err: any) {
      setMessage({
        type: 'error',
        text: err.response?.data?.error || `Failed to sync ${fullName}`,
      });
    } finally {
      setSyncingRepoId(null);
    }
  };

  const copyToClipboard = (text: string, key: string) => {
    navigator.clipboard.writeText(text);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(null), 2000);
  };

  const isOwner = currentOrg?.role === 'OWNER';
  const webhookUrl = getDisplayWebhookUrl(repositories);

  return (
    <div className="space-y-8 max-w-4xl">
      {/* Header */}
      <div className="pb-2 border-b border-border-light dark:border-border-dark">
        <h1 className="text-xl font-bold tracking-tight text-ink-light dark:text-ink-dark">
          Settings & Connected Repositories
        </h1>
        <p className="text-xs text-ink-light-muted dark:text-ink-dark-muted font-mono mt-0.5">
          Configure SLA thresholds and per-repository signed GitHub webhooks
        </p>
      </div>

      {message && (
        <div
          className={`p-3 rounded text-xs border ${
            message.type === 'success'
              ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-700 dark:text-emerald-400'
              : message.type === 'warning'
              ? 'bg-amber-500/10 border-amber-500/30 text-amber-700 dark:text-amber-400'
              : 'bg-red-500/10 border-red-500/30 text-red-700 dark:text-red-400'
          }`}
        >
          <div>{message.text}</div>
          {oneTimeWebhookSecret && (
            <div className="mt-2 p-2 rounded bg-surface-light dark:bg-surface-dark border border-border-light dark:border-border-dark space-y-1">
              <div className="text-[11px] font-semibold">
                One-time webhook secret for <code>{oneTimeWebhookSecret.fullName}</code>
              </div>
              <div className="flex items-center justify-between gap-2">
                <code className="break-all text-[11px] select-all">{oneTimeWebhookSecret.secret}</code>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => copyToClipboard(oneTimeWebhookSecret.secret, 'one-time-secret')}
                    className="underline text-ochre-600 dark:text-ochre-400"
                  >
                    {copiedKey === 'one-time-secret' ? 'Copied' : 'Copy secret'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setOneTimeWebhookSecret(null)}
                    className="text-ink-light-subtle hover:text-ink-light"
                  >
                    Dismiss
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* SLA Threshold Settings */}
      <section className="border border-border-light dark:border-border-dark rounded-md p-6 bg-surface-light dark:bg-surface-dark-subtle space-y-4">
        <div className="flex items-center gap-2 text-xs font-mono font-semibold tracking-wider uppercase text-ink-light dark:text-ink-dark">
          <Sliders className="w-4 h-4 text-ochre-500" />
          <span>SLA & STALE THRESHOLD</span>
        </div>

        <form onSubmit={handleSaveSettings} className="space-y-4 text-xs">
          <div>
            <label className="block text-ink-light dark:text-ink-dark font-medium mb-1">
              Organization Name
            </label>
            <input
              type="text"
              value={orgName}
              onChange={(e) => setOrgName(e.target.value)}
              disabled={!isOwner}
              className="w-full sm:w-80 px-3 py-1.5 rounded border border-border-light dark:border-border-dark bg-surface-light-subtle dark:bg-surface-dark text-ink-light dark:text-ink-dark focus:outline-none focus:border-ochre-500 disabled:opacity-50"
            />
          </div>

          <div>
            <label className="block text-ink-light dark:text-ink-dark font-medium mb-1">
              Stale PR SLA Threshold (Hours)
            </label>
            <div className="flex items-center gap-2">
              <input
                type="number"
                min={1}
                max={720}
                value={staleThreshold}
                onChange={(e) => setStaleThreshold(Number(e.target.value))}
                disabled={!isOwner}
                className="w-32 px-3 py-1.5 rounded border border-border-light dark:border-border-dark bg-surface-light-subtle dark:bg-surface-dark text-ink-light dark:text-ink-dark font-mono focus:outline-none focus:border-ochre-500 disabled:opacity-50"
              />
              <span className="text-ink-light-muted dark:text-ink-dark-muted font-mono">hours</span>
            </div>
            <p className="text-[11px] text-ink-light-subtle dark:text-ink-dark-subtle mt-1.5">
              Pull requests remaining open without their first submitted review past this threshold are flagged as <strong>Stale</strong>.
            </p>
          </div>

          {isOwner && (
            <button
              type="submit"
              disabled={isSavingSettings}
              className="px-4 py-1.5 text-xs font-medium rounded bg-ochre-500 text-white hover:bg-ochre-600 transition-colors uppercase tracking-wider disabled:opacity-60"
            >
              {isSavingSettings ? 'Saving...' : 'Save Settings'}
            </button>
          )}
        </form>
      </section>

      {/* Connected Repositories */}
      <section className="border border-border-light dark:border-border-dark rounded-md p-6 bg-surface-light dark:bg-surface-dark-subtle space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-xs font-mono font-semibold tracking-wider uppercase text-ink-light dark:text-ink-dark">
            <GitBranch className="w-4 h-4 text-ochre-500" />
            <span>CONNECTED REPOSITORIES ({repositories.length})</span>
          </div>

          {isOwner && (
            <div className="flex items-center gap-2">
              <button
                onClick={handleSyncAllConnected}
                disabled={isSyncingGitHub || repositories.length === 0}
                className="text-xs px-2.5 py-1 rounded border border-border-light dark:border-border-dark hover:bg-surface-light-subtle dark:hover:bg-surface-dark-muted font-medium transition-colors flex items-center gap-1.5 disabled:opacity-50"
                title="Sync pull requests and reviews for connected repositories only"
              >
                <Zap className="w-3.5 h-3.5" />
                <span>{isSyncingGitHub ? 'Syncing...' : 'Sync Connected'}</span>
              </button>
              <button
                onClick={openConnectModal}
                className="text-xs px-2.5 py-1 rounded bg-ochre-500 text-white hover:bg-ochre-600 font-medium transition-colors flex items-center gap-1.5"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Connect Repository</span>
              </button>
            </div>
          )}
        </div>

        {repositories.length === 0 ? (
          <div className="p-8 text-center border border-dashed border-border-light dark:border-border-dark rounded text-xs text-ink-light-muted dark:text-ink-dark-muted">
            Select a GitHub repository to connect. ReviewRelay never imports repositories automatically.
          </div>
        ) : (
          <div className="divide-y divide-border-light dark:divide-border-dark border border-border-light dark:border-border-dark rounded overflow-hidden">
            {repositories.map((repo) => (
              <div key={repo.id} className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono font-semibold text-ink-light dark:text-ink-dark">
                      {repo.fullName}
                    </span>
                    {repo.webhookConfigured ? (
                      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 font-mono">
                        ● Webhook Active
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] bg-amber-500/10 text-amber-600 dark:text-amber-400 font-mono">
                        ○ Awaiting First Webhook
                      </span>
                    )}
                  </div>
                  <div className="text-[11px] text-ink-light-subtle dark:text-ink-dark-subtle font-mono mt-0.5">
                    GitHub ID: {repo.githubRepositoryId}
                    {repo.lastSyncedAt ? ` • Last synced: ${new Date(repo.lastSyncedAt).toLocaleString()}` : ''}
                  </div>
                </div>

                {isOwner && (
                  <div className="flex items-center gap-2">
                    <button
                      onClick={() => handleSyncOneRepo(repo.id, repo.fullName)}
                      disabled={syncingRepoId === repo.id}
                      className="px-2 py-1 rounded border border-border-light dark:border-border-dark hover:bg-surface-light-subtle dark:hover:bg-surface-dark-muted text-[11px] font-mono inline-flex items-center gap-1 disabled:opacity-50"
                      title="Sync PRs and review history"
                    >
                      <RefreshCw className={`w-3 h-3 ${syncingRepoId === repo.id ? 'animate-spin' : ''}`} />
                      Sync
                    </button>
                    <button
                      onClick={() => handleRotateSecret(repo.id, repo.fullName)}
                      disabled={rotatingRepoId === repo.id}
                      className="px-2 py-1 rounded border border-border-light dark:border-border-dark hover:bg-surface-light-subtle dark:hover:bg-surface-dark-muted text-[11px] font-mono inline-flex items-center gap-1 disabled:opacity-50"
                      title="Rotate per-repository webhook secret"
                    >
                      <RotateCw className="w-3 h-3" />
                      Rotate Secret
                    </button>
                    <button
                      onClick={() => handleDisconnectRepo(repo.id, repo.fullName)}
                      className="p-1.5 text-ink-light-subtle dark:text-ink-dark-subtle hover:text-red-500 transition-colors"
                      title="Disconnect repository"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </section>

      {/* GitHub Webhook Configuration Guide */}
      <section className="border border-border-light dark:border-border-dark rounded-md p-6 bg-surface-light dark:bg-surface-dark-subtle space-y-4">
        <div className="flex items-center gap-2 text-xs font-mono font-semibold tracking-wider uppercase text-ink-light dark:text-ink-dark">
          <Info className="w-4 h-4 text-ochre-500" />
          <span>HOW TO CONFIGURE GITHUB REPOSITORY WEBHOOK</span>
        </div>

        <div className="space-y-3 text-xs text-ink-light-muted dark:text-ink-dark-muted leading-relaxed">
          <p>
            In your GitHub repository, navigate to <strong>Settings → Webhooks → Add webhook</strong>:
          </p>

          <div className="p-3 bg-surface-light-subtle dark:bg-surface-dark rounded border border-border-light dark:border-border-dark font-mono text-[11px] space-y-2 text-ink-light dark:text-ink-dark">
            <div className="flex items-center justify-between gap-2">
              <div className="truncate">
                <span className="text-ink-light-subtle dark:text-ink-dark-subtle">Payload URL: </span>
                <span>{webhookUrl}</span>
              </div>
              <button
                onClick={() => copyToClipboard(webhookUrl, 'webhook-url')}
                className="text-[10px] text-ochre-600 dark:text-ochre-400 hover:underline flex items-center gap-1 shrink-0"
              >
                {copiedKey === 'webhook-url' ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                Copy URL
              </button>
            </div>
            <div>
              <span className="text-ink-light-subtle dark:text-ink-dark-subtle">Content type: </span>
              <span className="text-emerald-600 dark:text-emerald-400">application/json</span>
            </div>
            <div>
              <span className="text-ink-light-subtle dark:text-ink-dark-subtle">SSL verification: </span>
              <span className="text-emerald-600 dark:text-emerald-400">Enable SSL verification</span>
            </div>
            <div>
              <span className="text-ink-light-subtle dark:text-ink-dark-subtle">Secret: </span>
              <span>Paste the unique secret generated once when connecting or rotating this repository.</span>
            </div>
            <div>
              <span className="text-ink-light-subtle dark:text-ink-dark-subtle">Events: </span>
              <span>Let me select individual events → Pull requests, Pull request reviews</span>
            </div>
          </div>
        </div>
      </section>

      {/* Modal: Connect Repository */}
      {isConnectingRepo && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-surface-light dark:bg-surface-dark border border-border-light dark:border-border-dark rounded-md max-w-md w-full p-6 shadow-xl space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-border-light dark:border-border-dark">
              <h3 className="text-sm font-bold text-ink-light dark:text-ink-dark">
                Connect GitHub Repository
              </h3>
              <button
                onClick={() => setIsConnectingRepo(false)}
                className="text-xs text-ink-light-subtle dark:text-ink-dark-subtle hover:text-ink-light"
              >
                ✕
              </button>
            </div>

            <form onSubmit={handleConnectRepo} className="space-y-3 text-xs">
              <div>
                <label className="block font-medium mb-1">Choose Accessible Repository</label>
                {isLoadingAccessible ? (
                  <div className="text-[11px] font-mono text-ink-light-muted py-2">
                    Loading repositories from GitHub...
                  </div>
                ) : accessibleRepos.length > 0 ? (
                  <select
                    value={repoForm.githubRepositoryId}
                    onChange={(e) =>
                      setRepoForm({ ...repoForm, githubRepositoryId: e.target.value })
                    }
                    className="w-full px-3 py-1.5 rounded border border-border-light dark:border-border-dark bg-surface-light-subtle dark:bg-surface-dark font-mono text-ink-light dark:text-ink-dark focus:outline-none focus:border-ochre-500"
                  >
                    <option value="">Select a repository...</option>
                    {accessibleRepos.map((r) => (
                      <option key={r.githubRepositoryId} value={String(r.githubRepositoryId)}>
                        {r.fullName} {r.private ? '(private)' : '(public)'}
                      </option>
                    ))}
                  </select>
                ) : (
                  <div className="text-[11px] text-ink-light-muted py-1">
                    No repositories returned. You can enter the numeric GitHub Repository ID below (access is still verified with GitHub).
                  </div>
                )}
              </div>

              <div>
                <label className="block font-medium mb-1">GitHub Repository ID</label>
                <input
                  type="number"
                  required
                  min={1}
                  value={repoForm.githubRepositoryId}
                  onChange={(e) =>
                    setRepoForm({ ...repoForm, githubRepositoryId: e.target.value })
                  }
                  className="w-full px-3 py-1.5 rounded border border-border-light dark:border-border-dark bg-surface-light-subtle dark:bg-surface-dark font-mono text-ink-light dark:text-ink-dark focus:outline-none focus:border-ochre-500"
                />
              </div>

              <div>
                <label className="block font-medium mb-1">
                  Webhook Secret <span className="text-ink-light-subtle font-normal">(optional — leave blank to auto-generate)</span>
                </label>
                <input
                  type="password"
                  minLength={16}
                  placeholder="Auto-generated if left empty"
                  value={repoForm.webhookSecret}
                  onChange={(e) => setRepoForm({ ...repoForm, webhookSecret: e.target.value })}
                  className="w-full px-3 py-1.5 rounded border border-border-light dark:border-border-dark bg-surface-light-subtle dark:bg-surface-dark font-mono text-ink-light dark:text-ink-dark focus:outline-none focus:border-ochre-500"
                />
              </div>

              <div className="pt-3 flex justify-end gap-2 border-t border-border-light dark:border-border-dark">
                <button
                  type="button"
                  onClick={() => setIsConnectingRepo(false)}
                  className="px-3 py-1.5 text-xs font-medium rounded border border-border-light dark:border-border-dark hover:bg-surface-light-subtle dark:hover:bg-surface-dark-subtle"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-4 py-1.5 text-xs font-medium rounded bg-ochre-500 text-white hover:bg-ochre-600 transition-colors uppercase"
                >
                  Connect
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
