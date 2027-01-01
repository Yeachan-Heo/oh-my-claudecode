// Tests of scripts/lib/ssh-agent-link.mjs: a stable agent socket path per tmux session, repointed to a live socket when the agent changes.
// tmux is a stub on PATH: it prints the answer file and records its arguments. Skipped on Windows, which has no Unix sockets here.
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { basename, delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ensureSshAgentEnv, linkDir, refreshAgentLink, stableAgentPath } from '../../scripts/lib/ssh-agent-link.mjs';

// The first lstat of this path reports it missing, which reproduces a race: another process creates the link after the check.
const hidden = vi.hoisted(() => ({ path: null as string | null }));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const lstatSync = ((...args: Parameters<typeof actual.lstatSync>) => {
    if (hidden.path !== null && String(args[0]) === hidden.path) {
      hidden.path = null;
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    }
    return actual.lstatSync(...args);
  }) as typeof actual.lstatSync;
  return { ...actual, lstatSync };
});

const TMUX = '/tmp/tmux-1000/default,4242,0';
const SAVED = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, PATH: process.env.PATH };

let root: string;
let home: string;
let calls: string;
let answer: string;
const servers: Server[] = [];

function restore(name: 'HOME' | 'USERPROFILE' | 'PATH', value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

beforeEach(() => {
  // Rooted at /tmp: the stable link path must stay under 100 bytes, and a macOS TMPDIR is too long for that.
  root = realpathSync.native(mkdtempSync(join('/tmp', 'sal-')));
  home = join(root, 'h');
  mkdirSync(home);
  const bin = join(root, 'bin');
  mkdirSync(bin);
  calls = join(root, 'calls');
  answer = join(root, 'answer');
  writeFileSync(join(bin, 'tmux'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\ncat '${answer}'\n`);
  chmodSync(join(bin, 'tmux'), 0o755);
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.PATH = `${bin}${delimiter}${SAVED.PATH ?? ''}`;
});

afterEach(async () => {
  hidden.path = null;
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

// A socket file left by a process that died without removing it: nothing listens on it.
async function staleSocket(path: string): Promise<string> {
  const child = spawn(process.execPath, ['-e', `require('node:net').createServer().listen(${JSON.stringify(path)})`]);
  for (let i = 0; i < 500 && !existsSync(path); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  child.kill('SIGKILL');
  await once(child, 'exit');
  expect(existsSync(path)).toBe(true);
  return path;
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

const PRE_TOOL_HOOK = fileURLToPath(new URL('../../scripts/pre-tool-enforcer.mjs', import.meta.url));

// The stdout of the PreToolUse hook for one Bash call. An env entry set to undefined is removed, so the hook sees the variable as unset.
// The advisory throttle keeps one message per session for a cooldown, so each caller picks its own session to see the same first answer.
function runBashHook(env: NodeJS.ProcessEnv, sessionId = 'ssh-agent-link-session'): string {
  const hookEnv = Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  const payload = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' }, cwd: root, session_id: sessionId };
  const result = spawnSync(process.execPath, [PRE_TOOL_HOOK], { cwd: root, env: hookEnv, input: JSON.stringify(payload), encoding: 'utf8' });
  return result.stdout;
}

describe.skipIf(process.platform === 'win32')('ssh-agent-link', () => {
  it('returns null unless OMC_SSH_AGENT_LINK is exactly 1, and creates nothing', () => {
    for (const value of [undefined, '', '0', 'true']) {
      expect(stableAgentPath(sessionEnv(join(root, 'agent-a.sock'), { OMC_SSH_AGENT_LINK: value }))).toBeNull();
    }
    expect(existsSync(linkDir())).toBe(false);
  });

  it('returns a socket that already lies in the link directory', () => {
    const inDir = join(linkDir(), 'ssh-agent-manual.sock');
    expect(stableAgentPath(sessionEnv(inDir, { TMUX: undefined, SSH_CONNECTION: undefined }))).toBe(inDir);
  });

  it('returns null without TMUX, SSH_CONNECTION or a socket, and creates nothing', () => {
    const agent = join(root, 'agent-a.sock');
    expect(stableAgentPath(sessionEnv(agent, { TMUX: undefined }))).toBeNull();
    expect(stableAgentPath(sessionEnv(agent, { SSH_CONNECTION: undefined }))).toBeNull();
    expect(stableAgentPath(sessionEnv(undefined))).toBeNull();
    expect(existsSync(linkDir())).toBe(false);
  });

  it('returns null when the stable path is longer than 100 bytes', () => {
    const longHome = join(root, 'h'.repeat(90));
    process.env.HOME = longHome;
    process.env.USERPROFILE = longHome;
    expect(stableAgentPath(sessionEnv(join(root, 'agent-a.sock'), { HOME: longHome, USERPROFILE: longHome }))).toBeNull();
    expect(existsSync(longHome)).toBe(false);
  });

  it('accepts a link that another process creates between the check and the symlink', async () => {
    const aPath = join(root, 'agent-a.sock');
    const a = await listen(aPath);
    const env = sessionEnv(aPath);
    const stable = stableAgentPath(env) as string;
    hidden.path = stable;

    expect(stableAgentPath(env)).toBe(stable);
    expect(readlinkSync(stable)).toBe(aPath);
    await closeServer(a);
  });

  it('returns null when the path taken in the race is not a link', async () => {
    const aPath = join(root, 'agent-a.sock');
    const a = await listen(aPath);
    const env = sessionEnv(aPath);
    const stable = stableAgentPath(env) as string;
    rmSync(stable);
    writeFileSync(stable, '');
    hidden.path = stable;

    expect(stableAgentPath(env)).toBeNull();
    await closeServer(a);
  });

  it('gives the session file the stable path, and the link points to socket A', async () => {
    const aPath = join(root, 'agent-a.sock');
    const a = await listen(aPath);
    const envFile = join(root, 'session.env');
    writeFileSync(envFile, '');
    const env = sessionEnv(aPath);
    await ensureSshAgentEnv(envFile, env);
    const stable = stableAgentPath(env) as string;
    expect(readFileSync(envFile, 'utf8')).toBe(`export SSH_AUTH_SOCK='${stable}'\n`);
    expect(readlinkSync(stable)).toBe(aPath);
    expect(existsSync(calls)).toBe(false);

    await ensureSshAgentEnv(envFile, env);
    expect(readFileSync(envFile, 'utf8')).toBe(`export SSH_AUTH_SOCK='${stable}'\n`);
    await closeServer(a);
  });

  it('after socket A closes, the same stable path points to the live socket tmux names', async () => {
    const aPath = join(root, 'agent-a.sock');
    const bPath = join(root, 'agent-b.sock');
    const a = await listen(aPath);
    const env = sessionEnv(aPath);
    const stable = stableAgentPath(env) as string;
    await closeServer(a);
    const b = await listen(bPath);
    writeFileSync(answer, `SSH_AUTH_SOCK=${bPath}\n`);

    expect(await refreshAgentLink({ ...env, SSH_AUTH_SOCK: stable })).toBe(true);
    expect(readlinkSync(stable)).toBe(bPath);
    expect(readFileSync(calls, 'utf8')).toBe('show-environment SSH_AUTH_SOCK\n');
    await closeServer(b);
  });

  it('passes the tmux server socket and session as -S and -t', async () => {
    const aPath = join(root, 'agent-a.sock');
    const bPath = join(root, 'agent-b.sock');
    const a = await listen(aPath);
    const env = sessionEnv(aPath);
    const stable = stableAgentPath(env) as string;
    await closeServer(a);
    const b = await listen(bPath);
    writeFileSync(answer, `SSH_AUTH_SOCK=${bPath}\n`);

    expect(await refreshAgentLink({ ...env, SSH_AUTH_SOCK: stable }, { socketPath: '/tmp/tmux-1000/work', session: 'work' })).toBe(true);
    expect(readlinkSync(stable)).toBe(bPath);
    expect(readFileSync(calls, 'utf8')).toBe('-S /tmp/tmux-1000/work show-environment -t work SSH_AUTH_SOCK\n');
    await closeServer(b);
  });

  it('keeps the link on live socket A and does not ask tmux', async () => {
    const aPath = join(root, 'agent-a.sock');
    const bPath = join(root, 'agent-b.sock');
    const a = await listen(aPath);
    const b = await listen(bPath);
    writeFileSync(answer, `SSH_AUTH_SOCK=${bPath}\n`);
    const env = sessionEnv(aPath);
    const stable = stableAgentPath(env) as string;

    expect(await refreshAgentLink({ ...env, SSH_AUTH_SOCK: stable })).toBe(false);
    expect(readlinkSync(stable)).toBe(aPath);
    expect(existsSync(calls)).toBe(false);
    await closeServer(a);
    await closeServer(b);
  });

  it('leaves the link on dead socket A when tmux gives no usable socket', async () => {
    const aPath = join(root, 'agent-a.sock');
    const a = await listen(aPath);
    const env = sessionEnv(aPath);
    const stable = stableAgentPath(env) as string;
    await closeServer(a);

    const plainFile = join(root, 'plain');
    writeFileSync(plainFile, '');
    const deadPath = await staleSocket(join(root, 'agent-dead.sock'));
    const answers = ['', `SSH_AUTH_SOCK=${plainFile}\n`, `SSH_AUTH_SOCK=${deadPath}\n`, '-SSH_AUTH_SOCK\n'];
    for (const text of answers) {
      writeFileSync(answer, text);
      expect(await refreshAgentLink({ ...sessionEnv(aPath), SSH_AUTH_SOCK: stable })).toBe(false);
      expect(readlinkSync(stable)).toBe(aPath);
    }
  });

  it('does nothing when SSH_AUTH_SOCK is not a link in the link directory', async () => {
    const aPath = join(root, 'agent-a.sock');
    const a = await listen(aPath);
    await closeServer(a);
    writeFileSync(answer, `SSH_AUTH_SOCK=${aPath}\n`);

    expect(await refreshAgentLink(sessionEnv(aPath))).toBe(false);
    expect(existsSync(calls)).toBe(false);
  });

  it('leaves the session file and the directory alone without SSH_CONNECTION or with OMC_SSH_AGENT_LINK=0', async () => {
    const envFile = join(root, 'session.env');
    writeFileSync(envFile, 'export FOO=1\n');
    const agent = join(root, 'agent-a.sock');
    await ensureSshAgentEnv(envFile, sessionEnv(agent, { SSH_CONNECTION: undefined }));
    await ensureSshAgentEnv(envFile, sessionEnv(agent, { OMC_SSH_AGENT_LINK: '0' }));

    expect(readFileSync(envFile, 'utf8')).toBe('export FOO=1\n');
    expect(existsSync(linkDir())).toBe(false);
  });

  it('leaves the link on one live socket and no temporary file when two refreshes run at once', async () => {
    const aPath = join(root, 'agent-a.sock');
    const bPath = join(root, 'agent-b.sock');
    const a = await listen(aPath);
    const env = sessionEnv(aPath);
    const stable = stableAgentPath(env) as string;
    await closeServer(a);
    const b = await listen(bPath);
    writeFileSync(answer, `SSH_AUTH_SOCK=${bPath}\n`);

    const results = await Promise.all([refreshAgentLink({ ...env, SSH_AUTH_SOCK: stable }), refreshAgentLink({ ...env, SSH_AUTH_SOCK: stable })]);
    expect(results.some(Boolean)).toBe(true);
    expect(readlinkSync(stable)).toBe(bPath);
    expect(readdirSync(linkDir())).toEqual([basename(stable)]);
    await closeServer(b);
  });

  it('repoints the stable link to live socket B from the Bash hook when OMC_SSH_AGENT_LINK is 1', async () => {
    const aPath = join(root, 'agent-a.sock');
    const bPath = join(root, 'agent-b.sock');
    const a = await listen(aPath);
    const env = sessionEnv(aPath);
    const stable = stableAgentPath(env) as string;
    await closeServer(a);
    const b = await listen(bPath);
    writeFileSync(answer, `SSH_AUTH_SOCK=${bPath}\n`);

    runBashHook(env);
    expect(readlinkSync(stable)).toBe(bPath);
    await closeServer(b);
  });

  it('leaves the link on dead socket A and does not ask tmux from the Bash hook when OMC_SSH_AGENT_LINK is not 1', async () => {
    const aPath = join(root, 'agent-a.sock');
    const bPath = join(root, 'agent-b.sock');
    const a = await listen(aPath);
    const stable = stableAgentPath(sessionEnv(aPath)) as string;
    await closeServer(a);
    const b = await listen(bPath);
    writeFileSync(answer, `SSH_AUTH_SOCK=${bPath}\n`);

    runBashHook(sessionEnv(aPath, { OMC_SSH_AGENT_LINK: undefined }));
    expect(readlinkSync(stable)).toBe(aPath);
    expect(existsSync(calls)).toBe(false);
    await closeServer(b);
  });

  it('gives the same Bash hook answer when tmux fails as without the feature', async () => {
    const aPath = join(root, 'agent-a.sock');
    const a = await listen(aPath);
    await closeServer(a);
    // No answer file: the tmux stub exits with an error. Separate sessions, so the second run is not throttled by the first.
    const withLink = runBashHook(sessionEnv(aPath), 'ssh-agent-link-with');
    const withoutLink = runBashHook(sessionEnv(aPath, { OMC_SSH_AGENT_LINK: undefined }), 'ssh-agent-link-without');
    expect(withLink).toBe(withoutLink);
  });
});
