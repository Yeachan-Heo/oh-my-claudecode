import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, rmSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  getReplayFilePath,
  appendReplayEvent,
  recordAgentStart,
  recordAgentStop,
  recordFileTouch,
  recordIntervention,
  readReplayEvents,
  getReplaySummary,
  detectCycles,
  resetSessionStartTimes,
} from '../session-replay.js';

describe('session-replay', () => {
  let testDir: string;
  const previousStateDir = process.env.OMC_STATE_DIR;

  beforeEach(() => {
    testDir = join(tmpdir(), `replay-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(join(testDir, '.omc', 'state'), { recursive: true });
    execFileSync('git', ['init', '--quiet'], { cwd: testDir, stdio: 'ignore' });
    delete process.env.OMC_STATE_DIR;
    resetSessionStartTimes();
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
    if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = previousStateDir;
  });

  describe('getReplayFilePath', () => {
    it('should return correct path for session', () => {
      const path = getReplayFilePath(testDir, 'test-session');
      expect(path).toContain(join('.omc', 'state', 'agent-replay-test-session.jsonl'));
    });

    it('should sanitize session ID', () => {
      const path = getReplayFilePath(testDir, 'test/../session');
      expect(path).not.toContain('..');
    });

    it('anchors the replay file at the git root when the directory is a git subdirectory', () => {
      const subdir = join(testDir, 'docs');
      mkdirSync(subdir);
      expect(getReplayFilePath(subdir, 'sess-sub')).toBe(join(testDir, '.omc', 'state', 'agent-replay-sess-sub.jsonl'));
    });
  });

  describe('appendReplayEvent', () => {
    it('should create file and append event', () => {
      appendReplayEvent(testDir, 'sess1', {
        agent: 'abc1234',
        event: 'agent_start',
        agent_type: 'executor',
      });

      const filePath = getReplayFilePath(testDir, 'sess1');
      expect(existsSync(filePath)).toBe(true);

      const content = readFileSync(filePath, 'utf-8');
      const event = JSON.parse(content.trim());
      expect(event.agent).toBe('abc1234');
      expect(event.event).toBe('agent_start');
      expect(typeof event.t).toBe('number');
    });

    it('should append multiple events', () => {
      appendReplayEvent(testDir, 'sess2', { agent: 'a1', event: 'agent_start' });
      appendReplayEvent(testDir, 'sess2', { agent: 'a1', event: 'file_touch', file: 'src/a.ts' });

      const events = readReplayEvents(testDir, 'sess2');
      expect(events).toHaveLength(2);
      expect(events[0].event).toBe('agent_start');
      expect(events[1].file).toBe('src/a.ts');
    });
  });

  describe('event helpers', () => {
    it('recordAgentStart should record start event', () => {
      recordAgentStart(testDir, 'sess3', 'agent-123', 'oh-my-claudecode:executor', 'Fix the bug', 'ultrawork', 'sonnet');

      const events = readReplayEvents(testDir, 'sess3');
      expect(events).toHaveLength(1);
      expect(events[0].event).toBe('agent_start');
      expect(events[0].agent_type).toBe('executor');
      expect(events[0].task).toBe('Fix the bug');
      expect(events[0].parent_mode).toBe('ultrawork');
    });

    it('recordAgentStop should record stop event', () => {
      recordAgentStop(testDir, 'sess4', 'agent-456', 'oh-my-claudecode:architect', true, 5000);

      const events = readReplayEvents(testDir, 'sess4');
      expect(events).toHaveLength(1);
      expect(events[0].event).toBe('agent_stop');
      expect(events[0].success).toBe(true);
      expect(events[0].duration_ms).toBe(5000);
    });

    it('recordFileTouch should record file touch', () => {
      recordFileTouch(testDir, 'sess6', 'agent-abc', 'src/hooks/bridge.ts');

      const events = readReplayEvents(testDir, 'sess6');
      expect(events[0].event).toBe('file_touch');
      expect(events[0].file).toBe('src/hooks/bridge.ts');
    });

    it('recordIntervention should record intervention', () => {
      recordIntervention(testDir, 'sess7', 'agent-def', 'Agent stale for 6 minutes');

      const events = readReplayEvents(testDir, 'sess7');
      expect(events[0].event).toBe('intervention');
      expect(events[0].reason).toBe('Agent stale for 6 minutes');
    });
  });

  describe('getReplaySummary', () => {
    it('should generate summary with agent and file statistics', () => {
      // Simulate a session with multiple events
      appendReplayEvent(testDir, 'summary-test', { agent: 'a1', event: 'agent_start', agent_type: 'executor' });
      appendReplayEvent(testDir, 'summary-test', { agent: 'a1', event: 'file_touch', file: 'src/test.ts' });
      appendReplayEvent(testDir, 'summary-test', { agent: 'a1', event: 'agent_stop', success: true });

      const summary = getReplaySummary(testDir, 'summary-test');

      expect(summary.total_events).toBe(3);
      expect(summary.agents_spawned).toBe(1);
      expect(summary.agents_completed).toBe(1);
      expect(summary.agents_failed).toBe(0);
      expect(summary.files_touched).toContain('src/test.ts');
    });

    it('counts dirty worktrees for synthetic/unmatched stops too (issue #3663 B3)', () => {
      // B3: a synthetic native-fork stop that carried dirty-worktree evidence
      // must increment the dirty counter even though it is excluded from
      // completed/failed counters.
      appendReplayEvent(testDir, 'synthetic-dirty', {
        agent: 'native-',
        event: 'agent_stop',
        agent_type: 'untracked-native-fork',
        success: true,
        synthetic: true,
        telemetry_status: 'unmatched_stop',
        dirty_worktree: { tracked: 2, untracked: 1, ignored: 0, worktree_root: '/tmp/wt', truncated: false },
      });

      const summary = getReplaySummary(testDir, 'synthetic-dirty');
      expect(summary.agents_untracked_stops).toBe(1);
      expect(summary.agents_completed).toBe(0);
      expect(summary.agents_failed).toBe(0);
      expect(summary.dirty_worktrees).toBe(1);
    });

    it('keeps Object.prototype names apart in tool error counts', () => {
      appendReplayEvent(testDir, 'proto-sess', { agent: 'a1', event: 'tool_error', tool: 'toString', error_class: 'constructor' });

      const summary = getReplaySummary(testDir, 'proto-sess');
      expect(summary.tool_errors).toEqual({ total: 1, by_class: { constructor: 1 }, by_tool: { toString: 1 } });
    });

    it('should return empty summary for non-existent session', () => {
      const summary = getReplaySummary(testDir, 'nonexistent');
      expect(summary.total_events).toBe(0);
      expect(summary.agents_spawned).toBe(0);
    });
  });

  describe('detectCycles', () => {
    const previousRecent = process.env.OMC_REPLAY_CYCLE_RECENT_200;

    afterEach(() => {
      if (previousRecent === undefined) delete process.env.OMC_REPLAY_CYCLE_RECENT_200;
      else process.env.OMC_REPLAY_CYCLE_RECENT_200 = previousRecent;
    });

    it('scans the whole session and only patterns that start at the first agent by default', () => {
      delete process.env.OMC_REPLAY_CYCLE_RECENT_200;
      const tail = Array.from({ length: 300 }, (_, i) => `unique-${i}`);
      expect(detectCycles(['a', 'b', 'a', 'b', ...tail])).toEqual({ cycles: 2, pattern: 'a/b' });
      expect(detectCycles(['explore', 'planner', 'critic', 'planner', 'critic'])).toEqual({ cycles: 0, pattern: '' });
    });

    describe('with OMC_REPLAY_CYCLE_RECENT_200=1', () => {
      beforeEach(() => {
        process.env.OMC_REPLAY_CYCLE_RECENT_200 = '1';
      });

      it('detects a repeating cycle that does not start at the first agent', () => {
        expect(detectCycles(['explore', 'planner', 'critic', 'planner', 'critic'])).toEqual({
          cycles: 2,
          pattern: 'planner/critic',
        });
        expect(detectCycles(['analyst', 'executor', 'verifier', 'executor', 'verifier', 'executor', 'verifier'])).toEqual({
          cycles: 3,
          pattern: 'executor/verifier',
        });
      });

      it('searches only the last 200 agent starts for cycles', () => {
        const tail = Array.from({ length: 300 }, (_, i) => `unique-${i}`);
        expect(detectCycles(['a', 'b', 'a', 'b', ...tail])).toEqual({ cycles: 0, pattern: '' });
        expect(detectCycles([...tail, 'a', 'b', 'a', 'b'])).toEqual({ cycles: 2, pattern: 'a/b' });
      });
    });
  });

  describe('session clock across hook processes', () => {
    it('keeps elapsed time when a later hook runs with an empty in-memory cache', () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date('2026-12-20T10:00:00Z'));
        recordAgentStart(testDir, 'clock-sess', 'agent-1', 'oh-my-claudecode:executor');

        // A later hook invocation is a new process, so its in-memory cache starts empty.
        resetSessionStartTimes();
        vi.setSystemTime(new Date('2026-12-20T10:00:12Z'));
        recordAgentStop(testDir, 'clock-sess', 'agent-1', 'oh-my-claudecode:executor', true, 12000);

        const events = readReplayEvents(testDir, 'clock-sess');
        expect(events[0].t).toBe(0);
        expect(events[1].t).toBe(12);
        expect(readFileSync(getReplayFilePath(testDir, 'clock-sess'), 'utf-8').match(/"epoch_ms"/g)).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('falls back to the per-process clock when the file has no epoch_ms', () => {
      writeFileSync(getReplayFilePath(testDir, 'legacy-clock'), '{"t":0,"agent":"agent-1","event":"agent_start"}\n');
      appendReplayEvent(testDir, 'legacy-clock', { agent: 'agent-1', event: 'agent_stop', success: true });

      const events = readReplayEvents(testDir, 'legacy-clock');
      expect(events).toHaveLength(2);
      expect(Number.isFinite(events[1].t)).toBe(true);
      expect(events[1].t).toBeGreaterThanOrEqual(0);
    });

    it('ignores a first line that is not JSON', () => {
      writeFileSync(getReplayFilePath(testDir, 'broken-head'), 'not json\n');
      expect(() =>
        appendReplayEvent(testDir, 'broken-head', { agent: 'agent-1', event: 'agent_stop', success: true }),
      ).not.toThrow();

      const events = readReplayEvents(testDir, 'broken-head');
      expect(events).toHaveLength(1);
      expect(Number.isFinite(events[0].t)).toBe(true);
    });
  });

  describe('readReplayEvents', () => {
    it('should return empty array for non-existent file', () => {
      const events = readReplayEvents(testDir, 'nonexistent');
      expect(events).toEqual([]);
    });

    it('should skip malformed JSON lines', () => {
      const filePath = getReplayFilePath(testDir, 'malformed');
      mkdirSync(join(testDir, '.omc', 'state'), { recursive: true });
      writeFileSync(filePath, '{"valid": true}\nnot json\n{"also": "valid"}\n');

      const events = readReplayEvents(testDir, 'malformed');
      expect(events).toHaveLength(2);
    });
  });
});
