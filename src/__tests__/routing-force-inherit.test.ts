/**
 * Tests for routing.forceInherit feature (issue #1135)
 *
 * When routing.forceInherit is true, all agents should inherit the parent
 * model instead of using OMC's per-agent model routing.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  enforceModel,
  processPreToolUse,
  type AgentInput,
} from '../features/delegation-enforcer.js';

// Mock loadConfig to control forceInherit
vi.mock('../config/loader.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config/loader.js')>();
  return {
    ...actual,
    loadConfig: vi.fn(() => ({
      ...actual.DEFAULT_CONFIG,
      routing: {
        ...actual.DEFAULT_CONFIG.routing,
        forceInherit: false,
      },
    })),
  };
});

import { loadConfig, DEFAULT_CONFIG } from '../config/loader.js';

const mockedLoadConfig = vi.mocked(loadConfig);

describe('routing.forceInherit (issue #1135)', () => {
  let originalEnv: string | undefined;

  beforeEach(() => {
    originalEnv = process.env.OMC_ROUTING_FORCE_INHERIT;
    vi.clearAllMocks();
  });

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env.OMC_ROUTING_FORCE_INHERIT;
    } else {
      process.env.OMC_ROUTING_FORCE_INHERIT = originalEnv;
    }
  });

  describe('enforceModel with forceInherit', () => {
    it('strips model when forceInherit is true', () => {
      mockedLoadConfig.mockReturnValue({
        routing: { forceInherit: true },
      } as ReturnType<typeof loadConfig>);

      const input: AgentInput = {
        description: 'Test task',
        prompt: 'Do something',
        subagent_type: 'oh-my-claudecode:executor',
        model: 'opus',
      };

      const result = enforceModel(input);

      expect(result.modifiedInput.model).toBeUndefined();
      expect(result.injected).toBe(false);
      expect(result.model).toBe('inherit');
    });

    it('does not inject model when forceInherit is true and no model specified', () => {
      mockedLoadConfig.mockReturnValue({
        routing: { forceInherit: true },
      } as ReturnType<typeof loadConfig>);

      const input: AgentInput = {
        description: 'Test task',
        prompt: 'Do something',
        subagent_type: 'oh-my-claudecode:executor',
      };

      const result = enforceModel(input);

      expect(result.modifiedInput.model).toBeUndefined();
      expect(result.injected).toBe(false);
    });

    it('injects model normally when forceInherit is false', () => {
      mockedLoadConfig.mockReturnValue({
        routing: { forceInherit: false },
      } as ReturnType<typeof loadConfig>);

      const input: AgentInput = {
        description: 'Test task',
        prompt: 'Do something',
        subagent_type: 'oh-my-claudecode:executor',
      };

      const result = enforceModel(input);

      expect(result.modifiedInput.model).toBe('sonnet');
      expect(result.injected).toBe(true);
    });
  });

  describe('config defaults', () => {
    it('DEFAULT_CONFIG has forceInherit set to false', () => {
      expect(DEFAULT_CONFIG.routing?.forceInherit).toBe(false);
    });
  });

  describe('processPreToolUse with forceInherit', () => {
    it('strips model from Task calls when forceInherit is true', () => {
      mockedLoadConfig.mockReturnValue({
        routing: { forceInherit: true },
      } as ReturnType<typeof loadConfig>);

      const toolInput: AgentInput = {
        description: 'Test task',
        prompt: 'Do something',
        subagent_type: 'oh-my-claudecode:executor',
        model: 'opus',
      };

      const result = processPreToolUse('Task', toolInput);
      const modified = result.modifiedInput as AgentInput;

      expect(modified.model).toBeUndefined();
      expect(modified.prompt).toBe('Do something');
      expect(modified.subagent_type).toBe('oh-my-claudecode:executor');
    });

    it('strips model from Agent calls when forceInherit is true', () => {
      mockedLoadConfig.mockReturnValue({
        routing: { forceInherit: true },
      } as ReturnType<typeof loadConfig>);

      const toolInput: AgentInput = {
        description: 'Test task',
        prompt: 'Do something',
        subagent_type: 'oh-my-claudecode:executor',
        model: 'opus',
      };

      const result = processPreToolUse('Agent', toolInput);
      const modified = result.modifiedInput as AgentInput;

      expect(modified.model).toBeUndefined();
      expect(modified.prompt).toBe('Do something');
      expect(modified.subagent_type).toBe('oh-my-claudecode:executor');
    });

    it('strips model from lowercase agent calls when forceInherit is true', () => {
      mockedLoadConfig.mockReturnValue({
        routing: { forceInherit: true },
      } as ReturnType<typeof loadConfig>);

      const toolInput: AgentInput = {
        description: 'Test task',
        prompt: 'Do something',
        subagent_type: 'oh-my-claudecode:executor',
        model: 'opus',
      };

      const result = processPreToolUse('agent', toolInput);
      const modified = result.modifiedInput as AgentInput;

      expect(modified.model).toBeUndefined();
      expect(modified.subagent_type).toBe('oh-my-claudecode:executor');
    });

    it('does not strip model when forceInherit is false', () => {
      mockedLoadConfig.mockReturnValue({
        routing: { forceInherit: false },
      } as ReturnType<typeof loadConfig>);

      const toolInput: AgentInput = {
        description: 'Test task',
        prompt: 'Do something',
        subagent_type: 'oh-my-claudecode:executor',
        model: 'haiku',
      };

      const result = processPreToolUse('Task', toolInput);
      const modified = result.modifiedInput as AgentInput;

      // Should preserve the explicit model (enforceModel preserves explicit)
      expect(modified.model).toBe('haiku');
    });

    it('does not affect non-Task tool calls', () => {
      mockedLoadConfig.mockReturnValue({
        routing: { forceInherit: true },
      } as ReturnType<typeof loadConfig>);

      const toolInput = { command: 'ls -la' };
      const result = processPreToolUse('Bash', toolInput);

      expect(result.modifiedInput).toEqual(toolInput);
    });
  });
});
