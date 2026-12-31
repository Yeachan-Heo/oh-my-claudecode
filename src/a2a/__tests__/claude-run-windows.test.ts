import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { spawn } = vi.hoisted(() => ({ spawn: vi.fn() }));

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn,
}));

import { runClaude } from '../claude-run.js';

const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'a2a-claude-win-'));
  // npm installs claude as claude.cmd, which names its package script relative to its own directory.
  mkdirSync(join(root, 'node_modules', 'claude-code'), { recursive: true });
  writeFileSync(join(root, 'node_modules', 'claude-code', 'cli.js'), '');
  writeFileSync(join(root, 'claude.cmd'), '@ECHO off\r\n"%~dp0\\node_modules\\claude-code\\cli.js" %*\r\n');
  Object.defineProperty(process, 'platform', { value: 'win32' });
  spawn.mockReset();
  spawn.mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), {
      stdin: { on: () => {}, end: () => {} },
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    });
    setImmediate(() => child.emit('close', 0, null));
    return child;
  });
});

afterEach(() => {
  if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
  rmSync(root, { recursive: true, force: true });
});

describe('runClaude on Windows', () => {
  it('starts claude.cmd through node and the script it names, not through spawn of claude', async () => {
    const result = await runClaude({
      args: ['-p', '--model', 'x'],
      env: { PATH: root, HOME: join(root, 'home') },
      input: '',
      timeoutMs: 10_000,
    });
    expect(result.code).toBe(0);
    expect(spawn).toHaveBeenCalledTimes(1);
    const [file, args] = spawn.mock.calls[0];
    expect(file).toBe(process.execPath);
    expect(args).toEqual([join(root, 'node_modules', 'claude-code', 'cli.js'), '-p', '--model', 'x']);
  });
});
