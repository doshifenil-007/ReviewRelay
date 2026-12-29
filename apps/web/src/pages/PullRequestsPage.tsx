import React, { useState, useEffect, useCallback } from 'react';
import { useAuth } from '../context/AuthContext';
import { api } from '../lib/api';
import { PrTable } from '../components/PrTable';
import { Search, RefreshCw, ChevronLeft, ChevronRight } from 'lucide-react';

interface Pagination {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}

export const PullRequestsPage: React.FC = () => {
  const { currentOrg } = useAuth();
  const [prs, setPrs] = useState<any[]>([]);
  const [pagination, setPagination] = useState<Pagination>({
    page: 1,
    limit: 25,
    total: 0,
    totalPages: 0,
  });
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filterState, setFilterState] = useState<'all' | 'open' | 'stale' | 'merged' | 'closed'>('open');
  const [searchInput, setSearchInput] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [page, setPage] = useState(1);

  // Debounce search query so typing doesn't spam the API
  useEffect(() => {
    const timer = setTimeout(() => {
      setPage(1);
      setSearchQuery(searchInput.trim());
    }, 250);
    return () => clearTimeout(timer);
  }, [searchInput]);

  const fetchPrs = useCallback(async () => {
    if (!currentOrg) return;
    try {
      setIsLoading(true);
      setError(null);

      const params = new URLSearchParams({
        organizationId: currentOrg.id,
        page: String(page),
        limit: '25',
      });

      if (filterState === 'stale') {
        params.set('state', 'open');
        params.set('staleOnly', 'true');
      } else {
        params.set('state', filterState);
      }

      if (searchQuery) {
        params.set('search', searchQuery);
      }

      const res = await api.get(`/pull-requests?${params.toString()}`);
      const list = Array.isArray(res.data) ? res.data : res.data?.data || [];
      setPrs(list);
      if (res.data?.pagination) {
        setPagination(res.data.pagination);
      } else {
        setPagination({ page: 1, limit: 25, total: list.length, totalPages: 1 });
      }
    } catch (err: any) {
      setError(err.response?.data?.error || 'Failed to load pull requests');
    } finally {
      setIsLoading(false);
    }
  }, [currentOrg, filterState, searchQuery, page]);

  useEffect(() => {
    fetchPrs();
  }, [fetchPrs]);

  const handleTabChange = (tab: 'all' | 'open' | 'stale' | 'merged' | 'closed') => {
    setPage(1);
    setFilterState(tab);
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-2 border-b border-border-light dark:border-border-dark">
        <div>
          <h1 className="text-xl font-bold tracking-tight text-ink-light dark:text-ink-dark">
            Pull Requests
          </h1>
          <p className="text-xs text-ink-light-muted dark:text-ink-dark-muted font-mono mt-0.5">
            {pagination.total} matching pull request{pagination.total === 1 ? '' : 's'} across connected repositories
          </p>
        </div>

        <button
          onClick={fetchPrs}
          disabled={isLoading}
          className="text-xs px-2.5 py-1.5 rounded border border-border-light dark:border-border-dark bg-surface-light dark:bg-surface-dark-subtle hover:bg-surface-light-subtle dark:hover:bg-surface-dark-muted font-medium transition-colors text-ink-light dark:text-ink-dark flex items-center gap-1.5 self-start sm:self-auto disabled:opacity-60"
        >
          <RefreshCw className={`w-3.5 h-3.5 text-ochre-500 ${isLoading ? 'animate-spin' : ''}`} />
          <span>Refresh</span>
        </button>
      </div>

      {error && (
        <div className="p-3 rounded text-xs border bg-red-500/10 border-red-500/30 text-red-700 dark:text-red-400">
          {error}
        </div>
      )}

      {/* Filter and Search Bar */}
      <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3">
        <div className="inline-flex rounded border border-border-light dark:border-border-dark p-0.5 bg-surface-light dark:bg-surface-dark-subtle text-xs">
          {(['all', 'open', 'stale', 'merged', 'closed'] as const).map((tab) => (
            <button
              key={tab}
              onClick={() => handleTabChange(tab)}
              className={`px-3 py-1 font-medium rounded capitalize transition-colors ${
                filterState === tab
                  ? 'bg-ochre-500/10 text-ochre-600 dark:text-ochre-400'
                  : 'text-ink-light-muted dark:text-ink-dark-muted hover:text-ink-light dark:hover:text-ink-dark'
              }`}
            >
              {tab}
            </button>
          ))}
        </div>

        <div className="relative min-w-[240px]">
          <Search className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-ink-light-subtle dark:text-ink-dark-subtle" />
          <input
            type="text"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            placeholder="Filter by title, author, #..."
            className="w-full text-xs pl-8 pr-3 py-1.5 rounded border border-border-light dark:border-border-dark bg-surface-light dark:bg-surface-dark-subtle text-ink-light dark:text-ink-dark placeholder:text-ink-light-subtle dark:placeholder:text-ink-dark-subtle focus:outline-none focus:border-ochre-500"
          />
        </div>
      </div>

      {/* Table */}
      <PrTable prs={prs} isLoading={isLoading} />

      {/* Pagination */}
      {pagination.totalPages > 1 && (
        <div className="flex items-center justify-between text-xs font-mono text-ink-light-muted dark:text-ink-dark-muted">
          <span>
            Page {pagination.page} of {pagination.totalPages} ({pagination.total} total)
          </span>
          <div className="flex items-center gap-2">
            <button
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              disabled={pagination.page <= 1 || isLoading}
              className="px-2.5 py-1 rounded border border-border-light dark:border-border-dark hover:bg-surface-light-subtle dark:hover:bg-surface-dark-muted disabled:opacity-40 inline-flex items-center gap-1"
            >
              <ChevronLeft className="w-3.5 h-3.5" />
              Prev
            </button>
            <button
              onClick={() => setPage((p) => Math.min(pagination.totalPages, p + 1))}
              disabled={pagination.page >= pagination.totalPages || isLoading}
              className="px-2.5 py-1 rounded border border-border-light dark:border-border-dark hover:bg-surface-light-subtle dark:hover:bg-surface-dark-muted disabled:opacity-40 inline-flex items-center gap-1"
            >
              Next
              <ChevronRight className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
