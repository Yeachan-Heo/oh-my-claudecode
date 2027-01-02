// Automatic checkpoints and turn commits, driven by the UserPromptSubmit and PreToolUse hooks.
//
// The hook scripts check the switches (auto-checkpoint-switch.mjs) before they load this module, so with both switches off the
// hooks start no extra work. The per-turn state lives in <stateDir>/sessions/<session>/auto-checkpoint.json:
//   turn        number of the turn (the count of prompts in the session)
//   prompt      the first 80 characters of the prompt, masked
//   snapshots   "<turn>:<agent>:<repository root>" keys that already have a checkpoint
//   startDirty  path -> hash of the files that were dirty when the turn began (for the turn commit); null when that list could not be taken
//   saved       the user's dirty tracked files were saved apart in this turn
//   notified    the commit failure notice was already shown in this session
//   leftOut     paths already named in this turn as left out of the turn commit for their credential-like name
//   snapshotNotified, filterNotified  the timeout and the filter notices were already shown in this session
//   snapshotTimeoutTurns  the turns in a row whose snapshot timed out; a turn that gets its point ends the row
//   lastTimeoutTurn       the turn last counted in snapshotTimeoutTurns, so a turn with several timed-out calls counts once
//   pointedTurn           the turn that got its point; a call of it that times out later does not count in the row
//   The last two fields, the reset of snapshotNotified after a point, and the background indexing after a timeout are all on only with
//   OMC_CHECKPOINT_WARMUP=1 (warmupOn). Without it the state and the notices are those of the hook without warm-up.
//
// The work points of OMC_PRESERVE_DIRTY (saveWork) do not use that state: a team worker, or a call in another worktree than the
// prompt's, has no turn. Their own file, work-point.json next to it, holds for each repository, by its root:
//   pausedUntil     a snapshot failed, and none is tried before this time
//   reported        the untracked files the last point left out for their size; a notice names only the ones not in this list
// The filter notice of a work point is the session's (filterNotified in the session state above), so a write and a program call share it.

import { accessSync, constants, mkdirSync, readFileSync, realpathSync, renameSync, rmdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { maskSecrets } from './jev-mask.mjs';
import { commitTurnChanges, COMMIT_TIMEOUT_MS, dirtySnapshot, leftOutFiles, notInHead, repoRoot, RESTORE_TIMEOUT_MS, saveDirtyTracked } from './auto-commit.mjs';
import { TOOLPRUNE_MCP_PREFIX } from './toolprune.mjs';
import { autoCheckpointsOn, gitRoot, unsafeCheckpointRoot, workPointsOn } from './auto-checkpoint-switch.mjs';
import { startCheckpointWarmup } from './checkpoint-warmup-launch.mjs';
import { bashOnlyReads } from './effect-guard.mjs';
import { preserveMaxBytesFromEnv } from './preserve-worktree.mjs';
import { resolveSessionStatePathsForHook } from './state-root.mjs';

const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Bash', 'PowerShell', 'ast_grep_replace', 'lsp_rename', 'python_repl', 'research_exec']);
// The tools that run a program or another agent. The text of the call does not tell which files it changes or removes. A custom tool of the user
// has a name of its own, so it is not here.
const PROGRAM_TOOLS = new Set(['Bash', 'Monitor', 'PowerShell', 'python_repl', 'research_exec', 'debug', 'acp_run', 'sandbox_run', 'sandbox_batch']);
// These run in the directory of the shell, which a cd moves. The other program tools run in the process of the OMC tool server.
const SHELL_TOOLS = new Set(['Bash', 'Monitor', 'PowerShell']);
// The file tools name each file by its path, so their point is taken in the session's directory.
const FILE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
// The argument that names the directory a program tool runs in.
const DIRECTORY_ARGUMENTS = new Map([['debug', 'cwd'], ['acp_run', 'cwd'], ['python_repl', 'projectDir']]);
// The OMC tool server names its tools mcp__plugin_oh-my-claudecode_t__<name> in the plugin and mcp__t__<name> in an SDK session.
const OMC_MCP_PREFIXES = [TOOLPRUNE_MCP_PREFIX, 'mcp__t__'];
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;
const PROMPT_CHARS = 80;
const SNAPSHOT_TIMEOUT_MS = 8000;
// The filter search is a config read with its own limit, shorter than the call's. A slow search is a timeout, as a slow snapshot is, and it
// does not use up the time the snapshot needs.
const FILTER_SEARCH_TIMEOUT_MS = 2000;
const SNAPSHOT_TIMED_OUT = /timed out|time limit reached/;
export const AUTO_CHECKPOINT_TIMEOUT_NOTICE = `OMC auto checkpoint skipped: the snapshot of this turn took longer than ${SNAPSHOT_TIMEOUT_MS / 1000} s, so this turn has no checkpoint and undo cannot restore its files from one.`;
// A timed-out snapshot starts the indexing in the background, so that a later turn can have a point. The first notice says so when it did.
const WARMUP_NOTICE = ' OMC now indexes the files in the background, so that a later turn can have a checkpoint.';
const SNAPSHOT_STREAK_TURNS = 3;
export const AUTO_CHECKPOINT_STREAK_NOTICE = `OMC auto checkpoint skipped again: the snapshot still takes longer than ${SNAPSHOT_TIMEOUT_MS / 1000} s, so the last ${SNAPSHOT_STREAK_TURNS} turns have no checkpoint. To save a restore point now, run: omc checkpoint create --label before-changes`;
export const AUTO_CHECKPOINT_FAILED_NOTICE = 'OMC auto checkpoint skipped: the snapshot of this turn failed, so this turn has no checkpoint and undo cannot restore its files from one. Reason:';
export const AUTO_CHECKPOINT_FILTER_NOTICE = 'OMC auto checkpoint skipped: this repository configures a git clean or process filter (filter.<name>.clean or .process). A snapshot would run that program before you approve anything, so automatic checkpoints stay off here while it is configured. Undo cannot restore the files of this turn.';
// A failed snapshot can take SNAPSHOT_TIMEOUT_MS, so the calls after it do not each try again.
const WORK_POINT_PAUSE_MS = 5 * 60 * 1000;
export const WORK_POINT_FAILED_NOTICE = `OMC could not save your uncommitted work before this program ran, and does not try again for ${WORK_POINT_PAUSE_MS / 60_000} minutes. Work a program destroys until then cannot be restored from a checkpoint. Reason:`;
// A failed snapshot with little time left in its call: no pause is set, so the next call tries again.
export const WORK_POINT_FAILED_BRIEF_NOTICE = 'OMC could not save your uncommitted work before this program ran. Work a program destroys in that case cannot be restored from a checkpoint. Reason:';
// A call whose time limit ran out before a directory was tried names that directory: the call takes no point there.
function skippedForTimeNotice(directory) {
  return `OMC skipped the checkpoint of ${directory}: the time limit of this call ran out before that directory was tried.`;
}
// Parallel PreToolUse hooks of one session wait for each other for at most LOCK_WAIT_MS (the hook timeout is 60 s).
// A lock older than LOCK_STALE_MS was left by a killed process.
const LOCK_WAIT_MS = 20_000;
const LOCK_STALE_MS = 60_000;
const LOCK_POLL = new Int32Array(new SharedArrayBuffer(4));

/** The tool name without the OMC server prefix; other MCP servers keep their full name. */
function bareToolName(toolName) {
  const prefix = OMC_MCP_PREFIXES.find((candidate) => toolName.startsWith(candidate));
  return prefix ? toolName.slice(prefix.length) : toolName;
}

function statePath(stateDir, sessionId) {
  return join(stateDir, 'sessions', sessionId, 'auto-checkpoint.json');
}

function readState(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

function writeState(path, state) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state));
  renameSync(tmp, path);
}

/**
 * Run fn holding the state lock of the session (a lock directory next to the state file). Waits at most LOCK_WAIT_MS;
 * when the lock cannot be had, fn runs anyway, so a broken lock never blocks a tool.
 */
async function withStateLock(path, fn) {
  const lock = `${path}.lock`;
  mkdirSync(dirname(path), { recursive: true });
  const deadline = Date.now() + LOCK_WAIT_MS;
  let held = false;
  while (!held) {
    try {
      mkdirSync(lock);
      held = true;
    } catch (error) {
      if (error.code !== 'EEXIST') break;
      try {
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) {
          takeOverStaleLock(lock);
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) break;
      Atomics.wait(LOCK_POLL, 0, 0, 50);
    }
  }
  try {
    return await fn();
  } finally {
    if (held) {
      try {
        rmdirSync(lock);
      } catch {
        // Already removed as stale by another hook.
      }
    }
  }
}

/**
 * Removes a lock directory that was found stale. It is renamed first, so the directory removed is the one that was checked: a lock another
 * hook took in the meantime comes back, and its owner keeps it. Throws when the lock is gone already; the caller tries again.
 */
function takeOverStaleLock(lock) {
  const taken = `${lock}.${process.pid}.${Date.now().toString(36)}.${Math.random().toString(36).slice(2)}.stale`;
  renameSync(lock, taken);
  if (Date.now() - statSync(taken).mtimeMs > LOCK_STALE_MS) {
    rmdirSync(taken);
    return;
  }
  try {
    renameSync(taken, lock);
  } catch {
    // Another hook made a lock meanwhile. Its lock stays, and the live lock that was moved away is dropped: the owner of that one
    // removes the lock by path when it ends, so this window is the one a lock race can still take.
    rmdirSync(taken);
  }
}

function loadCheckpoints() {
  return import(pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'dist', 'features', 'checkpoint', 'index.js')).href);
}

/** Checkpoint label part for the agent: the agent id when the call comes from a subagent, otherwise "main". */
function agentLabel(agentId) {
  if (typeof agentId !== 'string') return 'main';
  const safe = agentId.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64);
  return safe || 'main';
}

/** Turn commits are on: OMC_AUTO_COMMIT=1 and the auto-commit switch is not in OMC_SKIP_HOOKS. */
function turnCommitsOn() {
  const skipHooks = (process.env.OMC_SKIP_HOOKS || '').split(',').map((s) => s.trim());
  return process.env.OMC_AUTO_COMMIT === '1' && !skipHooks.includes('auto-commit');
}

/** The background indexing after a timed-out snapshot is on only with OMC_CHECKPOINT_WARMUP=1. */
function warmupOn() {
  return process.env.OMC_CHECKPOINT_WARMUP === '1';
}

/**
 * UserPromptSubmit: start a new turn of the session. Records the prompt and, when turn commits are on, the dirty files
 * at this point, so that the turn commit later leaves out what the user had changed before the turn.
 */
export async function onTurn({ sessionId, prompt, cwd, stateDir }) {
  if (!SESSION_ID.test(sessionId) || typeof prompt !== 'string') return;
  const path = statePath(stateDir, sessionId);
  const previous = readState(path);
  const masked = maskSecrets(prompt).replace(/\s+/g, ' ').trim();
  const commits = turnCommitsOn();
  const state = {
    turn: (previous?.turn ?? 0) + 1,
    prompt: masked.slice(0, PROMPT_CHARS),
    snapshots: [],
    // The repository the turn starts in: the turn commit runs only at a Stop in that same repository.
    root: commits ? repoRoot(cwd) : null,
    startDirty: {},
    saved: false,
    wrote: false,
    notified: previous?.notified === true,
    snapshotNotified: previous?.snapshotNotified === true,
    filterNotified: previous?.filterNotified === true,
  };
  if (warmupOn()) {
    state.snapshotTimeoutTurns = Number.isInteger(previous?.snapshotTimeoutTurns) ? previous.snapshotTimeoutTurns : 0;
    state.lastTimeoutTurn = Number.isInteger(previous?.lastTimeoutTurn) ? previous.lastTimeoutTurn : 0;
  }
  if (commits) {
    // Until the snapshot of the dirty files is taken, the previous turn's state must not stand: a turn whose snapshot fails commits nothing.
    writeState(path, { ...state, startDirty: null, commitFailed: true });
    state.startDirty = dirtySnapshot(cwd);
  }
  writeState(path, state);
}

/**
 * PreToolUse: before a write tool runs, (1) save the user's dirty tracked files apart (OMC_AUTO_COMMIT=1, once per turn),
 * and (2) take one checkpoint per turn and agent (OMC_AUTO_CHECKPOINT=1). Fail-open: errors never block the tool.
 * Parallel tool calls run this hook at once; the state is read, changed and written under the session lock, so a call
 * that starts while the save or the checkpoint runs waits for it and writes after it.
 */
export async function onPreTool({ sessionId, toolName, agentId, command, input, cwd, stateDir, timeoutMs = SNAPSHOT_TIMEOUT_MS, startWarmup = startCheckpointWarmup }) {
  if (!SESSION_ID.test(sessionId) || typeof toolName !== 'string' || !WRITE_TOOLS.has(bareToolName(toolName))) return undefined;
  // A Bash call that only reads writes nothing: it takes no point, and its turn takes its first point at a later write.
  if (bareToolName(toolName) === 'Bash' && bashOnlyReads(command)) return undefined;
  // The points are taken where the call writes: see turnDirectories.
  const directories = turnDirectories(toolName, input, cwd);
  const path = statePath(stateDir, sessionId);
  return withStateLock(path, async () => {
    const state = readState(path);
    if (!state || !Number.isInteger(state.turn)) return;
    // A write tool ran in this turn: the Stop of the turn has something of its own to commit.
    if (state.wrote !== true) {
      state.wrote = true;
      writeState(path, state);
    }

    // The user's files are saved apart in the repository the turn started in only: a call from another repository (a worktree, a linked
    // repository or a cd) saves nothing and leaves the flag for the first write in that repository.
    if (turnCommitsOn() && process.env.OMC_AUTO_COMMIT_DIRTY !== 'off' && state.saved !== true && repoRoot(cwd) === (state.root ?? null)) {
      state.saved = true;
      writeState(path, state);
      const outcome = saveDirtyTracked(cwd);
      if (outcome.failed) state.commitFailed = true;
      writeState(path, state);
    }

    const targets = directories.filter((directory) => autoCheckpointsOn(directory));
    if (targets.length === 0) return undefined;
    const agent = agentLabel(agentId);
    const checkpoint = await loadCheckpoints();
    // The directories share the time limit, as in saveWork: a second one gets no attempt once the first took all of it, and no key is
    // recorded for it, so the next call of the turn takes its point.
    const deadline = Date.now() + timeoutMs;
    const notices = [];
    for (const [index, directory] of targets.entries()) {
      if (index > 0 && deadline - Date.now() <= 0) {
        notices.push(skippedForTimeNotice(directory));
        continue;
      }
      const notice = await turnPointIn(directory, { sessionId, agent, path, state, checkpoint, deadline, startWarmup });
      if (notice !== undefined && !notices.includes(notice)) notices.push(notice);
    }
    // The notice is marked as said only now that the result carries it.
    if (notices.includes(AUTO_CHECKPOINT_FILTER_NOTICE)) markFilterNoticeIn(path, state);
    return notices.length > 0 ? notices.join('\n') : undefined;
  });
}

/**
 * The turn point of one directory of a call, once per turn, agent and repository: the key holds the root of the repository, so a worktree
 * of the project takes its own point. Returns the notice for a failure, a timeout or a filter, if any.
 */
async function turnPointIn(directory, { sessionId, agent, path, state, checkpoint, deadline, startWarmup }) {
  const key = `${state.turn}:${agent}:${rootKey(directory)}`;
  const snapshots = Array.isArray(state.snapshots) ? state.snapshots : [];
  if (snapshots.includes(key)) return undefined;
  // The key is recorded before the snapshot: a failed or slow snapshot is not retried by every later tool call.
  state.snapshots = [...snapshots, key];
  writeState(path, state);

  // Every agent's first write of a turn is recorded. An unchanged tree writes no point: the turn's alias names the session's
  // newest point, so --turn still finds the state the turn started from.
  // The session is part of the label: turn numbers count per session.
  const label = `auto t${state.turn} ${sessionId}/${agent}: ${state.prompt}`;
  try {
    // A clean or process filter runs inside the snapshot (git add), before the user approves anything: no automatic point while one
    // is configured, and the user hears about it once per session.
    if (checkpoint.snapshotFilters(directory, { shadowFallback: true, timeoutMs: filterSearchTimeout(deadline) }).length > 0) {
      // onPreTool marks the notice as shown once its result carries it, so a hook cut short before that shows it again.
      return state.filterNotified === true ? undefined : AUTO_CHECKPOINT_FILTER_NOTICE;
    }
    checkpoint.recordTurnPoint(directory, sessionId, state.turn, label, { shadowFallback: true, timeoutMs: deadline - Date.now() });
    if (warmupOn()) {
      // A turn with its point ends the streak of timed-out turns; the timeout notice comes back at the next timeout.
      const ends = state.snapshotTimeoutTurns > 0 || state.snapshotNotified === true;
      state.pointedTurn = state.turn;
      if (ends) {
        state.snapshotTimeoutTurns = 0;
        state.snapshotNotified = false;
      }
      writeState(path, state);
    }
    checkpoint.pruneCheckpoints(directory, { prefix: 'auto ', ...checkpoint.autoCheckpointLimits(), shadowFallback: true });
  } catch (error) {
    const message = String(error?.message ?? error);
    // Any other failure is shown: the hook is fail-open, so a throw here would reach the user as nothing.
    if (!SNAPSHOT_TIMED_OUT.test(message)) return `${AUTO_CHECKPOINT_FAILED_NOTICE} ${message.split('\n')[0].slice(0, 300)}`;
    return timedOutSnapshot(path, state, checkpoint, directory, startWarmup);
  }
  return undefined;
}

/**
 * Starts the indexing of a directory in the background, for a snapshot that timed out. Returns whether the indexing is under way. A warm-up that
 * another call started counts as under way; a repository that gave up, or one that cannot be read, gives false.
 */
function warmInBackground(checkpoint, directory, maxFileBytes, startWarmup) {
  if (!warmupOn()) return false;
  try {
    const warmup = checkpoint.snapshotWarmupState(directory, { shadowFallback: true, maxFileBytes });
    if (warmup === 'busy') return true;
    if (warmup === 'given-up') return false;
    return startWarmup(directory, { maxFileBytes });
  } catch {
    // A failed warm-up never stops the hook: without it the turn simply gets no point, as it does without warm-up.
    return false;
  }
}

/**
 * The snapshot of this turn timed out, so the turn keeps no point, and the indexing starts in the background for the turns after it. Each turn
 * counts once in the streak of timed-out turns. The first timeout of a session gets the timeout notice, and the third turn of a streak gets the
 * streak notice, once. Returns the notice, if any.
 */
function timedOutSnapshot(path, state, checkpoint, directory, startWarmup) {
  const warmed = warmInBackground(checkpoint, directory, undefined, startWarmup);
  if (warmupOn()) {
    // A turn that already has its point is no timed-out turn: this call is one of several agents', and the point ended the streak.
    const counted = state.lastTimeoutTurn !== state.turn && state.pointedTurn !== state.turn;
    if (counted) {
      state.snapshotTimeoutTurns = (state.snapshotTimeoutTurns ?? 0) + 1;
      state.lastTimeoutTurn = state.turn;
      writeState(path, state);
    }
    if (counted && state.snapshotTimeoutTurns === SNAPSHOT_STREAK_TURNS) return AUTO_CHECKPOINT_STREAK_NOTICE;
  }
  // The notice comes once per session. The next turn of the session tries again.
  if (state.snapshotNotified === true) return undefined;
  state.snapshotNotified = true;
  writeState(path, state);
  return warmed ? `${AUTO_CHECKPOINT_TIMEOUT_NOTICE}${WARMUP_NOTICE}` : AUTO_CHECKPOINT_TIMEOUT_NOTICE;
}

function canEnter(directory) {
  try {
    accessSync(directory, constants.X_OK);
    return statSync(directory).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The directory a program tool runs in. A shell tool runs in `cwd`. The tool server runs in the project directory: its tools start there, or in the
 * directory the call names (DIRECTORY_ARGUMENTS), relative to it. A name that is no directory, or one that cannot be entered, counts as none: the
 * tool fails, and the work in the project is saved as usual. Without a usable project directory, `cwd` stands in for it.
 */
function programDirectory(tool, input, cwd) {
  if (SHELL_TOOLS.has(tool)) return cwd;
  const project = canEnter(process.env.CLAUDE_PROJECT_DIR) ? process.env.CLAUDE_PROJECT_DIR : cwd;
  const argument = DIRECTORY_ARGUMENTS.get(tool);
  const named = argument && input?.[argument];
  if (typeof named !== 'string') return project;
  const directory = resolve(project, named);
  return canEnter(directory) ? directory : project;
}

/**
 * The directories a write call takes its turn points in. A shell or file tool writes in `cwd` alone. A tool of the OMC server writes in the
 * directory it runs in (programDirectory), and the session's `cwd` may be another repository that it changes too, so both get a point, once
 * per repository. The session's comes first: the turn's alias names the first point of a repository, and a worktree shares that name with
 * its project. A `cwd` outside git that is an unsafe root (the home directory, or one above it) gets no point of its own.
 */
function turnDirectories(toolName, input, cwd) {
  const tool = bareToolName(toolName);
  if (SHELL_TOOLS.has(tool) || FILE_TOOLS.has(tool)) return [cwd];
  const target = programDirectory(tool, input, cwd);
  if (sameDirectory(gitRoot(cwd) ?? cwd, gitRoot(target) ?? target)) return [target];
  if (gitRoot(cwd) === null && unsafeCheckpointRoot(cwd)) return [target];
  return [cwd, target];
}

/** The repository a turn point belongs to, for its state key: its root by real path, or the directory itself outside git. */
function rootKey(directory) {
  const root = gitRoot(directory) ?? directory;
  try {
    return realpathSync(root);
  } catch {
    return root;
  }
}

/** Whether two directories are the same one by real path. A path that cannot be resolved is compared as text. */
function sameDirectory(a, b) {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return a === b;
  }
}

/**
 * The directories a program call saves a work point in: the one the program runs in (programDirectory). For a tool of the OMC server also
 * the session's directory when it is another repository, since the shell may have moved there with a cd. A directory outside git is a
 * repository of its own here, so it keeps its point too. Roots that name the same directory by real path (a link to a repository) count as
 * one. A shell tool runs in `cwd` alone.
 */
function workDirectories(tool, input, cwd) {
  const target = programDirectory(tool, input, cwd);
  if (SHELL_TOOLS.has(tool)) return [target];
  return sameDirectory(gitRoot(cwd) ?? cwd, gitRoot(target) ?? target) ? [target] : [target, cwd];
}

/** The notice that names the untracked files a work point left out for their size: the first ten, then the count. */
function omittedNotice(paths, maxBytes) {
  const shown = paths.slice(0, 10).join(', ');
  const more = paths.length > 10 ? ` and ${paths.length - 10} more` : '';
  return `OMC work point left out ${paths.length} untracked file(s) larger than ${maxBytes} bytes, so the point does not hold them: ${shown}${more}`;
}

/**
 * The work point of one directory of a program call. A pause (pausedUntil) is written at once, so it never drops the change of another
 * directory. A filter result is returned without a notice: saveWork decides whether the session has shown it already.
 */
async function workPointIn(directory, { sessionId, tool, agentId, states, path, checkpoint, deadline, mayPause, startWarmup }) {
  const repository = gitRoot(directory) ?? directory;
  const state = states[repository] ?? {};
  const remember = (change) => {
    states[repository] = { ...states[repository], ...change };
    writeState(path, states);
  };
  if (state.pausedUntil > Date.now()) return undefined;
  const maxFileBytes = preserveMaxBytesFromEnv(process.env.OMC_PRESERVE_MAX_BYTES);
  try {
    if (checkpoint.snapshotFilters(directory, { shadowFallback: true, timeoutMs: filterSearchTimeout(deadline) }).length > 0) {
      return { repository, filter: true };
    }
    // The label names the tool and not its command: a command can hold a secret, and `git push --mirror` sends the labels out.
    // The name of the work tree tells the points of several worktrees apart.
    const label = `work ${sessionId}/${agentLabel(agentId)} in ${basename(repository)}: before ${tool}`;
    const omitted = checkpoint.recordWorkPoint(directory, label, { shadowFallback: true, timeoutMs: deadline - Date.now(), maxFileBytes });
    // The notice names the files this call finds newly left out; the ones already named are kept in the state, not named again.
    const named = Array.isArray(state.reported) ? state.reported : [];
    const fresh = omitted.filter((path) => !named.includes(path));
    if (!(named.length === omitted.length && fresh.length === 0)) remember({ reported: omitted });
    return fresh.length > 0 ? { repository, notice: omittedNotice(fresh, maxFileBytes) } : undefined;
  } catch (error) {
    const message = String(error?.message ?? error);
    if (SNAPSHOT_TIMED_OUT.test(message)) warmInBackground(checkpoint, directory, maxFileBytes, startWarmup);
    const reason = message.split('\n')[0].slice(0, 300);
    if (!mayPause) return { repository, notice: `${WORK_POINT_FAILED_BRIEF_NOTICE} ${reason}` };
    // A full disk can refuse the pause too. The notice of the failed copy comes anyway, but without the pause it promised.
    try {
      remember({ pausedUntil: Date.now() + WORK_POINT_PAUSE_MS });
    } catch {
      return { repository, notice: `${WORK_POINT_FAILED_BRIEF_NOTICE} ${reason}` };
    }
    return { repository, notice: `${WORK_POINT_FAILED_NOTICE} ${reason}` };
  }
}

/** The time limit of one filter search: its own, and never more than the call has left. */
function filterSearchTimeout(deadline) {
  return Math.min(FILTER_SEARCH_TIMEOUT_MS, deadline - Date.now());
}

/**
 * Marks the session's filter notice as said, in a state the caller holds under the session lock. A state that cannot be written leaves the
 * notice unmarked, so the session says it again: the notice of this result is returned either way.
 */
function markFilterNoticeIn(path, state) {
  try {
    writeState(path, { ...state, filterNotified: true });
  } catch {
    // Fail-open: the result still carries the notice.
  }
}

/** Whether the session has not had its filter notice yet. onPreTool keeps the same flag, so a write and a program call share it. */
function filterNoticeDue(stateDir, sessionId) {
  return readState(statePath(stateDir, sessionId))?.filterNotified !== true;
}

/** Marks the session's filter notice as said, under the session lock, once the result of saveWork carries it. */
async function markFilterNoticeShown(stateDir, sessionId) {
  const path = statePath(stateDir, sessionId);
  try {
    await withStateLock(path, () => markFilterNoticeIn(path, readState(path) ?? {}));
  } catch {
    // Fail-open: the result still carries the notice, and the session says it again.
  }
}

/**
 * PreToolUse with work points on (workPointsOn): before a tool runs a program, record the work tree, whatever the call says it does. A
 * failed snapshot never blocks the tool. Returns the notices for the user, one per line, if any. The directories are those of
 * workDirectories; they share one time limit, the program directory first. A failure in one of them does not stop the work point of the
 * other, and each failure is reported.
 */
export async function saveWork({ sessionId, toolName, agentId, command, input, cwd, stateDir, timeoutMs = SNAPSHOT_TIMEOUT_MS, startWarmup = startCheckpointWarmup }) {
  if (!SESSION_ID.test(sessionId) || typeof toolName !== 'string') return undefined;
  const tool = bareToolName(toolName);
  if (!PROGRAM_TOOLS.has(tool)) return undefined;
  // A Monitor call without a command runs no program.
  if (tool === 'Monitor' && typeof command !== 'string') return undefined;
  if ((tool === 'Bash' || tool === 'Monitor') && bashOnlyReads(command)) return undefined;
  const directories = workDirectories(tool, input, cwd).filter((directory) => autoCheckpointsOn(directory));
  if (directories.length === 0) return undefined;
  if (!await workPointsOn({ sessionId, cwd, stateDir })) return undefined;
  // The resolver refuses an id that starts with "_" or "-", which SESSION_ID takes: such an id is hashed.
  const { writePath: path } = await resolveSessionStatePathsForHook(cwd, 'work-point', sessionId, {
    fileName: 'work-point.json',
    omcRoot: dirname(stateDir),
    hashInvalidSessionId: true,
  });
  return withStateLock(path, async () => {
    const states = readState(path) ?? {};
    const checkpoint = await loadCheckpoints();
    const deadline = Date.now() + timeoutMs;
    const results = [];
    for (const [index, directory] of directories.entries()) {
      const left = deadline - Date.now();
      // The first directory may have taken the whole time limit. Then the second gets no attempt. A failure of the second with little time
      // left sets no pause and gets the short notice.
      if (index > 0 && left <= 0) {
        results.push({ repository: directory, notice: skippedForTimeNotice(directory) });
        continue;
      }
      const mayPause = index === 0 || left > timeoutMs / 2;
      // Every directory gets its point, and each failure is reported.
      const result = await workPointIn(directory, { sessionId, tool, agentId, states, path, checkpoint, deadline, mayPause, startWarmup });
      if (result) results.push(result);
    }
    const notices = [];
    for (const result of results) {
      // A filtered directory gives the session's notice unless the session has had it; several filtered directories give it once.
      const notice = result.filter ? (filterNoticeDue(stateDir, sessionId) ? AUTO_CHECKPOINT_FILTER_NOTICE : undefined) : result.notice;
      if (notice !== undefined && !notices.includes(notice)) notices.push(notice);
    }
    // The notice is marked as said only now that the result carries it.
    if (notices.includes(AUTO_CHECKPOINT_FILTER_NOTICE)) await markFilterNoticeShown(stateDir, sessionId);
    return notices.length > 0 ? notices.join('\n') : undefined;
  });
}

/**
 * Stop: commit the files this turn changed. Returns the notice for the user, or null: that the commit failed (once per session),
 * and the files left out for their credential-like name (each once per turn; from the next turn on they count as the user's own).
 */
export async function onStop({ sessionId, cwd, stateDir }) {
  if (!SESSION_ID.test(sessionId)) return { notice: null };
  const path = statePath(stateDir, sessionId);
  const state = readState(path);
  if (!state || !Number.isInteger(state.turn)) return { notice: null };
  // Nothing to commit without a write tool in the turn, and nothing outside the repository the turn started in.
  if (state.wrote !== true || repoRoot(cwd) !== (state.root ?? null)) return { notice: null };

  const deadline = Date.now() + COMMIT_TIMEOUT_MS + RESTORE_TIMEOUT_MS;
  let leftOut = [];
  let outcome;
  if (state.commitFailed === true) {
    // A save of the user's files failed in this turn: committing now would take those files into the turn commit. Without the
    // snapshot of the turn start, a file of the user cannot be told from a file of the turn.
    outcome = { failed: true };
    if (state.startDirty) leftOut = leftOutFiles(cwd, state.startDirty);
  } else {
    outcome = commitTurnChanges(cwd, { sessionId, turn: state.turn, prompt: state.prompt, startDirty: state.startDirty ?? {}, leftOut });
  }
  if (leftOut.length > 0) leftOut = notInHead(cwd, leftOut, deadline);
  const notices = [];
  if (outcome.failed && state.notified !== true) {
    state.notified = true;
    notices.push(AUTO_COMMIT_FAILED_NOTICE);
  }
  const named = Array.isArray(state.leftOut) ? state.leftOut : [];
  const unnamed = leftOut.filter((file) => !named.includes(file));
  if (unnamed.length > 0) {
    state.leftOut = [...named, ...unnamed];
    notices.push(leftOutNotice(unnamed));
  }
  if (outcome.failed) state.commitFailed = true;
  writeState(path, state);
  return { notice: notices.join('\n') || null };
}

const AUTO_COMMIT_FAILED_NOTICE = 'OMC auto commit failed: the turn changes stay uncommitted. Git hooks refused the commit or git failed.';

const NOTICE_FILES = 10;

function leftOutNotice(files) {
  // A file name can hold line breaks and other control characters.
  const names = files.slice(0, NOTICE_FILES).map((file) => file.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' '));
  const more = files.length > NOTICE_FILES ? ` and ${files.length - NOTICE_FILES} more` : '';
  return `OMC auto commit left out files whose name looks like a credential: ${names.join(', ')}${more}. Commit them yourself if they belong in the repository.`;
}
