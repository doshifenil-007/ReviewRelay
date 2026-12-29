import { describe, it, expect, vi, beforeEach } from 'vitest';
import axios from 'axios';
import { GitHubService } from '../src/services/github.service';

vi.mock('axios', () => ({
  default: {
    get: vi.fn(),
    isAxiosError: (err: any) => Boolean(err?.isAxiosError),
  },
}));

describe('GitHubService pagination and access verification', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('fetches all accessible repositories across GitHub API pages', async () => {
    const firstPage = Array.from({ length: 100 }, (_, index) => ({
      id: index + 1,
      name: `repo-${index + 1}`,
      full_name: `owner/repo-${index + 1}`,
      owner: { login: 'owner' },
    }));

    vi.mocked(axios.get)
      .mockResolvedValueOnce({ data: firstPage, headers: { 'x-ratelimit-remaining': '4999' } })
      .mockResolvedValueOnce({
        data: [
          {
            id: 101,
            name: 'repo-101',
            full_name: 'owner/repo-101',
            owner: { login: 'owner' },
          },
        ],
        headers: { 'x-ratelimit-remaining': '4998' },
      });

    const repos = await GitHubService.fetchAccessibleRepositories('token');

    expect(repos).toHaveLength(101);
    expect(axios.get).toHaveBeenCalledTimes(2);
    expect(axios.get).toHaveBeenNthCalledWith(
      1,
      'https://api.github.com/user/repos',
      expect.objectContaining({
        params: expect.objectContaining({ per_page: 100, page: 1 }),
        timeout: expect.any(Number),
      })
    );
    expect(axios.get).toHaveBeenNthCalledWith(
      2,
      'https://api.github.com/user/repos',
      expect.objectContaining({
        params: expect.objectContaining({ per_page: 100, page: 2 }),
        timeout: expect.any(Number),
      })
    );
  });

  it('verifies repository access directly against GitHub API and returns canonical metadata', async () => {
    vi.mocked(axios.get).mockResolvedValueOnce({
      data: {
        id: 424242,
        name: 'demo-repo',
        full_name: 'owner/demo-repo',
        private: true,
        owner: { login: 'owner' },
      },
      headers: {},
    });

    const repo = await GitHubService.verifyRepositoryAccess('token', 424242);
    expect(repo.id).toBe(424242);
    expect(repo.full_name).toBe('owner/demo-repo');
    expect(axios.get).toHaveBeenCalledWith(
      'https://api.github.com/repositories/424242',
      expect.objectContaining({ timeout: expect.any(Number) })
    );
  });
});
