import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { execFileSync } from 'child_process';
import {
  processHook,
  resetSkipHooksCache,
  sanitizeHookOutputForSerialization,
  type HookInput,
  type HookType,
} from '../bridge.js';

describe('keyword-detector native thinking', () => {
  const detect = (prompt: string) => processHook('keyword-detector', { prompt, directory: process.cwd() });

  it.each(['ultrathink', 'UltraThink'])(
    'leaves %s to Claude Code',
    async (prompt) => {
      expect(await detect(prompt)).toEqual({ continue: true });
    },
  );

  it.each(['울트라씽크', 'ウルトラシンク'])('preserves only translation guidance for %s', async (prompt) => {
    const baseline = await detect('안녕하세요');
    expect(baseline.message).toContain('[PROMPT TRANSLATION]');
    expect(await detect(prompt)).toEqual(baseline);
  });

  it('preserves search guidance without adding thinking instructions', async () => {
    const search = await detect('search the codebase');
    expect(search.message).toContain('<search-mode>');
    expect(await detect('ultrathink and search the codebase')).toEqual(search);
  });
});

describe('processHook - Environment Kill-Switches', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    // Reset environment and cache before each test
    process.env = { ...originalEnv };
    delete process.env.DISABLE_OMC;
    delete process.env.OMC_SKIP_HOOKS;
    resetSkipHooksCache();
  });

  afterEach(() => {
    // Restore original environment
    process.env = originalEnv;
    resetSkipHooksCache();
  });

  describe('DISABLE_OMC flag', () => {
    it('should return continue:true when DISABLE_OMC=1', async () => {
      process.env.DISABLE_OMC = '1';

      const input: HookInput = {
        sessionId: 'test-session',
        prompt: 'test prompt',
        directory: '/tmp/test'
      };

      const result = await processHook('keyword-detector', input);

      expect(result).toEqual({ continue: true });
    });

    it('should return continue:true when DISABLE_OMC=true (string)', async () => {
      process.env.DISABLE_OMC = 'true';

      const input: HookInput = {
        sessionId: 'test-session',
        prompt: 'test prompt',
        directory: '/tmp/test'
      };

      const result = await processHook('persistent-mode', input);

      expect(result).toEqual({ continue: true });
    });

    it('should process normally when DISABLE_OMC is not set', async () => {
      const input: HookInput = {
        sessionId: 'test-session',
        prompt: 'hello world',
        directory: '/tmp/test'
      };

      const result = await processHook('keyword-detector', input);

      // Should process normally (keyword-detector returns continue:true for non-keyword prompts)
      expect(result.continue).toBe(true);
      // No message because 'hello world' doesn't contain keywords
    });

    it('should process normally when DISABLE_OMC=false', async () => {
      process.env.DISABLE_OMC = 'false';

      const input: HookInput = {
        sessionId: 'test-session',
        prompt: 'hello world',
        directory: '/tmp/test'
      };

      const result = await processHook('keyword-detector', input);

      // Should process normally (not disabled)
      expect(result.continue).toBe(true);
    });
  });

  describe('OMC_SKIP_HOOKS flag', () => {
    it('should skip single hook type when specified', async () => {
      process.env.OMC_SKIP_HOOKS = 'pre-tool-use';

      const input: HookInput = {
        sessionId: 'test-session',
        toolName: 'Write',
        toolInput: { file_path: '/test/file.ts', content: 'test' },
        directory: '/tmp/test'
      };

      const result = await processHook('pre-tool-use', input);

      expect(result).toEqual({ continue: true });
    });

    it('should skip multiple hook types when comma-separated', async () => {
      process.env.OMC_SKIP_HOOKS = 'pre-tool-use,persistent-mode';

      const preToolInput: HookInput = {
        sessionId: 'test-session',
        toolName: 'Write',
        directory: '/tmp/test'
      };

      const persistentModeInput: HookInput = {
        sessionId: 'test-session',
        directory: '/tmp/test'
      };

      const preToolResult = await processHook('pre-tool-use', preToolInput);
      const persistentResult = await processHook('persistent-mode', persistentModeInput);

      expect(preToolResult).toEqual({ continue: true });
      expect(persistentResult).toEqual({ continue: true });
    });

    it('should handle whitespace in OMC_SKIP_HOOKS', async () => {
      process.env.OMC_SKIP_HOOKS = ' pre-tool-use , persistent-mode ';

      const input: HookInput = {
        sessionId: 'test-session',
        toolName: 'Write',
        directory: '/tmp/test'
      };

      const result = await processHook('pre-tool-use', input);

      expect(result).toEqual({ continue: true });
    });

    it('should process normally when hook type is not in skip list', async () => {
      process.env.OMC_SKIP_HOOKS = 'persistent-mode';

      const input: HookInput = {
        sessionId: 'test-session',
        prompt: 'hello world',
        directory: '/tmp/test'
      };

      const result = await processHook('keyword-detector', input);

      // Should process normally (keyword-detector not in skip list)
      expect(result.continue).toBe(true);
    });

    it('should process normally when OMC_SKIP_HOOKS is empty', async () => {
      process.env.OMC_SKIP_HOOKS = '';

      const input: HookInput = {
        sessionId: 'test-session',
        prompt: 'hello world',
        directory: '/tmp/test'
      };

      const result = await processHook('keyword-detector', input);

      expect(result.continue).toBe(true);
    });
  });

  describe('Combined flags', () => {
    it('should respect DISABLE_OMC even if OMC_SKIP_HOOKS is set', async () => {
      process.env.DISABLE_OMC = '1';
      process.env.OMC_SKIP_HOOKS = 'keyword-detector';

      const input: HookInput = {
        sessionId: 'test-session',
        prompt: 'test',
        directory: '/tmp/test'
      };

      const result = await processHook('keyword-detector', input);

      // DISABLE_OMC takes precedence
      expect(result).toEqual({ continue: true });
    });
  });

  describe('Performance', () => {
    it('should have no performance impact when flags are not set', async () => {
      const input: HookInput = {
        sessionId: 'test-session',
        prompt: 'hello world',
        directory: '/tmp/test'
      };

      const start = Date.now();
      await processHook('keyword-detector', input);
      const duration = Date.now() - start;

      // Should complete in under 500ms (generous threshold for CI environments)
      // The actual overhead should be negligible (< 1ms)
      expect(duration).toBeLessThan(500);
    });

    it('should have minimal overhead when DISABLE_OMC=1', async () => {
      process.env.DISABLE_OMC = '1';

      const input: HookInput = {
        sessionId: 'test-session',
        prompt: 'test',
        directory: '/tmp/test'
      };

      const start = Date.now();
      await processHook('keyword-detector', input);
      const duration = Date.now() - start;

      // Should be even faster when disabled (immediate return)
      expect(duration).toBeLessThan(50);
    });
  });

  describe('All hook types', () => {
    // Ensure this list stays in sync with HookType.
    // NOTE: `satisfies HookType[]` catches invalid values (typos, removed types),
    // but does NOT enforce exhaustiveness -- if a new HookType variant is added,
    // TypeScript will not error here until a test exercises the missing variant.
    const hookTypes: HookType[] = [
      'keyword-detector',
      'stop-continuation',
      'ralph',
      'persistent-mode',
      'session-start',
      'session-end',
      'pre-tool-use',
      'post-tool-use',
      'autopilot',
      'subagent-start',
      'subagent-stop',
      'pre-compact',
      'permission-request'
    ] satisfies HookType[];

    it('should disable all hook types when DISABLE_OMC=1', async () => {
      process.env.DISABLE_OMC = '1';

      const input: HookInput = {
        sessionId: 'test-session',
        prompt: 'test',
        directory: '/tmp/test'
      };

      for (const hookType of hookTypes) {
        const result = await processHook(hookType, input);
        expect(result).toEqual({ continue: true });
      }
    });
  });

  describe('Bedrock/Vertex model deny on Agent tool (issue #1415)', () => {
    it('should deny Agent calls with model param when forceInherit is enabled', async () => {
      process.env.CLAUDE_CODE_USE_BEDROCK = '1';

      const input: HookInput = {
        sessionId: 'test-session',
        prompt: 'test',
        directory: '/tmp/test',
        toolName: 'Agent',
        toolInput: {
          description: 'Test agent',
          prompt: 'Do something',
          subagent_type: 'oh-my-claudecode:executor',
          model: 'sonnet',
        },
      };

      const result = await processHook('pre-tool-use', input);
      expect(result).toHaveProperty('hookSpecificOutput');
      const output = (result as unknown as Record<string, unknown>).hookSpecificOutput as Record<string, unknown>;
      expect(output.permissionDecision).toBe('deny');
      expect(output.permissionDecisionReason).toContain('MODEL ROUTING');
      expect(output.permissionDecisionReason).toContain('Agent');
    });

    it('should deny Task calls with model param when forceInherit is enabled', async () => {
      process.env.CLAUDE_CODE_USE_BEDROCK = '1';

      const input: HookInput = {
        sessionId: 'test-session',
        prompt: 'test',
        directory: '/tmp/test',
        toolName: 'Task',
        toolInput: {
          description: 'Test task',
          prompt: 'Do something',
          subagent_type: 'oh-my-claudecode:executor',
          model: 'opus',
        },
      };

      const result = await processHook('pre-tool-use', input);
      expect(result).toHaveProperty('hookSpecificOutput');
      const output = (result as unknown as Record<string, unknown>).hookSpecificOutput as Record<string, unknown>;
      expect(output.permissionDecision).toBe('deny');
      expect(output.permissionDecisionReason).toContain('MODEL ROUTING');
      expect(output.permissionDecisionReason).toContain('Task');
    });

    it('should allow Agent calls without model param on Bedrock', async () => {
      process.env.CLAUDE_CODE_USE_BEDROCK = '1';

      const input: HookInput = {
        sessionId: 'test-session',
        prompt: 'test',
        directory: '/tmp/test',
        toolName: 'Agent',
        toolInput: {
          description: 'Test agent',
          prompt: 'Do something',
          subagent_type: 'oh-my-claudecode:executor',
        },
      };

      const result = await processHook('pre-tool-use', input);
      const output = (result as unknown as Record<string, unknown>).hookSpecificOutput as Record<string, unknown> | undefined;
      expect(output?.permissionDecision).not.toBe('deny');
    });

    it('should deny lowercase agent calls with model param when forceInherit is enabled', async () => {
      process.env.CLAUDE_CODE_USE_BEDROCK = '1';

      const input: HookInput = {
        sessionId: 'test-session',
        prompt: 'test',
        directory: '/tmp/test',
        toolName: 'agent',
        toolInput: {
          description: 'Test agent',
          prompt: 'Do something',
          subagent_type: 'oh-my-claudecode:executor',
          model: 'sonnet',
        },
      };

      const result = await processHook('pre-tool-use', input);
      expect(result).toHaveProperty('hookSpecificOutput');
      const output = (result as unknown as Record<string, unknown>).hookSpecificOutput as Record<string, unknown>;
      expect(output.permissionDecision).toBe('deny');
      expect(output.permissionDecisionReason).toContain('MODEL ROUTING');
    });
  });

  describe('post-tool-use delegation completion handling', () => {
    it.each(['Task', 'Agent'])('should surface verification reminder for %s completions', async (toolName) => {
      const input: HookInput = {
        sessionId: 'test-session',
        prompt: 'test',
        directory: '/tmp/test',
        toolName,
        toolInput: {
          description: 'Test agent',
          prompt: 'Do something',
          subagent_type: 'oh-my-claudecode:executor',
        },
        toolOutput: 'done',
      };

      const result = await processHook('post-tool-use', input);

      expect(result.continue).toBe(true);
      expect(result.message).toContain('MANDATORY VERIFICATION - SUBAGENTS LIE');
      expect(result.message).toContain('done');
    });
  });

  describe('sanitizeHookOutputForSerialization', () => {
    it('drops empty top-level message fields', () => {
      expect(
        sanitizeHookOutputForSerialization({
          continue: true,
          message: '   ',
        }),
      ).toEqual({ continue: true });
    });

    it('drops empty hook additionalContext and systemMessage fields', () => {
      expect(
        sanitizeHookOutputForSerialization({
          continue: true,
          systemMessage: '\n\t',
          hookSpecificOutput: {
            hookEventName: 'PostToolUse',
            additionalContext: '   ',
          },
        }),
      ).toEqual({
        continue: true,
        hookSpecificOutput: {
          hookEventName: 'PostToolUse',
        },
      });
    });

    it('preserves non-text hook metadata while stripping empty injected text', () => {
      expect(
        sanitizeHookOutputForSerialization({
          continue: true,
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            additionalContext: '',
            permissionDecision: 'deny',
            permissionDecisionReason: 'Need confirmation',
          },
        }),
      ).toEqual({
        continue: true,
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'Need confirmation',
        },
      });
    });

    it('preserves explicit /ralplan startup additionalContext under hookSpecificOutput', () => {
      expect(
        sanitizeHookOutputForSerialization({
          continue: true,
          hookSpecificOutput: {
            hookEventName: 'UserPromptSubmit',
            additionalContext:
              '[RALPLAN INIT] Explicit /ralplan invoke detected during UserPromptSubmit.\n' +
              'Proceed immediately with the consensus planning workflow for:\n' +
              '/oh-my-claudecode:ralplan issue #2622',
          },
        }),
      ).toEqual({
        continue: true,
        hookSpecificOutput: {
          hookEventName: 'UserPromptSubmit',
          additionalContext:
            '[RALPLAN INIT] Explicit /ralplan invoke detected during UserPromptSubmit.\n' +
            'Proceed immediately with the consensus planning workflow for:\n' +
            '/oh-my-claudecode:ralplan issue #2622',
        },
      });
    });
  });
});

describe('processHook Skill confirmation for ultragoal', () => {
  it('clears awaiting_confirmation of the invoking session ultragoal state and leaves other sessions alone', async () => {
    const tempDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-ultragoal-confirm-')));
    try {
      execFileSync('git', ['init'], { cwd: tempDir, stdio: 'pipe' });
      const sessionId = 'ultragoal-confirm-session';
      const otherSessionId = 'ultragoal-confirm-other';
      const sessionsDir = join(tempDir, '.omc', 'state', 'sessions');
      const ownDir = join(sessionsDir, sessionId);
      const otherDir = join(sessionsDir, otherSessionId);
      mkdirSync(ownDir, { recursive: true });
      mkdirSync(otherDir, { recursive: true });
      const ownPath = join(ownDir, 'ultragoal-state.json');
      const otherPath = join(otherDir, 'ultragoal-state.json');
      writeFileSync(
        ownPath,
        JSON.stringify({
          active: true,
          session_id: sessionId,
          awaiting_confirmation: true,
          awaiting_confirmation_set_at: new Date().toISOString(),
        }, null, 2),
      );
      const otherText = JSON.stringify({ active: true, session_id: otherSessionId, awaiting_confirmation: true });
      writeFileSync(otherPath, otherText);

      const result = await processHook('pre-tool-use', {
        sessionId,
        toolName: 'Skill',
        toolInput: { skill: 'oh-my-claudecode:ultragoal' },
        directory: tempDir,
      });

      expect(result.continue).toBe(true);

      const ownState = JSON.parse(readFileSync(ownPath, 'utf-8')) as {
        active?: boolean;
        awaiting_confirmation?: boolean;
        awaiting_confirmation_set_at?: string;
      };
      expect(ownState.active).toBe(true);
      expect(ownState.awaiting_confirmation).toBeUndefined();
      expect(ownState.awaiting_confirmation_set_at).toBeUndefined();
      expect(readFileSync(otherPath, 'utf-8')).toBe(otherText);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
