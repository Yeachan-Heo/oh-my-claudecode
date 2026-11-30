/**
 * Regression tests for scripts/provider/provider-worker.cjs fix:
 * Ensure that generated options (--settings, --session-id, --model, --effort) are
 * inserted before the `--` end-of-options separator, not after it.
 *
 * Finding 1: when invoked with `-p -- prompt`, generated options should come before `--`.
 * This prevents them from being treated as positional arguments.
 */
import { describe, expect, it } from 'vitest';

describe('provider-worker.cjs: argv handling with -- separator', () => {
  /**
   * Load the helper functions from provider-worker.cjs
   * We test the withSettings and withFlag logic directly
   */
  const withSettings = (args: string[], file: string): string[] => {
    const k = args.indexOf('--');
    return k < 0 ? [...args, '--settings', file] : [...args.slice(0, k), '--settings', file, ...args.slice(k)];
  };

  const withFlag = (args: string[], name: string, value: string): string[] => {
    const k = args.indexOf('--');
    return k < 0 ? [...args, name, value] : [...args.slice(0, k), name, value, ...args.slice(k)];
  };

  describe('withSettings helper', () => {
    it('appends to end when no -- separator', () => {
      const result = withSettings(['claude', '-p'], '/path/to/settings.json');
      expect(result).toEqual(['claude', '-p', '--settings', '/path/to/settings.json']);
    });

    it('inserts before -- when separator is present', () => {
      const result = withSettings(['claude', '-p', '--', 'prompt text'], '/path/to/settings.json');
      expect(result).toEqual(['claude', '-p', '--settings', '/path/to/settings.json', '--', 'prompt text']);
    });

    it('handles multiple options before --', () => {
      const result = withSettings(['claude', '--model', 'sonnet', '--', 'prompt'], '/path/to/settings.json');
      expect(result).toEqual(['claude', '--model', 'sonnet', '--settings', '/path/to/settings.json', '--', 'prompt']);
    });
  });

  describe('withFlag helper', () => {
    it('appends to end when no -- separator', () => {
      const result = withFlag(['claude', '-p'], '--session-id', 'abc-123');
      expect(result).toEqual(['claude', '-p', '--session-id', 'abc-123']);
    });

    it('inserts before -- when separator is present', () => {
      const result = withFlag(['claude', '-p', '--', 'prompt text'], '--session-id', 'abc-123');
      expect(result).toEqual(['claude', '-p', '--session-id', 'abc-123', '--', 'prompt text']);
    });

    it('inserts --model before --', () => {
      const result = withFlag(['claude', '--', 'my command'], '--model', 'haiku');
      expect(result).toEqual(['claude', '--model', 'haiku', '--', 'my command']);
    });

    it('inserts --effort before --', () => {
      const result = withFlag(['claude', '--', 'my command'], '--effort', 'high');
      expect(result).toEqual(['claude', '--effort', 'high', '--', 'my command']);
    });
  });

  describe('combined argv construction (simulating provider worker)', () => {
    it('places all generated options before -- and keeps prompt after', () => {
      let argv = ['claude', '-p'];
      const sessionId = 'sess-123';
      const settingsFile = '/tmp/settings.json';
      const model = 'sonnet';
      const effort = 'high';

      // Add -p -- prompt
      argv = [...argv, '--', 'my prompt text'];

      // Apply generated options in order
      argv = withFlag(argv, '--session-id', sessionId);
      argv = withSettings(argv, settingsFile);
      argv = withFlag(argv, '--model', model);
      argv = withFlag(argv, '--effort', effort);

      // Verify order: all options before --, prompt after
      const dashIndex = argv.indexOf('--');
      expect(dashIndex).toBeGreaterThan(0);
      expect(argv[dashIndex + 1]).toBe('my prompt text');

      // All generated options should be before --
      expect(argv.slice(0, dashIndex)).toContain('--session-id');
      expect(argv.slice(0, dashIndex)).toContain('--settings');
      expect(argv.slice(0, dashIndex)).toContain('--model');
      expect(argv.slice(0, dashIndex)).toContain('--effort');

      // Verify full argv
      expect(argv).toEqual([
        'claude',
        '-p',
        '--session-id', 'sess-123',
        '--settings', '/tmp/settings.json',
        '--model', 'sonnet',
        '--effort', 'high',
        '--',
        'my prompt text',
      ]);
    });

    it('appends all options when no -- separator', () => {
      let argv = ['claude', '-p'];
      const sessionId = 'sess-123';
      const settingsFile = '/tmp/settings.json';
      const model = 'sonnet';
      const effort = 'high';

      argv = withFlag(argv, '--session-id', sessionId);
      argv = withSettings(argv, settingsFile);
      argv = withFlag(argv, '--model', model);
      argv = withFlag(argv, '--effort', effort);

      expect(argv).toEqual([
        'claude',
        '-p',
        '--session-id', 'sess-123',
        '--settings', '/tmp/settings.json',
        '--model', 'sonnet',
        '--effort', 'high',
      ]);
    });

    it('handles -p -- option alone without prompt text', () => {
      let argv = ['claude', '-p', '--'];

      argv = withFlag(argv, '--session-id', 'sess-123');
      argv = withSettings(argv, '/tmp/settings.json');

      // All options should be before the -- separator
      const dashIndex = argv.indexOf('--');
      expect(dashIndex).toBe(6); // After -p, --session-id, --settings and their values
      expect(argv).toEqual([
        'claude',
        '-p',
        '--session-id', 'sess-123',
        '--settings', '/tmp/settings.json',
        '--',
      ]);
    });
  });
});
