import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { boardCommand } from '../commands/board.js';

let root: string;
let project: string;
let subdir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-board-subdir-'));
  project = join(root, 'project');
  subdir = join(project, 'src', 'deep');
  mkdirSync(subdir, { recursive: true });
  // HOME and the state dir point into the temporary tree, so no real user state is read or written.
  vi.stubEnv('HOME', join(root, 'home'));
  vi.stubEnv('USERPROFILE', join(root, 'home'));
  vi.stubEnv('OMC_STATE_DIR', '');
  execFileSync('git', ['init', '--quiet'], { cwd: project, stdio: 'pipe', windowsHide: true });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.exitCode = undefined;
  rmSync(root, { recursive: true, force: true });
});

/** Runs `omc board <args>` in-process as if started in `cwd`; returns what it printed to stdout. */
async function board(cwd: string, args: string[]): Promise<string> {
  const printed: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...parts: unknown[]) => {
    printed.push(parts.map(String).join(' '));
  });
  const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(cwd);
  try {
    await boardCommand().parseAsync(['node', 'omc-board', ...args], { from: 'node' });
  } finally {
    cwdSpy.mockRestore();
    log.mockRestore();
  }
  return printed.join('\n');
}

function subjectsOf(output: string): string[] {
  return (JSON.parse(output) as Array<{ subject: string }>).map((task) => task.subject);
}

describe('omc board from a subdirectory of a repository', () => {
  it('a task added in a subdirectory is listed from the repository root', async () => {
    await board(subdir, ['add', 'added deep', '--json']);

    expect(subjectsOf(await board(project, ['list', '--json']))).toEqual(['added deep']);
  });

  it('a task added at the repository root is listed from a subdirectory', async () => {
    await board(project, ['add', 'added at root', '--json']);

    expect(subjectsOf(await board(subdir, ['list', '--json']))).toEqual(['added at root']);
  });
});
