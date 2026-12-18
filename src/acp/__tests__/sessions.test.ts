import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { projectWithAlias, runAcp, useAcpEnv } from './support.js';

/** Polls until the project's session list has the label in the given status. */
async function waitForStatus(cwd: string, label: string, status: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const lines = await runAcp(['sessions', '--cwd', cwd]);
    if (lines.some((line) => line.includes(`\t${status}\t${label}\t`))) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`session ${label} did not reach ${status}`);
}

describe('omc acp spawn, sessions, steer and cancel (end to end through the stub agent)', () => {
  useAcpEnv();

  it('resumes a v1 agent that advertises loadSession with session/load on the same agent session', async () => {
    const { cwd, log } = projectWithAlias(['--mode', 'pong']);
    await runAcp(['spawn', 'stub', '--cwd', cwd, '--task', 'ping', '--mode', 'session', '--label', 'demo']);
    const reply = await runAcp(['spawn', '--cwd', cwd, '--task', 'again', '--resume', 'demo']);

    expect(reply).toEqual(['pong']);
    const record = await runAcp(['status', 'demo', '--cwd', cwd]);
    expect(record.join('\n')).toContain('"status": "idle"');
    const events = readFileSync(log, 'utf8');
    expect(events).toMatch(/^load agent-s1$/m);
    expect(events).toContain('prompt again');
  });

  it('resumes a v2 agent with session/resume', async () => {
    const { cwd, log } = projectWithAlias(['--proto', '2', '--mode', 'pong']);
    await runAcp(['spawn', 'stub', '--cwd', cwd, '--task', 'ping', '--mode', 'session', '--label', 'demo']);
    await runAcp(['spawn', '--cwd', cwd, '--task', 'again', '--resume', 'demo']);

    expect(readFileSync(log, 'utf8')).toMatch(/^resume agent-s1$/m);
  });

  it('fails a resume on a v1 agent without loadSession and starts no new turn', async () => {
    const { cwd, log } = projectWithAlias(['--mode', 'pong', '--no-load']);
    await runAcp(['spawn', 'stub', '--cwd', cwd, '--task', 'ping', '--mode', 'session', '--label', 'demo']);

    await expect(runAcp(['spawn', '--cwd', cwd, '--task', 'again', '--resume', 'demo'])).rejects.toThrow(
      'ACP_RESUME_UNSUPPORTED',
    );
    expect(readFileSync(log, 'utf8')).not.toContain('prompt again');
  });

  it('queues a steer sent during a turn and sends it as the next prompt of the session', async () => {
    const { cwd, log } = projectWithAlias(['--mode', 'pong', '--delay-ms', '2000']);
    const turn = runAcp(['spawn', 'stub', '--cwd', cwd, '--task', 'ping', '--mode', 'session', '--label', 'demo']);
    await waitForStatus(cwd, 'demo', 'running');
    await runAcp(['steer', 'demo', '--cwd', cwd, '--message', 'do X']);
    await turn;

    expect(readFileSync(log, 'utf8')).toMatch(/^prompt do X$/m);
  }, 20_000);

  it('cancel ends a turn at once with exit code 130 and answers a held permission request as cancelled', async () => {
    const { cwd, log } = projectWithAlias(['--mode', 'block', '--kind', 'edit'], { permissions: 'ask' });
    const turn = runAcp(['spawn', 'stub', '--cwd', cwd, '--task', 'ping', '--mode', 'session', '--label', 'demo']);
    await waitForStatus(cwd, 'demo', 'running');
    const cancelledAt = Date.now();
    await runAcp(['cancel', 'demo', '--cwd', cwd]);
    await turn;

    expect(Date.now() - cancelledAt).toBeLessThan(1500);
    expect(process.exitCode).toBe(130);
    const events = readFileSync(log, 'utf8');
    expect(events).toContain('cancel\n');
    expect(events).toContain('permission {"outcome":"cancelled"}');
  }, 20_000);

  it('cancel ends a turn the adapter does not answer after the grace period', async () => {
    const { cwd } = projectWithAlias(['--mode', 'pong', '--delay-ms', '5000']);
    const turn = runAcp(['spawn', 'stub', '--cwd', cwd, '--task', 'ping', '--mode', 'session', '--label', 'demo']);
    await waitForStatus(cwd, 'demo', 'running');
    const cancelledAt = Date.now();
    await runAcp(['cancel', 'demo', '--cwd', cwd]);
    await turn;

    expect(Date.now() - cancelledAt).toBeLessThan(2500);
    expect(process.exitCode).toBe(130);
  }, 20_000);

  it('a target that names no session fails with Unable to resolve session target', async () => {
    const { cwd } = projectWithAlias(['--mode', 'pong']);

    await expect(runAcp(['status', 'nope', '--cwd', cwd])).rejects.toThrow('Unable to resolve session target');
  });

  it('close keeps the record and a closed session cannot be resumed', async () => {
    const { cwd } = projectWithAlias(['--mode', 'pong']);
    await runAcp(['spawn', 'stub', '--cwd', cwd, '--task', 'ping', '--mode', 'session', '--label', 'demo']);
    await runAcp(['close', 'demo', '--cwd', cwd]);

    await expect(runAcp(['spawn', '--cwd', cwd, '--task', 'again', '--resume', 'demo'])).rejects.toThrow(
      'ACP_SESSION_CLOSED',
    );
  });

  it('steer with no running turn fails with ACP_SESSION_IDLE', async () => {
    const { cwd } = projectWithAlias(['--mode', 'pong']);
    await runAcp(['spawn', 'stub', '--cwd', cwd, '--task', 'ping', '--mode', 'session', '--label', 'demo']);

    await expect(runAcp(['steer', 'demo', '--cwd', cwd, '--message', 'late'])).rejects.toThrow('has no running turn');
  });
});
