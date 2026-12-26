import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { homedir, tmpdir } from 'os';
import { basename, join } from 'path';
import { getOmcRoot, setGitShowToplevelProbeForTests } from '../lib/worktree-paths.js';
import {
  __testingCreateMatchRetainer,
  __testingIsWithinProject,
  encodeProjectPath,
  parseSinceSpec,
  searchSessionHistory,
} from '../features/session-history-search/index.js';

type SessionHistoryMatch = Awaited<ReturnType<typeof searchSessionHistory>>['results'][number];

function writeTranscript(filePath: string, entries: Array<Record<string, unknown>>): void {
  mkdirSync(join(filePath, '..'), { recursive: true });
  writeFileSync(filePath, entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n', 'utf-8');
}

function normalizePathForAssert(path: string): string {
  return path.replace(/\\/g, '/');
}

function syntheticMatch(id: string, timestamp: string | undefined, sourcePath: string): SessionHistoryMatch {
  return {
    sessionId: id,
    timestamp,
    sourcePath,
    sourceType: 'project-transcript',
    line: 1,
    excerpt: id,
  };
}

function compareExpectedMatches(a: SessionHistoryMatch, b: SessionHistoryMatch): number {
  const parsedATime = a.timestamp ? Date.parse(a.timestamp) : 0;
  const parsedBTime = b.timestamp ? Date.parse(b.timestamp) : 0;
  const aTime = Number.isFinite(parsedATime) ? parsedATime : 0;
  const bTime = Number.isFinite(parsedBTime) ? parsedBTime : 0;
  if (aTime !== bTime) return bTime - aTime;
  return a.sourcePath.localeCompare(b.sourcePath);
}

describe('session history search', () => {
  const repoRoot = process.cwd();
  const originalConfigDir = process.env.CLAUDE_CONFIG_DIR;
  let tempRoot: string;
  let claudeDir: string;
  let otherProject: string;
  let tildeClaudeDir: string;

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'omc-session-search-'));
    claudeDir = join(tempRoot, 'claude');
    otherProject = join(tempRoot, 'other-project');
    tildeClaudeDir = join(homedir(), `.omc-session-search-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    process.env.CLAUDE_CONFIG_DIR = claudeDir;
    process.env.OMC_STATE_DIR = join(tempRoot, 'omc-state');

    const currentProjectDir = join(claudeDir, 'projects', encodeProjectPath(repoRoot));
    const otherProjectDir = join(claudeDir, 'projects', encodeProjectPath(otherProject));

    writeTranscript(join(currentProjectDir, 'session-current.jsonl'), [
      {
        sessionId: 'session-current',
        cwd: repoRoot,
        type: 'user',
        timestamp: '2026-03-09T10:00:00.000Z',
        message: { role: 'user', content: 'Search prior sessions for notify-hook failures and stale team leader notes.' },
      },
      {
        sessionId: 'session-current',
        cwd: repoRoot,
        type: 'assistant',
        timestamp: '2026-03-09T10:05:00.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'We traced the notify-hook regression to stale team leader state in a prior run.' }] },
      },
    ]);

    writeTranscript(join(currentProjectDir, 'session-older.jsonl'), [
      {
        sessionId: 'session-older',
        cwd: repoRoot,
        type: 'assistant',
        timestamp: '2026-02-20T08:00:00.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Old provider routing discussion for archival context.' }] },
      },
    ]);

    writeTranscript(join(otherProjectDir, 'session-other.jsonl'), [
      {
        sessionId: 'session-other',
        cwd: otherProject,
        type: 'assistant',
        timestamp: '2026-03-08T12:00:00.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'notify-hook appears here too, but only in another project.' }] },
      },
    ]);
  });

  afterEach(() => {
    if (originalConfigDir === undefined) {
      delete process.env.CLAUDE_CONFIG_DIR;
    } else {
      process.env.CLAUDE_CONFIG_DIR = originalConfigDir;
    }
    delete process.env.OMC_STATE_DIR;
    rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(tildeClaudeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('searches the current project by default and returns structured snippets', async () => {
    const report = await searchSessionHistory({
      query: 'notify-hook stale team leader',
      workingDirectory: repoRoot,
    });

    expect(report.scope.mode).toBe('current');
    expect(report.totalMatches).toBe(2);
    expect(report.results).toHaveLength(2);
    expect(report.results.every((result) => result.projectPath === repoRoot)).toBe(true);
    expect(report.results.some((result) => result.sessionId === 'session-current')).toBe(true);
    expect(report.results[0].excerpt.toLowerCase()).toContain('notify-hook');
    expect(report.results[0].sourcePath).toContain('session-current.jsonl');
  });

  it('searches transcripts stored under the literal subdirectory cwd project dir', async () => {
    const subdirCwd = join(repoRoot, 'src');
    const subdirProjectDir = join(claudeDir, 'projects', encodeProjectPath(subdirCwd));

    writeTranscript(join(subdirProjectDir, 'session-subdir.jsonl'), [
      {
        sessionId: 'session-subdir',
        cwd: subdirCwd,
        type: 'assistant',
        timestamp: '2026-03-11T10:00:00.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'subdirectory cwd transcript sentinel' }] },
      },
    ]);

    const report = await searchSessionHistory({
      query: 'subdirectory cwd transcript sentinel',
      workingDirectory: subdirCwd,
    });

    expect(report.scope.mode).toBe('current');
    expect(report.scope.workingDirectory).toBeDefined();
    const workingDirectory = report.scope.workingDirectory!;
    expect(normalizePathForAssert(workingDirectory)).toBe(normalizePathForAssert(repoRoot));
    expect(report.totalMatches).toBe(1);
    expect(report.results[0]).toBeDefined();
    const result = report.results[0]!;
    expect(result.sessionId).toBe('session-subdir');
    expect(result.projectPath).toBeDefined();
    const resultProjectPath = result.projectPath!;
    expect(normalizePathForAssert(resultProjectPath)).toBe(normalizePathForAssert(subdirCwd));
  });

  it('supports since and session filters', async () => {
    const recentOnly = await searchSessionHistory({
      query: 'provider routing',
      since: '7d',
      project: 'all',
      workingDirectory: repoRoot,
    });
    expect(recentOnly.totalMatches).toBe(0);

    const olderSession = await searchSessionHistory({
      query: 'provider routing',
      sessionId: 'session-older',
      project: 'all',
      workingDirectory: repoRoot,
    });
    expect(olderSession.totalMatches).toBe(1);
    expect(olderSession.results[0].sessionId).toBe('session-older');
  });

  it('can search across all projects and apply result limits', async () => {
    const report = await searchSessionHistory({
      query: 'notify-hook',
      project: 'all',
      limit: 1,
      workingDirectory: repoRoot,
    });

    expect(report.scope.mode).toBe('all');
    expect(report.totalMatches).toBe(3);
    expect(report.results).toHaveLength(1);
    expect(report.results[0].sessionId).toBe('session-current');
  });

  it.each(['other-project', 'OTHER-PROJECT'])('searches another project by path filter %s', async (project) => {
    const report = await searchSessionHistory({
      query: 'notify-hook',
      project,
      workingDirectory: repoRoot,
    });

    expect(report.scope.mode).toBe('project');
    expect(report.totalMatches).toBe(1);
    expect(report.results.map((result) => result.sessionId)).toEqual(['session-other']);
    expect(report.results[0].projectPath).toBe(otherProject);
  });

  it('does not return another project when the project filter has no match', async () => {
    const report = await searchSessionHistory({
      query: 'notify-hook',
      project: 'nonexistent-project',
      workingDirectory: repoRoot,
    });

    expect(report.totalMatches).toBe(0);
    expect(report.results).toEqual([]);
  });

  it('keeps current-project artifacts without duplicating transcripts in a named scope', async () => {
    const omcRoot = getOmcRoot(repoRoot);
    mkdirSync(join(omcRoot, 'sessions'), { recursive: true });
    writeFileSync(join(omcRoot, 'sessions', 'session-summary.json'), JSON.stringify({
      session_id: 'session-summary', cwd: repoRoot, summary: 'notify-hook summary',
    }));
    writeTranscript(join(omcRoot, 'state', 'agent-replay-test.jsonl'), [{
      sessionId: 'session-replay', cwd: repoRoot,
      message: { role: 'assistant', content: 'notify-hook replay' },
    }]);

    const report = await searchSessionHistory({
      query: 'notify-hook', project: repoRoot, workingDirectory: repoRoot,
    });

    expect(report.totalMatches).toBe(4);
    expect(report.results.map((result) => result.sessionId).sort()).toEqual([
      'session-current', 'session-current', 'session-replay', 'session-summary',
    ]);
  });

  it('bounds retained matches while counting every match', () => {
    const limit = 10;
    const matchCount = 80_000;
    const retainer = __testingCreateMatchRetainer(limit);
    let maxRetained = 0;

    for (let index = 0; index < matchCount; index += 1) {
      retainer.add(syntheticMatch(
        `session-${index}`,
        new Date(Date.UTC(2026, 0, 1) + index * 1_000).toISOString(),
        '/synthetic/session.jsonl',
      ));
      maxRetained = Math.max(maxRetained, retainer.retained.length);
    }

    expect(maxRetained).toBe(limit);
    expect(retainer.retained).toHaveLength(limit);
    expect(retainer.totalMatches).toBe(matchCount);
  });

  describe('workspaceOnly', () => {
    let workspace: string;

    function writeWorkspaceTranscript(root: string, sessionId: string, cwd = root): void {
      writeTranscript(join(claudeDir, 'projects', encodeProjectPath(root), `${sessionId}.jsonl`), [{
        sessionId,
        cwd,
        message: { role: 'user', content: 'workspace-only sentinel' },
      }]);
    }

    beforeEach(() => {
      workspace = join(realpathSync(tempRoot), 'workspace');
      mkdirSync(workspace);
      execFileSync('git', ['init', '--quiet', workspace]);
      vi.spyOn(process, 'cwd').mockReturnValue(workspace);
    });

    afterEach(() => {
      vi.restoreAllMocks();
      setGitShowToplevelProbeForTests();
    });

    it('keeps parent and linked worktree history separate in both directions', async () => {
      // All Git writes belong to this disposable fixture, never the checkout.
      execFileSync('git', [
        '-c', 'user.name=Session Search Test', '-c', 'user.email=session-search@example.test',
        '-c', 'core.hooksPath=/dev/null', 'commit', '--quiet', '--allow-empty', '--no-gpg-sign', '-m', 'fixture',
      ], { cwd: workspace });
      const linked = join(workspace, '.claude', 'worktrees', 'linked');
      execFileSync('git', ['worktree', 'add', '--quiet', '--detach', linked], { cwd: workspace });
      writeWorkspaceTranscript(workspace, 'parent');
      writeWorkspaceTranscript(linked, 'linked');
      // Even a foreign entry copied into the active transcript directory is excluded.
      writeWorkspaceTranscript(workspace, 'foreign-linked', linked);
      writeWorkspaceTranscript(linked, 'foreign-parent', workspace);

      for (const [root, expectedId, foreignRoot] of [
        [workspace, 'parent', linked],
        [linked, 'linked', workspace],
      ]) {
        vi.mocked(process.cwd).mockReturnValue(root);
        const report = await searchSessionHistory({ query: 'workspace-only sentinel', workspaceOnly: true });
        expect(report.scope.mode).toBe('workspace');
        expect(report.scope.workingDirectory).toBe(realpathSync(root));
        expect(report.results.map(result => result.sessionId)).toEqual([expectedId]);
        await expect(searchSessionHistory({
          query: 'workspace-only sentinel', workspaceOnly: true, workingDirectory: foreignRoot,
        })).rejects.toThrow('must belong to the active Git worktree');
      }
    });

    it('includes owned subdirectory transcripts and local artifacts without shared or legacy state', async () => {
      const subdir = join(workspace, 'src');
      mkdirSync(subdir);
      writeWorkspaceTranscript(workspace, 'root');
      writeWorkspaceTranscript(subdir, 'subdir');
      writeFileSync(join(tempRoot, '.omc-workspace'), '{}');
      for (const [root, id] of [
        [join(workspace, '.omc'), 'local'],
        [join(tempRoot, '.omc'), 'shared'],
        [getOmcRoot(workspace), 'centralized'],
      ]) {
        writeTranscript(join(root, 'sessions', `${id}.json`), [{
          session_id: id, cwd: workspace, summary: 'workspace-only sentinel',
        }]);
        writeTranscript(join(root, 'state', `agent-replay-${id}-replay.jsonl`), [{
          sessionId: `${id}-replay`, cwd: workspace,
          message: { role: 'assistant', content: 'workspace-only sentinel' },
        }]);
      }
      writeTranscript(join(claudeDir, 'transcripts', 'legacy.jsonl'), [{
        sessionId: 'legacy', cwd: workspace,
        message: { role: 'user', content: 'workspace-only sentinel' },
      }]);

      const report = await searchSessionHistory({
        query: 'workspace-only sentinel', workspaceOnly: true, project: 'current', workingDirectory: subdir,
      });
      expect(report.results.map(result => result.sessionId).sort()).toEqual([
        'local', 'local-replay', 'root', 'subdir',
      ]);
      expect(report.searchedFiles).toBe(4);
    });

    it('rejects escaping cwd symlinks and excludes symlinked transcript files and directories', async () => {
      const outside = join(tempRoot, 'outside');
      mkdirSync(outside);
      const escape = join(workspace, 'escape');
      symlinkSync(outside, escape, 'dir');
      writeWorkspaceTranscript(workspace, 'owned');
      writeWorkspaceTranscript(workspace, 'escaping-cwd', escape);
      const outsideFile = join(outside, 'outside.jsonl');
      writeTranscript(outsideFile, [{
        sessionId: 'symlinked', cwd: workspace,
        message: { role: 'user', content: 'workspace-only sentinel' },
      }]);
      const projectDir = join(claudeDir, 'projects', encodeProjectPath(workspace));
      symlinkSync(outsideFile, join(projectDir, 'file.jsonl'));
      symlinkSync(outside, join(projectDir, 'directory'), 'dir');
      mkdirSync(join(workspace, '.omc'));
      symlinkSync(outside, join(workspace, '.omc', 'sessions'), 'dir');
      writeTranscript(join(outside, 'summary.json'), [{
        session_id: 'summary', cwd: workspace, summary: 'workspace-only sentinel',
      }]);

      const report = await searchSessionHistory({ query: 'workspace-only sentinel', workspaceOnly: true });
      expect(report.results.map(result => result.sessionId)).toEqual(['owned']);
      expect(report.searchedFiles).toBe(2);
      await expect(searchSessionHistory({
        query: 'workspace-only sentinel', workspaceOnly: true, workingDirectory: escape,
      })).rejects.toThrow('must belong to the active Git worktree');
    });

    it('fails closed when Git is missing instead of falling back to transcript discovery', async () => {
      writeWorkspaceTranscript(workspace, 'owned');
      setGitShowToplevelProbeForTests(() => {
        throw Object.assign(new Error('spawnSync git ENOENT'), { code: 'ENOENT', syscall: 'spawnSync git', path: 'git' });
      });
      await expect(searchSessionHistory({
        query: 'workspace-only sentinel', workspaceOnly: true,
      })).rejects.toThrow('requires a known Git worktree');
    });

    it.each(['all', 'other-project', 'CURRENT'])('rejects conflicting project selector %s', async (project) => {
      await expect(searchSessionHistory({
        query: 'workspace-only sentinel', workspaceOnly: true, project,
      })).rejects.toThrow('cannot be combined with a project selector other than current');
    });
  });

  it('matches the legacy sorted prefix for ties and cross-file timestamps', () => {
    const limit = 5;
    const matches = [
      syntheticMatch('encounter-0', '2026-03-01T00:00:00.000Z', '/synthetic/z.jsonl'),
      syntheticMatch('encounter-1', '2026-03-03T00:00:00.000Z', '/synthetic/b.jsonl'),
      syntheticMatch('encounter-2', '2026-03-03T00:00:00.000Z', '/synthetic/a.jsonl'),
      syntheticMatch('encounter-3', '2026-03-03T00:00:00.000Z', '/synthetic/a.jsonl'),
      syntheticMatch('encounter-4', undefined, '/synthetic/c.jsonl'),
      syntheticMatch('encounter-5', '2026-03-02T00:00:00.000Z', '/synthetic/c.jsonl'),
      syntheticMatch('encounter-6', '2026-03-01T00:00:00.000Z', '/synthetic/a.jsonl'),
    ];
    const expected = [...matches].sort(compareExpectedMatches).slice(0, limit);
    const retainer = __testingCreateMatchRetainer(limit);

    for (const match of matches) {
      retainer.add(match);
    }

    expect(retainer.retained).toEqual(expected);
    expect(retainer.totalMatches).toBe(matches.length);
  });

  it('orders invalid timestamps with the existing missing-timestamp fallback', () => {
    const matches = [
      syntheticMatch('encounter-0', undefined, '/synthetic/a.jsonl'),
      syntheticMatch('encounter-1', undefined, '/synthetic/b.jsonl'),
      syntheticMatch('encounter-2', 'not-a-timestamp', '/synthetic/a.jsonl'),
      syntheticMatch('encounter-3', undefined, '/synthetic/b.jsonl'),
      syntheticMatch('encounter-4', undefined, '/synthetic/a.jsonl'),
      syntheticMatch('encounter-5', undefined, '/synthetic/b.jsonl'),
      syntheticMatch('encounter-6', undefined, '/synthetic/a.jsonl'),
      syntheticMatch('encounter-7', undefined, '/synthetic/b.jsonl'),
    ];
    const expected = [...matches].sort(compareExpectedMatches).slice(0, 2);
    const retainer = __testingCreateMatchRetainer(2);

    for (const match of matches) {
      retainer.add(match);
    }

    expect(retainer.retained).toEqual(expected);
    expect(retainer.totalMatches).toBe(matches.length);
  });

  it('matches Array.slice limit coercion for direct fractional limits', () => {
    const matches = [
      syntheticMatch('newest', '2026-03-03T00:00:00.000Z', '/synthetic/a.jsonl'),
      syntheticMatch('middle', '2026-03-02T00:00:00.000Z', '/synthetic/a.jsonl'),
      syntheticMatch('oldest', '2026-03-01T00:00:00.000Z', '/synthetic/a.jsonl'),
    ];
    const retainer = __testingCreateMatchRetainer(2.9);

    for (const match of matches) {
      retainer.add(match);
    }

    expect(retainer.retained).toEqual([...matches].sort(compareExpectedMatches).slice(0, 2.9));
    expect(retainer.totalMatches).toBe(matches.length);
  });

  it('uses a ~-prefixed CLAUDE_CONFIG_DIR for transcript discovery', async () => {
    process.env.CLAUDE_CONFIG_DIR = `~/${basename(tildeClaudeDir)}`;

    const tildeProjectDir = join(tildeClaudeDir, 'projects', encodeProjectPath(repoRoot));
    writeTranscript(join(tildeProjectDir, 'session-tilde.jsonl'), [
      {
        sessionId: 'session-tilde',
        cwd: repoRoot,
        type: 'assistant',
        timestamp: '2026-03-10T10:00:00.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'tilde config dir search hit' }] },
      },
    ]);

    const report = await searchSessionHistory({
      query: 'tilde config dir search hit',
      workingDirectory: repoRoot,
    });

    expect(report.totalMatches).toBe(1);
    expect(report.results[0].sessionId).toBe('session-tilde');
  });

  it('encodes a Windows drive path the same way Claude Code names its project dir', () => {
    // Regression: the drive colon must be replaced with "-" so the encoded directory
    // matches Claude Code's actual project dir (e.g. ~/.claude/projects/C--Users-me-proj).
    // Before the fix this returned "C:-Users-me-proj", which never matched on Windows and
    // made current-scope search find zero project transcripts. Platform-independent: this
    // asserts the encoding of a literal Windows-style string regardless of host OS.
    expect(encodeProjectPath('C:\\Users\\me\\proj')).toBe('C--Users-me-proj');
    // POSIX paths are unaffected (no colon to replace).
    expect(encodeProjectPath('/home/me/proj')).toBe('-home-me-proj');
  });

  it('keeps Windows-style subdirectory paths within their project root', () => {
    expect(__testingIsWithinProject('C:\\Users\\me\\repo\\packages\\api', ['C:\\Users\\me\\repo'])).toBe(true);
    expect(__testingIsWithinProject('C:\\Users\\me\\repo-other', ['C:\\Users\\me\\repo'])).toBe(false);
  });

  it('parses relative and absolute since values', () => {
    const relative = parseSinceSpec('7d');
    expect(relative).toBeTypeOf('number');
    expect(parseSinceSpec('2026-03-01')).toBe(Date.parse('2026-03-01'));
    expect(parseSinceSpec('')).toBeUndefined();
  });
});
