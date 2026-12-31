import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('node:child_process', () => ({
  execFileSync: vi.fn(),
}));

import { execFileSync } from 'node:child_process';
import { GitHubProvider } from '../../providers/github.js';

const mockExecFileSync = vi.mocked(execFileSync);

describe('GitHubProvider', () => {
  let provider: GitHubProvider;

  beforeEach(() => {
    provider = new GitHubProvider();
    vi.clearAllMocks();
  });

  describe('static properties', () => {
    it('has correct name', () => {
      expect(provider.name).toBe('github');
    });

    it('has correct displayName', () => {
      expect(provider.displayName).toBe('GitHub');
    });

    it('uses PR terminology', () => {
      expect(provider.prTerminology).toBe('PR');
    });

    it('has correct prRefspec', () => {
      expect(provider.prRefspec).toBe('pull/{number}/head:{branch}');
    });

    it('requires gh CLI', () => {
      expect(provider.getRequiredCLI()).toBe('gh');
    });
  });

  describe('detectFromRemote', () => {
    it('returns true for github.com URLs', () => {
      expect(provider.detectFromRemote('https://github.com/user/repo')).toBe(true);
    });

    it('returns true for github.com SSH URLs', () => {
      expect(provider.detectFromRemote('git@github.com:user/repo.git')).toBe(true);
    });

    it('returns false for non-GitHub URLs', () => {
      expect(provider.detectFromRemote('https://gitlab.com/user/repo')).toBe(false);
    });

    it('returns false for bitbucket URLs', () => {
      expect(provider.detectFromRemote('https://bitbucket.org/user/repo')).toBe(false);
    });
  });

  describe('viewPR', () => {
    it('calls gh pr view with correct args and parses response', () => {
      const mockResponse = JSON.stringify({
        title: 'Fix bug',
        headRefName: 'fix/bug',
        baseRefName: 'main',
        body: 'Fixes the bug',
        url: 'https://github.com/user/repo/pull/42',
        author: { login: 'testuser' },
      });
      mockExecFileSync.mockReturnValue(mockResponse);

      const result = provider.viewPR(42);

      expect(mockExecFileSync).toHaveBeenCalledWith(
        'gh',
        ['pr', 'view', '42', '--json', 'title,headRefName,baseRefName,body,url,author,isCrossRepository,headRepository,headRepositoryOwner,maintainerCanModify'],
        expect.objectContaining({ encoding: 'utf-8' }),
      );
      expect(result).toEqual({
        title: 'Fix bug',
        headBranch: 'fix/bug',
        baseBranch: 'main',
        body: 'Fixes the bug',
        url: 'https://github.com/user/repo/pull/42',
        author: 'testuser',
      });
    });

    it('includes --repo flag when owner and repo are provided', () => {
      mockExecFileSync.mockReturnValue(JSON.stringify({
        title: 'PR',
        headRefName: 'feat',
        baseRefName: 'main',
        body: '',
        url: '',
        author: { login: 'u' },
      }));

      provider.viewPR(1, 'owner', 'repo');

      expect(mockExecFileSync).toHaveBeenCalledWith(
        'gh',
        ['pr', 'view', '1', '--repo', 'owner/repo', '--json', 'title,headRefName,baseRefName,body,url,author,isCrossRepository,headRepository,headRepositoryOwner,maintainerCanModify'],
        expect.any(Object),
      );
    });

    it('returns null when execFileSync throws', () => {
      mockExecFileSync.mockImplementation(() => {
        throw new Error('gh: not found');
      });

      expect(provider.viewPR(1)).toBeNull();
    });

    it('reports a cross-repository head with its repository and maintainer edit rights', () => {
      mockExecFileSync.mockReturnValue(JSON.stringify({
        title: 'PR',
        headRefName: 'topic',
        baseRefName: 'main',
        body: '',
        url: '',
        author: { login: 'alice' },
        isCrossRepository: true,
        headRepository: { name: 'repo' },
        headRepositoryOwner: { login: 'alice' },
        maintainerCanModify: true,
      }));

      expect(provider.viewPR(42)?.head).toEqual({
        repository: 'alice/repo',
        crossRepository: true,
        maintainerCanModify: true,
      });
    });

    it('reports a head without repository when headRepository is null', () => {
      mockExecFileSync.mockReturnValue(JSON.stringify({
        title: 'PR',
        headRefName: 'topic',
        baseRefName: 'main',
        body: '',
        url: '',
        isCrossRepository: true,
        headRepository: null,
        headRepositoryOwner: { login: 'alice' },
        maintainerCanModify: false,
      }));

      const head = provider.viewPR(42)?.head;
      expect(head).toEqual({ crossRepository: true, maintainerCanModify: false });
      expect(head).not.toHaveProperty('repository');
    });

    it('leaves head undefined when isCrossRepository is not a boolean', () => {
      mockExecFileSync.mockReturnValue(JSON.stringify({
        title: 'PR',
        headRefName: 'topic',
        baseRefName: 'main',
        body: '',
        url: '',
        isCrossRepository: 'true',
        headRepository: { name: 'repo' },
        headRepositoryOwner: { login: 'alice' },
        maintainerCanModify: true,
      }));

      expect(provider.viewPR(42)?.head).toBeUndefined();
    });

    it('returns null for invalid number', () => {
      expect(provider.viewPR(-1)).toBeNull();
      expect(provider.viewPR(0)).toBeNull();
      expect(provider.viewPR(1.5)).toBeNull();
      expect(mockExecFileSync).not.toHaveBeenCalled();
    });
  });

  describe('viewIssue', () => {
    it('calls gh issue view with correct args and parses response', () => {
      const mockResponse = JSON.stringify({
        title: 'Bug report',
        body: 'Something is broken',
        labels: [{ name: 'bug' }, { name: 'critical' }],
        url: 'https://github.com/user/repo/issues/10',
      });
      mockExecFileSync.mockReturnValue(mockResponse);

      const result = provider.viewIssue(10);

      expect(mockExecFileSync).toHaveBeenCalledWith(
        'gh',
        ['issue', 'view', '10', '--json', 'title,body,labels,url'],
        expect.objectContaining({ encoding: 'utf-8' }),
      );
      expect(result).toEqual({
        title: 'Bug report',
        body: 'Something is broken',
        labels: ['bug', 'critical'],
        url: 'https://github.com/user/repo/issues/10',
      });
    });

    it('includes --repo flag when owner and repo are provided', () => {
      mockExecFileSync.mockReturnValue(JSON.stringify({
        title: 'Issue',
        body: '',
        labels: [],
        url: '',
      }));

      provider.viewIssue(5, 'owner', 'repo');

      expect(mockExecFileSync).toHaveBeenCalledWith(
        'gh',
        ['issue', 'view', '5', '--repo', 'owner/repo', '--json', 'title,body,labels,url'],
        expect.any(Object),
      );
    });

    it('returns null when execFileSync throws', () => {
      mockExecFileSync.mockImplementation(() => {
        throw new Error('gh: not found');
      });

      expect(provider.viewIssue(1)).toBeNull();
    });

    it('returns null for invalid number', () => {
      expect(provider.viewIssue(-1)).toBeNull();
      expect(provider.viewIssue(0)).toBeNull();
      expect(mockExecFileSync).not.toHaveBeenCalled();
    });
  });

  describe('checkAuth', () => {
    it('returns true when gh auth status succeeds', () => {
      mockExecFileSync.mockReturnValue('');

      expect(provider.checkAuth()).toBe(true);
      expect(mockExecFileSync).toHaveBeenCalledWith(
        'gh',
        ['auth', 'status'],
        expect.objectContaining({ stdio: ['pipe', 'pipe', 'pipe'] }),
      );
    });

    it('returns false when gh auth status fails', () => {
      mockExecFileSync.mockImplementation(() => {
        throw new Error('not authenticated');
      });

      expect(provider.checkAuth()).toBe(false);
    });
  });
});
