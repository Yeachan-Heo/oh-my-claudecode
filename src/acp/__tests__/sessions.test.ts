import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { getProcessStartIdentitySync } from '../../platform/process-utils.js';
import { AcpConnection } from '../client.js';
import { reapOrphans } from '../doctor.js';
import { listSessions, readSession, resolveSessionTarget, saveSession } from '../registry.js';
import { STUB, deadPid, projectWithAlias, runAcp, useAcpEnv } from './support.js';

/** Polls until the stub has logged the line: the adapter has the prompt (or has asked for permission), not merely a running record. */
async function waitForLog(log: string, line: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (existsSync(log) && readFileSync(log, 'utf8').includes(line)) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`the stub did not log "${line}"`);
}

/** Waits for the line while the turn runs. A turn that fails to start is reported at once, not as a missing line. */
async function waitDuring(turn: Promise<unknown>, log: string, line: string): Promise<void> {
  await Promise.race([waitForLog(log, line), turn.then(() => { throw new Error('the turn ended first'); })]);
}

const OLD = '2000-01-01T00:00:00.000Z';

/** A record that the project at `cwd` lists, whose cwd field names `other`: a record moved from another project, or hand-edited. */
function listedRecordNaming(cwd: string, other: string, id: string, agentSessionId?: string): void {
  const dir = join(getOmcRoot(cwd), 'state', 'acp', 'sessions');
  mkdirSync(dir, { recursive: true });
  const record = {
    id,
    alias: 'stub',
    cwd: other,
    mode: 'session',
    status: 'idle',
    ...(agentSessionId ? { agentSessionId } : {}),
    createdAt: OLD,
    updatedAt: OLD,
  };
  writeFileSync(join(dir, `${id}.json`), JSON.stringify(record));
}

/**
 * A second project with a state root of its own. Projects outside git share the root `non-git` under OMC_STATE_DIR, so a record saved
 * into one of them would also read as saved into the other; a fresh git repository has a root of its own.
 */
function gitProject(): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-acp-other-')));
  execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' });
  return dir;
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

  it('close warns about a one-shot run that is still going: the record stays running, exit code 0, and the run goes on to its end', async () => {
    const { cwd, log } = projectWithAlias(['--mode', 'pong', '--delay-ms', '1500']);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const turn = runAcp(['run', 'stub', '--cwd', cwd, '--task', 'ping']);
      await waitDuring(turn, log, 'prompt ping');
      const before = resolveSessionTarget(cwd);
      const output = await runAcp(['close', '--cwd', cwd]);

      expect(readSession(cwd, before.id)).toEqual(before);
      expect(before).toMatchObject({ mode: 'run', status: 'running', ownerPid: process.pid });
      expect(output).toEqual([]);
      expect(process.exitCode).toBeUndefined();
      const message = errors.mock.calls.flat().join('\n');
      expect(message).toContain(`${before.id} is not closed: its run is still going (pid ${process.pid})`);
      expect(message).toContain('Ctrl-C in its terminal');
      await turn;
      expect(readSession(cwd, before.id)).toMatchObject({ status: 'closed', lastStopReason: 'end_turn' });
    } finally {
      errors.mockRestore();
    }
  }, 20_000);

  it('close --strict exits 1 on a one-shot run that is still going: the record stays running and the run goes on to its end', async () => {
    const { cwd, log } = projectWithAlias(['--mode', 'pong', '--delay-ms', '1500']);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const turn = runAcp(['run', 'stub', '--cwd', cwd, '--task', 'ping']);
      await waitDuring(turn, log, 'prompt ping');
      const before = resolveSessionTarget(cwd);
      const output = await runAcp(['close', '--strict', '--cwd', cwd]);

      expect(readSession(cwd, before.id)).toEqual(before);
      expect(output).toEqual([]);
      expect(process.exitCode).toBe(1);
      expect(errors.mock.calls.flat().join('\n')).toContain(`${before.id} is not closed: its run is still going (pid ${process.pid})`);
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

  it('close cancels the turn of a one-shot run that spawn --resume continues', async () => {
    const { cwd, log } = projectWithAlias(['--mode', 'pong', '--delay-ms', '5000']);
    const id = 'acp-crashed-run';
    saveSession({
      id, alias: 'stub', cwd, mode: 'run', status: 'running', agentSessionId: 'agent-s1', ownerPid: await deadPid(), createdAt: OLD, updatedAt: OLD,
    });
    const turn = runAcp(['spawn', '--cwd', cwd, '--task', 'again', '--resume', id]);
    await waitDuring(turn, log, 'prompt again');

    expect(await runAcp(['close', id, '--cwd', cwd])).toEqual([`closed ${id}`]);
    await turn;
    expect(readSession(cwd, id)).toMatchObject({ status: 'closed', lastStopReason: 'cancelled' });
  }, 20_000);

  it('close still closes a session and cancels its running turn', async () => {
    const { cwd, log } = projectWithAlias(['--mode', 'pong', '--delay-ms', '5000']);
    const turn = runAcp(['spawn', 'stub', '--cwd', cwd, '--task', 'ping', '--mode', 'session', '--label', 'demo']);
    await waitDuring(turn, log, 'prompt ping');
    const { id } = resolveSessionTarget(cwd, 'demo');

    expect(await runAcp(['close', 'demo', '--cwd', cwd])).toEqual([`closed ${id}`]);
    await turn;
    expect(readSession(cwd, id)).toMatchObject({ status: 'closed', lastStopReason: 'cancelled' });
  }, 20_000);

  it('closes a record the project lists even when its cwd field names another project, and saves it in this project', async () => {
    const { cwd } = projectWithAlias(['--mode', 'pong']);
    const other = gitProject();
    listedRecordNaming(cwd, other, 'acp-moved');
    await runAcp(['close', 'acp-moved', '--cwd', cwd]);

    expect(readSession(cwd, 'acp-moved')).toMatchObject({ status: 'closed', cwd });
    expect(existsSync(join(getOmcRoot(other), 'state', 'acp', 'sessions', 'acp-moved.json'))).toBe(false);
  });

  it('resumes a record the project lists even when its cwd field names another project, and saves it in this project', async () => {
    const { cwd } = projectWithAlias(['--mode', 'pong']);
    const other = gitProject();
    listedRecordNaming(cwd, other, 'acp-moved', 'agent-s1');

    expect(await runAcp(['spawn', '--cwd', cwd, '--task', 'again', '--resume', 'acp-moved'])).toEqual(['pong']);
    expect(readSession(cwd, 'acp-moved')).toMatchObject({ cwd });
    expect(existsSync(join(getOmcRoot(other), 'state', 'acp', 'sessions', 'acp-moved.json'))).toBe(false);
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

  it('lists only the records whose id is their file name, so a hand-edited id cannot reach another path', async () => {
    const { cwd } = projectWithAlias(['--mode', 'pong']);
    const dir = join(getOmcRoot(cwd), 'state', 'acp', 'sessions');
    mkdirSync(dir, { recursive: true });
    saveSession({ id: 'acp-ok', alias: 'stub', cwd, mode: 'session', status: 'idle', createdAt: OLD, updatedAt: OLD });
    const hostile = join(dir, 'acp-hostile.json');
    writeFileSync(
      hostile,
      JSON.stringify({ id: '../../escape', alias: 'stub', cwd, mode: 'session', status: 'running', ownerPid: await deadPid(), createdAt: OLD, updatedAt: OLD }),
    );

    expect(listSessions(cwd).map((record) => record.id)).toEqual(['acp-ok']);
    await reapOrphans(cwd);

    expect(existsSync(join(getOmcRoot(cwd), 'state', 'escape.json'))).toBe(false);
    expect(JSON.parse(readFileSync(hostile, 'utf8')).status).toBe('running');
  });

  it('reaps a record into the project it was listed from, not the project its cwd field names', async () => {
    const { cwd } = projectWithAlias(['--mode', 'pong']);
    const other = gitProject();
    const dir = join(getOmcRoot(cwd), 'state', 'acp', 'sessions');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'acp-moved.json'),
      JSON.stringify({ id: 'acp-moved', alias: 'stub', cwd: other, mode: 'session', status: 'running', ownerPid: await deadPid(), createdAt: OLD, updatedAt: OLD }),
    );

    await reapOrphans(cwd);

    expect(JSON.parse(readFileSync(join(dir, 'acp-moved.json'), 'utf8')).status).toBe('closed');
    expect(existsSync(join(getOmcRoot(other), 'state', 'acp', 'sessions', 'acp-moved.json'))).toBe(false);
  });

  it('picks the newest record that no team worker owns when no target is given', () => {
    const { cwd } = projectWithAlias(['--mode', 'pong']);
    const base = { alias: 'stub', cwd, mode: 'session' as const, status: 'idle' as const, createdAt: OLD };
    saveSession({ ...base, id: 'acp-plain', updatedAt: OLD });
    saveSession({ ...base, id: 'acp-team', team_worker: 'team/w1', updatedAt: '2000-06-01T00:00:00.000Z' });

    expect(resolveSessionTarget(cwd).id).toBe('acp-plain');
    expect(resolveSessionTarget(cwd, 'acp-team').team_worker).toBe('team/w1');
  });

  it('refuses to hand the helper environment to a project adapter, and starts no adapter', async () => {
    const { cwd, log } = projectWithAlias(['--mode', 'pong']);
    const spec = { command: process.execPath, args: [STUB, '--mode', 'pong', '--log', log], envAllow: [], origin: 'project' as const };

    await expect(
      AcpConnection.open({
        spec,
        cwd,
        inheritEnv: true,
        onUpdate: () => undefined,
        permission: { policy: 'deny', nonInteractiveDeny: true, interactive: false },
      }),
    ).rejects.toMatchObject({ code: 'ACP_CONFIG_INVALID' });
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(existsSync(log)).toBe(false);
  });
});
