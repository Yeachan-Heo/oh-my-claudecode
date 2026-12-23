import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { getProcessStartIdentitySync } from '../../platform/process-utils.js';
import { newControlEndpoint, resolveSessionTarget } from '../registry.js';
import { gitProjectWithAlias, projectWithAlias, runAcp, useAcpEnv } from './support.js';

/**
 * Session steer, cancel and resume on Windows. The control endpoint is a named pipe, so these run a real stub adapter process
 * (started through cmd.exe, as Windows adapters are) and reach its turn over the pipe. Runs on win32 only.
 */

const PIPE_PREFIX = '\\\\.\\pipe\\omc-acp-';

/** Polls until the stub has logged the line: the adapter has the prompt, so the turn is listening on its pipe. */
async function waitForLog(log: string, line: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (existsSync(log) && readFileSync(log, 'utf8').includes(line)) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`the stub did not log "${line}"`);
}

/** The same path with its drive letter in the other case: the same directory to Windows, another string to anything that keys on it. */
function flipDriveCase(path: string): string {
  const first = path.charAt(0);
  const flipped = first === first.toUpperCase() ? first.toLowerCase() : first.toUpperCase();
  return flipped + path.slice(1);
}

/** The claim file of the session labelled demo in the project at cwd. */
function claimFile(cwd: string): string {
  return join(getOmcRoot(cwd), 'state', 'acp', `${resolveSessionTarget(cwd, 'demo').id}.claim`);
}

describe.skipIf(process.platform !== 'win32')('omc acp sessions on Windows (named pipe, real stub adapter)', () => {
  useAcpEnv();

  it('gives every turn its own control pipe name, with random bytes in it', () => {
    const { cwd } = projectWithAlias(['--mode', 'pong']);
    const first = newControlEndpoint(cwd, 'acp-test-0000');
    const second = newControlEndpoint(cwd, 'acp-test-0000');

    expect(first.startsWith(`${PIPE_PREFIX}acp-test-0000-`)).toBe(true);
    expect(second).not.toBe(first);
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

  it('steers from --cwd . in a git repository without OMC_STATE_DIR, through the pipe saved in the record', async () => {
    const { cwd, log } = gitProjectWithAlias(['--mode', 'pong', '--delay-ms', '2000']);
    const turn = runAcp(['spawn', 'stub', '--cwd', cwd, '--task', 'ping', '--mode', 'session', '--label', 'demo']);
    await waitForLog(log, 'prompt ping');
    expect(resolveSessionTarget(cwd, 'demo').controlEndpoint?.startsWith(PIPE_PREFIX)).toBe(true);

    const previous = process.cwd();
    process.chdir(cwd);
    try {
      await runAcp(['steer', 'demo', '--cwd', '.', '--message', 'do X']);
    } finally {
      process.chdir(previous);
    }
    await turn;

    expect(readFileSync(log, 'utf8')).toMatch(/^prompt do X$/m);
  }, 20_000);

  it('cancels with --cwd in the other drive-letter case in a git repository without OMC_STATE_DIR', async () => {
    const { cwd, log } = gitProjectWithAlias(['--mode', 'block', '--kind', 'edit'], { permissions: 'ask' });
    const turn = runAcp(['spawn', 'stub', '--cwd', cwd, '--task', 'ping', '--mode', 'session', '--label', 'demo']);
    await waitForLog(log, 'permission requested');
    await runAcp(['cancel', 'demo', '--cwd', flipDriveCase(cwd)]);
    await turn;

    expect(process.exitCode).toBe(130);
    expect(readFileSync(log, 'utf8')).toContain('permission {"outcome":"cancelled"}');
  }, 20_000);

  it('steer with no running turn fails with ACP_SESSION_IDLE', async () => {
    const { cwd } = projectWithAlias(['--mode', 'pong']);
    await runAcp(['spawn', 'stub', '--cwd', cwd, '--task', 'ping', '--mode', 'session', '--label', 'demo']);

    await expect(runAcp(['steer', 'demo', '--cwd', cwd, '--message', 'late'])).rejects.toThrow('has no running turn');
  });

  it('refuses a resume while the claim owner is live, and an unreadable claim counts as live', async () => {
    const { cwd } = projectWithAlias(['--mode', 'pong']);
    await runAcp(['spawn', 'stub', '--cwd', cwd, '--task', 'ping', '--mode', 'session', '--label', 'demo']);
    const resume = () => runAcp(['spawn', '--cwd', cwd, '--task', 'again', '--resume', 'demo']);

    writeFileSync(claimFile(cwd), JSON.stringify({ pid: process.pid, startedAt: getProcessStartIdentitySync(process.pid) }));
    await expect(resume()).rejects.toThrow('ACP_SESSION_BUSY');

    writeFileSync(claimFile(cwd), 'not a claim');
    await expect(resume()).rejects.toThrow('ACP_SESSION_BUSY');
  });

  it('takes over a claim whose pid now runs another process (another start identity)', async () => {
    const { cwd } = projectWithAlias(['--mode', 'pong']);
    await runAcp(['spawn', 'stub', '--cwd', cwd, '--task', 'ping', '--mode', 'session', '--label', 'demo']);
    writeFileSync(claimFile(cwd), JSON.stringify({ pid: process.pid, startedAt: 'start of another process' }));

    expect(await runAcp(['spawn', '--cwd', cwd, '--task', 'again', '--resume', 'demo'])).toEqual(['pong']);
  });
});
