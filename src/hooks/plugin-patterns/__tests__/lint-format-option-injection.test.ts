/**
 * Plugin Patterns - lintFile and formatFile refuse option-like paths
 *
 * A path that starts with a dash must be rejected before any tool is spawned,
 * so it can never be read as a tool option (for example --config=...).
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const childProcess = vi.hoisted(() => ({
  execFileSync: vi.fn(),
  spawnSync: vi.fn(),
}));

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    execFileSync: childProcess.execFileSync,
    spawnSync: childProcess.spawnSync,
  };
});

import { formatFile, lintFile } from '../index.js';

describe('lintFile and formatFile with option-like paths', () => {
  beforeEach(() => {
    childProcess.execFileSync.mockReset();
    childProcess.spawnSync.mockReset();
    // Report every tool as installed, so a missing check cannot hide a spawn.
    childProcess.spawnSync.mockReturnValue({ status: 0 });
  });

  it.each(['--config=/tmp/evil.js', '-file.ts'])('lintFile refuses %s without spawning the linter', (filePath) => {
    const result = lintFile(filePath);

    expect(result.success).toBe(false);
    expect(result.message).toContain('Invalid file path');
    expect(childProcess.spawnSync).not.toHaveBeenCalled();
    expect(childProcess.execFileSync).not.toHaveBeenCalled();
  });

  it.each(['--plugin=/tmp/evil.js', '-file.ts'])('formatFile refuses %s without spawning the formatter', (filePath) => {
    const result = formatFile(filePath);

    expect(result.success).toBe(false);
    expect(result.message).toContain('Invalid file path');
    expect(childProcess.spawnSync).not.toHaveBeenCalled();
    expect(childProcess.execFileSync).not.toHaveBeenCalled();
  });

  it('still spawns the linter for a normal relative path', () => {
    const result = lintFile('src/file.ts');

    expect(result.success).toBe(true);
    expect(childProcess.execFileSync).toHaveBeenCalledWith(
      'eslint',
      ['--fix', 'src/file.ts'],
      expect.any(Object),
    );
  });
});
