import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock dependencies
vi.mock('../../../features/auto-update.js', () => ({
  getOMCConfig: vi.fn(() => ({ silentAutoUpdate: false })),
}));

import {
  getBeadsInstructions,
  getBeadsContextConfig,
  buildBeadsContext,
  registerBeadsContext,
  clearBeadsContext,
  BEADS_INSTRUCTIONS,
  BEADS_RUST_INSTRUCTIONS,
} from '../index.js';
import { getOMCConfig } from '../../../features/auto-update.js';
import { contextCollector } from '../../../features/context-injector/index.js';

const mockGetOMCConfig = vi.mocked(getOMCConfig);

describe('beads-context', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetOMCConfig.mockReturnValue({ silentAutoUpdate: false });
  });

  describe('getBeadsInstructions', () => {
    it('should return beads instructions for beads tool', () => {
      const result = getBeadsInstructions('beads');
      expect(result).toBe(BEADS_INSTRUCTIONS);
      expect(result).toContain('bd');
      expect(result).toContain('Task Management: Beads');
    });

    it('should return beads-rust instructions for beads-rust tool', () => {
      const result = getBeadsInstructions('beads-rust');
      expect(result).toBe(BEADS_RUST_INSTRUCTIONS);
      expect(result).toContain('br');
      expect(result).toContain('Task Management: Beads-Rust');
    });
  });

  describe('getBeadsContextConfig', () => {
    it('should return defaults when no config', () => {
      mockGetOMCConfig.mockReturnValue({ silentAutoUpdate: false });
      const config = getBeadsContextConfig();
      expect(config).toEqual({
        taskTool: 'builtin',
        injectInstructions: true,
        useMcp: false,
      });
    });

    it('should read taskTool from config', () => {
      mockGetOMCConfig.mockReturnValue({
        silentAutoUpdate: false,
        taskTool: 'beads',
      });
      const config = getBeadsContextConfig();
      expect(config.taskTool).toBe('beads');
    });

    it('should read taskToolConfig from config', () => {
      mockGetOMCConfig.mockReturnValue({
        silentAutoUpdate: false,
        taskTool: 'beads-rust',
        taskToolConfig: {
          injectInstructions: false,
          useMcp: true,
        },
      });
      const config = getBeadsContextConfig();
      expect(config).toEqual({
        taskTool: 'beads-rust',
        injectInstructions: false,
        useMcp: true,
      });
    });

    it('should read a parsed config passed in', () => {
      const config = getBeadsContextConfig({ taskTool: 'beads', taskToolConfig: { injectInstructions: false } });
      expect(config).toEqual({ taskTool: 'beads', injectInstructions: false, useMcp: false });
      expect(mockGetOMCConfig).not.toHaveBeenCalled();
    });
  });

  describe('buildBeadsContext', () => {
    const ok = (context: string) => () => ({ ok: true as const, context });
    const failed = () => ({ ok: false as const, reason: 'bd is not on PATH' });
    const config = (taskTool: 'builtin' | 'beads' | 'beads-rust' | 'invalid', injectInstructions = true) =>
      ({ taskTool, injectInstructions, useMcp: false }) as any;

    it('should return null and not run bd prime when taskTool is builtin', () => {
      const runPrime = vi.fn(ok('PRIME'));
      expect(buildBeadsContext(config('builtin'), runPrime)).toBeNull();
      expect(runPrime).not.toHaveBeenCalled();
    });

    it('should return null when injectInstructions is false', () => {
      const runPrime = vi.fn(ok('PRIME'));
      expect(buildBeadsContext(config('beads', false), runPrime)).toBeNull();
      expect(runPrime).not.toHaveBeenCalled();
    });

    it('should return the bd prime output for beads tool', () => {
      const runPrime = vi.fn(ok('PRIME'));
      expect(buildBeadsContext(config('beads'), runPrime)).toBe('PRIME');
      expect(runPrime).toHaveBeenCalledTimes(1);
    });

    it('should return the static instructions and the reason when bd prime fails', () => {
      expect(buildBeadsContext(config('beads'), failed)).toBe(`${BEADS_INSTRUCTIONS}\n\nbd unavailable: bd is not on PATH`);
    });

    it('should return beads-rust instructions without running bd prime', () => {
      const runPrime = vi.fn(ok('PRIME'));
      expect(buildBeadsContext(config('beads-rust'), runPrime)).toBe(BEADS_RUST_INSTRUCTIONS);
      expect(runPrime).not.toHaveBeenCalled();
    });

    it('should return null for an invalid taskTool value', () => {
      const runPrime = vi.fn(ok('PRIME'));
      expect(buildBeadsContext(config('invalid'), runPrime)).toBeNull();
      expect(runPrime).not.toHaveBeenCalled();
    });
  });

  describe('constants', () => {
    const instructionContracts = [
      {
        instructions: BEADS_INSTRUCTIONS,
        commands: [
          'bd create "title"',
          'bd list',
          'bd show <id>',
          'bd close <id>',
          'bd dep add <id> <depends-on-id>',
          'Add a dependency: <id> depends on <depends-on-id>',
          'bd update abc123 --status in_progress',
          'bd close abc123',
        ],
        invalidCommands: [
          /`bd\s+update\s+[^`\n]*\s--status\s+done`/,
          /`bd\s+deps\b[^`\n]*`/,
          /`bd\s+dep(?:s)?\b[^`\n]*\s--add\b[^`\n]*`/,
        ],
      },
      {
        instructions: BEADS_RUST_INSTRUCTIONS,
        commands: [
          'br create "title"',
          'br list',
          'br show <id>',
          'br close <id>',
          'br dep add <id> <depends-on-id>',
          'Add a dependency: <id> depends on <depends-on-id>',
          'br update abc123 --status in_progress',
          'br close abc123',
        ],
        invalidCommands: [
          /`br\s+update\s+[^`\n]*\s--status\s+done`/,
          /`br\s+deps\b[^`\n]*`/,
          /`br\s+dep(?:s)?\b[^`\n]*\s--add\b[^`\n]*`/,
        ],
      },
    ];

    it.each(instructionContracts)(
      'contains valid exact commands and rejects obsolete syntax',
      ({ instructions, commands, invalidCommands }) => {
        for (const command of commands) {
          expect(instructions).toContain(command);
        }
        for (const invalidCommand of invalidCommands) {
          expect(instructions).not.toMatch(invalidCommand);
        }
      },
    );
  });

  describe('registerBeadsContext and clearBeadsContext', () => {
    it('injects the instructions of the configured tool for the session, and clears them', () => {
      mockGetOMCConfig.mockReturnValue({ silentAutoUpdate: false, taskTool: 'beads' });

      expect(registerBeadsContext('beads-reg-session')).toBe(true);
      expect(contextCollector.getEntryCount('beads-reg-session')).toBe(1);

      clearBeadsContext('beads-reg-session');
      expect(contextCollector.getEntryCount('beads-reg-session')).toBe(0);
    });

    it('injects nothing for the builtin tool', () => {
      mockGetOMCConfig.mockReturnValue({ silentAutoUpdate: false, taskTool: 'builtin' });

      expect(registerBeadsContext('beads-builtin-session')).toBe(false);
      expect(contextCollector.getEntryCount('beads-builtin-session')).toBe(0);
    });
  });
});
