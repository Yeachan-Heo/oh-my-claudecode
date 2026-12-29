import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { killBridgeWithEscalation } from '../bridge-manager.js';
import { SocketTimeoutError } from '../socket-client.js';
import { pythonReplHandler } from '../tool.js';

// The socket wait of an execute ran out, so the interrupt that follows is driven by these stubs.
const state = vi.hoisted(() => ({ socketRequest: vi.fn(), kill: vi.fn() }));
vi.mock('../socket-client.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../socket-client.js')>()),
  sendSocketRequest: state.socketRequest,
}));
vi.mock('../bridge-manager.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../bridge-manager.js')>()),
  ensureBridge: vi.fn(async () => ({ socketPath: '/unused.sock' })),
  spawnBridgeServer: vi.fn(async () => ({ socketPath: '/unused.sock' })),
  killBridgeWithEscalation: state.kill,
}));

let stateDir: string;
const savedStateDir = process.env.OMC_STATE_DIR;

const timeoutError = () => new SocketTimeoutError('Request timeout after 11000ms', 11000);

/** Runs an execute whose socket wait ran out before the bridge answered. */
const executeTimesOut = (sessionId: string) =>
  pythonReplHandler({
    action: 'execute',
    researchSessionID: sessionId,
    code: 'while True: pass',
    executionTimeout: 1000,
    queueTimeout: 5_000,
  });

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), 'omc-execute-timeout-state-'));
  process.env.OMC_STATE_DIR = stateDir;
  state.socketRequest.mockReset();
  state.kill.mockReset();
  state.kill.mockResolvedValue({ terminated: true, terminatedBy: 'SIGKILL', terminationTimeMs: 12 });
});

afterEach(() => {
  if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
  else process.env.OMC_STATE_DIR = savedStateDir;
  vi.restoreAllMocks();
  rmSync(stateDir, { recursive: true, force: true });
});

describe('python_repl execute whose socket wait ran out', () => {
  it('interrupts the code and keeps the variables when the interrupt succeeds', async () => {
    state.socketRequest.mockRejectedValueOnce(timeoutError()).mockResolvedValueOnce({ status: 'interrupted' });

    const output = await executeTimesOut('timeout-interrupted');

    expect(output).toContain('=== Execution Timeout ===');
    expect(output).toContain('The code was interrupted. The variables of this session are kept.');
    expect(output).not.toContain('killed');
    expect(state.socketRequest.mock.calls[1][1]).toBe('interrupt');
    expect(killBridgeWithEscalation).not.toHaveBeenCalled();
  });

  it('kills the bridge and reports the variables as lost when the bridge does not answer the interrupt', async () => {
    state.socketRequest.mockRejectedValueOnce(timeoutError()).mockRejectedValueOnce(timeoutError());

    const output = await executeTimesOut('timeout-unanswered');

    expect(killBridgeWithEscalation).toHaveBeenCalledWith('timeout-unanswered', { gracePeriodMs: 5000 });
    expect(output).toContain('The bridge did not stop the code, so it was killed.');
    expect(output).toContain('The variables of this session are lost');
    expect(output).toContain('Interrupt request failed: Request timeout after 11000ms');
    expect(output).not.toContain('kept');
  });

  it('reports that the code had already finished when the interrupt finds nothing running', async () => {
    state.socketRequest.mockRejectedValueOnce(timeoutError()).mockResolvedValueOnce({ status: 'idle' });

    const output = await executeTimesOut('timeout-finished');

    expect(output).toContain(
      'The code had already finished before the interrupt. The variables of this session are kept.',
    );
    expect(killBridgeWithEscalation).not.toHaveBeenCalled();
  });

  it('shows the message of an interrupt request that fails, then kills the bridge', async () => {
    state.socketRequest
      .mockRejectedValueOnce(timeoutError())
      .mockRejectedValueOnce(new Error('socket reset by peer'));

    const output = await executeTimesOut('timeout-request-failed');

    expect(output).toContain('Interrupt request failed: socket reset by peer');
    expect(output).toContain('The bridge did not stop the code, so it was killed.');
  });

  it('shows the message of an interrupt that throws while escalating', async () => {
    state.socketRequest.mockRejectedValueOnce(timeoutError()).mockRejectedValueOnce(timeoutError());
    state.kill.mockRejectedValueOnce(new Error('cannot signal bridge process'));

    const output = await executeTimesOut('timeout-escalation-throws');

    expect(output).toContain('Interrupt failed: cannot signal bridge process');
    expect(output).toContain('The state of the bridge is unknown.');
    expect(output).not.toContain('running in the background');
  });

  it('accepts the next execute in the same session after the timeout', async () => {
    state.socketRequest
      .mockRejectedValueOnce(timeoutError())
      .mockResolvedValueOnce({ status: 'interrupted' })
      .mockResolvedValueOnce({
        success: true,
        stdout: 'after timeout\n',
        stderr: '',
        markers: [],
        artifacts: [],
        timing: { started_at: '2026-12-26T00:00:00Z', duration_ms: 5 },
        memory: { rss_mb: 1, vms_mb: 2 },
      });

    await executeTimesOut('timeout-then-execute');
    const output = await pythonReplHandler({
      action: 'execute',
      researchSessionID: 'timeout-then-execute',
      code: 'print("after timeout")',
      queueTimeout: 5_000,
    });

    expect(output).toContain('after timeout');
    expect(output).not.toContain('Session Busy');
    expect(state.socketRequest.mock.calls[2][1]).toBe('execute');
  });
});
