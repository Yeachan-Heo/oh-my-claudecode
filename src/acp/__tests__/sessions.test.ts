import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { getProcessStartIdentitySync } from '../../platform/process-utils.js';
import { resolveSessionTarget, saveSession } from '../registry.js';
import { projectWithAlias, runAcp, useAcpEnv } from './support.js';

/** Polls until the stub has logged the line: the adapter has the prompt (or has asked for permission), not merely a running record. */
async function waitForLog(log: string, line: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (existsSync(log) && readFileSync(log, 'utf8').includes(line)) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`the stub did not log "${line}"`);
}

const OLD = '2000-01-01T00:00:00.000Z';

/** A pid of a process that has exited, so nothing owns it. */
async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', '0'], { stdio: 'ignore' });
  await new Promise((resolve) => child.once('exit', resolve));
  return child.pid!;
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
    await waitForLog(log, 'prompt ping');
    await runAcp(['steer', 'demo', '--cwd', cwd, '--message', 'do X']);
    await turn;

    expect(readFileSync(log, 'utf8')).toMatch(/^prompt do X$/m);
  }, 20_000);

  it('cancel ends a turn at once with exit code 130 and answers a held permission request as cancelled', async () => {
    const { cwd, log } = projectWithAlias(['--mode', 'block', '--kind', 'edit'], { permissions: 'ask' });
    const turn = runAcp(['spawn', 'stub', '--cwd', cwd, '--task', 'ping', '--mode', 'session', '--label', 'demo']);
    await waitForLog(log, 'permission requested');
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
    const { cwd, log } = projectWithAlias(['--mode', 'pong', '--delay-ms', '5000']);
    const turn = runAcp(['spawn', 'stub', '--cwd', cwd, '--task', 'ping', '--mode', 'session', '--label', 'demo']);
    await waitForLog(log, 'prompt ping');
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

  it('resumes a record whose owner process is gone instead of refusing it as busy', async () => {
    const { cwd } = projectWithAlias(['--mode', 'pong']);
    saveSession({
      id: 'acp-stale',
      label: 'demo',
      alias: 'stub',
      cwd,
      mode: 'session',
      status: 'running',
      agentSessionId: 'agent-s1',
      ownerPid: await deadPid(),
      createdAt: OLD,
      updatedAt: OLD,
    });

    expect(await runAcp(['spawn', '--cwd', cwd, '--task', 'again', '--resume', 'demo'])).toEqual(['pong']);
  });

  it('refuses a resume while another live process holds the claim of the session', async () => {
    const { cwd } = projectWithAlias(['--mode', 'pong']);
    await runAcp(['spawn', 'stub', '--cwd', cwd, '--task', 'ping', '--mode', 'session', '--label', 'demo']);
    const id = resolveSessionTarget(cwd, 'demo').id;
    writeFileSync(
      join(getOmcRoot(cwd), 'state', 'acp', `${id}.claim`),
      JSON.stringify({ pid: process.pid, startedAt: getProcessStartIdentitySync(process.pid) }),
    );

    await expect(runAcp(['spawn', '--cwd', cwd, '--task', 'again', '--resume', 'demo'])).rejects.toThrow('ACP_SESSION_BUSY');
  });

  it('cancel ends a turn even while a control connection stays open and sends nothing', async () => {
    const { cwd, log } = projectWithAlias(['--mode', 'pong', '--delay-ms', '3000']);
    const turn = runAcp(['spawn', 'stub', '--cwd', cwd, '--task', 'ping', '--mode', 'session', '--label', 'demo']);
    await waitForLog(log, 'prompt ping');
    const socket = createConnection(resolveSessionTarget(cwd, 'demo').controlEndpoint as string);
    try {
      await new Promise((resolve, reject) => {
        socket.once('connect', resolve);
        socket.once('error', reject);
      });
      await runAcp(['cancel', 'demo', '--cwd', cwd]);
      await turn;
    } finally {
      socket.destroy();
    }

    expect(process.exitCode).toBe(130);
  }, 20_000);

  it('holds the stop-signal handlers only while a session turn runs', async () => {
    const { cwd, log } = projectWithAlias(['--mode', 'pong', '--delay-ms', '1500']);
    const before = process.listenerCount('SIGTERM');
    const turn = runAcp(['spawn', 'stub', '--cwd', cwd, '--task', 'ping', '--mode', 'session', '--label', 'demo']);
    await waitForLog(log, 'prompt ping');

    expect(process.listenerCount('SIGTERM')).toBe(before + 1);
    await turn;
    expect(process.listenerCount('SIGTERM')).toBe(before);
  }, 20_000);

  it('steer with no running turn fails with ACP_SESSION_IDLE', async () => {
    const { cwd } = projectWithAlias(['--mode', 'pong']);
    await runAcp(['spawn', 'stub', '--cwd', cwd, '--task', 'ping', '--mode', 'session', '--label', 'demo']);

    await expect(runAcp(['steer', 'demo', '--cwd', cwd, '--message', 'late'])).rejects.toThrow('has no running turn');
  });
});
