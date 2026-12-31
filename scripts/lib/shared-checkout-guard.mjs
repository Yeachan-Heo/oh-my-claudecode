/* global process */
// Shared checkout guard (opt-in: OMC_SHARED_CHECKOUT_GUARD=1). A branch change or a worktree removal in a checkout that another
// live session works in is refused once, naming those sessions. The same command repeated goes through, and so does one when a
// session is not known: no session_id, a read error or a timeout. Every error, and a call that runs past its time budget, lets the
// command pass.
//
// Session checkouts: recordSessionCheckout keeps, per session, the checkout root the session last ran its tools in, at
// <claude config dir>/.omc/session-checkouts/<first 32 hex chars of sha256(session id)>.json as {root, updated_at}. The list of
// live sessions from `claude agents --json` alone decides who is alive; the entry only says which checkout a session works in
// (a session that cd'ed into another worktree), and a session without an entry is placed by its cwd.
//
// Refusal memory: the session's shared-checkout-state.json holds {refused: [{kind, root, sessions}]}, the ids of the other
// sessions already named for each kind of change in each checkout. A refusal happens only while a live session is missing from
// that list, and it adds every live session to it, so the next run of the same command passes.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, unlinkSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { atomicWriteFileSync } from './atomic-write.mjs';
import { getClaudeConfigDir } from './config-dir.mjs';
import { isHeadlessClaude, readClaudeAgents } from './jev-pool.mjs';
import { resolveOmcStateRoot, resolveSessionStatePathsForHook } from './state-root.mjs';

const STATE_NAME = 'shared-checkout';
const SESSION_CHECKOUT_DIR = 'session-checkouts';
const SESSION_CHECKOUT_TTL_MS = 30 * 24 * 3_600_000;
const HEARTBEAT_TTL_MS = 10 * 60_000;
const CLAUDE_AGENTS_TIMEOUT_MS = 3_000;
const GIT_TIMEOUT_MS = 2_000;
const TMUX_TIMEOUT_MS = 2_000;
// One sharedCheckoutRefusal call, all its steps together. Past it the command passes.
const CALL_BUDGET_MS = 8_000;
// The hook runner kills the hook at OMC_HOOK_DEADLINE_MS (epoch ms); the call ends this much earlier, so its answer is written in time.
const HOOK_CUSHION_MS = 500;
const PANE_ID = /^%\d+$/;
const SWITCH_LINE = "Changing the branch here would put that session's next commits on the wrong branch.";
const REMOVE_LINE = 'Removing this worktree would delete the directory that session works in.';
const AGAIN_LINE = 'If the user wants the change in this directory, run the same command again. It is refused only once for these sessions.';

/** The guard is opt-in: only OMC_SHARED_CHECKOUT_GUARD set to exactly 1 turns it on, and it also turns on the recording of session checkouts. */
export function sharedCheckoutGuardOn(env = process.env) {
  return env?.OMC_SHARED_CHECKOUT_GUARD === '1';
}

/**
 * One sharedCheckoutRefusal call: its deadline (the call budget, or the hook deadline less HOOK_CUSHION_MS when that comes first), the
 * session list it reads once (agents), and the tmux panes per server.
 */
function newBudget(env = process.env) {
  const enclosing = Number(env?.OMC_HOOK_DEADLINE_MS);
  const ownDeadline = Date.now() + CALL_BUDGET_MS;
  const deadlineAt = enclosing > 0 ? Math.min(ownDeadline, enclosing - HOOK_CUSHION_MS) : ownDeadline;
  return { deadlineAt, agents: undefined, panes: new Map() };
}

/** Throws when the call has used its time budget. */
function assertTimeLeft(budget) {
  if (Date.now() >= budget.deadlineAt) throw new Error('shared checkout guard: the call ran past its time budget');
}

/** The time one step may take: its own limit, cut to what the call has left. Throws when the call has no time left. */
function stepTimeout(budget, limit) {
  const left = budget.deadlineAt - Date.now();
  if (left <= 0) throw new Error('shared checkout guard: the call ran past its time budget');
  return Math.min(limit, left);
}

/** The top of the git checkout that holds `dir` (a worktree's `.git` file counts), resolved with realpath; null outside a repository. */
export function checkoutRoot(dir) {
  if (typeof dir !== 'string' || dir === '') return null;
  let current = resolve(dir);
  while (!existsSync(join(current, '.git'))) {
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
  try {
    return realpathSync(current);
  } catch {
    return null;
  }
}

function readJson(file) {
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : null;
  } catch {
    return null;
  }
}

function sessionCheckoutPath(sessionId) {
  const key = createHash('sha256').update(String(sessionId)).digest('hex').slice(0, 32);
  return join(getClaudeConfigDir(), '.omc', SESSION_CHECKOUT_DIR, `${key}.json`);
}

/** The root recorded for a session: {root} (null outside a repository), or undefined when there is no readable entry. */
function recordedRoot(sessionId) {
  const data = readJson(sessionCheckoutPath(sessionId));
  return data && (typeof data.root === 'string' || data.root === null) ? { root: data.root } : undefined;
}

/**
 * Records the checkout root a session runs in. The entry is rewritten only when the root differs from the one in it.
 * Never throws: a failed write leaves the previous entry, which is a hint and not a lock.
 */
export function recordSessionCheckout({ sessionId, cwd, env = process.env } = {}) {
  if (!sharedCheckoutGuardOn(env) || !sessionId || typeof cwd !== 'string') return;
  try {
    const root = checkoutRoot(cwd);
    if (recordedRoot(sessionId)?.root === root) return;
    atomicWriteFileSync(sessionCheckoutPath(sessionId), `${JSON.stringify({ root, updated_at: new Date().toISOString() }, null, 2)}\n`);
  } catch {
    // The entry is a hint: the previous one stays.
  }
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function heartbeatFresh(file, now) {
  const heartbeat = readJson(file);
  if (!heartbeat || heartbeat.alive !== true || typeof heartbeat.last_turn_at !== 'string') return false;
  const at = Date.parse(heartbeat.last_turn_at);
  return Number.isFinite(at) && now - at < HEARTBEAT_TTL_MS;
}

/** The tmux server a team config records as {socket_path, server_pid}, or undefined when it records none usable. */
function serverIdentityOf(config) {
  const identity = config.tmux_server_identity;
  if (!identity || typeof identity !== 'object') return undefined;
  const usable = typeof identity.socket_path === 'string' && identity.socket_path !== '' && Number.isSafeInteger(identity.server_pid) && identity.server_pid > 0;
  return usable ? identity : undefined;
}

/**
 * The panes of one tmux server as pane id -> alive, or null when the recorded identity is missing, tmux cannot list the panes, or the
 * server that answers is not the recorded one (its pane ids mean other panes). The pid is read with the panes in one call, cached per server.
 */
function tmuxPanes(budget, identity, env) {
  const key = identity.socket_path;
  if (!budget.panes.has(key)) {
    const args = ['-S', identity.socket_path, 'list-panes', '-a', '-F', '#{pid} #{pane_id} #{pane_dead}'];
    const result = spawnSync('tmux', args, { encoding: 'utf8', timeout: stepTimeout(budget, TMUX_TIMEOUT_MS), env, windowsHide: true });
    let panes = null;
    if (!result.error && result.status === 0) {
      const rows = String(result.stdout).split('\n').map((line) => line.trim().split(' ')).filter(([, id]) => id);
      if (rows.every(([pid]) => Number(pid) === identity.server_pid)) {
        panes = new Map(rows.map(([, id, dead]) => [id, dead === '0']));
      }
    }
    budget.panes.set(key, panes);
  }
  return budget.panes.get(key);
}

/** Whether a team worker still runs: its pane when the pane id is a tmux pane of the recorded server, else its process, else its heartbeat. */
function workerAlive({ worker, identity, heartbeatFile, now, env, budget }) {
  const pane = worker.pane_id;
  if (pane === undefined || pane === null || pane === '') return heartbeatFresh(heartbeatFile, now);
  if (typeof pane === 'string' && PANE_ID.test(pane) && identity) {
    const panes = tmuxPanes(budget, identity, env);
    if (panes) return panes.get(pane) === true;
  }
  if (Number.isInteger(worker.pid) && worker.pid > 0) return pidAlive(worker.pid);
  return heartbeatFresh(heartbeatFile, now);
}

/** Live team workers of other providers whose working directory is in `root`, as {id, label}. Parked and own workers are skipped. */
function teamWorkers(omcRoot, root, env, now, budget) {
  const teamsDir = join(omcRoot, 'state', 'team');
  let teams;
  try {
    teams = readdirSync(teamsDir);
  } catch {
    return [];
  }
  const found = [];
  for (const team of teams) {
    const config = readJson(join(teamsDir, team, 'config.json'));
    if (!config || !Array.isArray(config.workers)) continue;
    const identity = serverIdentityOf(config);
    for (const worker of config.workers) {
      if (!worker || typeof worker !== 'object' || typeof worker.name !== 'string') continue;
      if (typeof worker.worker_cli !== 'string' || worker.worker_cli === 'claude') continue; // claude workers are listed as sessions
      if (typeof worker.working_dir !== 'string' || checkoutRoot(worker.working_dir) !== root) continue;
      const id = `${team}/${worker.name}`;
      if (id === env?.OMC_TEAM_WORKER || (worker.parked !== undefined && worker.parked !== null)) continue;
      const heartbeatFile = join(teamsDir, team, 'workers', worker.name, 'heartbeat.json');
      if (!workerAlive({ worker, identity, heartbeatFile, now, env, budget })) continue;
      found.push({ id, label: `${worker.name} of team ${team} (${worker.worker_cli})` });
    }
  }
  return found;
}

/** Other live Claude sessions whose checkout is `root`, as {id, label}. The session list is read once per budget. Throws when it cannot be read. */
function claudeSessions(root, sessionId, env, budget) {
  if (budget.agents === undefined) {
    budget.agents = readClaudeAgents({ env, timeoutMs: stepTimeout(budget, CLAUDE_AGENTS_TIMEOUT_MS) });
  }
  const read = budget.agents;
  if (read.error !== undefined) throw new Error(`claude agents: ${read.error}`);
  const found = [];
  for (const row of read.agents) {
    if (!row || typeof row !== 'object') continue;
    const pid = row.pid;
    if (!Number.isInteger(pid) || pid <= 0) continue;
    if (sessionId && row.sessionId === sessionId) continue;
    if (pid === Number(env?.CLAUDE_PID)) continue;
    if (isHeadlessClaude(pid)) continue;
    const recorded = typeof row.sessionId === 'string' ? recordedRoot(row.sessionId) : undefined;
    const rowRoot = recorded ? recorded.root : checkoutRoot(row.cwd);
    if (rowRoot !== root) continue;
    const id = typeof row.sessionId === 'string' && row.sessionId !== '' ? row.sessionId : `pid:${pid}`;
    const name = [row.name, row.sessionId].find((value) => typeof value === 'string' && value !== '') ?? 'session';
    const status = [row.status, row.state].find((value) => typeof value === 'string' && value !== '') ?? 'unknown';
    found.push({ id, label: `"${name}" (${status}, pid ${pid})` });
  }
  return found;
}

/**
 * The other live sessions in the checkout `root`, as [{id, label}]. A Claude session is a row of `claude agents --json` with a
 * numeric pid, except this session, the process named by CLAUDE_PID and headless `claude -p` processes; its checkout is the root
 * recorded for it, else the root of its cwd. A team worker is a worker of a non-claude provider under omcRoot whose working
 * directory is in `root`, unless it is this worker, parked, or no longer running. Throws when the session list cannot be read.
 */
export function otherSessions({ root, sessionId, env = process.env, omcRoot, now = Date.now(), budget = newBudget(env) }) {
  return [
    ...claudeSessions(root, sessionId, env, budget),
    ...(typeof omcRoot === 'string' ? teamWorkers(omcRoot, root, env, now, budget) : []),
  ];
}

function gitRun(args, cwd, env, budget) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: stepTimeout(budget, GIT_TIMEOUT_MS), env, windowsHide: true });
  if (result.error) throw result.error;
  return { status: result.status, stdout: String(result.stdout ?? '').trim() };
}

/** A ref that is neither a branch name nor checkable here: `-` (the previous branch) and `@{-N}`. */
const isPreviousRef = (ref) => ref === '-' || /^@\{-\d+\}$/.test(ref);

/**
 * The changes that have an effect, each with the checkout it touches: {kind, root, ref, path}. A switch to the current branch or to
 * HEAD, a switch to a name that is neither a commit nor a remote branch (a path) and a removal of a path that does not exist do nothing.
 * Throws when git cannot answer in time.
 */
function effectiveChanges(changes, env, budget) {
  const found = [];
  for (const change of changes) {
    if (!change || typeof change !== 'object') continue;
    if (change.kind === 'remove') {
      const path = typeof change.path === 'string' ? resolve(change.path) : null;
      const root = path && existsSync(path) ? checkoutRoot(path) : null;
      if (root) found.push({ kind: 'remove', root, ref: null, path });
      continue;
    }
    if (change.kind !== 'switch') continue;
    const dir = typeof change.dir === 'string' ? resolve(change.dir) : null;
    const root = checkoutRoot(dir);
    if (!root) continue;
    const ref = typeof change.ref === 'string' && !isPreviousRef(change.ref) ? change.ref : null;
    // HEAD is the commit already checked out: moving to it changes no branch.
    if (ref === 'HEAD') continue;
    if (ref !== null) {
      const current = gitRun(['symbolic-ref', '--short', 'HEAD'], dir, env, budget);
      if (current.status === 0 && current.stdout === ref) continue;
      const commit = gitRun(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], dir, env, budget).status === 0;
      // A name that is neither a commit nor a remote branch is a path (a file restore, a deleted file): git only checks files out.
      const remote = gitRun(['for-each-ref', '--count=1', '--format=%(refname)', `refs/remotes/*/${ref}`], dir, env, budget).stdout !== '';
      if (!commit && !remote) continue;
    }
    found.push({ kind: 'switch', root, ref, path: null });
  }
  return found;
}

/** The refusal text of one change; the branch placeholder stands in for a ref the change does not name. */
function refusalText({ kind, root, ref, sessions }) {
  const list = sessions.map((session) => session.label).join(', ');
  const lines = [`Git guardrail: this command was not run. Another session works in the same checkout (${root}): ${list}.`];
  if (kind === 'remove') {
    lines.push(REMOVE_LINE);
  } else {
    const branch = ref ?? '<branch>';
    lines.push(SWITCH_LINE, `Use a separate copy: git worktree add ../${basename(root)}-${branch} ${branch}`);
  }
  lines.push(AGAIN_LINE);
  return lines.join('\n');
}

/** Removes the checkout entries older than 30 days. Entries that cannot be read stay. */
function pruneSessionCheckouts(now) {
  const dir = join(getClaudeConfigDir(), '.omc', SESSION_CHECKOUT_DIR);
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const file = join(dir, name);
    const at = Date.parse(readJson(file)?.updated_at);
    if (Number.isFinite(at) && now - at > SESSION_CHECKOUT_TTL_MS) {
      try {
        unlinkSync(file);
      } catch {
        // Removed by another hook: nothing to do.
      }
    }
  }
}

/**
 * The refusal text for a branch change or a worktree removal that would move the work of another live session, or null to let
 * the command through. `changes` are {kind: 'switch' | 'remove', dir, ref, path}: for a switch `ref` is the branch it names
 * (null when it creates or detaches) and `path` is null; for a remove `path` is the worktree removed and `ref` is null. Each
 * kind of change in each checkout is refused once for the sessions named. Every error passes the command, a missing session_id
 * included. The call has CALL_BUDGET_MS in all, and never past the hook deadline (OMC_HOOK_DEADLINE_MS less HOOK_CUSHION_MS): the
 * session list and the tmux panes are read at most once, and a call that runs past the budget passes the command.
 */
export async function sharedCheckoutRefusal({ changes, sessionId, directory, env = process.env, now = Date.now() } = {}) {
  if (!sharedCheckoutGuardOn(env) || !sessionId || typeof directory !== 'string' || !Array.isArray(changes)) return null;
  try {
    const budget = newBudget(env);
    try {
      pruneSessionCheckouts(now);
    } catch {
      // Cleanup only: a failure keeps the entries and never refuses.
    }
    const targets = effectiveChanges(changes, env, budget);
    if (targets.length === 0) return null;
    const omcRoot = await resolveOmcStateRoot(directory);
    const memoryFile = (await resolveSessionStatePathsForHook(directory, STATE_NAME, sessionId)).writePath;
    const memory = readJson(memoryFile);
    const refused = Array.isArray(memory?.refused) ? memory.refused : [];
    const texts = [];
    const seen = new Set();
    for (const target of targets) {
      assertTimeLeft(budget);
      const key = `${target.kind}\0${target.root}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const sessions = otherSessions({ root: target.root, sessionId, env, omcRoot, now, budget });
      const entry = refused.find((item) => item?.kind === target.kind && item?.root === target.root);
      const named = new Set(Array.isArray(entry?.sessions) ? entry.sessions : []);
      if (sessions.every((session) => named.has(session.id))) continue;
      texts.push(refusalText({ ...target, sessions }));
      const union = [...new Set([...named, ...sessions.map((session) => session.id)])];
      if (entry) entry.sessions = union;
      else refused.push({ kind: target.kind, root: target.root, sessions: union });
    }
    if (texts.length === 0) return null;
    assertTimeLeft(budget);
    atomicWriteFileSync(memoryFile, `${JSON.stringify({ refused }, null, 2)}\n`);
    return texts.join('\n\n');
  } catch {
    return null;
  }
}
