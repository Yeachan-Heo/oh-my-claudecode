/**
 * Tool end events in the session trace (OMC_TRACE_EVENTS=1): the tool_end row that post-tool-verifier.mjs writes for each
 * PostToolUse call and post-tool-use-failure.mjs writes for each failed call, through recordToolEvent() in
 * src/hooks/subagent-tracker/session-replay.ts. Without the variable the hooks write no row.
 * The hooks import the built session-replay module from dist/, so the run that executes this file needs `npm run build` first.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync, execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getReplaySummary } from '../../src/hooks/subagent-tracker/session-replay.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const BASH_OK = { stdout: 'ok', stderr: '', interrupted: false, isImage: false };

describe('tool_end events in the session trace (OMC_TRACE_EVENTS=1)', () => {
  let cwd: string;
  let counter = 0;
  const session = () => `tool-event-${process.pid}-${++counter}`;
  const previousStateDir = process.env.OMC_STATE_DIR;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'tool-event-trace-'));
    execFileSync('git', ['init', '--quiet'], { cwd, stdio: 'ignore' });
    delete process.env.OMC_STATE_DIR;
  });

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
    if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = previousStateDir;
  });

  function findReplayFiles(dir: string): string[] {
    if (!existsSync(dir)) return [];
    const found: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) found.push(...findReplayFiles(path));
      else if (entry.name.startsWith('agent-replay-') && entry.name.endsWith('.jsonl')) found.push(path);
    }
    return found;
  }

  function runHook(script: string, input: Record<string, unknown>, extraEnv: Record<string, string> = {}) {
    const result = spawnSync(process.execPath, [join(ROOT, 'scripts', script)], {
      input: JSON.stringify({ tool_input: {}, cwd, ...input }),
      cwd,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        HOME: cwd,
        USERPROFILE: cwd,
        XDG_CONFIG_HOME: join(cwd, 'config'),
        CLAUDE_CONFIG_DIR: join(cwd, 'claude'),
        NODE_NO_WARNINGS: '1',
        OMC_DISABLE_MULTIREPO: '1',
        ...extraEnv,
      },
      encoding: 'utf8',
      windowsHide: true,
      timeout: 60000,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/"continue":\s*true/);
  }

  function postBash(sid: string, extra: Record<string, unknown> = {}, env: Record<string, string> = { OMC_TRACE_EVENTS: '1' }) {
    runHook('post-tool-verifier.mjs', {
      hook_event_name: 'PostToolUse',
      session_id: sid,
      tool_name: 'Bash',
      tool_input: { command: 'echo ok' },
      tool_response: BASH_OK,
      ...extra,
    }, env);
  }

  function toolEnds(sid: string) {
    const files = findReplayFiles(cwd).filter((file) => file.endsWith(`agent-replay-${sid}.jsonl`));
    if (files.length === 0) return [];
    return readFileSync(files[0], 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((event) => event.event === 'tool_end');
  }

  it('writes one tool_end row for a successful Bash call from PostToolUse', () => {
    const sid = session();
    postBash(sid, { duration_ms: 4210 });
    const rows = toolEnds(sid);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ agent: 'main', tool: 'Bash', duration_ms: 4210, success: true });
  });

  it('takes the agent of a subagent call from its agent_id, cut to seven characters', () => {
    const sid = session();
    postBash(sid, { duration_ms: 300, agent_id: 'abcdef1234' });
    expect(toolEnds(sid)).toMatchObject([{ agent: 'abcdef1', duration_ms: 300 }]);
  });

  it('writes success false for a failed call from PostToolUseFailure', () => {
    const sid = session();
    runHook('post-tool-use-failure.mjs', {
      hook_event_name: 'PostToolUseFailure',
      session_id: sid,
      tool_name: 'Bash',
      tool_input: { command: 'false' },
      error: 'Exit code 1',
      duration_ms: 900,
    }, { OMC_TRACE_EVENTS: '1' });
    const rows = toolEnds(sid);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ agent: 'main', tool: 'Bash', duration_ms: 900, success: false });
  });

  it('writes no row without a session id', () => {
    postBash('');
    expect(findReplayFiles(cwd)).toEqual([]);
  });

  it('writes no tool_end row without OMC_TRACE_EVENTS=1', () => {
    const sid = session();
    postBash(sid, { duration_ms: 4210 }, {});
    postBash(sid, { duration_ms: 4210 }, { OMC_TRACE_EVENTS: '0' });
    runHook('post-tool-use-failure.mjs', {
      hook_event_name: 'PostToolUseFailure',
      session_id: sid,
      tool_name: 'Bash',
      tool_input: { command: 'false' },
      error: 'Exit code 1',
      duration_ms: 900,
    });
    expect(toolEnds(sid)).toEqual([]);
  });

  it('gives the summary Bash as the bottleneck with the average of its two calls', () => {
    const sid = session();
    postBash(sid, { duration_ms: 5000 });
    postBash(sid, { duration_ms: 6000 });
    const summary = getReplaySummary(cwd, sid);
    expect(summary.tool_summary.Bash).toMatchObject({ count: 2, avg_ms: 5500 });
    expect(summary.bottlenecks).toEqual([{ tool: 'Bash', agent: 'main', avg_ms: 5500 }]);
  });
});
