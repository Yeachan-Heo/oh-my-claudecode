import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { appendReplayEvent, resetSessionStartTimes, detectCycles } from '../../hooks/subagent-tracker/session-replay.js';
import { traceTimelineTool, traceSummaryTool } from '../../tools/trace-tools.js';

// Mock validateWorkingDirectory to return our test directory
let testDir: string;

vi.mock('../../lib/worktree-paths.js', async () => {
  const { join } = await import('path');
  return {
    validateWorkingDirectory: (dir?: string) => dir || testDir,
    resolveSessionStateAnchor: (directory: string) => directory,
    getOmcRoot: (dir?: string) => join(dir || testDir, '.omc'),
  };
});

describe('trace-tools', () => {
  beforeEach(() => {
    testDir = join(tmpdir(), `trace-tools-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(join(testDir, '.omc', 'state'), { recursive: true });
    resetSessionStartTimes();
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  describe('traceTimelineTool', () => {
    it('should have correct name and description', () => {
      expect(traceTimelineTool.name).toBe('trace_timeline');
      expect(traceTimelineTool.description).toContain('timeline');
    });

    it('should return no sessions message when no replay files exist', async () => {
      const result = await traceTimelineTool.handler({ workingDirectory: testDir });
      expect(result.content[0].text).toContain('No trace sessions found');
    });

    it('should format agent events in timeline', async () => {
      appendReplayEvent(testDir, 'test-sess', { agent: 'abc1234', event: 'agent_start', agent_type: 'executor', task: 'Fix bug' });
      appendReplayEvent(testDir, 'test-sess', { agent: 'abc1234', event: 'tool_end', tool: 'Read', duration_ms: 100 });
      appendReplayEvent(testDir, 'test-sess', { agent: 'abc1234', event: 'agent_stop', success: true, duration_ms: 5000 });

      const result = await traceTimelineTool.handler({ sessionId: 'test-sess', workingDirectory: testDir });
      const text = result.content[0].text;

      expect(text).toContain('test-sess');
      expect(text).toContain('AGENT');
      expect(text).toContain('executor started');
      expect(text).toContain('Fix bug');
      expect(text).toContain('TOOL');
      expect(text).toContain('Read');
    });

    it('formats untracked synthetic agent stops distinctly', async () => {
      appendReplayEvent(testDir, 'untracked-sess', {
        agent: 'native-', event: 'agent_stop', agent_type: 'untracked-native-fork', success: true,
        synthetic: true, telemetry_status: 'unmatched_stop', reason: 'SubagentStop arrived without a matching SubagentStart',
      });

      const result = await traceTimelineTool.handler({ sessionId: 'untracked-sess', workingDirectory: testDir });
      const text = result.content[0].text;

      expect(text).toContain('UNTRACKED_STOP');
      expect(text).toContain('untracked-native-fork');
      expect(text).not.toContain('completed (0.0s)');
    });

    it('should format flow trace events in timeline', async () => {
      appendReplayEvent(testDir, 'flow-sess', { agent: 'system', event: 'hook_fire', hook: 'keyword-detector', hook_event: 'UserPromptSubmit' });
      appendReplayEvent(testDir, 'flow-sess', { agent: 'system', event: 'keyword_detected', keyword: 'ultrawork' });
      appendReplayEvent(testDir, 'flow-sess', { agent: 'system', event: 'mode_change', mode_from: 'none', mode_to: 'ultrawork' });
      appendReplayEvent(testDir, 'flow-sess', { agent: 'system', event: 'skill_activated', skill_name: 'ultrawork', skill_source: 'builtin' });
      appendReplayEvent(testDir, 'flow-sess', { agent: 'system', event: 'hook_result', hook: 'keyword-detector', hook_event: 'UserPromptSubmit', duration_ms: 15, context_injected: true, context_length: 847 });

      const result = await traceTimelineTool.handler({ sessionId: 'flow-sess', workingDirectory: testDir });
      const text = result.content[0].text;

      expect(text).toContain('HOOK');
      expect(text).toContain('keyword-detector fired');
      expect(text).toContain('KEYWORD');
      expect(text).toContain('"ultrawork" detected');
      expect(text).toContain('MODE');
      expect(text).toContain('none -> ultrawork');
      expect(text).toContain('SKILL');
      expect(text).toContain('ultrawork activated');
    });

    it('should filter events by type', async () => {
      appendReplayEvent(testDir, 'filter-sess', { agent: 'system', event: 'hook_fire', hook: 'test' });
      appendReplayEvent(testDir, 'filter-sess', { agent: 'abc1234', event: 'agent_start', agent_type: 'executor' });
      appendReplayEvent(testDir, 'filter-sess', { agent: 'system', event: 'keyword_detected', keyword: 'ralph' });

      const hooksResult = await traceTimelineTool.handler({ sessionId: 'filter-sess', filter: 'hooks', workingDirectory: testDir });
      expect(hooksResult.content[0].text).toContain('HOOK');
      expect(hooksResult.content[0].text).not.toContain('AGENT');
      expect(hooksResult.content[0].text).not.toContain('KEYWORD');

      const keywordsResult = await traceTimelineTool.handler({ sessionId: 'filter-sess', filter: 'keywords', workingDirectory: testDir });
      expect(keywordsResult.content[0].text).toContain('KEYWORD');
      expect(keywordsResult.content[0].text).not.toContain('HOOK');
    });

    it('should limit events with last parameter', async () => {
      appendReplayEvent(testDir, 'limit-sess', { agent: 'a1', event: 'agent_start', agent_type: 'exec' });
      appendReplayEvent(testDir, 'limit-sess', { agent: 'a1', event: 'tool_end', tool: 'Read', duration_ms: 50 });
      appendReplayEvent(testDir, 'limit-sess', { agent: 'a1', event: 'tool_end', tool: 'Edit', duration_ms: 100 });
      appendReplayEvent(testDir, 'limit-sess', { agent: 'a1', event: 'agent_stop', success: true });

      const result = await traceTimelineTool.handler({ sessionId: 'limit-sess', last: 2, workingDirectory: testDir });
      const text = result.content[0].text;
      const eventLines = text.split('\n').filter(l => l.match(/^\s+\d/));
      expect(eventLines.length).toBe(2);
    });
  });

  describe('traceSummaryTool', () => {
    it('should have correct name and description', () => {
      expect(traceSummaryTool.name).toBe('trace_summary');
      expect(traceSummaryTool.description).toContain('statistics');
    });

    it('should return no sessions message when empty', async () => {
      const result = await traceSummaryTool.handler({ workingDirectory: testDir });
      expect(result.content[0].text).toContain('No trace sessions found');
    });

    it('should show overview statistics', async () => {
      appendReplayEvent(testDir, 'sum-sess', { agent: 'a1', event: 'agent_start', agent_type: 'executor' });
      appendReplayEvent(testDir, 'sum-sess', { agent: 'a1', event: 'tool_end', tool: 'Read', duration_ms: 100 });
      appendReplayEvent(testDir, 'sum-sess', { agent: 'a1', event: 'agent_stop', success: true });

      const result = await traceSummaryTool.handler({ sessionId: 'sum-sess', workingDirectory: testDir });
      const text = result.content[0].text;

      expect(text).toContain('Trace Summary');
      expect(text).toContain('Total Events');
      expect(text).toContain('Agents');
      expect(text).toContain('1 spawned');
    });

    it('counts untracked synthetic agent stops separately from completions', async () => {
      appendReplayEvent(testDir, 'untracked-sum', {
        agent: 'native-', event: 'agent_stop', agent_type: 'untracked-native-fork', success: true,
        synthetic: true, telemetry_status: 'unmatched_stop',
      });

      const result = await traceSummaryTool.handler({ sessionId: 'untracked-sum', workingDirectory: testDir });
      const text = result.content[0].text;

      expect(text).toContain('0 spawned, 0 completed, 0 failed, 1 untracked stop(s)');
      expect(text).toContain('untracked-native-fork agent stop was untracked');
    });

    it('surfaces dirty-worktree stops from abnormal termination (issue #3663)', async () => {
      appendReplayEvent(testDir, 'dirty-sum', {
        agent: 'ab12345', event: 'agent_stop', agent_type: 'executor', success: false,
        dirty_worktree: { tracked: 1, untracked: 2, ignored: 0, worktree_root: '/tmp/wt-1', truncated: false },
      });

      const result = await traceSummaryTool.handler({ sessionId: 'dirty-sum', workingDirectory: testDir });
      const text = result.content[0].text;

      expect(text).toContain('1 failed');
      expect(text).toContain('Dirty worktrees on stop');
      expect(text).toContain('1 agent(s) terminated leaving uncommitted work');
      expect(text).toContain('preserve before reset/cleanup');
    });

    it('lists the token total of each agent stop and flags the agent over OMC_SUBAGENT_TOKEN_LIMIT', async () => {
      appendReplayEvent(testDir, 'tok-sum', {
        agent: 'ab12345', event: 'agent_stop', agent_type: 'executor', success: true,
        tokens: { input_tokens: 600, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, total_tokens: 600 },
        token_limit_exceeded: true,
      });

      const result = await traceSummaryTool.handler({ sessionId: 'tok-sum', workingDirectory: testDir });
      const text = result.content[0].text;

      expect(text).toContain('executor ab12345: 600 tokens');
      expect(text).toContain('over OMC_SUBAGENT_TOKEN_LIMIT');
    });

    it('should show flow trace statistics', async () => {
      appendReplayEvent(testDir, 'flow-sum', { agent: 'system', event: 'hook_fire', hook: 'test' });
      appendReplayEvent(testDir, 'flow-sum', { agent: 'system', event: 'keyword_detected', keyword: 'ultrawork' });
      appendReplayEvent(testDir, 'flow-sum', { agent: 'system', event: 'skill_activated', skill_name: 'ultrawork', skill_source: 'builtin' });
      appendReplayEvent(testDir, 'flow-sum', { agent: 'system', event: 'mode_change', mode_from: 'none', mode_to: 'ultrawork' });

      const result = await traceSummaryTool.handler({ sessionId: 'flow-sum', workingDirectory: testDir });
      const text = result.content[0].text;

      expect(text).toContain('Hooks');
      expect(text).toContain('Keywords Detected');
      expect(text).toContain('ultrawork');
      expect(text).toContain('Skills Activated');
      expect(text).toContain('Mode Transitions');
      expect(text).toContain('none -> ultrawork');
    });
  });

  describe('detectCycles', () => {
    it('should detect 2 planner/critic cycles', () => {
      const result = detectCycles(['planner', 'critic', 'planner', 'critic']);
      expect(result.cycles).toBe(2);
      expect(result.pattern).toBe('planner/critic');
    });

    it('should detect 3 cycles of a 2-element pattern', () => {
      const result = detectCycles(['planner', 'critic', 'planner', 'critic', 'planner', 'critic']);
      expect(result.cycles).toBe(3);
      expect(result.pattern).toBe('planner/critic');
    });

    it('should return 0 cycles for non-repeating sequence', () => {
      const result = detectCycles(['planner', 'executor', 'critic']);
      expect(result.cycles).toBe(0);
      expect(result.pattern).toBe('');
    });

    it('should return 0 cycles for single element', () => {
      const result = detectCycles(['planner']);
      expect(result.cycles).toBe(0);
    });

    it('should return 0 cycles for empty sequence', () => {
      const result = detectCycles([]);
      expect(result.cycles).toBe(0);
    });
  });

  describe('agent breakdown in summary', () => {
    it('should show agent breakdown with type counts and models', async () => {
      appendReplayEvent(testDir, 'bd-sess', { agent: 'a1', event: 'agent_start', agent_type: 'planner', model: 'opus' });
      appendReplayEvent(testDir, 'bd-sess', { agent: 'a1', event: 'agent_stop', agent_type: 'planner', success: true, duration_ms: 45000 });
      appendReplayEvent(testDir, 'bd-sess', { agent: 'a2', event: 'agent_start', agent_type: 'critic', model: 'opus' });
      appendReplayEvent(testDir, 'bd-sess', { agent: 'a2', event: 'agent_stop', agent_type: 'critic', success: true, duration_ms: 30000 });
      appendReplayEvent(testDir, 'bd-sess', { agent: 'a3', event: 'agent_start', agent_type: 'planner', model: 'opus' });
      appendReplayEvent(testDir, 'bd-sess', { agent: 'a3', event: 'agent_stop', agent_type: 'planner', success: true, duration_ms: 38000 });
      appendReplayEvent(testDir, 'bd-sess', { agent: 'a4', event: 'agent_start', agent_type: 'critic', model: 'opus' });
      appendReplayEvent(testDir, 'bd-sess', { agent: 'a4', event: 'agent_stop', agent_type: 'critic', success: true, duration_ms: 25000 });

      const result = await traceSummaryTool.handler({ sessionId: 'bd-sess', workingDirectory: testDir });
      const text = result.content[0].text;

      expect(text).toContain('Agent Activity');
      expect(text).toContain('planner');
      expect(text).toContain('critic');
      expect(text).toContain('opus');
      expect(text).toContain('2 planner/critic cycle(s) detected');
    });

    it('should show execution flow section', async () => {
      appendReplayEvent(testDir, 'flow-exec', { agent: 'system', event: 'keyword_detected', keyword: 'plan' });
      appendReplayEvent(testDir, 'flow-exec', { agent: 'system', event: 'skill_invoked', skill_name: 'oh-my-claudecode:plan' });
      appendReplayEvent(testDir, 'flow-exec', { agent: 'a1', event: 'agent_start', agent_type: 'planner', model: 'opus' });
      appendReplayEvent(testDir, 'flow-exec', { agent: 'a1', event: 'agent_stop', agent_type: 'planner', success: true, duration_ms: 40000 });

      const result = await traceSummaryTool.handler({ sessionId: 'flow-exec', workingDirectory: testDir });
      const text = result.content[0].text;

      expect(text).toContain('Execution Flow');
      expect(text).toContain('Keyword "plan" detected');
      expect(text).toContain('oh-my-claudecode:plan invoked');
      expect(text).toContain('planner agent spawned');
      expect(text).toContain('planner agent completed');
    });
  });

  describe('skills_invoked in summary', () => {
    it('should show skills invoked via Skill tool', async () => {
      appendReplayEvent(testDir, 'sk-sess', { agent: 'system', event: 'skill_invoked', skill_name: 'oh-my-claudecode:plan' });
      appendReplayEvent(testDir, 'sk-sess', { agent: 'system', event: 'skill_invoked', skill_name: 'oh-my-claudecode:ultrawork' });

      const result = await traceSummaryTool.handler({ sessionId: 'sk-sess', workingDirectory: testDir });
      const text = result.content[0].text;

      expect(text).toContain('Skills Invoked');
      expect(text).toContain('oh-my-claudecode:plan');
      expect(text).toContain('oh-my-claudecode:ultrawork');
    });

    it('should format skill_invoked in timeline', async () => {
      appendReplayEvent(testDir, 'sk-tl', { agent: 'system', event: 'skill_invoked', skill_name: 'oh-my-claudecode:plan' });

      const result = await traceTimelineTool.handler({ sessionId: 'sk-tl', workingDirectory: testDir });
      const text = result.content[0].text;

      expect(text).toContain('SKILL');
      expect(text).toContain('oh-my-claudecode:plan invoked');
    });

    it('should include skill_invoked in skills filter', async () => {
      appendReplayEvent(testDir, 'sk-flt', { agent: 'system', event: 'skill_invoked', skill_name: 'oh-my-claudecode:plan' });
      appendReplayEvent(testDir, 'sk-flt', { agent: 'a1', event: 'agent_start', agent_type: 'planner' });

      const result = await traceTimelineTool.handler({ sessionId: 'sk-flt', filter: 'skills', workingDirectory: testDir });
      const text = result.content[0].text;

      expect(text).toContain('SKILL');
      expect(text).not.toContain('AGENT');
    });
  });

  describe('edge cases', () => {
    it('should handle malformed JSONL lines gracefully', async () => {
      const replayPath = join(testDir, '.omc', 'state', 'agent-replay-malformed.jsonl');
      writeFileSync(replayPath, [
        '{"t":0,"agent":"a1","event":"agent_start","agent_type":"executor"}',
        'THIS IS NOT JSON',
        '{"t":1,"agent":"a1","event":"agent_stop","success":true}',
        '',
      ].join('\n'));

      const result = await traceTimelineTool.handler({ sessionId: 'malformed', workingDirectory: testDir });
      const text = result.content[0].text;

      expect(text).toContain('malformed');
      expect(text).toContain('AGENT');
      expect(text).toContain('executor started');
      expect(text).toContain('completed');
      // Should have 2 valid events, skipping the malformed line
      expect(text).toContain('Events: 2');
    });

    it('should auto-detect latest session from multiple replay files', async () => {
      // Create older session
      const oldPath = join(testDir, '.omc', 'state', 'agent-replay-old-sess.jsonl');
      writeFileSync(oldPath, '{"t":0,"agent":"a1","event":"agent_start","agent_type":"planner"}\n');

      // Wait a tick to ensure different mtime
      const now = Date.now();
      while (Date.now() - now < 50) { /* spin */ }

      // Create newer session
      const newPath = join(testDir, '.omc', 'state', 'agent-replay-new-sess.jsonl');
      writeFileSync(newPath, '{"t":0,"agent":"a1","event":"agent_start","agent_type":"executor"}\n');

      // Call without sessionId — should auto-detect the newest
      const result = await traceTimelineTool.handler({ workingDirectory: testDir });
      const text = result.content[0].text;

      expect(text).toContain('new-sess');
      expect(text).toContain('executor');
    });
  });

  describe('hook timing rows', () => {
    let logDir: string;
    let previousLogDir: string | undefined;

    const at = (seconds: number) => new Date(Date.UTC(2026, 11, 26, 10, 0, seconds)).toISOString();

    const writeHookRows = (rows: unknown[]) => {
      writeFileSync(
        join(logDir, 'hook-timing.jsonl'),
        rows.map(row => (typeof row === 'string' ? row : JSON.stringify(row)) + '\n').join(''),
      );
    };

    // s1 runs pre-tool-enforcer twice; the run without a session belongs to s1 through owner 100
    const FIXTURE = [
      { ts: at(0), hook: 'pre-tool-enforcer.mjs', ms: 120, session: 's1', owner: '100', code: 0 },
      { ts: at(1), hook: 'pre-tool-enforcer.mjs', ms: 180, session: 's1', owner: '100', code: 0 },
      { ts: at(2), hook: 'persistent-mode.mjs', ms: 300, owner: '100', code: 3 },
      { ts: at(3), hook: 'session-two-hook.mjs', ms: 40, session: 's2', owner: '200', code: 0 },
    ];

    beforeEach(() => {
      previousLogDir = process.env.OMC_JEV_LOG_DIR;
      logDir = join(testDir, 'jev');
      mkdirSync(logDir, { recursive: true });
      process.env.OMC_JEV_LOG_DIR = logDir;
    });

    afterEach(() => {
      if (previousLogDir === undefined) delete process.env.OMC_JEV_LOG_DIR;
      else process.env.OMC_JEV_LOG_DIR = previousLogDir;
    });

    it('summary counts the runs of each hook and its failures', async () => {
      writeHookRows(FIXTURE);

      const result = await traceSummaryTool.handler({ sessionId: 's1', workingDirectory: testDir });
      const text = result.content[0].text;

      expect(text).toContain('Hooks fired:** 3');
      expect(text).toContain('| Hook | Runs | Avg (ms) | Max (ms) | Failed |');
      expect(text).toContain('| pre-tool-enforcer.mjs | 2 | 150 | 180 | 0 |');
      expect(text).toContain('| persistent-mode.mjs | 1 | 300 | 300 | 1 |');
      expect(text).not.toContain('session-two-hook.mjs');
    });

    it('timeline with the hooks filter shows the failed run once', async () => {
      writeHookRows(FIXTURE);

      const result = await traceTimelineTool.handler({ sessionId: 's1', filter: 'hooks', workingDirectory: testDir });
      const text = result.content[0].text;

      expect(text.split('FAILED').length - 1).toBe(1);
      expect(text).toContain('persistent-mode.mjs result (300ms) FAILED');
      expect(text).toContain('Events: 3 | Filter: hooks');
    });

    it('timeline with the all filter adds only failed or slow hook runs', async () => {
      writeHookRows([
        { ts: at(0), hook: 'fast-hook.mjs', ms: 50, session: 's1', code: 0 },
        { ts: at(1), hook: 'slow-hook.mjs', ms: 1200, session: 's1', code: 0 },
        { ts: at(2), hook: 'bad-hook.mjs', ms: 10, session: 's1', code: 3 },
      ]);

      const result = await traceTimelineTool.handler({ sessionId: 's1', workingDirectory: testDir });
      const text = result.content[0].text;

      expect(text).toContain('slow-hook.mjs result (1200ms)');
      expect(text).toContain('bad-hook.mjs result (10ms) FAILED');
      expect(text).not.toContain('fast-hook.mjs');
      expect(text).toContain('Events: 2');
    });

    const manyRuns = Array.from({ length: 250 }, (_, i) => ({
      ts: at(i),
      hook: `hook-${String(i).padStart(3, '0')}.mjs`,
      ms: 1,
      session: 's1',
      code: 0,
    }));

    it('timeline with the hooks filter shows the newest 200 runs unless last is set', async () => {
      writeHookRows(manyRuns);

      const capped = (await traceTimelineTool.handler({ sessionId: 's1', filter: 'hooks', workingDirectory: testDir })).content[0].text;
      expect(capped).toContain('Events: 200 | Filter: hooks');
      expect(capped).toContain('hook-249.mjs');
      expect(capped).toContain('hook-050.mjs');
      expect(capped).not.toContain('hook-049.mjs');

      const withLast = (await traceTimelineTool.handler({ sessionId: 's1', filter: 'hooks', last: 300, workingDirectory: testDir })).content[0].text;
      expect(withLast).toContain('Events: 250 | Filter: hooks');
    });

    it('summary counts every hook run, not only the ones the timeline shows', async () => {
      writeHookRows(manyRuns);

      const text = (await traceSummaryTool.handler({ sessionId: 's1', workingDirectory: testDir })).content[0].text;
      expect(text).toContain('Hooks fired:** 250');
      expect(text).toContain('| hook-000.mjs | 1 | 1 | 1 | 0 |');
    });

    it('without a hook timing file the output has no hook rows and the no-events messages stay', async () => {
      appendReplayEvent(testDir, 'plain-sess', { agent: 'a1', event: 'agent_start', agent_type: 'executor' });
      appendReplayEvent(testDir, 'plain-sess', { agent: 'a1', event: 'tool_end', tool: 'Read', duration_ms: 100 });

      const timeline = (await traceTimelineTool.handler({ sessionId: 'plain-sess', workingDirectory: testDir })).content[0].text;
      expect(timeline).toContain('Events: 2');
      expect(timeline).not.toContain('HOOK');

      const summary = (await traceSummaryTool.handler({ sessionId: 'plain-sess', workingDirectory: testDir })).content[0].text;
      expect(summary).toContain('**Total Events:** 2');
      expect(summary).not.toContain('Hook | Runs');
      expect(summary).not.toContain('### Hooks');

      const empty = (await traceSummaryTool.handler({ sessionId: 'none-sess', workingDirectory: testDir })).content[0].text;
      expect(empty).toContain('No events recorded.');
    });
  });

  describe('empty results and the hook events switch', () => {
    const HOOK_HINT = 'No hook events were recorded in this session; recording needs OMC_TRACE_EVENTS=1 set before the session starts.';
    const NO_SESSIONS = 'No trace sessions found. Agent and skill events are recorded automatically during agent execution. Hook and tool events need OMC_TRACE_EVENTS=1 set before the session starts.';

    let previousLogDir: string | undefined;

    beforeEach(() => {
      previousLogDir = process.env.OMC_JEV_LOG_DIR;
      process.env.OMC_JEV_LOG_DIR = join(testDir, 'jev');
      mkdirSync(join(testDir, 'jev'), { recursive: true });
    });

    afterEach(() => {
      if (previousLogDir === undefined) delete process.env.OMC_JEV_LOG_DIR;
      else process.env.OMC_JEV_LOG_DIR = previousLogDir;
    });

    it('timeline with the hooks filter on an empty session names the switch', async () => {
      const text = (await traceTimelineTool.handler({ sessionId: 'empty-sess', filter: 'hooks', workingDirectory: testDir })).content[0].text;
      expect(text).toContain('No events recorded for this session.');
      expect(text).toContain(HOOK_HINT);
    });

    it('timeline with no trace sessions says agent and skill events are automatic and hook events need the switch', async () => {
      const text = (await traceTimelineTool.handler({ workingDirectory: testDir })).content[0].text;
      expect(text).toContain(NO_SESSIONS);
      expect(text).not.toContain('Traces are recorded automatically');
    });

    it('timeline with the hooks filter on a session with agent events only names the switch', async () => {
      appendReplayEvent(testDir, 'agent-only', { agent: 'a1', event: 'agent_start', agent_type: 'executor' });
      appendReplayEvent(testDir, 'agent-only', { agent: 'a1', event: 'agent_stop', success: true, duration_ms: 500 });

      const hooks = (await traceTimelineTool.handler({ sessionId: 'agent-only', filter: 'hooks', workingDirectory: testDir })).content[0].text;
      expect(hooks).toContain('Events: 0 | Filter: hooks');
      expect(hooks).toContain(HOOK_HINT);
      expect(hooks).not.toContain('AGENT');

      const all = (await traceTimelineTool.handler({ sessionId: 'agent-only', workingDirectory: testDir })).content[0].text;
      expect(all).toContain('executor started');
      expect(all).not.toContain('No hook events');
    });

    it('timeline with the hooks filter shows no hint when the session has a replay hook event', async () => {
      appendReplayEvent(testDir, 'replay-hook', { agent: 'system', event: 'hook_result', hook: 'keyword-detector', hook_event: 'UserPromptSubmit', duration_ms: 15 });

      const text = (await traceTimelineTool.handler({ sessionId: 'replay-hook', filter: 'hooks', workingDirectory: testDir })).content[0].text;
      expect(text).toContain('keyword-detector result');
      expect(text).not.toContain('No hook events');
    });

    it('timeline with the hooks filter shows no hint when the session has hook timing rows', async () => {
      writeFileSync(
        join(testDir, 'jev', 'hook-timing.jsonl'),
        JSON.stringify({ ts: '2026-12-26T10:00:00.000Z', hook: 'pre-tool-enforcer.mjs', ms: 120, session: 'timing-sess', owner: '100', code: 0 }) + '\n',
      );
      appendReplayEvent(testDir, 'timing-sess', { agent: 'a1', event: 'agent_start', agent_type: 'executor' });

      const text = (await traceTimelineTool.handler({ sessionId: 'timing-sess', filter: 'hooks', workingDirectory: testDir })).content[0].text;
      expect(text).toContain('pre-tool-enforcer.mjs result (120ms)');
      expect(text).not.toContain('No hook events');
    });

    it('summary with no trace sessions says the same as the timeline', async () => {
      const text = (await traceSummaryTool.handler({ workingDirectory: testDir })).content[0].text;
      expect(text).toContain('## Trace Summary');
      expect(text).toContain(NO_SESSIONS);
    });

    it('summary of an empty session names the switch', async () => {
      const text = (await traceSummaryTool.handler({ sessionId: 'empty-sess', workingDirectory: testDir })).content[0].text;
      expect(text).toContain('No events recorded.');
      expect(text).toContain(HOOK_HINT);
    });

    it('summary of a session with agent events only has no hook section and no hint', async () => {
      appendReplayEvent(testDir, 'agent-only', { agent: 'a1', event: 'agent_start', agent_type: 'executor' });

      const text = (await traceSummaryTool.handler({ sessionId: 'agent-only', workingDirectory: testDir })).content[0].text;
      expect(text).toContain('**Total Events:** 1');
      expect(text).not.toContain('### Hooks');
      expect(text).not.toContain('No events recorded');
      expect(text).not.toContain(HOOK_HINT);
    });

    it('summary of a session with a hook timing row has no hint', async () => {
      writeFileSync(
        join(testDir, 'jev', 'hook-timing.jsonl'),
        JSON.stringify({ ts: '2026-12-26T10:00:00.000Z', hook: 'pre-tool-enforcer.mjs', ms: 120, session: 'timing-sess', owner: '100', code: 0 }) + '\n',
      );

      const text = (await traceSummaryTool.handler({ sessionId: 'timing-sess', workingDirectory: testDir })).content[0].text;
      expect(text).toContain('pre-tool-enforcer.mjs');
      expect(text).not.toContain(HOOK_HINT);
    });
  });
});
