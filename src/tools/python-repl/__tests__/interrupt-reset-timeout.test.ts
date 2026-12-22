import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { ensureBridge } from '../bridge-manager.js';
import { getRuntimeDir } from '../paths.js';
import { SessionLock } from '../session-lock.js';
import { pythonReplHandler, pythonReplSchema } from '../tool.js';

// ensureBridge must never run for interrupt or for reset without a bridge. The mock
// throws instead of spawning, so a regression fails the assertion without leaving a process behind.
vi.mock('../bridge-manager.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../bridge-manager.js')>();
  return {
    ...actual,
    ensureBridge: vi.fn(async () => {
      throw new Error('ensureBridge must not run here');
    }),
  };
});

describe('python_repl interrupt, reset and executionTimeout', () => {
  let tmpRuntimeRoot: string;
  let originalXdgRuntimeDir: string | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    originalXdgRuntimeDir = process.env.XDG_RUNTIME_DIR;
    tmpRuntimeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'omc-repl-interrupt-'));
    fs.chmodSync(tmpRuntimeRoot, 0o700);
    process.env.XDG_RUNTIME_DIR = tmpRuntimeRoot;
    fs.mkdirSync(getRuntimeDir(), { recursive: true });
  });

  afterEach(() => {
    if (originalXdgRuntimeDir === undefined) {
      delete process.env.XDG_RUNTIME_DIR;
    } else {
      process.env.XDG_RUNTIME_DIR = originalXdgRuntimeDir;
    }
    fs.rmSync(tmpRuntimeRoot, { recursive: true, force: true });
  });

  it('rejects an executionTimeout whose socket wait overflows the 32-bit setTimeout limit', () => {
    const base = { action: 'execute', researchSessionID: 's1', code: 'print(1)' };

    expect(pythonReplSchema.safeParse({ ...base, executionTimeout: 2147480000 }).success).toBe(false);
    expect(pythonReplSchema.safeParse({ ...base, executionTimeout: 2147473647 }).success).toBe(true);
    expect(pythonReplSchema.safeParse(base).success).toBe(true);
  });

  it('interrupt does not queue behind the session lock held by a running execute', async () => {
    const sessionId = 'busy-session';
    const lock = new SessionLock(sessionId);
    await lock.acquire();

    try {
      const output = await pythonReplHandler({
        action: 'interrupt',
        researchSessionID: sessionId,
        queueTimeout: 500,
      });

      expect(output).toContain('Status: idle');
      expect(output).not.toContain('Session Busy');
    } finally {
      await lock.release();
    }
    expect(ensureBridge).not.toHaveBeenCalled();
  });

  it('interrupt on a session with no bridge reports idle and spawns nothing', async () => {
    const output = await pythonReplHandler({
      action: 'interrupt',
      researchSessionID: 'idle-session',
    });

    expect(output).toContain('Status: idle');
    expect(output).not.toContain('Bridge Startup Failed');
    expect(ensureBridge).not.toHaveBeenCalled();
  });

  it('reset on a session with no bridge reports idle and spawns nothing', async () => {
    const output = await pythonReplHandler({
      action: 'reset',
      researchSessionID: 'idle-session',
    });

    expect(output).toContain('Status: idle');
    expect(output).not.toContain('Bridge Startup Failed');
    expect(ensureBridge).not.toHaveBeenCalled();
  });
});
