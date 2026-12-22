/**
 * A python_repl call that runs as an MCP task is cancelled through its abort signal. These cases run the real bridge,
 * so they run on Unix only, where the bridge serves a Unix socket.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import { tmpdir } from 'os';
import * as path from 'path';

import { findLiveBridge, killBridgeWithEscalation } from '../bridge-manager.js';
import { getBridgeSocketPath } from '../paths.js';
import { pythonReplHandler } from '../tool.js';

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
    // Never ends on its own, and runs past the 5 s an interrupt waits before it escalates to signals. An interrupt sent
    // for the queued call would stop it, and the race below would see it finish.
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
      const outcome = await Promise.race([running.then(() => 'finished'), sleep(6000).then(() => 'still running')]);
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
});
