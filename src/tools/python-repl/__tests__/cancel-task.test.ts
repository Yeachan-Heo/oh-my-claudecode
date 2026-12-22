/**
 * A python_repl call that runs as an MCP task is cancelled through its abort signal. These cases run the real bridge,
 * so they run on Unix only, where the bridge serves a Unix socket.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import { tmpdir } from 'os';
import * as path from 'path';

import { findLiveBridge, killBridgeWithEscalation } from '../bridge-manager.js';
import { getBridgeSocketPath } from '../paths.js';
import { pythonReplHandler } from '../tool.js';

// Records when a bridge starts and when an interrupt escalation ends. A test can hold the end back after the real
// escalation returns, so a call that starts before the interrupt has finished is seen before 'interrupt-end'.
const events = vi.hoisted(() => [] as string[]);
const hold = vi.hoisted(() => ({ afterEscalationMs: 0 }));

vi.mock('../bridge-manager.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../bridge-manager.js')>();
  return {
    ...actual,
    ensureBridge: (...args: Parameters<typeof actual.ensureBridge>) => {
      events.push('bridge-start');
      return actual.ensureBridge(...args);
    },
    killBridgeWithEscalation: async (...args: Parameters<typeof actual.killBridgeWithEscalation>) => {
      events.push('interrupt-start');
      const result = await actual.killBridgeWithEscalation(...args);
      if (hold.afterEscalationMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, hold.afterEscalationMs));
      }
      events.push('interrupt-end');
      return result;
    },
  };
});

const itUnixSocket = it.skipIf(process.platform === 'win32');

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('python_repl calls cancelled through their signal', () => {
  let runtimeRoot: string;
  let originalXdgRuntimeDir: string | undefined;
  const sessions: string[] = [];

  beforeEach(() => {
    originalXdgRuntimeDir = process.env.XDG_RUNTIME_DIR;
    // The bridge socket path must fit sun_path (108 bytes), so the runtime root goes in tmpdir(), not under the long test HOME.
    runtimeRoot = fs.mkdtempSync(path.join(tmpdir(), 'omc-cancel-xdg-'));
    fs.chmodSync(runtimeRoot, 0o700);
    process.env.XDG_RUNTIME_DIR = runtimeRoot;
  });

  afterEach(async () => {
    for (const sessionId of sessions.splice(0)) {
      await killBridgeWithEscalation(sessionId, { gracePeriodMs: 200, sigtermGraceMs: 200, finalWaitMs: 200 }).catch(
        () => undefined,
      );
    }
    if (originalXdgRuntimeDir === undefined) {
      delete process.env.XDG_RUNTIME_DIR;
    } else {
      process.env.XDG_RUNTIME_DIR = originalXdgRuntimeDir;
    }
    fs.rmSync(runtimeRoot, { recursive: true, force: true });
  });

  /** Waits until the session has a bridge, which means its first call holds the session lock. */
  async function waitForBridge(sessionId: string): Promise<void> {
    for (let i = 0; i < 300; i++) {
      if (await findLiveBridge(sessionId)) return;
      await sleep(100);
    }
    throw new Error(`no bridge for ${sessionId}`);
  }

  /** The bridge socket path must be shorter than the 108 bytes of sun_path, the NUL terminator included. */
  function expectSocketPathFits(sessionId: string): void {
    expect(Buffer.byteLength(getBridgeSocketPath(sessionId))).toBeLessThan(108);
  }

  itUnixSocket('a cancelled call that waits for the lock returns cancelled and leaves the running execute alone', async () => {
    const sessionId = 'cancel-queued';
    sessions.push(sessionId);
    expectSocketPathFits(sessionId);
    const runController = new AbortController();
    // Never ends on its own. An interrupt sent for the queued call would stop it only after the whole escalation, which
    // reaches SIGKILL at 12.5 s (5 s socket wait, 5 s SIGINT, 2.5 s SIGTERM), so the 15 s window below would see it finish.
    const running = pythonReplHandler(
      { action: 'execute', researchSessionID: sessionId, code: 'while True: pass' },
      { signal: runController.signal },
    );
    let runOutput: string | undefined;
    try {
      await waitForBridge(sessionId);

      const controller = new AbortController();
      const queued = pythonReplHandler(
        { action: 'execute', researchSessionID: sessionId, code: 'print(1)' },
        { signal: controller.signal },
      );
      await sleep(200);
      controller.abort();

      expect(await queued).toContain('Status: cancelled');
      const outcome = await Promise.race([running.then(() => 'finished'), sleep(15000).then(() => 'still running')]);
      expect(outcome).toBe('still running');
    } finally {
      runController.abort();
      runOutput = await running.catch(() => undefined);
    }
    expect(runOutput).toContain('Status: cancelled');
  }, 90_000);

  itUnixSocket('a call cancelled before it takes the session starts no bridge and runs no code', async () => {
    const sessionId = 'cancel-before-start';
    sessions.push(sessionId);
    const controller = new AbortController();
    controller.abort();

    const output = await pythonReplHandler(
      { action: 'execute', researchSessionID: sessionId, code: 'marker = 1' },
      { signal: controller.signal },
    );

    expect(output).toContain('Status: cancelled');
    expect(await findLiveBridge(sessionId)).toBeNull();
  });

  itUnixSocket('a cancel of a running execute stops its bridge, so the next call starts without the old variables', async () => {
    const sessionId = 'cancel-running';
    sessions.push(sessionId);
    expectSocketPathFits(sessionId);
    await pythonReplHandler({ action: 'execute', researchSessionID: sessionId, code: 'kept = 41' });

    const controller = new AbortController();
    const running = pythonReplHandler(
      { action: 'execute', researchSessionID: sessionId, code: 'while True: pass' },
      { signal: controller.signal },
    );
    await sleep(1000);
    controller.abort();

    expect(await running).toContain('Status: cancelled');
    const next = await pythonReplHandler({
      action: 'execute',
      researchSessionID: sessionId,
      code: "try:\n  kept\n  print('kept present')\nexcept NameError:\n  print('kept absent')",
    });
    expect(next).toContain('kept absent');
  }, 90_000);

  itUnixSocket('a call that starts after a cancel waits for the interrupt to finish', async () => {
    const sessionId = 'cancel-interrupt-wait';
    sessions.push(sessionId);
    expectSocketPathFits(sessionId);
    events.length = 0;
    hold.afterEscalationMs = 1000;
    try {
      const controller = new AbortController();
      const running = pythonReplHandler(
        { action: 'execute', researchSessionID: sessionId, code: 'while True: pass' },
        { signal: controller.signal },
      );
      await waitForBridge(sessionId);
      await sleep(1000);
      controller.abort();

      expect(await running).toContain('Status: cancelled');
      const next = await pythonReplHandler({
        action: 'execute',
        researchSessionID: sessionId,
        code: "print('after-cancel')",
      });

      expect(next).toContain('after-cancel');
      const interruptEnd = events.indexOf('interrupt-end');
      expect(interruptEnd).toBeGreaterThan(-1);
      expect(events.lastIndexOf('bridge-start')).toBeGreaterThan(interruptEnd);
    } finally {
      hold.afterEscalationMs = 0;
    }
  }, 90_000);
});
