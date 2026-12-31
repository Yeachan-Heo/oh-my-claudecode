import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  listCheckTickets,
  releaseAgentToolTickets,
  releaseToolTicket,
  toolTicketId,
} from '../../scripts/lib/check-queue.mjs';
// @ts-expect-error Local helper module is JavaScript, loaded directly by the tests.
import { recordedStartIdentity } from '../../scripts/lib/state-lock.mjs';

const SCRIPTS = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts');
// The runner that hooks.json starts every hook through: its precheck decides whether the check queue hook runs at all.
const runner: { checkQueuePreCheck(targetPath: string, env: NodeJS.ProcessEnv, platform: string): number | null } = require('../../scripts/run.cjs');
const ENV_KEYS = ['CI', 'OMC_HOME', 'OMC_CHECK_QUEUE', 'OMC_CHECK_QUEUE_SLOTS', 'OMC_CHECK_QUEUE_HELD', 'OMC_SESSION_OWNER_PID'] as const;
const IDLE = ['-e', 'setInterval(() => {}, 1000)'];
const MINUTE_MS = 60_000;

let saved: Record<string, string | undefined> = {};
let home = '';
let children: ChildProcess[] = [];

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  home = mkdtempSync(join(tmpdir(), 'omc-check-queue-hook-'));
  process.env.OMC_HOME = home;
  process.env.OMC_CHECK_QUEUE_SLOTS = '1';
  // This test process is the session host: the hooks take it as the session pid.
  process.env.OMC_SESSION_OWNER_PID = String(process.pid);
  children = [];
});

afterEach(async () => {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await once(child, 'exit');
    }
  }
  for (const key of ENV_KEYS) {
    const value = saved[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(home, { recursive: true, force: true });
});

function sessionEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { ...process.env, OMC_CHECK_QUEUE: '1', ...extra };
}

interface HookRun {
  child: ChildProcess;
  result: Promise<{ code: number | null; stdout: string }>;
}

// Starts a hook with the payload on stdin. The result resolves when the hook has exited.
function startHook(script: string, payload: unknown, env: NodeJS.ProcessEnv = sessionEnv(), args: string[] = []): HookRun {
  const child = spawn(process.execPath, [join(SCRIPTS, script), ...args], { env, stdio: ['pipe', 'pipe', 'inherit'] });
  children.push(child);
  let stdout = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    stdout += chunk.toString('utf8');
  });
  child.stdin?.end(JSON.stringify(payload));
  const result = once(child, 'close').then(([code]) => ({ code: code as number | null, stdout }));
  return { child, result };
}

function runHook(script: string, payload: unknown, env?: NodeJS.ProcessEnv, args: string[] = []) {
  return startHook(script, payload, env, args).result;
}

function bashCall(sessionId: string, toolUseId: string, command: string, agentId?: string) {
  return {
    session_id: sessionId,
    tool_use_id: toolUseId,
    tool_name: 'Bash',
    tool_input: { command },
    cwd: home,
    ...(agentId === undefined ? {} : { agent_id: agentId }),
  };
}

function postToolUse(call: ReturnType<typeof bashCall>, extra: Record<string, unknown> = {}) {
  return { hook_event_name: 'PostToolUse', ...call, tool_response: 'done', ...extra };
}

function otherEvent(name: string, sessionId: string, extra: Record<string, unknown> = {}) {
  return { hook_event_name: name, session_id: sessionId, ...extra };
}

function spawnChild(args: string[]): ChildProcess {
  const child = spawn(process.execPath, args, { stdio: 'ignore' });
  children.push(child);
  return child;
}

function pidNamespace(): string | null {
  try {
    return readlinkSync('/proc/self/ns/pid');
  } catch {
    return null;
  }
}

// A tool ticket granted `agoMs` ago to the session process `pid`, written as a hook leaves it.
function writeToolTicket(options: { sessionId: string; toolUseId: string; agentId?: string; pid: number; agoMs?: number; holderKind?: 'tool' | 'process' }): void {
  const dir = join(home, 'state', 'check-queue');
  mkdirSync(dir, { recursive: true });
  const id = toolTicketId(options.sessionId, options.toolUseId);
  const granted = Date.now() - (options.agoMs ?? 0);
  const ticket = {
    version: 1,
    id,
    state: 'holding',
    label: 'npm',
    cwd: home,
    pid_namespace: pidNamespace(),
    session_id: options.sessionId,
    agent_id: options.agentId ?? null,
    tool_use_id: options.toolUseId,
    owner: { pid: process.pid, start: recordedStartIdentity(process.pid) },
    holder: { kind: options.holderKind ?? 'tool', pid: options.pid, start: recordedStartIdentity(options.pid) },
    created_at: granted,
    granted_at: granted,
  };
  writeFileSync(join(dir, `${id}.json`), `${JSON.stringify(ticket, null, 2)}\n`);
}

function holdingIds(): string[] {
  return listCheckTickets().holding.map((ticket) => ticket.tool_use_id ?? '');
}

const HEAVY = 'npm test';

describe.skipIf(process.platform === 'win32')('check-queue-hook', () => {
  it('does nothing without OMC_CHECK_QUEUE=1: exit 0, no output, no queue directory', async () => {
    const env = sessionEnv();
    delete env.OMC_CHECK_QUEUE;
    expect(await runHook('check-queue-hook.mjs', bashCall('s1', 't1', HEAVY), env)).toEqual({ code: 0, stdout: '' });
    expect(existsSync(join(home, 'state', 'check-queue'))).toBe(false);
  });

  it('does nothing in CI, even with OMC_CHECK_QUEUE=1', async () => {
    expect(await runHook('check-queue-hook.mjs', bashCall('s1', 't1', HEAVY), sessionEnv({ CI: 'true' }))).toEqual({ code: 0, stdout: '' });
    expect(existsSync(join(home, 'state', 'check-queue'))).toBe(false);
  });

  it('does nothing for a light command', async () => {
    expect(await runHook('check-queue-hook.mjs', bashCall('s1', 't1', 'npm run test:watch'))).toEqual({ code: 0, stdout: '' });
    expect(existsSync(join(home, 'state', 'check-queue'))).toBe(false);
  });

  it('does nothing without a session or call id', async () => {
    const call = bashCall('s1', 't1', HEAVY);
    expect(await runHook('check-queue-hook.mjs', { ...call, tool_use_id: undefined })).toEqual({ code: 0, stdout: '' });
    expect(await runHook('check-queue-hook.mjs', { ...call, session_id: undefined })).toEqual({ code: 0, stdout: '' });
    expect(existsSync(join(home, 'state', 'check-queue'))).toBe(false);
  });

  it('a heavy command takes a free slot as a tool ticket of its session and gets no decision and no changed input', async () => {
    const run = await runHook('check-queue-hook.mjs', bashCall('s1', 't1', HEAVY));
    expect(run).toEqual({ code: 0, stdout: '' });
    const { holding, waiting } = listCheckTickets();
    expect(waiting).toEqual([]);
    expect(holding).toEqual([
      expect.objectContaining({
        id: toolTicketId('s1', 't1'),
        session_id: 's1',
        agent_id: null,
        tool_use_id: 't1',
        holder: { kind: 'tool', pid: process.pid, start: recordedStartIdentity(process.pid) },
      }),
    ]);
  });

  it('a Monitor call takes a tool ticket like a Bash call', async () => {
    expect(await runHook('check-queue-hook.mjs', { ...bashCall('s1', 't1', HEAVY), tool_name: 'Monitor' })).toEqual({ code: 0, stdout: '' });
    expect(holdingIds()).toEqual(['t1']);
  });

  it('the hook takes no ticket when OMC_CHECK_QUEUE_HELD=1: the command runs inside a slot that is already held', async () => {
    expect(await runHook('check-queue-hook.mjs', bashCall('s1', 't1', HEAVY), sessionEnv({ OMC_CHECK_QUEUE_HELD: '1' }))).toEqual({ code: 0, stdout: '' });
    expect(listCheckTickets()).toMatchObject({ holding: [], waiting: [] });
  });

  it('run.cjs does not start the hook when OMC_CHECK_QUEUE_HELD=1, and starts it otherwise', () => {
    const hook = join(SCRIPTS, 'check-queue-hook.mjs');
    expect(runner.checkQueuePreCheck(hook, { OMC_CHECK_QUEUE: '1', OMC_CHECK_QUEUE_HELD: '1' }, 'linux')).toBe(0);
    expect(runner.checkQueuePreCheck(hook, { OMC_CHECK_QUEUE: '1' }, 'linux')).toBeNull();
  });

  it('keeps the slot of a call granted 20 s ago: a second heavy call waits until the slot is released', async () => {
    writeToolTicket({ sessionId: 's1', toolUseId: 't1', pid: process.pid, agoMs: 20_000 });
    const second = startHook('check-queue-hook.mjs', bashCall('s2', 't2', HEAVY));
    await vi.waitFor(() => expect(listCheckTickets().waiting).toHaveLength(1), { timeout: 15_000 });
    expect(second.child.exitCode).toBeNull();
    expect(holdingIds()).toEqual(['t1']);
    expect(releaseToolTicket({ sessionId: 's1', toolUseId: 't1' })).toBe(1);
    const run = await second.result;
    expect(run.code).toBe(0);
    expect(run.stdout).not.toMatch(/permissionDecision|updatedInput/);
    expect(listCheckTickets().holding).toEqual([expect.objectContaining({ session_id: 's2', tool_use_id: 't2' })]);
  }, 30_000);

  it('a second heavy call of one batch waits for the first, and runs once the first call has settled', async () => {
    const first = startHook('check-queue-hook.mjs', bashCall('s1', 't1', HEAVY));
    const second = startHook('check-queue-hook.mjs', bashCall('s1', 't2', HEAVY));
    await vi.waitFor(() => {
      expect(listCheckTickets().holding).toHaveLength(1);
      expect(listCheckTickets().waiting).toHaveLength(1);
    }, { timeout: 15_000 });
    const [settled] = holdingIds();
    expect(settled).toBeDefined();
    const next = settled === 't1' ? 't2' : 't1';
    await runHook('post-tool-verifier.mjs', postToolUse(bashCall('s1', settled as string, HEAVY)));
    await vi.waitFor(() => expect(holdingIds()).toEqual([next]), { timeout: 15_000 });
    expect((await first.result).code).toBe(0);
    expect((await second.result).code).toBe(0);
  }, 30_000);

  it('says how long a call waited once the wait is longer than 5 s', async () => {
    writeToolTicket({ sessionId: 's1', toolUseId: 't1', pid: process.pid });
    const waiting = startHook('check-queue-hook.mjs', bashCall('s2', 't2', HEAVY));
    await vi.waitFor(() => expect(listCheckTickets().waiting).toHaveLength(1), { timeout: 15_000 });
    await new Promise((done) => setTimeout(done, 6_000));
    expect(releaseToolTicket({ sessionId: 's1', toolUseId: 't1' })).toBe(1);
    const run = await waiting.result;
    expect(run.code).toBe(0);
    expect(run.stdout).toMatch(/This command waited \d+s for a check slot/);
  }, 30_000);

  it('a foreground PostToolUse frees the slot while a foreign child of the session lives', async () => {
    const foreign = spawnChild(IDLE);
    expect(await runHook('check-queue-hook.mjs', bashCall('s1', 't1', HEAVY))).toEqual({ code: 0, stdout: '' });
    expect(holdingIds()).toEqual(['t1']);
    await runHook('post-tool-verifier.mjs', postToolUse(bashCall('s1', 't1', HEAVY)));
    expect(listCheckTickets().holding).toEqual([]);
    expect(foreign.exitCode).toBeNull();
    expect(await runHook('check-queue-hook.mjs', bashCall('s1', 't2', HEAVY))).toEqual({ code: 0, stdout: '' });
    expect(holdingIds()).toEqual(['t2']);
  });

  it('a background command keeps the slot as its own process until that process ends', async () => {
    const command = 'npm test -- omc-bg-marker-1';
    expect(await runHook('check-queue-hook.mjs', bashCall('s1', 't1', command))).toEqual({ code: 0, stdout: '' });
    const background = spawnChild([...IDLE, 'eval', command]);
    await runHook('post-tool-verifier.mjs', postToolUse(bashCall('s1', 't1', command), {
      tool_input: { command, run_in_background: true },
      tool_response: { backgroundTaskId: 'b1' },
    }));
    expect(listCheckTickets().holding).toEqual([expect.objectContaining({ holder: expect.objectContaining({ kind: 'process', pid: background.pid }) })]);
    // The end of a batch and of the main turn do not free the command's own process.
    await runHook('check-queue-release.mjs', otherEvent('PostToolBatch', 's1', { tool_calls: [{ tool_use_id: 't1' }] }));
    await runHook('check-queue-release.mjs', otherEvent('Stop', 's1'));
    expect(listCheckTickets().holding).toHaveLength(1);
    background.kill();
    await once(background, 'exit');
    expect(listCheckTickets().holding).toEqual([]);
  }, 30_000);

  it('a background command with quotes keeps the slot of its shell until that shell ends', async () => {
    const command = `npm test -- "it's" omc-quote-marker-7`;
    const snapshot = join(home, 'snapshot.sh');
    writeFileSync(snapshot, 'true\n');
    // The npm of the command is a stub that lasts while the hold file exists: the command runs with its stdin on /dev/null, so it cannot wait on stdin.
    const hold = join(home, 'hold');
    writeFileSync(hold, '');
    const bin = join(home, 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'npm'), `#!/bin/sh\nwhile [ -e '${hold}' ]; do sleep 0.1; done\n`);
    chmodSync(join(bin, 'npm'), 0o755);
    // The Bash tool evals the command in its own shell, as `eval '<command>' < /dev/null && pwd -P`, and writes each apostrophe of the command as '"'"'.
    const line = `source ${snapshot} && eval '${command.replace(/'/g, `'"'"'`)}' < /dev/null && pwd -P >| ${join(home, 'pwd')}`;
    expect(await runHook('check-queue-hook.mjs', bashCall('s1', 't1', command))).toEqual({ code: 0, stdout: '' });
    const shell = spawn('/bin/bash', ['-c', line], {
      env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH ?? ''}` },
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    children.push(shell);
    await runHook('post-tool-verifier.mjs', postToolUse(bashCall('s1', 't1', command), {
      tool_input: { command, run_in_background: true },
      tool_response: { backgroundTaskId: 'b4' },
    }));
    expect(listCheckTickets().holding).toEqual([expect.objectContaining({ holder: expect.objectContaining({ kind: 'process', pid: shell.pid }) })]);
    // A heavy call of the same session waits for the slot the background command keeps.
    const second = startHook('check-queue-hook.mjs', bashCall('s1', 't2', HEAVY));
    await vi.waitFor(() => expect(listCheckTickets().waiting).toHaveLength(1), { timeout: 15_000 });
    shell.kill();
    await once(shell, 'exit');
    await vi.waitFor(() => expect(holdingIds()).toEqual(['t2']), { timeout: 15_000 });
    expect((await second.result).code).toBe(0);
    rmSync(hold, { force: true });
  }, 30_000);

  it('a background call with no child of the session frees its slot', async () => {
    const command = 'npm test -- omc-bg-marker-2';
    expect(await runHook('check-queue-hook.mjs', bashCall('s1', 't1', command))).toEqual({ code: 0, stdout: '' });
    await runHook('post-tool-verifier.mjs', postToolUse(bashCall('s1', 't1', command), {
      tool_input: { command, run_in_background: true },
      tool_response: { backgroundTaskId: 'b2' },
    }));
    expect(listCheckTickets().holding).toEqual([]);
  });

  it('a background call with two children that match frees its slot', async () => {
    const command = 'npm test -- omc-bg-marker-3';
    expect(await runHook('check-queue-hook.mjs', bashCall('s1', 't1', command))).toEqual({ code: 0, stdout: '' });
    const first = spawnChild([...IDLE, 'eval', command]);
    const second = spawnChild([...IDLE, 'eval', command]);
    await runHook('post-tool-verifier.mjs', postToolUse(bashCall('s1', 't1', command), {
      tool_input: { command, run_in_background: true },
      tool_response: { backgroundTaskId: 'b3' },
    }));
    expect(listCheckTickets().holding).toEqual([]);
    first.kill();
    second.kill();
    await Promise.all([once(first, 'exit'), once(second, 'exit')]);
  });

  it('PermissionDenied frees the slot of the denied call', async () => {
    expect(await runHook('check-queue-hook.mjs', bashCall('s1', 't1', HEAVY))).toEqual({ code: 0, stdout: '' });
    await runHook('check-queue-release.mjs', otherEvent('PermissionDenied', 's1', { tool_use_id: 't1', tool_name: 'Bash' }));
    expect(listCheckTickets().holding).toEqual([]);
  });

  it('PostToolBatch frees the slots of every call it lists', async () => {
    const env = sessionEnv({ OMC_CHECK_QUEUE_SLOTS: '2' });
    expect(await runHook('check-queue-hook.mjs', bashCall('s1', 't1', HEAVY), env)).toEqual({ code: 0, stdout: '' });
    expect(await runHook('check-queue-hook.mjs', bashCall('s1', 't2', HEAVY), env)).toEqual({ code: 0, stdout: '' });
    expect(holdingIds()).toHaveLength(2);
    await runHook('check-queue-release.mjs', otherEvent('PostToolBatch', 's1', { tool_calls: [{ tool_use_id: 't1' }, { tool_use_id: 't2' }] }));
    expect(listCheckTickets().holding).toEqual([]);
  });

  it('Stop frees the main agent tickets of the session and keeps the ticket of its subagent and of other sessions', async () => {
    const env = sessionEnv({ OMC_CHECK_QUEUE_SLOTS: '3' });
    expect(await runHook('check-queue-hook.mjs', bashCall('s1', 't1', HEAVY), env)).toEqual({ code: 0, stdout: '' });
    expect(await runHook('check-queue-hook.mjs', bashCall('s1', 't2', HEAVY, 'agent-a'), env)).toEqual({ code: 0, stdout: '' });
    expect(await runHook('check-queue-hook.mjs', bashCall('s2', 't3', HEAVY), env)).toEqual({ code: 0, stdout: '' });
    await runHook('check-queue-release.mjs', otherEvent('Stop', 's1'));
    expect(listCheckTickets().holding).toEqual(expect.arrayContaining([
      expect.objectContaining({ tool_use_id: 't2', agent_id: 'agent-a' }),
      expect.objectContaining({ session_id: 's2', tool_use_id: 't3' }),
    ]));
    expect(holdingIds()).toHaveLength(2);
  });

  it('SubagentStop through subagent-tracker.mjs frees the tool tickets of that agent only', async () => {
    const env = sessionEnv({ OMC_CHECK_QUEUE_SLOTS: '4' });
    expect(await runHook('check-queue-hook.mjs', bashCall('s1', 't1', HEAVY), env)).toEqual({ code: 0, stdout: '' });
    expect(await runHook('check-queue-hook.mjs', bashCall('s1', 't2', HEAVY, 'agent-a'), env)).toEqual({ code: 0, stdout: '' });
    expect(await runHook('check-queue-hook.mjs', bashCall('s1', 't3', HEAVY, 'agent-b'), env)).toEqual({ code: 0, stdout: '' });
    expect(await runHook('check-queue-hook.mjs', bashCall('s2', 't4', HEAVY, 'agent-a'), env)).toEqual({ code: 0, stdout: '' });
    const stop = await runHook('subagent-tracker.mjs', {
      hook_event_name: 'SubagentStop',
      session_id: 's1',
      agent_id: 'agent-a',
      agent_type: 'oh-my-claudecode:executor',
      cwd: home,
      last_assistant_message: 'Done.',
      stop_hook_active: false,
    }, env, ['stop']);
    expect(stop.code).toBe(0);
    expect(holdingIds().sort()).toEqual(['t1', 't3', 't4']);
  }, 30_000);

  it('a failed Bash call frees its tool ticket and keeps the tickets of its other calls', async () => {
    const env = sessionEnv({ OMC_CHECK_QUEUE_SLOTS: '2' });
    expect(await runHook('check-queue-hook.mjs', bashCall('s1', 't1', HEAVY), env)).toEqual({ code: 0, stdout: '' });
    expect(await runHook('check-queue-hook.mjs', bashCall('s1', 't2', HEAVY), env)).toEqual({ code: 0, stdout: '' });
    const failure = await runHook('post-tool-use-failure.mjs', {
      hook_event_name: 'PostToolUseFailure',
      ...bashCall('s1', 't1', HEAVY),
      error: 'Command failed with exit code 1',
      is_interrupt: false,
    });
    expect(failure.code).toBe(0);
    expect(holdingIds()).toEqual(['t2']);
  }, 30_000);

  it('Interrupt frees the tickets of the session, its subagents included, and keeps the tickets of other sessions', async () => {
    const env = sessionEnv({ OMC_CHECK_QUEUE_SLOTS: '3' });
    expect(await runHook('check-queue-hook.mjs', bashCall('s1', 't1', HEAVY), env)).toEqual({ code: 0, stdout: '' });
    expect(await runHook('check-queue-hook.mjs', bashCall('s1', 't2', HEAVY, 'agent-a'), env)).toEqual({ code: 0, stdout: '' });
    expect(await runHook('check-queue-hook.mjs', bashCall('s2', 't3', HEAVY), env)).toEqual({ code: 0, stdout: '' });
    await runHook('check-queue-release.mjs', otherEvent('Interrupt', 's1'));
    expect(listCheckTickets().holding).toEqual([expect.objectContaining({ session_id: 's2', tool_use_id: 't3' })]);
  });

  it('a subagent end frees the tickets of that agent only, in any session', () => {
    writeToolTicket({ sessionId: 's1', toolUseId: 't1', pid: process.pid });
    writeToolTicket({ sessionId: 's1', toolUseId: 't2', agentId: 'agent-a', pid: process.pid });
    writeToolTicket({ sessionId: 's1', toolUseId: 't3', agentId: 'agent-b', pid: process.pid });
    writeToolTicket({ sessionId: 's2', toolUseId: 't4', agentId: 'agent-a', pid: process.pid });
    expect(releaseAgentToolTickets({ sessionId: 's1', agentId: 'agent-a' })).toBe(1);
    expect(holdingIds().sort()).toEqual(['t1', 't3', 't4']);
  });

  it('a session that ends frees its tool ticket', async () => {
    const session = spawnChild(IDLE);
    const env = sessionEnv({ OMC_SESSION_OWNER_PID: String(session.pid) });
    expect(await runHook('check-queue-hook.mjs', bashCall('s1', 't1', HEAVY), env)).toEqual({ code: 0, stdout: '' });
    expect(holdingIds()).toEqual(['t1']);
    session.kill();
    await once(session, 'exit');
    expect(listCheckTickets().holding).toEqual([]);
  });

  it('a tool ticket is live for 30 minutes after its grant, but not longer, even while the session lives', () => {
    writeToolTicket({ sessionId: 's1', toolUseId: 'young', pid: process.pid, agoMs: 29 * MINUTE_MS });
    writeToolTicket({ sessionId: 's1', toolUseId: 'old', pid: process.pid, agoMs: 31 * MINUTE_MS });
    expect(holdingIds()).toEqual(['young']);
  });

  it('a ticket of a call that moved to a background process ends 30 minutes after its grant, while that process lives', () => {
    const background = spawnChild(IDLE);
    writeToolTicket({ sessionId: 's1', toolUseId: 'young', pid: background.pid as number, holderKind: 'process', agoMs: 29 * MINUTE_MS });
    writeToolTicket({ sessionId: 's1', toolUseId: 'old', pid: background.pid as number, holderKind: 'process', agoMs: 31 * MINUTE_MS });
    expect(holdingIds()).toEqual(['young']);
  });

  it('a release with no tool ticket file exits 0 and creates no queue directory', async () => {
    expect(await runHook('check-queue-release.mjs', otherEvent('Stop', 's1'))).toEqual({ code: 0, stdout: '' });
    expect(existsSync(join(home, 'state', 'check-queue'))).toBe(false);
  });
});
