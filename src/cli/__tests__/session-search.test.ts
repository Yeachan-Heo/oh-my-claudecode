import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  formatSessionSearchReport,
  sessionSearchCommand,
} from '../commands/session-search.js';
import type { SessionHistoryMatch } from '../../features/session-history-search/index.js';
import {
  formatSessionFrictionReport,
  sessionFrictionReportCommand,
  type SessionFrictionReportCommandOptions,
} from '../commands/session-friction-report.js';
import { encodeProjectPath } from '../../utils/encode-project-path.js';

function writeTranscript(filePath: string, entries: Array<Record<string, unknown>>): void {
  mkdirSync(join(filePath, '..'), { recursive: true });
  writeFileSync(filePath, entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n', 'utf-8');
}

describe('session search cli command', () => {
  const repoRoot = process.cwd();
  let tempRoot: string;
  let claudeDir: string;

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'omc-session-search-cli-'));
    claudeDir = join(tempRoot, 'claude');
    process.env.CLAUDE_CONFIG_DIR = claudeDir;
    process.env.OMC_STATE_DIR = join(tempRoot, 'omc-state');

    writeTranscript(join(claudeDir, 'projects', encodeProjectPath(repoRoot), 'session-current.jsonl'), [
      {
        sessionId: 'session-current',
        cwd: repoRoot,
        type: 'assistant',
        timestamp: '2026-03-09T10:05:00.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'We traced the notify-hook regression to stale team leader state in a prior run.' }] },
      },
    ]);
  });

  afterEach(() => {
    delete process.env.CLAUDE_CONFIG_DIR;
    delete process.env.OMC_STATE_DIR;
    // Windows can throw ENOTEMPTY on rmdir when handles/indexing linger;
    // retry to avoid a flaky teardown failure in the Windows path suite.
    rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it('prints JSON when requested', async () => {
    const logger = { log: vi.fn() };
    const report = await sessionSearchCommand('notify-hook', {
      json: true,
      workingDirectory: repoRoot,
    }, logger);

    expect(report.totalMatches).toBe(1);
    expect(logger.log).toHaveBeenCalledTimes(1);
    const parsed = JSON.parse(String(logger.log.mock.calls[0][0]));
    expect(parsed.totalMatches).toBe(1);
    expect(parsed.results[0].sessionId).toBe('session-current');
  });

  it('formats human-readable output', () => {
    const text = formatSessionSearchReport({
      query: 'notify-hook',
      scope: { mode: 'current', caseSensitive: false, workingDirectory: repoRoot },
      searchedFiles: 1,
      totalMatches: 1,
      results: [{
        sessionId: 'session-current',
        timestamp: '2026-03-09T10:05:00.000Z',
        projectPath: repoRoot,
        sourcePath: '/tmp/session-current.jsonl',
        sourceType: 'project-transcript',
        line: 3,
        role: 'assistant',
        entryType: 'assistant',
        excerpt: 'notify-hook regression to stale team leader state',
      }],
    });

    expect(text).toContain('session-current');
    expect(text).toContain('notify-hook');
    expect(text).toContain('/tmp/session-current.jsonl:3');
  });

  describe('return command for a hit', () => {
    const UUID = '11111111-2222-4333-8444-555555555555';

    function formatHit(hit: Partial<SessionHistoryMatch>): string {
      return formatSessionSearchReport({
        query: 'notify-hook',
        scope: { mode: 'current', caseSensitive: false, workingDirectory: repoRoot },
        searchedFiles: 1,
        totalMatches: 1,
        results: [{
          sessionId: 'session-current',
          timestamp: '2026-03-09T10:05:00.000Z',
          sourcePath: '/tmp/session-current.jsonl',
          sourceType: 'project-transcript',
          line: 3,
          role: 'assistant',
          entryType: 'assistant',
          excerpt: 'notify-hook regression to stale team leader state',
          ...hit,
        }],
      });
    }

    it('prints the resume command from a transcript file named by a UUID', () => {
      const text = formatHit({ sourcePath: `/tmp/${UUID}.jsonl` });
      expect(text).toContain(`Resume: claude --resume ${UUID}`);
      expect(text.indexOf(`/tmp/${UUID}.jsonl:3`)).toBeLessThan(text.indexOf('Resume: claude --resume'));
    });

    it('falls back to the session id when the file name is not a UUID (subagent)', () => {
      const text = formatHit({ sourcePath: '/tmp/agent-abc.jsonl', agentId: 'abc', sessionId: UUID });
      expect(text).toContain(`Resume: claude --resume ${UUID}`);
    });

    it('prints the open command for an archived session and no resume command', () => {
      const text = formatHit({ sourcePath: `/tmp/${UUID}.jsonl.gz`, sourceType: 'session-archive' });
      expect(text).toContain(`Open: omc session open ${UUID}`);
      expect(text).not.toContain('claude --resume');
    });

    it('prints no command when the id is not a full UUID', () => {
      const text = formatHit({ sourcePath: '/tmp/x.jsonl', sessionId: 'x; rm -rf ~' });
      expect(text).not.toContain('claude --resume');
      expect(text).not.toContain('omc session open');
      expect(text).not.toContain('Resume:');
    });

    it('prints no command for a legacy transcript even with a valid UUID', () => {
      const text = formatHit({ sourcePath: `/tmp/${UUID}.jsonl`, sourceType: 'legacy-transcript', sessionId: UUID });
      expect(text).not.toContain('claude --resume');
      expect(text).not.toContain('omc session open');
    });
  });

  async function runFrictionReport(options: SessionFrictionReportCommandOptions = {}) {
    const logger = { log: vi.fn() };
    const report = await sessionFrictionReportCommand({ workingDirectory: repoRoot, ...options }, logger);
    expect(logger.log).toHaveBeenCalledTimes(1);
    return { report, output: String(logger.log.mock.calls[0][0]) };
  }

  it('prints safe friction report JSON when requested', async () => {
    const { report, output } = await runFrictionReport({ json: true });
    expect(report.privacy.rawContentIncluded).toBe(false);
    const parsed = JSON.parse(output);
    expect(parsed.privacy.rawContentIncluded).toBe(false);
    expect(output).not.toContain('notify-hook regression');
  });

  it('shows the default ten sessions out of all matching sessions', async () => {
    const extra = Array.from({ length: 99 }, (_, i) => ({ sessionId: `extra-${i}`, cwd: repoRoot }));
    writeTranscript(join(claudeDir, 'projects', encodeProjectPath(repoRoot), 'more.jsonl'), extra);

    const { report, output } = await runFrictionReport();

    expect(report.sessions).toHaveLength(10);
    expect(output).toContain('Showing 10 of 100 matching sessions\nTotals cover only the displayed sessions.');
    expect(output).not.toContain('Sessions:');
  });

  it.each([1, 5])('shows the actual count when all sessions fit within limit %i', async (limit) => {
    const { output } = await runFrictionReport({ limit });
    expect(output).toContain('Showing 1 of 1 matching sessions\nTotals cover only the displayed sessions.');
  });

  it('preserves the empty scope message alongside zero counts', async () => {
    const { output } = await runFrictionReport({ session: 'missing' });
    expect(output).toContain('Showing 0 of 0 matching sessions\nTotals cover only the displayed sessions.');
    expect(output).toContain('No local session artifacts found for this scope.');
    expect(output).not.toContain('Highest-friction sessions:');
  });

  it('counts distinct sessions after filtering and excludes a hidden error from both formats', async () => {
    const recent = { cwd: repoRoot, timestamp: '2026-03-09T10:10:00.000Z' };
    writeTranscript(join(claudeDir, 'projects', encodeProjectPath(repoRoot), 'more.jsonl'), [
      {
        ...recent, sessionId: 'session-hidden-error',
        message: { content: [{ type: 'tool_result', is_error: true, content: 'private failure' }] },
      },
      { ...recent, sessionId: 'session-current', timestamp: '2026-03-09T10:06:00.000Z', input_tokens: 95, context_window: 100 },
      { ...recent, sessionId: 'other-project', cwd: join(repoRoot, '..', 'other-project') },
      { ...recent, sessionId: 'old', timestamp: '2026-03-08T10:00:00.000Z' },
    ]);
    const options = { project: repoRoot, since: '2026-03-09', limit: 1 };
    const { output: text } = await runFrictionReport(options);
    expect(text).toContain('Showing 1 of 2 matching sessions\nTotals cover only the displayed sessions.');
    expect(text).toContain('Tool/error signals: 0 tool events, 0 error/failure markers');
    expect(text).toContain('session-current');
    expect(text).not.toContain('session-hidden-error');
    expect(text).not.toContain('notify-hook regression');
    expect(text).not.toContain('private failure');

    const { output: json } = await runFrictionReport({ ...options, json: true });
    const parsed = JSON.parse(json);
    expect(Object.keys(parsed).sort()).toEqual(['generatedAt', 'privacy', 'scope', 'sessions', 'totals']);
    expect(parsed.scope).toEqual({ mode: 'project', project: repoRoot, workingDirectory: repoRoot, since: '2026-03-09' });
    expect(parsed.sessions).toMatchObject([{ sessionId: 'session-current', transcriptBytes: expect.any(Number) }]);
    expect(parsed.totals).toEqual({
      sessions: 1, transcriptBytes: parsed.sessions[0].transcriptBytes, transcriptLines: 2, toolCalls: 0,
      errorResults: 0, warningSignals: 0, criticalSignals: 1,
    });
    expect(json).not.toContain('Totals cover only the displayed sessions.');
    expect(json).not.toContain('notify-hook regression');
    expect(json).not.toContain('private failure');

    const { report, output } = await runFrictionReport({ ...options, limit: 2 });
    expect(report.sessions[1]).toMatchObject({ sessionId: 'session-hidden-error', errorResults: 1 });
    expect(report.totals.errorResults).toBe(1);
    expect(output).toContain('Tool/error signals: 0 tool events, 1 error/failure markers');
    expect(output).not.toContain('private failure');
  });

  it('formats a complete report without exposing raw excerpts', async () => {
    writeTranscript(join(claudeDir, 'projects', encodeProjectPath(repoRoot), 'usage.jsonl'), [
      { sessionId: 'session-current', cwd: repoRoot, input_tokens: 80, context_window: 100 },
    ]);
    const { report } = await runFrictionReport({ json: true });
    const text = formatSessionFrictionReport(report);

    expect(text).toContain('Local session friction report');
    expect(text).toContain('Showing 1 of 1 matching sessions');
    expect(text).toContain('session-current');
    expect(text).toContain('context-high');
    expect(text).not.toContain('notify-hook regression');
  });
});
