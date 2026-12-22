import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { sendSocketRequest } from '../socket-client.js';

interface ExecuteResponse {
  success: boolean;
  stdout: string;
  error?: { type: string; message: string };
}

interface InterruptResponse {
  status: string;
}

const bridgePath = new URL('../../../../bridge/gyoshu_bridge.py', import.meta.url).pathname;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Runs the real bridge process over its Unix socket. A mocked bridge cannot show that the
// running code stops while the session survives in the same process.
describe.skipIf(process.platform === 'win32')('python bridge interrupt (real bridge process)', () => {
  let tmpDir: string;
  let socketPath: string;
  let bridge: ChildProcess;

  const execute = (code: string) =>
    sendSocketRequest<ExecuteResponse>(socketPath, 'execute', { code, timeout: 60 }, 60000);

  /** Sends interrupt until a running execute answers it, or until the deadline passes. */
  async function interruptRunningCode(): Promise<InterruptResponse> {
    const deadline = Date.now() + 10000;
    for (;;) {
      const result = await sendSocketRequest<InterruptResponse>(socketPath, 'interrupt', {}, 5000);
      if (result.status !== 'idle' || Date.now() > deadline) return result;
      await sleep(50);
    }
  }

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omc-int-'));
    socketPath = path.join(tmpDir, 'bridge.sock');
    bridge = spawn('python3', [bridgePath, socketPath], { stdio: 'ignore' });

    const deadline = Date.now() + 15000;
    for (;;) {
      try {
        await sendSocketRequest(socketPath, 'ping', {}, 1000);
        return;
      } catch (error) {
        if (Date.now() > deadline) throw error;
        await sleep(100);
      }
    }
  }, 20000);

  afterAll(() => {
    bridge?.kill('SIGKILL');
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('stops a running loop, keeps session variables and the same bridge process', async () => {
    const pid = bridge.pid;
    expect((await execute('kept = 41')).success).toBe(true);

    const running = execute('while True:\n    pass');
    const interrupt = await interruptRunningCode();
    expect(interrupt.status).toBe('interrupted');

    const stopped = await running;
    expect(stopped.success).toBe(false);
    expect(stopped.error?.type).toBe('KeyboardInterrupt');

    expect(bridge.pid).toBe(pid);
    expect(bridge.exitCode).toBeNull();
    expect(bridge.signalCode).toBeNull();

    const after = await execute('print(kept + 1)');
    expect(after.success).toBe(true);
    expect(after.stdout.trim()).toBe('42');
  }, 30000);

  it('an interrupt with nothing running does not affect the next execute', async () => {
    const idle = await sendSocketRequest<InterruptResponse>(socketPath, 'interrupt', {}, 5000);
    expect(idle.status).toBe('idle');

    const result = await execute('total = 0\nfor i in range(300000):\n    total += i\nprint(total)');
    expect(result.success).toBe(true);
    expect(result.stdout.trim()).toBe('44999850000');
  }, 30000);
});
