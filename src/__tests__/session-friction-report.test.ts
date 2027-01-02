import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs, { createReadStream, mkdtempSync, mkdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import * as artifacts from '../features/session-artifacts.js';
import { formatSessionFrictionReport } from '../cli/commands/session-friction-report.js';
import { generateSessionFrictionReport } from '../features/session-friction-report/index.js';
import { withTrustedDirectory } from '../lib/trusted-directory.js';
import { getOmcRoot } from '../lib/worktree-paths.js';
import { encodeProjectPath } from '../utils/encode-project-path.js';

vi.mock(import('fs'), async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, createReadStream: vi.fn(actual.createReadStream) };
});

function writeJsonl(filePath: string, entries: Array<Record<string, unknown>>): void {
  mkdirSync(join(filePath, '..'), { recursive: true });
  writeFileSync(filePath, entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n', 'utf-8');
}

describe('session friction report', () => {
  const repoRoot = process.cwd();
  let tempRoot: string;
  let claudeDir: string;

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'omc-session-friction-'));
    claudeDir = join(tempRoot, 'claude');
    process.env.CLAUDE_CONFIG_DIR = claudeDir;
    process.env.OMC_STATE_DIR = join(tempRoot, 'omc-state');

    const currentProjectDir = join(claudeDir, 'projects', encodeProjectPath(repoRoot));
    writeJsonl(join(currentProjectDir, 'session-current.jsonl'), [
      {
        sessionId: 'session-current',
        cwd: repoRoot,
        type: 'user',
        timestamp: '2026-03-09T10:00:00.000Z',
        message: { role: 'user', content: 'secret prompt text that must not appear in reports' },
        context_window: 100_000,
        input_tokens: 82_000,
      },
      {
        sessionId: 'session-current',
        cwd: repoRoot,
        type: 'assistant',
        timestamp: '2026-03-09T10:10:00.000Z',
        message: {
          role: 'assistant',
          content: [
            { type: 'tool_use', name: 'Read', input: { file_path: 'src/index.ts' } },
            { type: 'tool_result', is_error: true, content: 'raw failing tool output that must not appear' },
          ],
        },
      },
    ]);

    const replayDir = join(getOmcRoot(repoRoot), 'state');
    writeJsonl(join(replayDir, 'agent-replay-session-current.jsonl'), [
      { sessionId: 'session-current', event: 'agent_start', agent: 'agent-1', agent_type: 'executor' },
      { sessionId: 'session-current', event: 'agent_stop', agent: 'agent-1', agent_type: 'executor', success: false },
      { sessionId: 'session-current', event: 'tool_end', agent: 'agent-1', tool: 'Bash', duration_ms: 2500 },
    ]);
  });

  afterEach(() => {
    delete process.env.CLAUDE_CONFIG_DIR;
    delete process.env.OMC_STATE_DIR;
    delete process.env.OMC_FRICTION_HYGIENE;
    rmSync(tempRoot, { recursive: true, force: true });
  });

  it('reports local metadata without raw prompt or tool-result content', async () => {
    const report = await generateSessionFrictionReport({ workingDirectory: repoRoot });

    expect(report.privacy.localOnly).toBe(true);
    expect(report.privacy.rawContentIncluded).toBe(false);
    expect(report.totals.sessions).toBe(1);
    expect(report.sessions[0].sessionId).toBe('session-current');
    expect(report.sessions[0].estimatedContextPercent).toBe(82);
    expect(report.sessions[0].toolCalls).toBe(1);
    expect(report.sessions[0].toolResults).toBe(1);
    expect(report.sessions[0].errorResults).toBe(1);
    expect(report.sessions[0].signals.some((signal) => signal.code === 'context-high')).toBe(true);

    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain('secret prompt text');
    expect(serialized).not.toContain('raw failing tool output');
  });

  it('filters by session id and returns stable JSON-shaped fields', async () => {
    const report = await generateSessionFrictionReport({ workingDirectory: repoRoot, sessionId: 'missing-session' });

    expect(report).toMatchObject({
      privacy: { localOnly: true, rawContentIncluded: false },
      totals: { sessions: 0, transcriptBytes: 0, transcriptLines: 0 },
      sessions: [],
    });
  });

  it('includes OMC replay artifacts for all-project reports', async () => {
    const report = await generateSessionFrictionReport({ workingDirectory: repoRoot, project: 'all' });

    expect(report.sessions.some((session) => session.sessionId === 'session-current')).toBe(true);
    const session = report.sessions.find((candidate) => candidate.sessionId === 'session-current');
    expect(session?.sources).toContain('omc-session-replay');
    expect(session?.replayAgentsFailed).toBe(1);
  });

  it('keeps project-local OMC replay artifacts when entries have no cwd', async () => {
    const report = await generateSessionFrictionReport({ workingDirectory: repoRoot, project: repoRoot });

    const session = report.sessions.find((candidate) => candidate.sessionId === 'session-current');
    expect(session?.sources).toContain('omc-session-replay');
    expect(session?.replayToolCalls).toBe(1);
  });

  it('resolves a relative working directory against the trusted directory, not the process directory', async () => {
    const trusted = join(realpathSync.native(tempRoot), 'trusted');
    const trustedSub = join(trusted, 'sub');
    const processSub = join(repoRoot, 'sub');
    mkdirSync(trustedSub, { recursive: true });
    writeJsonl(join(claudeDir, 'projects', encodeProjectPath(trustedSub), 'session-trusted.jsonl'), [
      { sessionId: 'session-trusted', cwd: trustedSub, type: 'user', timestamp: '2026-03-09T11:00:00.000Z', message: { role: 'user', content: 'trusted prompt' } },
    ]);
    writeJsonl(join(claudeDir, 'projects', encodeProjectPath(processSub), 'session-process.jsonl'), [
      { sessionId: 'session-process', cwd: processSub, type: 'user', timestamp: '2026-03-09T11:00:00.000Z', message: { role: 'user', content: 'process prompt' } },
    ]);

    const report = await withTrustedDirectory(trusted, () => generateSessionFrictionReport({ workingDirectory: 'sub' }));

    expect(report.sessions.map((session) => session.sessionId)).toEqual(['session-trusted']);
  });

  it('counts a tool call once when the transcript and the replay trace both record it', async () => {
    const currentProjectDir = join(claudeDir, 'projects', encodeProjectPath(repoRoot));
    const toolUse = { type: 'tool_use', name: 'Read', input: { file_path: 'src/index.ts' } };
    writeJsonl(join(currentProjectDir, 'session-both.jsonl'), [
      { sessionId: 'session-both', cwd: repoRoot, type: 'assistant', timestamp: '2026-03-09T12:00:00.000Z', message: { role: 'assistant', content: [toolUse] } },
      { sessionId: 'session-both', cwd: repoRoot, type: 'assistant', timestamp: '2026-03-09T12:01:00.000Z', message: { role: 'assistant', content: [toolUse] } },
      { sessionId: 'session-both', cwd: repoRoot, type: 'assistant', timestamp: '2026-03-09T12:02:00.000Z', message: { role: 'assistant', content: [toolUse] } },
    ]);
    const replayDir = join(getOmcRoot(repoRoot), 'state');
    writeJsonl(join(replayDir, 'agent-replay-session-both.jsonl'), [
      { sessionId: 'session-both', event: 'tool_end', agent: 'agent-1', tool: 'Read', duration_ms: 10 },
      { sessionId: 'session-both', event: 'tool_end', agent: 'agent-1', tool: 'Read', duration_ms: 10 },
      { sessionId: 'session-both', event: 'tool_end', agent: 'agent-1', tool: 'Read', duration_ms: 10 },
    ]);
    writeJsonl(join(replayDir, 'agent-replay-session-trace-only.jsonl'), [
      { sessionId: 'session-trace-only', event: 'tool_end', agent: 'agent-1', tool: 'Bash', duration_ms: 10 },
    ]);

    const both = await generateSessionFrictionReport({ workingDirectory: repoRoot, sessionId: 'session-both' });
    expect(both.sessions[0].toolCalls).toBe(3);
    expect(both.sessions[0].replayToolCalls).toBe(3);
    expect(both.totals.toolCalls).toBe(3);
    expect(formatSessionFrictionReport(both)).toContain('   Tools/errors: 3 tool events');

    const traceOnly = await generateSessionFrictionReport({ workingDirectory: repoRoot, sessionId: 'session-trace-only' });
    expect(traceOnly.sessions[0].replayToolCalls).toBe(1);
    expect(traceOnly.totals.toolCalls).toBe(1);
  });

  it.each(['other-project', 'OTHER-PROJECT'])('scans transcripts for a named project filter outside the working directory (%s)', async (project) => {
    const otherProject = join(tempRoot, 'workspace', 'other-project');
    const otherProjectDir = join(claudeDir, 'projects', encodeProjectPath(otherProject));
    writeJsonl(join(otherProjectDir, 'session-other.jsonl'), [
      {
        sessionId: 'session-other',
        cwd: otherProject,
        type: 'user',
        timestamp: '2026-03-09T11:00:00.000Z',
        message: { role: 'user', content: 'other project prompt' },
        context_window: 200_000,
        input_tokens: 160_000,
      },
    ]);

    const report = await generateSessionFrictionReport({ workingDirectory: repoRoot, project });

    expect(report.scope.mode).toBe('project');
    expect(report.scope.project).toBe(project);
    expect(report.totals.sessions).toBe(1);
    expect(report.sessions.map((session) => session.sessionId)).toEqual(['session-other']);
    expect(report.sessions[0].projectPath).toBe(otherProject);
    expect(report.sessions[0].estimatedContextPercent).toBe(80);
  });

  it('continues a named project report when an unrelated transcript disappears before opening', async () => {
    const cwd = join(tempRoot, 'workspace', 'other-project');
    const matching = join(claudeDir, 'projects', encodeProjectPath(cwd), 'session-other.jsonl');
    writeJsonl(matching, [{ sessionId: 'session-other', cwd, type: 'user' }]);
    const unrelated = join(claudeDir, 'projects', encodeProjectPath(repoRoot), 'session-current.jsonl');
    const spy = vi.mocked(createReadStream).mockImplementation((path, options) => {
      if (path === unrelated) rmSync(unrelated);
      return fs.createReadStream(path, options);
    });
    try {
      const report = await generateSessionFrictionReport({ workingDirectory: repoRoot, project: 'other-project' });
      expect(spy).toHaveBeenCalledWith(unrelated, expect.anything());
      expect(report.sessions.map(session => session.sessionId)).toEqual(['session-other']);
    } finally {
      spy.mockRestore();
    }
  });

  it('keeps named project results when a legacy transcript disappears before opening', async () => {
    const file = join(claudeDir, 'transcripts', 'legacy.jsonl');
    writeJsonl(file, [{ sessionId: 'legacy', cwd: tempRoot, type: 'user' }]);
    const spy = vi.mocked(createReadStream).mockImplementation((path, options) => {
      if (path === file) rmSync(file);
      return fs.createReadStream(path, options);
    });
    try {
      const report = await generateSessionFrictionReport({ workingDirectory: repoRoot, project: repoRoot });
      expect(spy).toHaveBeenCalledWith(file, expect.anything());
      expect(report.sessions.map(session => session.sessionId)).toEqual(['session-current']);
    } finally {
      spy.mockRestore();
    }
  });

  it('rejects a named project report when its replay disappears before opening', async () => {
    const file = join(getOmcRoot(repoRoot), 'state', 'agent-replay-session-current.jsonl');
    const spy = vi.mocked(createReadStream).mockImplementation((path, options) => {
      if (path === file) rmSync(file);
      return fs.createReadStream(path, options);
    });
    try {
      await expect(generateSessionFrictionReport({ workingDirectory: repoRoot, project: repoRoot }))
        .rejects.toMatchObject({ code: 'ENOENT', path: file, syscall: 'open' });
    } finally {
      spy.mockRestore();
    }
  });

  it('rejects a read failure after a matching legacy record', async () => {
    const file = join(claudeDir, 'transcripts', 'legacy.jsonl');
    writeJsonl(file, [{ sessionId: 'legacy', cwd: join(tempRoot, 'other-project'), type: 'user' }]);
    const failure = new Error('interrupted legacy read');
    const spy = vi.mocked(createReadStream).mockImplementation((path, options) => {
      const stream = fs.createReadStream(path, options);
      if (path === file) {
        stream.once('data', () => {
          stream.pause();
          // Let readline deliver the complete record before failing the next read.
          setImmediate(() => stream.destroy(failure));
        });
      }
      return stream;
    });
    try {
      await expect(generateSessionFrictionReport({ workingDirectory: repoRoot, project: 'other-project' }))
        .rejects.toBe(failure);
    } finally {
      spy.mockRestore();
    }
  });

  it('propagates processing errors before an incidental transcript matches', async () => {
    const failure = new Error('record identity failure');
    const original = artifacts.sessionIdentity;
    const spy = vi.spyOn(artifacts, 'sessionIdentity').mockImplementation((target, record) => {
      if (target.sourceType === 'project-transcript') throw failure;
      return original(target, record);
    });
    try {
      await expect(generateSessionFrictionReport({ workingDirectory: repoRoot, project: 'other-project' }))
        .rejects.toBe(failure);
    } finally {
      spy.mockRestore();
    }
  });

  it('rejects when a truncated project directory hides the matching name and the transcript disappears', async () => {
    const cwd = join(tempRoot, 'workspace/'.repeat(24), 'other-project');
    const directory = encodeProjectPath(cwd);
    expect(directory).not.toContain('other-project');
    const file = join(claudeDir, 'projects', directory, 'session-other.jsonl');
    writeJsonl(file, [{ sessionId: 'session-other', cwd, type: 'user' }]);
    const options = { workingDirectory: repoRoot, project: 'other-project' };
    expect((await generateSessionFrictionReport(options)).totals.sessions).toBe(1);
    const spy = vi.mocked(createReadStream).mockImplementation((path, streamOptions) => {
      if (path === file) rmSync(file);
      return fs.createReadStream(path, streamOptions);
    });
    try {
      await expect(generateSessionFrictionReport(options)).rejects.toMatchObject({ code: 'ENOENT', path: file });
    } finally {
      spy.mockRestore();
    }
  });

  it('keeps current and named project scopes isolated when other project transcripts exist', async () => {
    const otherProject = join(tempRoot, 'workspace', 'other-project');
    const otherProjectDir = join(claudeDir, 'projects', encodeProjectPath(otherProject));
    writeJsonl(join(otherProjectDir, 'session-other.jsonl'), [
      {
        sessionId: 'session-other',
        cwd: otherProject,
        type: 'user',
        timestamp: '2026-03-09T11:00:00.000Z',
        message: { role: 'user', content: 'other project prompt' },
      },
    ]);

    const currentReport = await generateSessionFrictionReport({ workingDirectory: repoRoot });
    expect(currentReport.sessions.map((session) => session.sessionId)).toEqual(['session-current']);

    const unmatchedReport = await generateSessionFrictionReport({
      workingDirectory: repoRoot,
      project: 'nonexistent-project',
    });
    expect(unmatchedReport.scope.mode).toBe('project');
    expect(unmatchedReport.totals.sessions).toBe(0);
    expect(unmatchedReport.sessions).toEqual([]);

    const currentNamedReport = await generateSessionFrictionReport({
      workingDirectory: repoRoot,
      project: repoRoot,
    });
    expect(currentNamedReport.sessions.map((session) => session.sessionId)).toEqual(['session-current']);
    expect(currentNamedReport.sessions[0].sources).toEqual(['omc-session-replay', 'project-transcript']);
    expect(currentNamedReport.sessions[0].transcriptLines).toBe(5);
  });

  it('reads message.usage tokens from Claude Code format (issue #5279 repro)', async () => {
    const currentProjectDir = join(claudeDir, 'projects', encodeProjectPath(repoRoot));
    // Create a 200 KB transcript with 20000 input tokens in message.usage
    const padding = 'x'.repeat(200_000);
    writeJsonl(join(currentProjectDir, 'session-5279.jsonl'), [
      {
        sessionId: 'session-5279',
        cwd: repoRoot,
        type: 'user',
        timestamp: '2026-03-09T10:00:00.000Z',
        message: { role: 'user', content: padding },
      },
      {
        sessionId: 'session-5279',
        cwd: repoRoot,
        type: 'assistant',
        timestamp: '2026-03-09T10:05:00.000Z',
        message: {
          role: 'assistant',
          content: 'response',
          usage: {
            input_tokens: 20000,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
        },
      },
      {
        sessionId: 'session-5279',
        cwd: repoRoot,
        type: 'user',
        timestamp: '2026-03-09T10:10:00.000Z',
        message: { role: 'user', content: padding },
      },
      {
        sessionId: 'session-5279',
        cwd: repoRoot,
        type: 'assistant',
        timestamp: '2026-03-09T10:15:00.000Z',
        message: {
          role: 'assistant',
          content: 'response',
          usage: {
            input_tokens: 20000,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
        },
      },
    ]);

    const report = await generateSessionFrictionReport({ workingDirectory: repoRoot });
    const session = report.sessions.find((s) => s.sessionId === 'session-5279');

    expect(session).toBeDefined();
    expect(session?.inputTokens).toBe(20000);
    expect(session?.estimatedContextPercent).toBe(10);
    // Should NOT have context-critical or context-high signals
    expect(session?.signals.some((signal) => signal.code === 'context-critical')).toBe(false);
    expect(session?.signals.some((signal) => signal.code === 'context-high')).toBe(false);
  });

  it('sums cache tokens correctly (input + cache_read + cache_creation)', async () => {
    const currentProjectDir = join(claudeDir, 'projects', encodeProjectPath(repoRoot));
    writeJsonl(join(currentProjectDir, 'session-cache.jsonl'), [
      {
        sessionId: 'session-cache',
        cwd: repoRoot,
        type: 'assistant',
        timestamp: '2026-03-09T10:00:00.000Z',
        message: {
          role: 'assistant',
          content: 'response',
          usage: {
            input_tokens: 1000,
            cache_read_input_tokens: 150000,
            cache_creation_input_tokens: 29000,
          },
        },
      },
    ]);

    const report = await generateSessionFrictionReport({ workingDirectory: repoRoot });
    const session = report.sessions.find((s) => s.sessionId === 'session-cache');

    expect(session).toBeDefined();
    expect(session?.inputTokens).toBe(180000);
    expect(session?.estimatedContextPercent).toBe(90);
    // Should have context-critical signal (90% threshold)
    expect(session?.signals.some((signal) => signal.code === 'context-critical')).toBe(true);
  });

  it('returns null percent when no usage data is available', async () => {
    const currentProjectDir = join(claudeDir, 'projects', encodeProjectPath(repoRoot));
    // Create a large transcript with no usage
    const padding = 'x'.repeat(180_000);
    writeJsonl(join(currentProjectDir, 'session-no-usage.jsonl'), [
      {
        sessionId: 'session-no-usage',
        cwd: repoRoot,
        type: 'user',
        timestamp: '2026-03-09T10:00:00.000Z',
        message: { role: 'user', content: padding },
      },
      {
        sessionId: 'session-no-usage',
        cwd: repoRoot,
        type: 'assistant',
        timestamp: '2026-03-09T10:05:00.000Z',
        message: { role: 'assistant', content: 'response' },
      },
    ]);

    const report = await generateSessionFrictionReport({ workingDirectory: repoRoot });
    const session = report.sessions.find((s) => s.sessionId === 'session-no-usage');

    expect(session).toBeDefined();
    expect(session?.estimatedContextPercent).toBeNull();
    // Should NOT have context signals when percent is null
    expect(session?.signals.some((signal) => signal.code === 'context-critical')).toBe(false);
    expect(session?.signals.some((signal) => signal.code === 'context-high')).toBe(false);
  });

  it('returns null percent when tokens exceed the context window', async () => {
    const currentProjectDir = join(claudeDir, 'projects', encodeProjectPath(repoRoot));
    writeJsonl(join(currentProjectDir, 'session-over-window.jsonl'), [
      {
        sessionId: 'session-over-window',
        cwd: repoRoot,
        type: 'assistant',
        timestamp: '2026-03-09T10:00:00.000Z',
        message: {
          role: 'assistant',
          content: 'response',
          usage: {
            input_tokens: 400000,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
        },
      },
    ]);

    const report = await generateSessionFrictionReport({ workingDirectory: repoRoot });
    const session = report.sessions.find((s) => s.sessionId === 'session-over-window');

    expect(session).toBeDefined();
    expect(session?.inputTokens).toBe(400000);
    expect(session?.estimatedContextPercent).toBeNull();
    // Should NOT have context signals when percent is null
    expect(session?.signals.some((signal) => signal.code === 'context-critical')).toBe(false);
    expect(session?.signals.some((signal) => signal.code === 'context-high')).toBe(false);
  });

  it('the latest usage decides: a later record above the window clears an earlier percent, a usage without input counts changes nothing (#5279)', async () => {
    const currentProjectDir = join(claudeDir, 'projects', encodeProjectPath(repoRoot));
    const row = (sid: string, minute: number, usage: Record<string, number>) => ({
      sessionId: sid, cwd: repoRoot, type: 'assistant', timestamp: `2026-03-09T10:0${minute}:00.000Z`,
      message: { role: 'assistant', content: 'response', usage },
    });
    writeJsonl(join(currentProjectDir, 'session-grows-past.jsonl'), [
      row('session-grows-past', 0, { input_tokens: 190000 }),
      row('session-grows-past', 1, { input_tokens: 400000 }),
    ]);
    writeJsonl(join(currentProjectDir, 'session-output-only.jsonl'), [
      row('session-output-only', 0, { input_tokens: 20000 }),
      row('session-output-only', 1, { output_tokens: 500 }),
    ]);
    writeJsonl(join(currentProjectDir, 'session-zero-window.jsonl'), [
      row('session-zero-window', 0, { input_tokens: 190000 }),
      row('session-zero-window', 1, { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }),
    ]);

    const report = await generateSessionFrictionReport({ workingDirectory: repoRoot });
    const grows = report.sessions.find((s) => s.sessionId === 'session-grows-past');
    expect(grows?.inputTokens).toBe(400000);
    expect(grows?.estimatedContextPercent).toBeNull();
    expect(grows?.signals.some((signal) => signal.code === 'context-critical')).toBe(false);
    const outputOnly = report.sessions.find((s) => s.sessionId === 'session-output-only');
    expect(outputOnly?.inputTokens).toBe(20000);
    expect(outputOnly?.estimatedContextPercent).toBe(10);
    const zeroWindow = report.sessions.find((s) => s.sessionId === 'session-zero-window');
    expect(zeroWindow?.inputTokens).toBe(190000);
    expect(zeroWindow?.estimatedContextPercent).toBe(95);
    expect(zeroWindow?.signals.some((signal) => signal.code === 'context-critical')).toBe(true);
  });

  describe.each([
    { format: 'top-level tokens', fields: { input_tokens: 190_000 } },
    { format: 'top-level tokens with a window', fields: { input_tokens: 190_000, context_window: 200_000 } },
    { format: 'message.usage', usage: { input_tokens: 190_000 } },
  ])('$format (#5279)', ({ fields, usage }) => {
    const sessionId = 'session-sidechain';
    const row = { sessionId, cwd: repoRoot, type: 'assistant' };
    const parent = { ...row, input_tokens: 20_000, context_window: 200_000 };
    const highUsage = {
      ...row, ...fields,
      message: { role: 'assistant', content: [{ type: 'tool_result', is_error: true }], usage },
    };

    it.each(['isSidechain', 'subagents'])('counts %s records without changing the parent context', async (source) => {
      const projectDir = join(claudeDir, 'projects', encodeProjectPath(repoRoot));
      const parentFile = join(projectDir, `${sessionId}.jsonl`);
      if (source === 'isSidechain') {
        writeJsonl(parentFile, [parent, { ...highUsage, isSidechain: true }]);
      } else {
        writeJsonl(parentFile, [parent]);
        const subagentFile = join(projectDir, sessionId, 'subagents', 'a.jsonl');
        writeJsonl(subagentFile, [highUsage]);
        // Targets are read newest first. Read the subagent last so an overwrite is observable.
        utimesSync(subagentFile, 1, 1);
      }

      const [session] = (await generateSessionFrictionReport({ workingDirectory: repoRoot, sessionId })).sessions;
      expect(session).toMatchObject({
        inputTokens: 20_000, contextWindowTokens: 200_000, estimatedContextPercent: 10,
        transcriptLines: 2, assistantTurns: 2, toolResults: 1, errorResults: 1,
      });
      const codes = session.signals.map((signal) => signal.code);
      expect(codes).toContain('tool-error-rate');
      expect(codes).not.toContain('context-critical');
    });

    it('flags the same usage in the parent session', async () => {
      const projectDir = join(claudeDir, 'projects', encodeProjectPath(repoRoot));
      writeJsonl(join(projectDir, `${sessionId}.jsonl`), [parent, highUsage]);
      const [session] = (await generateSessionFrictionReport({ workingDirectory: repoRoot, sessionId })).sessions;
      expect(session).toMatchObject({ inputTokens: 190_000, contextWindowTokens: 200_000, estimatedContextPercent: 95 });
      expect(session.signals.map((signal) => signal.code)).toContain('context-critical');
    });
  });

  it('an advisor-assisted usage is read from its last message iteration, not from the summed top-level fields (#5279)', async () => {
    const currentProjectDir = join(claudeDir, 'projects', encodeProjectPath(repoRoot));
    // The advisor trap of tests/tools/compaction-window-drops.test.ts: the top-level fields sum two message iterations (449,500).
    writeJsonl(join(currentProjectDir, 'session-advisor.jsonl'), [{
      sessionId: 'session-advisor', cwd: repoRoot, type: 'assistant', timestamp: '2026-03-09T10:00:00.000Z',
      message: {
        role: 'assistant', content: 'response',
        usage: {
          input_tokens: 290000, cache_read_input_tokens: 153500, cache_creation_input_tokens: 6000,
          iterations: [
            { type: 'message', input_tokens: 140000, cache_read_input_tokens: 148000, cache_creation_input_tokens: 5000 },
            { type: 'advisor_message', input_tokens: 137000 },
            { type: 'message', input_tokens: 150000, cache_read_input_tokens: 5500, cache_creation_input_tokens: 1000 },
          ],
        },
      },
    }]);

    // Only a `message` iteration describes the window: a trailing advisor iteration is not read.
    writeJsonl(join(currentProjectDir, 'session-advisor-last.jsonl'), [{
      sessionId: 'session-advisor-last', cwd: repoRoot, type: 'assistant', timestamp: '2026-03-09T10:00:00.000Z',
      message: {
        role: 'assistant', content: 'response',
        usage: {
          input_tokens: 157000,
          iterations: [{ type: 'message', input_tokens: 20000 }, { type: 'advisor_message', input_tokens: 137000 }],
        },
      },
    }]);

    const report = await generateSessionFrictionReport({ workingDirectory: repoRoot });
    expect(report.sessions.find((s) => s.sessionId === 'session-advisor-last')?.inputTokens).toBe(20000);
    const session = report.sessions.find((s) => s.sessionId === 'session-advisor');
    expect(session?.inputTokens).toBe(156500);
    expect(session?.estimatedContextPercent).toBe(78);
    expect(session?.signals.some((signal) => signal.code === 'context-high')).toBe(true);
  });

  it('still uses top-level input_tokens and context_window when present', async () => {
    // The existing test 'reports local metadata without raw prompt or tool-result content' already verifies this
    // by checking estimatedContextPercent = 82 for top-level context_window=100_000, input_tokens=82_000
    const report = await generateSessionFrictionReport({ workingDirectory: repoRoot });
    const session = report.sessions.find((s) => s.sessionId === 'session-current');

    expect(session).toBeDefined();
    expect(session?.inputTokens).toBe(82000);
    expect(session?.contextWindowTokens).toBe(100000);
    expect(session?.estimatedContextPercent).toBe(82);
  });

  describe('trajectory hygiene', () => {
    const sessionId = 'hygiene';
    const userEntry = { sessionId, type: 'user', message: { role: 'user', content: 'b' } };
    const hook = { sessionId, type: 'attachment', attachment: { type: 'hook_additional_context' } };

    // The JSONL line padded to exactly `bytes` bytes; the base line must fit within `bytes`.
    function lineOf(entry: Record<string, unknown>, bytes: number): string {
      const empty = Buffer.byteLength(JSON.stringify({ ...entry, pad: '' }), 'utf-8');
      return JSON.stringify({ ...entry, pad: 'x'.repeat(bytes - empty) });
    }

    function writeTranscript(lines: string[]): void {
      const file = join(claudeDir, 'projects', encodeProjectPath(repoRoot), `${sessionId}.jsonl`);
      mkdirSync(join(file, '..'), { recursive: true });
      writeFileSync(file, lines.join('\n') + '\n', 'utf-8');
    }

    function assistant(blocks: unknown[]): string {
      return JSON.stringify({ sessionId, type: 'assistant', message: { role: 'assistant', content: blocks } });
    }

    function userRecord(blocks: unknown[]): string {
      return JSON.stringify({ sessionId, type: 'user', message: { role: 'user', content: blocks } });
    }

    async function sessionOf() {
      const report = await generateSessionFrictionReport({ workingDirectory: repoRoot, sessionId, hygiene: true });
      expect(report.sessions).toHaveLength(1);
      return report.sessions[0];
    }

    it('measures hook-injected context by records and by bytes', async () => {
      writeTranscript([
        ...Array.from({ length: 4 }, () => lineOf(hook, 100)),
        ...Array.from({ length: 5 }, () => lineOf(userEntry, 100)),
        lineOf({ sessionId, type: 'attachment', attachment: { type: 'file' } }, 100),
      ]);

      const session = await sessionOf();
      expect(session.hygiene).toMatchObject({
        records: 10,
        hookRecords: 4,
        hookBytes: 400,
        transcriptLineBytes: 1000,
        hookEventDensity: 0.4,
        hookCharDensity: 0.4,
      });
      expect(session.signals.map((signal) => signal.code)).toContain('hook-context-density');
    });

    it('counts repeated tool actions by tool name and target', async () => {
      writeTranscript(Array.from({ length: 5 }, (_, i) => assistant([{ type: 'tool_use', id: `t${i}`, name: 'Bash', input: { command: 'npm test' } }])));

      const session = await sessionOf();
      expect(session.hygiene?.repeatedActionLabels).toEqual([{ label: 'Bash:npm test', count: 5 }]);
    });

    it('pairs tool uses with results by tool_use_id', async () => {
      writeTranscript([
        assistant(['a', 'b', 'c', 'd'].map((id) => ({ type: 'tool_use', id, name: 'Read', input: { file_path: `${id}.ts` } }))),
        userRecord([
          { type: 'tool_result', tool_use_id: 'a', content: 'contents of a, long enough to be material' },
          { type: 'tool_result', tool_use_id: 'b', content: 'contents of b, long enough to be material' },
        ]),
      ]);

      const session = await sessionOf();
      expect(session.hygiene).toMatchObject({ toolUses: 4, toolUsesWithResult: 2, attributionCoverage: 0.5 });
    });

    it('counts error-free results of at most 16 trimmed characters as immaterial', async () => {
      writeTranscript([
        userRecord([
          { type: 'tool_result', tool_use_id: 'a', content: 'ok' },
          { type: 'tool_result', tool_use_id: 'b', content: '  ok  ' },
          { type: 'tool_result', tool_use_id: 'c', content: 'x'.repeat(16) },
          { type: 'tool_result', tool_use_id: 'd', content: 'x'.repeat(17) },
        ]),
        userRecord([{ type: 'tool_result', tool_use_id: 'e', is_error: true, content: 'no' }]),
      ]);

      const session = await sessionOf();
      expect(session.hygiene).toMatchObject({ toolResults: 5, immaterialResults: 3, immaterialDensity: 0.6 });
    });

    it('counts an ok result as immaterial when a parallel result in the same record failed', async () => {
      writeTranscript([
        userRecord([
          { type: 'tool_result', tool_use_id: 'a', content: 'ok' },
          { type: 'tool_result', tool_use_id: 'b', content: 'ok' },
          { type: 'tool_result', tool_use_id: 'c', is_error: true, content: 'no' },
        ]),
      ]);

      const session = await sessionOf();
      expect(session.hygiene).toMatchObject({ toolResults: 3, immaterialResults: 2 });
    });

    it('does not print a secret of a repeated command', async () => {
      const command = "curl -H 'Authorization: Bearer ghp_0123456789abcdefghijklmnopqrstuvwxyz' https://example.invalid/x";
      writeTranscript(Array.from({ length: 3 }, (_, i) => assistant([{ type: 'tool_use', id: `s${i}`, name: 'Bash', input: { command } }])));

      const session = await sessionOf();
      const labels = session.hygiene?.repeatedActionLabels ?? [];
      expect(labels.map((entry) => entry.count)).toEqual([3]);
      expect(labels[0].label).not.toContain('ghp_');
    });

    it('keeps two long commands with the same 60-character prefix apart', async () => {
      const prefix = `cd /srv/${'x'.repeat(60)} && `;
      writeTranscript([
        ...Array.from({ length: 3 }, (_, i) => assistant([{ type: 'tool_use', id: `a${i}`, name: 'Bash', input: { command: `${prefix}npm test` } }])),
        ...Array.from({ length: 3 }, (_, i) => assistant([{ type: 'tool_use', id: `b${i}`, name: 'Bash', input: { command: `${prefix}rm -rf dist` } }])),
      ]);

      const session = await sessionOf();
      expect(session.hygiene?.repeatedActionLabels.map((entry) => entry.count)).toEqual([3, 3]);
    });

    it('does not report repeated edits of one file as a repeated action', async () => {
      writeTranscript(Array.from({ length: 3 }, (_, i) => assistant([{ type: 'tool_use', id: `e${i}`, name: 'Edit', input: { file_path: '/repo/src/a.ts', old_string: 'a', new_string: `b${i}` } }])));

      const session = await sessionOf();
      expect(session.hygiene?.repeatedActionLabels).toEqual([]);
    });

    it('keys a repeated search by its path as well as its pattern', async () => {
      writeTranscript(Array.from({ length: 3 }, (_, i) => assistant([{ type: 'tool_use', id: `g${i}`, name: 'Grep', input: { pattern: 'TODO', path: `/repo/pkg${i}` } }])));

      const session = await sessionOf();
      expect(session.hygiene?.repeatedActionLabels).toEqual([]);
    });

    it('counts a tool use that repeats on a second line once, and a tool use without an id apart', async () => {
      const uses = assistant([
        { type: 'tool_use', id: 'r0', name: 'Read', input: { file_path: '0.ts' } },
        { type: 'tool_use', id: 'r1', name: 'Read', input: { file_path: '1.ts' } },
      ]);
      writeTranscript([
        uses,
        uses,
        assistant([{ type: 'tool_use', name: 'Read', input: { file_path: '2.ts' } }]),
        userRecord([
          { type: 'tool_result', tool_use_id: 'r0', content: 'contents of r0, long enough to be material' },
          { type: 'tool_result', tool_use_id: 'r1', content: 'contents of r1, long enough to be material' },
        ]),
      ]);

      const session = await sessionOf();
      expect(session.hygiene).toMatchObject({ toolUses: 2, toolUsesWithoutId: 1, toolUsesWithResult: 2, attributionCoverage: 1 });
    });

    it('is absent unless the option or OMC_FRICTION_HYGIENE=1 turns it on', async () => {
      writeTranscript([lineOf(userEntry, 100)]);

      const off = await generateSessionFrictionReport({ workingDirectory: repoRoot, sessionId });
      expect(off.sessions[0]).not.toHaveProperty('hygiene');
      process.env.OMC_FRICTION_HYGIENE = '1';
      const on = await generateSessionFrictionReport({ workingDirectory: repoRoot, sessionId });
      expect(on.sessions[0].hygiene).toBeDefined();
    });

    it('declares in the privacy block that the report quotes commands when hygiene is on', async () => {
      writeTranscript([lineOf(userEntry, 100)]);

      const report = await generateSessionFrictionReport({ workingDirectory: repoRoot, sessionId, hygiene: true });
      expect(report.privacy.rawContentIncluded).toBe(true);
      expect(report.privacy.summary).toContain('repeated-action labels quote the start of tool commands');
    });

    it('prints a Hygiene line for each session in the text report', async () => {
      writeTranscript([lineOf(hook, 100), lineOf(userEntry, 100)]);

      const report = await generateSessionFrictionReport({ workingDirectory: repoRoot, sessionId, hygiene: true });
      expect(formatSessionFrictionReport(report)).toContain('   Hygiene: hook events 50% (1 of 2), hook text 50% of transcript bytes');
    });
  });
});
