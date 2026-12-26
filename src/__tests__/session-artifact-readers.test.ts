import { execFileSync } from 'child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sessionFrictionReportCommand } from '../cli/commands/session-friction-report.js';
import { sessionSearchCommand } from '../cli/commands/session-search.js';
import { generateSessionFrictionReport } from '../features/session-friction-report/index.js';
import { searchSessionHistory } from '../features/session-history-search/index.js';
import { exportSessionSummary, recordSessionMetrics } from '../hooks/session-end/index.js';
import {
  getReplayFilePath, recordAgentStart, recordAgentStop, resetSessionStartTimes,
} from '../hooks/subagent-tracker/session-replay.js';
import { getOmcRoot } from '../lib/worktree-paths.js';
import { sessionSearchTool } from '../tools/session-history-tools.js';

function writeSummary(dir: string): void {
  exportSessionSummary(dir, recordSessionMetrics(dir, {
    cwd: dir, session_id: 's1', reason: 'prompt_input_exit',
    transcript_path: '', permission_mode: 'default', hook_event_name: 'SessionEnd',
  }));
}

describe('local session artifacts', () => {
  const originalCwd = process.cwd();
  let home: string;
  let dir: string;
  let other: string;

  beforeEach(() => {
    // Workspace markers under the system temp directory are intentionally ignored.
    home = mkdtempSync(join(homedir(), 'omc-artifacts-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('CLAUDE_CONFIG_DIR', join(home, 'claude'));
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', undefined);
    dir = join(home, 'workspace', 'one', 'repo');
    other = join(home, 'workspace', 'two', 'repo');
    execFileSync('git', ['init', '--quiet', dir]);
    process.chdir(dir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    resetSessionStartTimes();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });

  it('reads real replay events through the CLI and session_search and counts failures privately', async () => {
    recordAgentStart(dir, 's1', 'agent', 'executor', 'needle');
    recordAgentStop(dir, 's1', 'agent', 'executor', false, 500);
    const logger = { log: vi.fn() };
    const hit = { sessionId: 's1', projectPath: dir, sourceType: 'omc-session-replay', excerpt: 'needle' };
    const search = await sessionSearchCommand('needle', { json: true }, logger);
    expect(search).toMatchObject({ searchedFiles: 1, totalMatches: 1, results: [hit] });
    expect(search.results[0].timestamp).toBeUndefined();
    const tool = await sessionSearchTool.handler({ query: 'needle', sessionId: 's1' });
    // The reply is framed as untrusted data: the JSON sits between the frame header and its end line.
    const framed = tool.content[0].text.split('\n');
    expect(framed[1]).toBe('--- UNTRUSTED CLI RESPONSE (session_search:transcripts) ---');
    expect(JSON.parse(framed.slice(2, -2).join('\n'))).toMatchObject({ totalMatches: 1, results: [hit] });

    const report = await sessionFrictionReportCommand({ session: 's1', json: true }, logger);
    expect(report.totals).toMatchObject({ sessions: 1, errorResults: 1 });
    expect(report.sessions[0]).toMatchObject({
      sessionId: 's1', replayEvents: 2, replayAgentsSpawned: 1, replayAgentsFailed: 1,
      signals: [expect.objectContaining({ code: 'agent-failures' })],
    });
    expect(report.sessions[0].firstTimestamp).toBeUndefined();
    expect(JSON.stringify(report)).not.toContain('needle');
    expect(logger.log.mock.calls.at(-1)?.[0]).not.toContain('needle');
    expect((await sessionSearchCommand('needle', { session: 'wrong' }, logger)).totalMatches).toBe(0);
    expect((await generateSessionFrictionReport({ sessionId: 'wrong' })).sessions).toEqual([]);
  });

  it('finds the exported reason and joins the summary with its replay only in matching scopes', async () => {
    recordAgentStart(dir, 's1', 'agent', 'executor', 'needle');
    writeSummary(dir);
    const query = 'prompt_input_exit';
    const search = await searchSessionHistory({ query, sessionId: 's1' });
    expect(search).toMatchObject({
      searchedFiles: 2, totalMatches: 1,
      results: [{ sourceType: 'omc-session-summary', sessionId: 's1', excerpt: query, projectPath: dir }],
    });
    const report = await generateSessionFrictionReport();
    expect(report.sessions).toMatchObject([{
      sessionId: 's1', sources: ['omc-session-replay', 'omc-session-summary'], replayAgentsSpawned: 1,
    }]);
    expect((await searchSessionHistory({ query, sessionId: 'wrong' })).totalMatches).toBe(0);
    expect((await searchSessionHistory({ query, project: 'all' })).searchedFiles).toBe(0);
    expect((await generateSessionFrictionReport({ project: 'all' })).sessions).toMatchObject([{ replayEvents: 1 }]);
    expect((await searchSessionHistory({ query, project: 'absent-project' })).totalMatches).toBe(0);
    expect((await generateSessionFrictionReport({ project: 'absent-project' })).sessions).toEqual([]);
  });

  it('keeps explicit IDs and cwd authoritative and skips bad rows and misleading filenames', async () => {
    const path = getReplayFilePath(dir, 's1');
    const event = { t: 1, agent: 'a', event: 'agent_start', task: 'needle' };
    const rows = [
      { task: 'needle' },
      { ...event, t: 'invalid' },
      { ...event, agent: null },
      { ...event, event: '' },
      { ...event, cwd: other, session_id: 's1' },
      { ...event, cwd: null },
      { ...event, sessionId: '' },
      { ...event, sessionId: 's1', session_id: 'conflict', cwd: dir },
      { ...event, sessionId: 'legacy', cwd: dir },
    ];
    writeFileSync(path, '{\nnull\n' + rows.map(row => JSON.stringify(row)).join('\n') + '\n');
    const state = join(dir, '.omc', 'state');
    mkdirSync(join(state, 'nested'));
    for (const name of ['copy-agent-replay-s1.jsonl', 'agent-replay-bad.id.jsonl', 'nested/agent-replay-s1.jsonl']) {
      writeFileSync(join(state, name), JSON.stringify(event));
    }
    const search = await searchSessionHistory({ query: 'needle' });
    expect(search.results).toMatchObject([{ sessionId: 'legacy', projectPath: dir }]);
    expect((await generateSessionFrictionReport()).sessions).toMatchObject([{ sessionId: 'legacy', replayEvents: 1 }]);
  });

  it('requires matching summary ownership and preserves a more specific explicit cwd', async () => {
    recordAgentStart(dir, 's1', 'agent', 'executor', 'needle');
    const sessions = join(dir, '.omc', 'sessions');
    mkdirSync(sessions);
    const reason = 'prompt_input_exit';
    const cwd = join(dir, 'child');
    writeFileSync(join(sessions, 'unknown.json'), JSON.stringify({ reason }));
    writeFileSync(join(sessions, 'mismatch.json'), JSON.stringify({ session_id: 's1', reason }));
    writeFileSync(join(sessions, 'foreign.json'), JSON.stringify({ session_id: 'foreign', reason, cwd: other }));
    writeFileSync(join(sessions, 'legacy.json'), JSON.stringify({ sessionId: 's1', reason, cwd }));
    // Read the explicit path before merging the older, cwd-less replay.
    utimesSync(getReplayFilePath(dir, 's1'), 1, 1);
    expect((await searchSessionHistory({ query: reason })).results).toMatchObject([{ sessionId: 's1', projectPath: cwd }]);
    expect((await generateSessionFrictionReport()).sessions).toMatchObject([{
      sessionId: 's1', projectPath: cwd, transcriptLines: 2, replayEvents: 1,
    }]);
  });

  it('uses mtime for relative replay seconds and absolute dates for summaries', async () => {
    const path = getReplayFilePath(dir, 's1');
    writeFileSync(path, JSON.stringify({ t: 2, agent: 'a', event: 'agent_start', task: 'needle' }));
    writeSummary(dir);
    const older = new Date('2001-01-01');
    const since = '2002-01-01';
    utimesSync(join(dir, '.omc', 'sessions', 's1.json'), older, older);
    expect((await searchSessionHistory({ query: 'needle', since })).totalMatches).toBe(1);
    expect((await generateSessionFrictionReport({ since })).sessions).toMatchObject([{ replayEvents: 1 }]);
    utimesSync(path, older, older);
    expect((await searchSessionHistory({ query: 'needle', since })).totalMatches).toBe(0);
    expect((await searchSessionHistory({ query: 'prompt_input_exit', since })).totalMatches).toBe(1);
    expect((await generateSessionFrictionReport({ since })).sessions).toMatchObject([{
      sessionId: 's1', sources: ['omc-session-summary'], replayEvents: 0,
    }]);
  });

  it('separates same-name Git projects and sessions in centralized state', async () => {
    vi.stubEnv('OMC_STATE_DIR', join(home, 'state'));
    execFileSync('git', ['init', '--quiet', other]);
    recordAgentStart(other, 's1', 'agent', 'executor', 'needle elsewhere');
    recordAgentStop(other, 's1', 'agent', 'executor', false);
    writeSummary(other);
    recordAgentStart(dir, 's1', 'agent', 'executor', 'needle here');
    const search = await searchSessionHistory({ query: 'needle', project: dir });
    expect(search.results).toMatchObject([{ sessionId: 's1', excerpt: 'needle here' }]);
    expect((await generateSessionFrictionReport()).sessions).toMatchObject([{
      sources: ['omc-session-replay'], replayAgentsSpawned: 1, replayAgentsFailed: 0,
    }]);
  });

  it('keeps non-git history out of a Git repository rooted at HOME', async () => {
    vi.stubEnv('HOME', dir);
    vi.stubEnv('USERPROFILE', dir);
    mkdirSync(other, { recursive: true });
    expect(getOmcRoot(other)).toBe(getOmcRoot(dir));
    recordAgentStart(other, 's1', 'agent', 'executor', 'needle');
    writeSummary(other);
    expect(await searchSessionHistory({ query: 'needle' })).toMatchObject({ searchedFiles: 2, totalMatches: 0 });
    expect((await searchSessionHistory({ query: 'prompt_input_exit' })).totalMatches).toBe(0);
    expect((await generateSessionFrictionReport()).sessions).toEqual([]);
  });

  it('reads project-local files when the workspace marker is ignored', async () => {
    const workspace = join(home, 'workspace');
    for (const key of ['TMPDIR', 'TEMP', 'TMP']) vi.stubEnv(key, workspace);
    writeFileSync(join(workspace, '.omc-workspace'), '{}');
    expect(getOmcRoot(dir)).toBe(join(dir, '.omc'));
    recordAgentStart(dir, 's1', 'agent', 'executor', 'needle');
    writeSummary(dir);
    expect((await searchSessionHistory({ query: 'needle' })).results).toMatchObject([{ sessionId: 's1' }]);
    expect((await generateSessionFrictionReport()).sessions).toMatchObject([{
      sources: ['omc-session-replay', 'omc-session-summary'], replayEvents: 1,
    }]);
  });

  it.each(['root', 'subdirectories'])('does not infer ownership through linked state %s', async (mode) => {
    execFileSync('git', ['init', '--quiet', other]);
    recordAgentStart(other, 's1', 'agent', 'executor', 'needle');
    writeSummary(other);
    if (mode === 'subdirectories') mkdirSync(join(dir, '.omc'));
    for (const folder of mode === 'root' ? ['.omc'] : ['.omc/state', '.omc/sessions']) {
      symlinkSync(join(other, folder), join(dir, folder), 'junction');
    }
    const search = await searchSessionHistory({ query: 'needle' });
    expect(search).toMatchObject({ searchedFiles: 2, totalMatches: 0 });
    expect((await searchSessionHistory({ query: 'prompt_input_exit' })).totalMatches).toBe(0);
    expect((await generateSessionFrictionReport()).sessions).toEqual([]);
  });

  it.each(['workspace', 'central workspace', 'non-git', 'central non-git'])(
    'does not assign unowned artifacts in a shared %s root to this project', async (mode) => {
      if (mode.startsWith('central')) vi.stubEnv('OMC_STATE_DIR', join(home, 'state'));
      if (mode.endsWith('workspace')) {
        writeFileSync(join(home, 'workspace', '.omc-workspace'), '{}');
        execFileSync('git', ['init', '--quiet', other]);
      } else {
        dir = join(home, 'plain');
        mkdirSync(dir);
        mkdirSync(other, { recursive: true });
        process.chdir(dir);
      }
      expect(getOmcRoot(dir)).toBe(getOmcRoot(other));
      recordAgentStart(other, 's1', 'agent', 'executor', 'needle');
      recordAgentStop(other, 's1', 'agent', 'executor', false);
      writeSummary(other);
      const file = getReplayFilePath(dir, 's1');
      expect(readFileSync(file, 'utf8')).toContain('needle');
      expect(readFileSync(join(getOmcRoot(dir), 'sessions', 's1.json'), 'utf8')).toContain('prompt_input_exit');
      const event = { t: 0, agent: 'a', event: 'agent_start', task: 'owned-task' };
      appendFileSync(file, JSON.stringify({ ...event, cwd: other }) + '\n');
      appendFileSync(file, JSON.stringify({ ...event, cwd: dir }) + '\n');
      appendFileSync(file, JSON.stringify({ sessionId: 's1', cwd: dir, event: 'tool_end' }) + '\n');
      expect((await searchSessionHistory({ query: 'needle', sessionId: 's1' })).totalMatches).toBe(0);
      expect((await searchSessionHistory({ query: 'prompt_input_exit' })).totalMatches).toBe(0);
      expect((await searchSessionHistory({ query: 'owned-task' })).results).toMatchObject([{ sessionId: 's1', projectPath: dir }]);
      expect((await generateSessionFrictionReport()).sessions).toMatchObject([{
        sessionId: 's1', sources: ['omc-session-replay'], replayEvents: 2, replayAgentsFailed: 0, replayToolCalls: 1,
      }]);
    },
  );
});
