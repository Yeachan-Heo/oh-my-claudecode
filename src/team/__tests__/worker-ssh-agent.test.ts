// Tests of the SSH agent socket a team worker gets: getWorkerEnv gives a host worker the stable link of the leader's session, and
// refreshTeamAgentLink repoints a dead link to the live socket of the leader's tmux session. tmux is a stub on PATH that prints
// the answer file of the call. Skipped on Windows, which has no Unix sockets here.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { delimiter, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { teamCommand } from '../../cli/commands/team.js';
import { linkDir, stableAgentPath } from '../../../scripts/lib/ssh-agent-link.mjs';
import { executeTeamApiOperation } from '../api-interop.js';
import { readTeamConfig } from '../monitor.js';
import { getWorkerEnv } from '../model-contract.js';
import { monitorTeamV2 } from '../runtime-v2.js';
import { refreshTeamAgentLink } from '../ssh-agent.js';
import { absPath, TeamPaths, teamStateRoot } from '../state-paths.js';
import type { TeamConfig } from '../types.js';

// readTeamConfig is wrapped, not replaced: the real function runs, and the test counts the reads the refresh makes.
vi.mock('../monitor.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../monitor.js')>();
  return { ...actual, readTeamConfig: vi.fn(actual.readTeamConfig) };
});

const TEAM = 'ssh-team';
const TMUX = '/tmp/tmux-1000/default,4242,0';
const INSTANCE_ID = '11111111-1111-4111-8111-111111111111';
const SAVED = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, PATH: process.env.PATH };

let root: string;
let home: string;
let calls: string;
let paneAnswer: string;
let envAnswer: string;
let tmuxSocket: string;
const servers: Server[] = [];

function restore(name: 'HOME' | 'USERPROFILE' | 'PATH', value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

beforeEach(() => {
  // Rooted at /tmp: the stable link path must stay under 100 bytes, and a macOS TMPDIR is too long for that.
  root = realpathSync.native(mkdtempSync(join('/tmp', 'wsa-')));
  home = join(root, 'h');
  mkdirSync(home);
  const bin = join(root, 'bin');
  mkdirSync(bin);
  calls = join(root, 'calls');
  paneAnswer = join(root, 'pane-answer');
  envAnswer = join(root, 'env-answer');
  tmuxSocket = join(root, 'tmux.sock');
  writeFileSync(
    join(bin, 'tmux'),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\ncase "$*" in\n*display-message*) cat '${paneAnswer}' ;;\n*) cat '${envAnswer}' ;;\nesac\n`,
  );
  chmodSync(join(bin, 'tmux'), 0o755);
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.PATH = `${bin}${delimiter}${SAVED.PATH ?? ''}`;
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map(closeServer));
  restore('HOME', SAVED.HOME);
  restore('USERPROFILE', SAVED.USERPROFILE);
  restore('PATH', SAVED.PATH);
  rmSync(root, { recursive: true, force: true });
});

async function listen(path: string): Promise<Server> {
  const server = createServer();
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, () => resolve());
  });
  return server;
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

function sessionEnv(agent: string | undefined, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: home,
    USERPROFILE: home,
    OMC_SSH_AGENT_LINK: '1',
    SSH_AUTH_SOCK: agent,
    SSH_CONNECTION: '192.0.2.1 22 192.0.2.2 50000',
    TMUX,
    ...extra,
  };
}

function leaderConfig(leaderPane: string | null): TeamConfig {
  return {
    leader_pane_id: leaderPane,
    tmux_server_identity: {
      socket_path: tmuxSocket,
      server_pid: 4242,
      process_started_at: '2026-12-31T00:00:00.000Z',
    },
  } as unknown as TeamConfig;
}

// Writes the leader's team config where readTeamConfig reads it, so a worker in another directory can find it through OMC_TEAM_LEADER_CWD.
function writeLeaderTeamConfig(leaderDir: string): void {
  const path = absPath(leaderDir, TeamPaths.config(TEAM));
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({
    name: TEAM,
    instance_id: INSTANCE_ID,
    task: 'ssh link',
    agent_type: 'claude',
    worker_launch_mode: 'interactive',
    worker_count: 1,
    max_workers: 20,
    workers: [{ name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [] }],
    created_at: '2026-12-31T00:00:00.000Z',
    tmux_session: `${TEAM}:0`,
    next_task_id: 1,
    leader_pane_id: '%3',
    hud_pane_id: null,
    resize_hook_name: null,
    resize_hook_target: null,
    lifecycle_state: 'active',
    tmux_server_identity: leaderConfig('%3').tmux_server_identity,
  }));
}

// Sets process.env to the values (undefined removes a name) and returns the function that restores them.
function withEnv(values: NodeJS.ProcessEnv): () => void {
  const saved = Object.fromEntries(Object.keys(values).map((name) => [name, process.env[name]]));
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  return () => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
}

// The environment the leader gives a worker: the team, its state root and the leader's cwd, with the agent socket it was given.
function workerEnvOf(agent: string | undefined, leaderDir: string): NodeJS.ProcessEnv {
  return sessionEnv(agent, {
    OMC_TEAM_WORKER: `${TEAM}/worker-1`,
    OMC_TEAM_NAME: TEAM,
    OMC_TEAM_STATE_ROOT: teamStateRoot(leaderDir, TEAM),
    OMC_TEAM_LEADER_CWD: leaderDir,
  });
}

// Runs fn as a worker in cwd: its environment and working directory are in place while fn runs.
async function asWorker<T>(workerEnv: NodeJS.ProcessEnv, cwd: string, fn: () => Promise<T>): Promise<T> {
  const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(cwd);
  const restoreEnv = withEnv(workerEnv);
  try {
    return await fn();
  } finally {
    restoreEnv();
    cwdSpy.mockRestore();
  }
}

// Runs `omc team api` as a worker in cwd and returns the lines it printed.
async function workerTeamApi(workerEnv: NodeJS.ProcessEnv, cwd: string, args: string[]): Promise<string[]> {
  const logs: string[] = [];
  const logSpy = vi.spyOn(console, 'log').mockImplementation((text?: unknown) => {
    logs.push(String(text));
  });
  const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(cwd);
  const restoreEnv = withEnv(workerEnv);
  const exitCode = process.exitCode;
  try {
    await teamCommand(['api', ...args, '--json']);
  } finally {
    restoreEnv();
    cwdSpy.mockRestore();
    logSpy.mockRestore();
    process.exitCode = exitCode;
  }
  return logs;
}

describe.skipIf(process.platform === 'win32')('team worker SSH agent socket', () => {
  it('gives a host worker the stable link of the leader session, and the link points to the leader agent', () => {
    const agent = join(root, 'agent-a.sock');
    const env = sessionEnv(agent);
    const workerEnv = getWorkerEnv(TEAM, 'worker-1', 'codex', env);

    const stable = stableAgentPath(env) as string;
    expect(workerEnv.SSH_AUTH_SOCK).toBe(stable);
    expect(dirname(stable)).toBe(linkDir());
    expect(readlinkSync(stable)).toBe(agent);
    expect(getWorkerEnv(TEAM, 'worker-1', 'codex', sessionEnv(agent, { OMC_TEAM_EXECUTION_BACKEND: 'host' })).SSH_AUTH_SOCK).toBe(stable);
  });

  it('gives a guarded read-only role and a container worker no agent socket, and a writing role one', () => {
    const env = sessionEnv(join(root, 'agent-a.sock'), { OMC_TEAM_WORKER_PERMISSIONS: 'guarded' });
    const stable = stableAgentPath(env) as string;

    expect(getWorkerEnv(TEAM, 'worker-1', 'claude', env, 'critic').SSH_AUTH_SOCK).toBeUndefined();
    expect(getWorkerEnv(TEAM, 'worker-1', 'claude', env, 'executor').SSH_AUTH_SOCK).toBe(stable);
    expect(getWorkerEnv(TEAM, 'worker-1', 'codex', sessionEnv(join(root, 'agent-a.sock'), { OMC_TEAM_EXECUTION_BACKEND: 'docker' })).SSH_AUTH_SOCK).toBeUndefined();
    expect(getWorkerEnv(TEAM, 'worker-1', 'codex', sessionEnv(join(root, 'agent-a.sock'), { OMC_TEAM_EXECUTION_BACKEND: 'podman' })).SSH_AUTH_SOCK).toBeUndefined();
  });

  it('gives a read-only role no agent socket under any permission switch, and an executor one', () => {
    const agent = join(root, 'agent-a.sock');
    const stable = stableAgentPath(sessionEnv(agent)) as string;

    for (const permissions of [undefined, 'bypass', 'guarded', 'probe']) {
      const env = sessionEnv(agent, { OMC_TEAM_WORKER_PERMISSIONS: permissions });
      expect(getWorkerEnv(TEAM, 'worker-1', 'claude', env, 'critic').SSH_AUTH_SOCK).toBeUndefined();
      expect(getWorkerEnv(TEAM, 'worker-1', 'claude', env, 'executor').SSH_AUTH_SOCK).toBe(stable);
    }
    // A resume passes the stored read_guard decision; the socket follows the role, not that decision.
    expect(getWorkerEnv(TEAM, 'worker-1', 'claude', sessionEnv(agent), 'critic', false).SSH_AUTH_SOCK).toBeUndefined();
  });

  it('gives a read-only role no agent socket on codex and gemini under any permission switch, and an executor one', () => {
    const agent = join(root, 'agent-a.sock');
    const stable = stableAgentPath(sessionEnv(agent)) as string;

    for (const permissions of [undefined, 'bypass', 'guarded', 'probe']) {
      const env = sessionEnv(agent, { OMC_TEAM_WORKER_PERMISSIONS: permissions });
      for (const agentType of ['codex', 'gemini'] as const) {
        expect(getWorkerEnv(TEAM, 'worker-1', agentType, env, 'critic').SSH_AUTH_SOCK).toBeUndefined();
        expect(getWorkerEnv(TEAM, 'worker-1', agentType, env, 'executor').SSH_AUTH_SOCK).toBe(stable);
      }
    }
  });

  it('gives a read-only role in a container, without SSH_CONNECTION or with OMC_SSH_AGENT_LINK=0 no agent socket', () => {
    const agent = join(root, 'agent-a.sock');
    for (const env of [
      sessionEnv(agent, { OMC_TEAM_EXECUTION_BACKEND: 'docker' }),
      sessionEnv(agent, { SSH_CONNECTION: undefined }),
      sessionEnv(agent, { OMC_SSH_AGENT_LINK: '0' }),
    ]) {
      expect(getWorkerEnv(TEAM, 'worker-1', 'claude', env, 'critic').SSH_AUTH_SOCK).toBeUndefined();
    }
  });

  it('gives no agent socket without OMC_SSH_AGENT_LINK=1, without SSH_CONNECTION or without a leader socket, and creates nothing', () => {
    const agent = join(root, 'agent-a.sock');
    for (const env of [
      sessionEnv(agent, { OMC_SSH_AGENT_LINK: undefined }),
      sessionEnv(agent, { OMC_SSH_AGENT_LINK: '0' }),
      sessionEnv(agent, { SSH_CONNECTION: undefined }),
      sessionEnv(undefined),
    ]) {
      expect(getWorkerEnv(TEAM, 'worker-1', 'codex', env).SSH_AUTH_SOCK).toBeUndefined();
    }
    expect(existsSync(linkDir())).toBe(false);
  });

  it('after the leader socket A closes, repoints the stable link to the live socket the leader pane names', async () => {
    const aPath = join(root, 'agent-a.sock');
    const bPath = join(root, 'agent-b.sock');
    const a = await listen(aPath);
    const env = sessionEnv(aPath);
    const stable = getWorkerEnv(TEAM, 'worker-1', 'codex', env).SSH_AUTH_SOCK as string;
    await closeServer(a);
    const b = await listen(bPath);
    writeFileSync(paneAnswer, '$7\n');
    writeFileSync(envAnswer, `SSH_AUTH_SOCK=${bPath}\n`);

    await refreshTeamAgentLink(leaderConfig('%3'), { ...env, SSH_AUTH_SOCK: stable });
    expect(readlinkSync(stable)).toBe(bPath);
    expect(readFileSync(calls, 'utf8')).toBe(
      `-S ${tmuxSocket} display-message -p -t %3 #{session_id}\n-S ${tmuxSocket} show-environment -t $7 SSH_AUTH_SOCK\n`,
    );
    await closeServer(b);
  });

  it('leaves the link on a live socket A and asks tmux nothing', async () => {
    const aPath = join(root, 'agent-a.sock');
    const bPath = join(root, 'agent-b.sock');
    const a = await listen(aPath);
    const b = await listen(bPath);
    writeFileSync(paneAnswer, '$7\n');
    writeFileSync(envAnswer, `SSH_AUTH_SOCK=${bPath}\n`);
    const env = sessionEnv(aPath);
    const stable = getWorkerEnv(TEAM, 'worker-1', 'codex', env).SSH_AUTH_SOCK as string;

    await refreshTeamAgentLink(leaderConfig('%3'), { ...env, SSH_AUTH_SOCK: stable });
    expect(readlinkSync(stable)).toBe(aPath);
    expect(existsSync(calls)).toBe(false);
    await closeServer(a);
    await closeServer(b);
  });

  it('leaves the link on dead socket A when the leader pane is not a pane id or the team has no tmux server identity', async () => {
    const aPath = join(root, 'agent-a.sock');
    const bPath = join(root, 'agent-b.sock');
    const a = await listen(aPath);
    const env = sessionEnv(aPath);
    const stable = getWorkerEnv(TEAM, 'worker-1', 'codex', env).SSH_AUTH_SOCK as string;
    await closeServer(a);
    const b = await listen(bPath);
    writeFileSync(paneAnswer, '$7\n');
    writeFileSync(envAnswer, `SSH_AUTH_SOCK=${bPath}\n`);

    await refreshTeamAgentLink(leaderConfig('work'), { ...env, SSH_AUTH_SOCK: stable });
    await refreshTeamAgentLink(leaderConfig(null), { ...env, SSH_AUTH_SOCK: stable });
    await refreshTeamAgentLink({ leader_pane_id: '%3' } as unknown as TeamConfig, { ...env, SSH_AUTH_SOCK: stable });
    expect(readlinkSync(stable)).toBe(aPath);
    expect(existsSync(calls)).toBe(false);
    await closeServer(b);
  });

  it('leaves the link on dead socket A when tmux names no session, and never rejects', async () => {
    const aPath = join(root, 'agent-a.sock');
    const bPath = join(root, 'agent-b.sock');
    const a = await listen(aPath);
    const env = sessionEnv(aPath);
    const stable = getWorkerEnv(TEAM, 'worker-1', 'codex', env).SSH_AUTH_SOCK as string;
    await closeServer(a);
    const b = await listen(bPath);
    writeFileSync(envAnswer, `SSH_AUTH_SOCK=${bPath}\n`);

    for (const pane of ['', 'session-x\n', '%3\n']) {
      writeFileSync(paneAnswer, pane);
      await expect(refreshTeamAgentLink(leaderConfig('%3'), { ...env, SSH_AUTH_SOCK: stable })).resolves.toBeUndefined();
      expect(readlinkSync(stable)).toBe(aPath);
    }
    await closeServer(b);
  });

  it.each([
    { place: 'a worktree without team state', shared: false },
    { place: "the leader's own directory", shared: true },
  ])('repoints a dead link before omc team api from $place, and answers as it does without the refresh', async ({ shared }) => {
    const aPath = join(root, 'agent-a.sock');
    const bPath = join(root, 'agent-b.sock');
    const leaderDir = join(root, 'leader');
    const workerDir = shared ? leaderDir : join(root, 'worker-worktree');
    mkdirSync(workerDir, { recursive: true });
    writeLeaderTeamConfig(leaderDir);
    const created = await executeTeamApiOperation('create-task', { team_name: TEAM, subject: 'ssh link', description: 'read after the refresh' }, leaderDir);
    expect(created.ok).toBe(true);
    const a = await listen(aPath);
    const env = sessionEnv(aPath);
    const stable = getWorkerEnv(TEAM, 'worker-1', 'codex', env).SSH_AUTH_SOCK as string;
    await closeServer(a);
    const b = await listen(bPath);
    writeFileSync(paneAnswer, '$7\n');
    writeFileSync(envAnswer, `SSH_AUTH_SOCK=${bPath}\n`);
    const workerEnv = workerEnvOf(stable, leaderDir);

    const direct = await asWorker(workerEnv, workerDir, () => executeTeamApiOperation('read-task', { team_name: TEAM, task_id: '1' }, workerDir));
    if (!direct.ok) throw new Error(direct.error.message);
    const logs = await workerTeamApi(workerEnv, workerDir, ['read-task', '--input', JSON.stringify({ team_name: TEAM, task_id: '1' })]);

    expect(readlinkSync(stable)).toBe(bPath);
    const response = JSON.parse(logs[0]);
    expect(response.ok).toBe(true);
    expect(response.data).toEqual(direct.data);
    await closeServer(b);
  });

  it('reads no team config for the refresh without SSH_AUTH_SOCK, and reads it for the refresh with one', async () => {
    const aPath = join(root, 'agent-a.sock');
    const leaderDir = join(root, 'leader');
    writeLeaderTeamConfig(leaderDir);
    const readConfig = vi.mocked(readTeamConfig);
    const readArgs = ['read-task', '--input', JSON.stringify({ team_name: TEAM, task_id: '1' })];

    readConfig.mockClear();
    await workerTeamApi(workerEnvOf(undefined, leaderDir), leaderDir, readArgs);
    expect(readConfig).not.toHaveBeenCalled();

    const a = await listen(aPath);
    await workerTeamApi(workerEnvOf(aPath, leaderDir), leaderDir, readArgs);
    expect(readConfig).toHaveBeenCalledWith(TEAM, leaderDir);
    await closeServer(a);
  });

  it('asks tmux nothing from omc team api while the worker link answers', async () => {
    const aPath = join(root, 'agent-a.sock');
    const bPath = join(root, 'agent-b.sock');
    const leaderDir = join(root, 'leader');
    writeLeaderTeamConfig(leaderDir);
    const a = await listen(aPath);
    const b = await listen(bPath);
    writeFileSync(paneAnswer, '$7\n');
    writeFileSync(envAnswer, `SSH_AUTH_SOCK=${bPath}\n`);
    const env = sessionEnv(aPath);
    const stable = getWorkerEnv(TEAM, 'worker-1', 'codex', env).SSH_AUTH_SOCK as string;

    await workerTeamApi(
      sessionEnv(stable, { OMC_TEAM_WORKER: `${TEAM}/worker-1`, OMC_TEAM_NAME: TEAM, OMC_TEAM_LEADER_CWD: leaderDir }),
      root,
      ['read-task', '--input', JSON.stringify({ team_name: TEAM, task_id: '1' })],
    );
    expect(readlinkSync(stable)).toBe(aPath);
    expect(existsSync(calls)).toBe(false);
    await closeServer(a);
    await closeServer(b);
  });

  it('repoints a dead link on a leader monitor cycle, without any worker call', async () => {
    const aPath = join(root, 'agent-a.sock');
    const bPath = join(root, 'agent-b.sock');
    const leaderDir = join(root, 'leader');
    writeLeaderTeamConfig(leaderDir);
    const a = await listen(aPath);
    const env = sessionEnv(aPath);
    const stable = stableAgentPath(env) as string;
    await closeServer(a);
    const b = await listen(bPath);
    writeFileSync(paneAnswer, '$7\n');
    writeFileSync(envAnswer, `SSH_AUTH_SOCK=${bPath}\n`);

    const restoreEnv = withEnv({ ...env, SSH_AUTH_SOCK: aPath });
    try {
      // Only the link is under test here: a failure of the snapshot after the refresh does not change what is checked.
      await monitorTeamV2(TEAM, leaderDir).catch(() => null);
    } finally {
      restoreEnv();
    }
    expect(readlinkSync(stable)).toBe(bPath);
    await closeServer(b);
  });
});
