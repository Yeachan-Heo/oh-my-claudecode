import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdirSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { getReplaySummary, resetSessionStartTimes } from '../session-replay.js';
import { recordHookFire, recordToolError } from '../flow-tracer.js';
import { validateWorkingDirectory } from '../../../lib/worktree-paths.js';
import { traceSummaryTool, traceTimelineTool } from '../../../tools/trace-tools.js';

describe('tool_error replay events', () => {
  let testDir: string;
  const previousStateDir = process.env.OMC_STATE_DIR;

  beforeEach(() => {
    testDir = join(tmpdir(), `tool-error-trace-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(join(testDir, '.omc', 'state'), { recursive: true });
    execFileSync('git', ['init', '--quiet'], { cwd: testDir, stdio: 'ignore' });
    // The trace tools read from the state root of the current repository; send it to a temp dir.
    process.env.OMC_STATE_DIR = join(testDir, 'central');
    resetSessionStartTimes();
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
    if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = previousStateDir;
  });

  describe('recordToolError', () => {
    it('records a tool_error event with the tool, the class and the excerpt', () => {
      recordToolError(testDir, 'te-1', 'Read', 'not_found', 'File does not exist.');
      const summary = getReplaySummary(testDir, 'te-1');
      expect(summary.total_events).toBe(1);
      expect(summary.tool_errors).toEqual({ total: 1, by_class: { not_found: 1 }, by_tool: { Read: 1 } });
    });

    it('keeps the shell subclass in the event when given', () => {
      recordToolError(testDir, 'te-2', 'Bash', 'exit_nonzero', 'Exit code 2', 'unexpected-eof');
      const summary = getReplaySummary(testDir, 'te-2');
      expect(summary.tool_errors).toEqual({ total: 1, by_class: { exit_nonzero: 1 }, by_tool: { Bash: 1 } });
    });
  });

  describe('getReplaySummary', () => {
    it('counts the errors per class and per tool and leaves tool_errors out without errors', () => {
      recordHookFire(testDir, 'te-3', 'keyword-detector', 'UserPromptSubmit');
      expect(getReplaySummary(testDir, 'te-3').tool_errors).toBeUndefined();

      recordToolError(testDir, 'te-4', 'Read', 'not_found', 'a');
      recordToolError(testDir, 'te-4', 'Read', 'not_found', 'b');
      recordToolError(testDir, 'te-4', 'Bash', 'timeout', 'c');
      expect(getReplaySummary(testDir, 'te-4').tool_errors).toEqual({
        total: 3,
        by_class: { not_found: 2, timeout: 1 },
        by_tool: { Read: 2, Bash: 1 },
      });
    });
  });

  describe('trace tools', () => {
    it('trace_timeline with filter errors lists only the tool_error events', async () => {
      const root = validateWorkingDirectory();
      recordHookFire(root, 'te-5', 'keyword-detector', 'UserPromptSubmit');
      recordToolError(root, 'te-5', 'Read', 'not_found', 'File does not exist.');
      recordToolError(root, 'te-5', 'Bash', 'timeout', 'Command timed out after 120000ms');
      recordToolError(root, 'te-5', 'Bash', 'interrupted', 'Command was interrupted');

      const result = await traceTimelineTool.handler({ sessionId: 'te-5', filter: 'errors' });
      const text = result.content[0].text;
      const eventLines = text.split('\n').filter((line) => /^\s*\d+\.\ds\s+ERROR/.test(line));
      expect(eventLines).toHaveLength(3);
      expect(text).not.toContain('HOOK');
      expect(text).toContain('Filter: errors');
      expect(text).toContain('not_found');
      expect(text).toContain('timeout');
      expect(text).toContain('interrupted');
    });

    it('trace_summary lists the errors per class and per tool', async () => {
      const root = validateWorkingDirectory();
      recordToolError(root, 'te-6', 'Read', 'not_found', 'File does not exist.');
      recordToolError(root, 'te-6', 'Read', 'not_found', 'File does not exist.');
      recordToolError(root, 'te-6', 'Bash', 'timeout', 'Command timed out after 120000ms');

      const result = await traceSummaryTool.handler({ sessionId: 'te-6' });
      const text = result.content[0].text;
      expect(text).toContain('### Tool Errors');
      expect(text).toContain('- **Total:** 3');
      expect(text).toContain('not_found: 2');
      expect(text).toContain('timeout: 1');
      expect(text).toContain('Read: 2');
      expect(text).toContain('Bash: 1');
    });
  });
});
