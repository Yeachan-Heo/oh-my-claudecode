import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { EventEmitter } from 'events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runIsolatedClaude } from '../isolated-claude.js';

vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  spawn: vi.fn(),
}));

/** A child that answers "answer" and exits 0 once the listeners are attached. Nothing is started. */
function answeringChild(): ChildProcessWithoutNullStreams {
  const child = Object.assign(new EventEmitter(), {
    pid: 4321,
    stdin: Object.assign(new EventEmitter(), { end: vi.fn() }),
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    kill: vi.fn(),
  });
  setImmediate(() => {
    child.stdout.emit('data', Buffer.from('answer'));
    child.emit('close', 0, null);
  });
  return child as unknown as ChildProcessWithoutNullStreams;
}

describe('runIsolatedClaude on a faked win32 platform', () => {
  const COMSPEC = 'C:\\Windows\\System32\\cmd.exe';
  const SYSTEM_PROMPT = 'First line of the rules.\nSecond line of the rules.';
  const saved: Record<string, string | undefined> = {};
  let root: string;
  let originalPlatform: PropertyDescriptor | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-isolated-win-'));
    for (const key of ['HOME', 'TMPDIR', 'COMSPEC']) saved[key] = process.env[key];
    process.env.HOME = join(root, 'home');
    process.env.TMPDIR = root;
    process.env.COMSPEC = COMSPEC;
    originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { configurable: true, value: 'win32' });
  });

  afterEach(() => {
    if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    vi.mocked(spawn).mockReset();
    rmSync(root, { recursive: true, force: true });
  });

  it('starts claude through COMSPEC, with the system prompt in a file that goes with the run directory', async () => {
    const launches: Array<{ command: string; args: string[] }> = [];
    // Read while the process would be running: the prompt file must already be there.
    const seen: { promptFile?: string; promptText?: string } = {};
    vi.mocked(spawn).mockImplementation(((command: string, args: string[]) => {
      launches.push({ command, args });
      seen.promptFile = /--system-prompt-file (\S+)/.exec(args[3] ?? '')?.[1];
      if (seen.promptFile !== undefined) seen.promptText = readFileSync(seen.promptFile, 'utf8');
      return answeringChild();
    }) as unknown as typeof spawn);

    const answer = await runIsolatedClaude({ systemPrompt: SYSTEM_PROMPT, model: 'haiku', input: 'notes please' });

    expect(answer).toBe('answer');
    expect(launches).toHaveLength(1);
    expect(launches[0].command).toBe(COMSPEC);
    expect(launches[0].args.slice(0, 3)).toEqual(['/d', '/s', '/c']);
    expect(launches[0].args[3].startsWith('claude -p ')).toBe(true);
    expect(launches[0].args[3]).not.toContain('First line of the rules.');
    expect(seen.promptText).toBe(SYSTEM_PROMPT);
    expect(dirname(seen.promptFile ?? '').startsWith(root)).toBe(true);
    expect(existsSync(seen.promptFile ?? '')).toBe(false);
  });
});
