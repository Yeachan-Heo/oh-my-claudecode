import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { createConnection } from 'node:net';
import { hostname } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { runBounded } from './github-account.mjs';
import { userOmcDir } from './state-root.mjs';

// A stable path for the SSH agent socket of a tmux session. The shell of a long-running session keeps the SSH_AUTH_SOCK it had at start;
// after a reconnect that socket is gone. The stable link in linkDir() is repointed to a live socket that tmux names.
// The feature is off unless OMC_SSH_AGENT_LINK is exactly 1, and it never runs on Windows.
const MAX_PATH_BYTES = 100;
const ALIVE_TIMEOUT_MS = 200;
const TMUX_TIMEOUT_MS = 1_000;
const TMUX_VARIABLE = 'SSH_AUTH_SOCK=';

// The directory of the stable agent links: `<home>/.omc/run`, created with mode 0700.
export function linkDir() {
  return join(userOmcDir(), 'run');
}

// True when the path is a direct child of linkDir().
function inLinkDir(path) {
  return dirname(resolve(path)) === linkDir();
}

function exists(path) {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function isLink(path) {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

// Also sets the mode when the directory already exists with other permissions.
function ensureLinkDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
}

// The stable socket path of this tmux session, or null when the feature is off, on Windows, or when there is no usable socket.
// A socket that already lies in linkDir() is returned as it is. Otherwise the session needs TMUX and SSH_CONNECTION, and the link to
// the current socket is created when it is missing. Returns null and creates nothing when a precondition fails.
export function stableAgentPath(env) {
  if (process.platform === 'win32' || env.OMC_SSH_AGENT_LINK !== '1') return null;
  const agent = env.SSH_AUTH_SOCK;
  if (!agent) return null;
  if (inLinkDir(agent)) return agent;
  if (!env.TMUX || !env.SSH_CONNECTION) return null;
  const digest = createHash('sha256').update(`${hostname()}\0${env.TMUX}`).digest('hex').slice(0, 12);
  const path = join(linkDir(), `ssh-agent-${digest}.sock`);
  if (Buffer.byteLength(path) > MAX_PATH_BYTES) return null;
  try {
    if (!exists(path)) {
      ensureLinkDir(dirname(path));
      symlinkSync(agent, path);
    }
    return path;
  } catch (error) {
    // Another process may create the link between the check and symlinkSync; accept that link.
    if (error.code === 'EEXIST' && isLink(path)) return path;
    return null;
  }
}

// True when a process accepts a connection on the socket within 200 ms. An error or the timeout counts as not alive.
export function agentAlive(socketPath) {
  return new Promise((resolvePromise) => {
    const socket = createConnection(socketPath);
    const finish = (alive) => {
      clearTimeout(timer);
      socket.destroy();
      resolvePromise(alive);
    };
    const timer = setTimeout(() => finish(false), ALIVE_TIMEOUT_MS);
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

// The SSH_AUTH_SOCK value tmux holds for the session, or null when tmux fails, times out or does not have it.
async function tmuxAgentSocket(env, tmuxTarget) {
  const args = [];
  if (tmuxTarget) args.push('-S', tmuxTarget.socketPath);
  args.push('show-environment');
  if (tmuxTarget) args.push('-t', tmuxTarget.session);
  args.push('SSH_AUTH_SOCK');
  const result = await runBounded('tmux', args, { env, timeoutMs: TMUX_TIMEOUT_MS });
  if (result.code !== 0) return null;
  const line = result.stdout.split(/\r?\n/).find((text) => text.startsWith(TMUX_VARIABLE));
  return line === undefined ? null : line.slice(TMUX_VARIABLE.length);
}

// A new agent socket is an absolute path to a socket of this user, outside linkDir().
function usableTarget(path) {
  if (!isAbsolute(path) || inLinkDir(path)) return false;
  try {
    const stat = lstatSync(path);
    return stat.isSocket() && stat.uid === process.getuid?.();
  } catch {
    return false;
  }
}

// Swaps the link through a temporary symlink and a rename, so a reader sees the old target or the new one, never a missing link.
function repoint(link, target) {
  const temp = `${link}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    symlinkSync(target, temp);
    renameSync(temp, link);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

// Repoints this session's link to a live socket that tmux names. Works only when env.SSH_AUTH_SOCK is a link in linkDir(), and does
// nothing when that link still answers. tmuxTarget, when given, selects the tmux server (-S) and session (-t). Returns true when the
// link changed. Never throws: when no live socket is found, the link stays as it is and ssh reports its own error.
export async function refreshAgentLink(env, tmuxTarget) {
  try {
    const link = env.SSH_AUTH_SOCK;
    if (!link || !inLinkDir(link) || !isLink(link)) return false;
    if (await agentAlive(link)) return false;
    const target = await tmuxAgentSocket(env, tmuxTarget);
    if (target === null || !usableTarget(target) || !(await agentAlive(target))) return false;
    repoint(link, target);
    return true;
  } catch {
    return false;
  }
}

function shellQuote(text) {
  return `'${text.replace(/'/g, "'\\''")}'`;
}

// Session start: resolves the stable path, refreshes its link, and appends `export SSH_AUTH_SOCK=...` to the session env file once.
// Every error is swallowed: the env file is advisory, and a missing agent link must not stop the session.
export async function ensureSshAgentEnv(envFile, env) {
  try {
    const path = stableAgentPath(env);
    if (path === null) return;
    await refreshAgentLink({ ...env, SSH_AUTH_SOCK: path });
    if (!envFile) return;
    const line = `export SSH_AUTH_SOCK=${shellQuote(path)}`;
    const current = existsSync(envFile) ? readFileSync(envFile, 'utf8') : '';
    if (current.split('\n').includes(line)) return;
    const separator = current === '' || current.endsWith('\n') ? '' : '\n';
    appendFileSync(envFile, `${separator}${line}\n`);
  } catch {
    // The env file is advisory.
  }
}
