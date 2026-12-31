import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { getProcessStartIdentitySync } from '../../platform/process-utils.js';
import { readSession, resolveSessionTarget, saveSession } from '../registry.js';
import { deadPid, projectWithAlias, runAcp, useAcpEnv } from './support.js';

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

  it('close refuses a one-shot run that is still going: the record stays running, exit code 1, and the run goes on to its end', async () => {
    const { cwd, log } = projectWithAlias(['--mode', 'pong', '--delay-ms', '1500']);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const turn = runAcp(['run', 'stub', '--cwd', cwd, '--task', 'ping']);
      await waitForLog(log, 'prompt ping');
      const before = resolveSessionTarget(cwd);
      const output = await runAcp(['close', '--cwd', cwd]);

      expect(readSession(cwd, before.id)).toEqual(before);
      expect(before).toMatchObject({ mode: 'run', status: 'running', ownerPid: process.pid });
      expect(output).toEqual([]);
      expect(process.exitCode).toBe(1);
      const message = errors.mock.calls.flat().join('\n');
      expect(message).toContain(`${before.id} is not closed: its run is still going (pid ${process.pid})`);
      expect(message).toContain('Ctrl-C in its terminal');
      await turn;
      expect(readSession(cwd, before.id)).toMatchObject({ status: 'closed', lastStopReason: 'end_turn' });
    } finally {
      errors.mockRestore();
    }
  }, 20_000);

  it('close closes a one-shot run whose owner process is gone, with exit code 0', async () => {
    const { cwd } = projectWithAlias(['--mode', 'pong']);
    saveSession({
      id: 'acp-dead-run',
      alias: 'stub',
      cwd,
      mode: 'run',
      status: 'running',
      ownerPid: await deadPid(),
      createdAt: OLD,
      updatedAt: OLD,
    });

    expect(await runAcp(['close', '--cwd', cwd])).toEqual(['closed acp-dead-run']);
    expect(process.exitCode).toBeUndefined();
    expect(readSession(cwd, 'acp-dead-run')?.status).toBe('closed');
  });

  it('close closes a one-shot run whose pid now belongs to another process', async () => {
    const { cwd } = projectWithAlias(['--mode', 'pong']);
    saveSession({ id: 'acp-reused-pid', alias: 'stub', cwd, mode: 'run', status: 'running', ownerPid: process.pid, createdAt: OLD, updatedAt: OLD });
    const claim = join(getOmcRoot(cwd), 'state', 'acp', 'acp-reused-pid.claim');
    writeFileSync(claim, JSON.stringify({ pid: process.pid, startedAt: 'the start of another process' }));

    expect(await runAcp(['close', '--cwd', cwd])).toEqual(['closed acp-reused-pid']);
    expect(process.exitCode).toBeUndefined();
  });

  it('close cancels the turn of a one-shot run that spawn --resume continues', async () => {
    const { cwd, log } = projectWithAlias(['--mode', 'pong', '--delay-ms', '5000']);
    const id = 'acp-crashed-run';
    saveSession({
      id, alias: 'stub', cwd, mode: 'run', status: 'running', agentSessionId: 'agent-s1', ownerPid: await deadPid(), createdAt: OLD, updatedAt: OLD,
    });
    const turn = runAcp(['spawn', '--cwd', cwd, '--task', 'again', '--resume', id]);
    await waitForLog(log, 'prompt again');

    expect(await runAcp(['close', id, '--cwd', cwd])).toEqual([`closed ${id}`]);
    await turn;
    expect(readSession(cwd, id)).toMatchObject({ status: 'closed', lastStopReason: 'cancelled' });
  }, 20_000);

  it('close still closes a session and cancels its running turn', async () => {
    const { cwd, log } = projectWithAlias(['--mode', 'pong', '--delay-ms', '5000']);
    const turn = runAcp(['spawn', 'stub', '--cwd', cwd, '--task', 'ping', '--mode', 'session', '--label', 'demo']);
    await waitForLog(log, 'prompt ping');
    const { id } = resolveSessionTarget(cwd, 'demo');

    expect(await runAcp(['close', 'demo', '--cwd', cwd])).toEqual([`closed ${id}`]);
    await turn;
    expect(readSession(cwd, id)).toMatchObject({ status: 'closed', lastStopReason: 'cancelled' });
  }, 20_000);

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
