import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { resolveSessionTarget, socketPathFor } from '../registry.js';
import { projectWithAlias, runAcp, useAcpEnv } from './support.js';

/**
 * Session steer, cancel and resume on Windows. The control endpoint is a named pipe, so these run a real stub adapter process
 * (started through cmd.exe, as Windows adapters are) and reach its turn over the pipe. Runs on win32 only.
 */

/** Polls until the stub has logged the line: the adapter has the prompt, so the turn is listening on its pipe. */
async function waitForLog(log: string, line: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (existsSync(log) && readFileSync(log, 'utf8').includes(line)) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`the stub did not log "${line}"`);
}

describe.skipIf(process.platform !== 'win32')('omc acp sessions on Windows (named pipe, real stub adapter)', () => {
  useAcpEnv();

  it('names the control endpoint as a named pipe, not a file under the state directory', () => {
    const { cwd } = projectWithAlias(['--mode', 'pong']);
    const pipe = socketPathFor(cwd, 'acp-test-0000');

    expect(pipe.startsWith('\\\\.\\pipe\\omc-acp-')).toBe(true);
    expect(pipe.endsWith('-acp-test-0000')).toBe(true);
    expect(existsSync(join(getOmcRoot(cwd), 'state', 'acp', 'acp-test-0000.sock'))).toBe(false);
  });

  it('resumes a v1 agent with session/load on the same agent session, after the first turn released its pipe', async () => {
    const { cwd, log } = projectWithAlias(['--mode', 'pong']);
    await runAcp(['spawn', 'stub', '--cwd', cwd, '--task', 'ping', '--mode', 'session', '--label', 'demo']);
    const reply = await runAcp(['spawn', '--cwd', cwd, '--task', 'again', '--resume', 'demo']);

    expect(reply).toEqual(['pong']);
    const events = readFileSync(log, 'utf8');
    expect(events).toMatch(/^load agent-s1$/m);
    expect(events).toContain('prompt again');
  });

  it('queues a steer sent over the pipe during a turn and sends it as the next prompt of the session', async () => {
    const { cwd, log } = projectWithAlias(['--mode', 'pong', '--delay-ms', '2000']);
    const turn = runAcp(['spawn', 'stub', '--cwd', cwd, '--task', 'ping', '--mode', 'session', '--label', 'demo']);
    await waitForLog(log, 'prompt ping');
    await runAcp(['steer', 'demo', '--cwd', cwd, '--message', 'do X']);
    await turn;

    expect(readFileSync(log, 'utf8')).toMatch(/^prompt do X$/m);
  }, 20_000);

  it('cancel sent over the pipe ends a turn at once with exit code 130', async () => {
    const { cwd, log } = projectWithAlias(['--mode', 'block', '--kind', 'edit'], { permissions: 'ask' });
    const turn = runAcp(['spawn', 'stub', '--cwd', cwd, '--task', 'ping', '--mode', 'session', '--label', 'demo']);
    await waitForLog(log, 'permission requested');
    const cancelledAt = Date.now();
    await runAcp(['cancel', 'demo', '--cwd', cwd]);
    await turn;

    expect(Date.now() - cancelledAt).toBeLessThan(1500);
    expect(process.exitCode).toBe(130);
    expect(readFileSync(log, 'utf8')).toContain('permission {"outcome":"cancelled"}');
  }, 20_000);

  it('steer with no running turn fails with ACP_SESSION_IDLE', async () => {
    const { cwd } = projectWithAlias(['--mode', 'pong']);
    await runAcp(['spawn', 'stub', '--cwd', cwd, '--task', 'ping', '--mode', 'session', '--label', 'demo']);

    await expect(runAcp(['steer', 'demo', '--cwd', cwd, '--message', 'late'])).rejects.toThrow('has no running turn');
  });

  it('refuses a resume while another live process holds the claim of the session', async () => {
    const { cwd } = projectWithAlias(['--mode', 'pong']);
    await runAcp(['spawn', 'stub', '--cwd', cwd, '--task', 'ping', '--mode', 'session', '--label', 'demo']);
    const id = resolveSessionTarget(cwd, 'demo').id;
    writeFileSync(join(getOmcRoot(cwd), 'state', 'acp', `${id}.claim`), String(process.pid));

    await expect(runAcp(['spawn', '--cwd', cwd, '--task', 'again', '--resume', 'demo'])).rejects.toThrow('ACP_SESSION_BUSY');
  });
});
