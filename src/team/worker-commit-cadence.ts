// src/team/worker-commit-cadence.ts
//
// PostToolUse hook installer + fs-watch fallback poller for worker auto-commit cadence.
//
// Two commit-cadence mechanisms:
//   hook   — writes {worktreePath}/.claude/settings.local.json with a PostToolUse hook that
//             auto-commits after every Write/Edit/MultiEdit tool use (Claude Code only).
//   fallback-poll — uses node:fs.watch with a 3 s debounce to detect filesystem changes
//             and auto-commit (for codex/gemini workers that lack PostToolUse support).
//
// Both mechanisms respect a sentinel file (.hook-paused in the worktree root) that
// suppresses commits during rebase conflict resolution.

import { lstatSync, readFileSync, watch as fsWatch } from 'fs';
import { readFile, writeFile, mkdir, unlink, lstat } from 'fs/promises';
import { join, dirname, resolve } from 'path';
import type { CliAgentType } from './model-contract.js';
import { exec, execFileSync } from 'child_process';
import { autoCommitWorkerWorktree, CLAUDE_HOOK_SETTINGS_PATH, isInstalledRootAgentsOverlay, untrustedWorktreeGit } from './git-worktree.js';
import type { ServiceOwnershipStatus } from './merge-orchestrator.js';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface WorkerCadenceContext {
  teamName: string;
  workerName: string;
  worktreePath: string;
  agentType: CliAgentType;
  enabled: boolean;
}

/** Service ownership fence supplied by the persistent runtime owner. */
export interface CadenceOwnership {
  serviceGeneration: number;
  attemptId: string;
}

// Keys are resolved so that '<wt>', '<wt>/' and '<wt>/sub/..' name the same owner.
const cadenceOwners = new Map<string, CadenceOwnership>();

/** Tail of the queued install/uninstall calls per worktree, so their settings.json edits never interleave. */
const cadenceQueues = new Map<string, Promise<void>>();

function serializeCadence<T>(worktreePath: string, task: () => Promise<T>): Promise<T> {
  const key = resolve(worktreePath);
  const run = (cadenceQueues.get(key) ?? Promise.resolve()).then(task);
  const tail = run.then(() => undefined, () => undefined);
  cadenceQueues.set(key, tail);
  void tail.then(() => {
    if (cadenceQueues.get(key) === tail) cadenceQueues.delete(key);
  });
  return run;
}

function ownsCadence(ctx: WorkerCadenceContext & Partial<CadenceOwnership>): boolean {
  const current = cadenceOwners.get(resolve(ctx.worktreePath));
  return !current || ctx.serviceGeneration === undefined
    || (current.serviceGeneration === ctx.serviceGeneration && current.attemptId === ctx.attemptId);
}

function registerCadenceOwner(ctx: WorkerCadenceContext & Partial<CadenceOwnership>): boolean {
  if (ctx.serviceGeneration === undefined || ctx.attemptId === undefined) return true;
  const key = resolve(ctx.worktreePath);
  const current = cadenceOwners.get(key);
  if (current && current.serviceGeneration > ctx.serviceGeneration) return false;
  cadenceOwners.set(key, { serviceGeneration: ctx.serviceGeneration, attemptId: ctx.attemptId });
  return true;
}

export type CadenceMethod = 'hook' | 'fallback-poll' | 'none';

// ---------------------------------------------------------------------------
// Internal constants
// ---------------------------------------------------------------------------

/** Sentinel file placed in worktree root to pause auto-commits during rebase. */
const SENTINEL_FILENAME = '.hook-paused';

/** PostToolUse hook matcher pattern. */
const HOOK_MATCHER = 'Write|Edit|MultiEdit';

/** Commit-message prefix of the auto-commit hook; marks the hook entries this module owns. */
const AUTO_COMMIT_MARKER = 'auto-commit by worker ';

/** Default debounce interval for the fallback poller (ms). */
const DEFAULT_POLL_DEBOUNCE_MS = 3000;

/**
 * Allowed worker-name pattern. The name is interpolated into a single-quoted
 * `sh -c '...'` body in the PostToolUse hook command, so a single-quote in the
 * name would break out of the quoted body and enable arbitrary command
 * injection. Constrain to alphanumerics, underscore, and dash, length 1..50.
 */
const WORKER_NAME_RE = /^[A-Za-z0-9_-]{1,50}$/;

function assertSafeWorkerName(workerName: string): void {
  if (!WORKER_NAME_RE.test(workerName)) {
    throw new Error(
      `Invalid worker name for shell hook: "${workerName}" — must match ${WORKER_NAME_RE}`,
    );
  }
}

// ---------------------------------------------------------------------------
// Hook command builder
// ---------------------------------------------------------------------------

/**
 * Builds the POSIX shell command embedded in the PostToolUse hook.
 * The command:
 *   1. Exits early if a rebase/merge is in progress or the sentinel is present.
 *   2. Stages all changes except the OMC harness overlay (root AGENTS.md and .claude/settings.local.json).
 *   3. Commits only when there is a non-empty diff (skips empty diffs).
 *
 * `workerName` is interpolated into a single-quoted shell body, so it must
 * pass `WORKER_NAME_RE` to prevent shell injection.
 */
function buildHookCommand(workerName: string): string {
  assertSafeWorkerName(workerName);
  // Single-line POSIX sh command (no newlines — settings.json is a flat string).
  // `git add -A` takes no pathspec on purpose: the hook runs from the agent's cwd, and `-- .` would
  // stage only that subdirectory. The `:(top)` reset below removes the harness overlay from the index.
  // The sentinel must be tested with one dot (`..hook-paused` never matches). It is tested
  // under the worktree root, because the hook runs from the agent's cwd, which may be a
  // subdirectory, while the pause writes the sentinel to the root.
  return (
    `sh -c 'top=$(git rev-parse --show-toplevel 2>/dev/null) || exit 0; ` +
    `rebase_dir=$(git rev-parse --git-path rebase-merge 2>/dev/null) || exit 0; ` +
    `apply_dir=$(git rev-parse --git-path rebase-apply 2>/dev/null) || exit 0; ` +
    `merge_head=$(git rev-parse --git-path MERGE_HEAD 2>/dev/null) || exit 0; ` +
    `if [ -d "$rebase_dir" ] || [ -d "$apply_dir" ] || [ -f "$merge_head" ] || [ -e "$top/${SENTINEL_FILENAME}" ]; then exit 0; fi; ` +
    `git add -A && git reset -q -- ":(top)AGENTS.md" ":(top).claude/settings.local.json" && (git diff --cached --quiet || git commit -m "${AUTO_COMMIT_MARKER}${workerName} at $(date -Iseconds)")'`
  );
}

// ---------------------------------------------------------------------------
// settings.local.json shape helpers
// ---------------------------------------------------------------------------

interface ClaudeHookEntry {
  type: 'command';
  command: string;
}

interface ClaudePostToolUseHook {
  matcher: string;
  hooks: ClaudeHookEntry[];
}

interface ClaudeHooksConfig {
  PostToolUse: ClaudePostToolUseHook[];
}

interface ClaudeSettings {
  hooks: ClaudeHooksConfig;
  [key: string]: unknown;
}

/**
 * Drops only this module's auto-commit hook entries. A user hook that shares the
 * same matcher stays, and a group left empty by the removal is dropped.
 */
function withoutAutoCommitHooks(groups: ClaudePostToolUseHook[]): ClaudePostToolUseHook[] {
  return groups.flatMap((group) => {
    if (group.matcher !== HOOK_MATCHER) return [group];
    const kept = (group.hooks ?? []).filter(
      (hook) => typeof hook.command !== 'string' || !hook.command.includes(AUTO_COMMIT_MARKER),
    );
    return kept.length > 0 ? [{ ...group, hooks: kept }] : [];
  });
}

/** True when `path` is a symlink. A missing path is not a symlink. */
async function isSymlink(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isSymbolicLink();
  } catch (error: unknown) {
    if (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * Drops this module's auto-commit entries from a settings file and keeps the rest of the file as it is.
 * Symlinks are neither read nor written, since they may point outside the worktree. Absent files and files
 * without such entries are not written.
 */
async function removeAutoCommitHookFrom(
  settingsPath: string,
  io: { readFile: typeof readFile; writeFile: typeof writeFile },
): Promise<void> {
  if (await isSymlink(settingsPath)) return;
  let raw: string;
  try {
    raw = await io.readFile(settingsPath, 'utf-8');
  } catch (error: unknown) {
    if (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT') return;
    throw error;
  }
  const parsed = JSON.parse(raw) as ClaudeSettings;
  const groups = parsed.hooks?.PostToolUse ?? [];
  const kept = withoutAutoCommitHooks(groups);
  if (JSON.stringify(kept) === JSON.stringify(groups)) return;
  const updated: ClaudeSettings = {
    ...parsed,
    hooks: {
      ...parsed.hooks,
      PostToolUse: kept,
    },
  };
  await io.writeFile(settingsPath, JSON.stringify(updated, null, 2) + '\n', 'utf-8');
}

/**
 * Reads a settings file as a JSON object. An absent file is empty settings. Text that is not a JSON object throws, so install
 * never replaces a file it cannot read.
 */
async function readSettingsObject(settingsPath: string): Promise<Partial<ClaudeSettings>> {
  let raw: string;
  try {
    raw = await readFile(settingsPath, 'utf-8');
  } catch (error: unknown) {
    if (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT') return {};
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error: unknown) {
    throw new Error(`${settingsPath} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${settingsPath} must hold a JSON object`);
  }
  return parsed as Partial<ClaudeSettings>;
}

/**
 * Reads the local settings file (if any) and merges the PostToolUse hook into it.
 * Returns the merged settings object.
 */
async function mergeSettingsWithHook(
  settingsPath: string,
  hookCommand: string,
): Promise<ClaudeSettings> {
  const parsed = await readSettingsObject(settingsPath);
  const existing: ClaudeSettings = {
    ...parsed,
    hooks: {
      PostToolUse: [],
      ...(parsed.hooks ?? {}),
    },
  };

  // Remove any existing auto-commit entries to avoid duplicates; user hooks stay.
  const filteredHooks = withoutAutoCommitHooks(existing.hooks.PostToolUse ?? []);

  const newEntry: ClaudePostToolUseHook = {
    matcher: HOOK_MATCHER,
    hooks: [{ type: 'command', command: hookCommand }],
  };

  return {
    ...existing,
    hooks: {
      ...existing.hooks,
      PostToolUse: [...filteredHooks, newEntry],
    },
  };
}

// ---------------------------------------------------------------------------
// installPostToolUseHook
// ---------------------------------------------------------------------------

/**
 * Writes `{worktreePath}/.claude/settings.local.json` containing a PostToolUse hook
 * that auto-commits after every Write/Edit/MultiEdit.
 *
 * Skips installation if the .hook-paused sentinel is present.
 */
export async function installPostToolUseHook(
  worktreePath: string,
  workerName: string,
): Promise<CadenceMethod> {
  return serializeCadence(worktreePath, () => writePostToolUseHook(worktreePath, workerName));
}

/** Unqueued body of installPostToolUseHook. Callers must already hold the worktree's cadence queue. */
async function writePostToolUseHook(worktreePath: string, workerName: string): Promise<CadenceMethod> {
  // Validate up-front so callers cannot pass an injectable name that would
  // later land in the shell hook body. Throws synchronously on bad input.
  assertSafeWorkerName(workerName);

  // The legacy hook in settings.json runs a plain `git add -A`, so it is dropped whichever mechanism is chosen.
  const claudeDir = join(worktreePath, '.claude');
  await removeAutoCommitHookFrom(join(claudeDir, 'settings.json'), { readFile, writeFile });

  if (isHookPaused(worktreePath)) {
    return 'hook';
  }

  await mkdir(claudeDir, { recursive: true });

  // A symlink may point outside the worktree: neither read nor write through it, and poll instead.
  const settingsPath = join(claudeDir, 'settings.local.json');
  if (await isSymlink(settingsPath)) return 'fallback-poll';

  const hookCommand = buildHookCommand(workerName);
  const merged = await mergeSettingsWithHook(settingsPath, hookCommand);

  await writeFile(settingsPath, JSON.stringify(merged, null, 2) + '\n', 'utf-8');
  return 'hook';
}

// ---------------------------------------------------------------------------
// pauseHookViaSentinel / resumeHookViaSentinel / isHookPaused
// ---------------------------------------------------------------------------

/**
 * Touches `{worktreePath}/.hook-paused` to suppress auto-commits.
 * Idempotent — no error if already paused.
 */
export async function pauseHookViaSentinel(worktreePath: string): Promise<void> {
  const sentinelPath = join(worktreePath, SENTINEL_FILENAME);
  // Ensure parent dir exists (should always be the worktree root, but be safe).
  await mkdir(dirname(sentinelPath), { recursive: true });
  await writeFile(sentinelPath, '', 'utf-8');
}

/**
 * Removes `{worktreePath}/.hook-paused` to re-enable auto-commits.
 * Idempotent — no error if already absent.
 */
export async function resumeHookViaSentinel(worktreePath: string): Promise<void> {
  const sentinelPath = join(worktreePath, SENTINEL_FILENAME);
  try {
    await unlink(sentinelPath);
  } catch {
    // Already absent — idempotent.
  }
}

/**
 * Returns true when the .hook-paused sentinel is present (auto-commits suppressed).
 * Synchronous for use inside shell-hook preamble checks and tight loops.
 */
export function isHookPaused(worktreePath: string): boolean {
  return lstatSync(join(worktreePath, SENTINEL_FILENAME), { throwIfNoEntry: false }) !== undefined;
}

/**
 * Why a worker worktree must not be committed right now, undefined when it may be. It applies the preamble of the auto-commit hook:
 * an unfinished rebase or merge, or the `.hook-paused` sentinel the leader sets while it rebases the worktree. An unreadable check
 * blocks instead of reporting the worktree clear.
 */
export function workerWorktreeCommitBlock(worktreePath: string): string | undefined {
  try {
    if (isHookPaused(worktreePath)) return 'a paused auto-commit (.hook-paused)';
  } catch {
    return 'an unreadable auto-commit state (.hook-paused)';
  }
  const gitDirEntries: Array<[string, string]> = [
    ['rebase-merge', 'a rebase in progress (rebase-merge)'],
    ['rebase-apply', 'a rebase in progress (rebase-apply)'],
    ['MERGE_HEAD', 'a merge in progress (MERGE_HEAD)'],
  ];
  for (const [name, reason] of gitDirEntries) {
    const state = gitDirEntryState(worktreePath, name);
    if (state === 'present') return reason;
    if (state === 'unreadable') return `an unreadable git metadata state (${name})`;
  }
  return undefined;
}

/**
 * Whether a git-dir entry of a worktree exists. `git rev-parse --git-path` resolves linked worktree metadata; when git cannot answer,
 * only a plain `.git` directory or a worktree pointer to no repository is a confirmed absence. Anything else is unreadable.
 */
function gitDirEntryState(worktreePath: string, name: string): 'present' | 'absent' | 'unreadable' {
  try {
    const resolved = execFileSync('git', ['rev-parse', '--git-path', name], { cwd: worktreePath, encoding: 'utf-8', stdio: 'pipe', windowsHide: true }).trim();
    if (!resolved) return 'unreadable';
    try {
      return lstatSync(resolve(worktreePath, resolved), { throwIfNoEntry: false }) === undefined ? 'absent' : 'present';
    } catch {
      return 'unreadable';
    }
  } catch {
    // Git could not resolve the metadata path; inspect the plain layout below.
  }
  const dotGit = join(worktreePath, '.git');
  let isDirectory = false;
  let isFile = false;
  try {
    const entry = lstatSync(dotGit, { throwIfNoEntry: false });
    if (entry === undefined) return 'absent';
    isDirectory = entry.isDirectory();
    isFile = entry.isFile();
  } catch {
    return 'unreadable';
  }
  if (isDirectory) {
    try {
      return lstatSync(join(dotGit, name), { throwIfNoEntry: false }) === undefined ? 'absent' : 'present';
    } catch {
      return 'unreadable';
    }
  }
  if (!isFile) return 'unreadable';
  try {
    const pointer = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, 'utf-8'));
    if (!pointer) return 'unreadable';
    const gitdir = resolve(worktreePath, pointer[1]);
    return lstatSync(gitdir, { throwIfNoEntry: false }) === undefined ? 'absent' : 'unreadable';
  } catch {
    return 'unreadable';
  }
}

// ---------------------------------------------------------------------------
// startFallbackPoller
// ---------------------------------------------------------------------------

export interface FallbackPollerHandle {
  stop: () => void;
  isStopped?: () => boolean;
}

/**
 * Starts a filesystem watcher on `worktreePath` with a debounce.
 * On each debounce-fire, runs the same auto-commit command respecting the
 * .hook-paused sentinel. Returns a stop handle.
 *
 * Intended for codex/gemini workers that lack PostToolUse hook support.
 */
export interface FallbackPollerOptions {
  intervalMs?: number;
  checkServiceOwnership?: () => ServiceOwnershipStatus;
  initialSweep?: { repoRoot: string; teamName: string };
}

export function startFallbackPoller(
  worktreePath: string,
  workerName: string,
  repoRoot: string,
  opts?: FallbackPollerOptions,
): FallbackPollerHandle;
export function startFallbackPoller(
  worktreePath: string,
  workerName: string,
  opts?: FallbackPollerOptions,
): FallbackPollerHandle;
export function startFallbackPoller(
  worktreePath: string,
  workerName: string,
  repoRootOrOpts?: string | FallbackPollerOptions,
  maybeOpts?: FallbackPollerOptions,
): FallbackPollerHandle {
  // Validate up-front so a malicious name cannot reach `buildHookCommand` from
  // a debounce-timer callback (where the throw would be lost to the runtime).
  assertSafeWorkerName(workerName);

  const repoRoot = typeof repoRootOrOpts === 'string' ? repoRootOrOpts : repoRootOrOpts?.initialSweep?.repoRoot;
  const opts = typeof repoRootOrOpts === 'string' ? maybeOpts : repoRootOrOpts;
  const debounceMs = opts?.intervalMs ?? DEFAULT_POLL_DEBOUNCE_MS;
  const retryMs = debounceMs > 0 ? debounceMs : DEFAULT_POLL_DEBOUNCE_MS;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  const watcherRef: { current?: ReturnType<typeof fsWatch> } = {};
  let initialSweep = opts?.initialSweep && { ...opts.initialSweep };

  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    try {
      watcherRef.current?.close();
    } catch {
      // A watcher that failed to close must not throw out of a timer or event callback.
    }
  };

  const runAutoCommit = (): void => {
    if (stopped) return;
    if (opts?.checkServiceOwnership) {
      let ownership: ServiceOwnershipStatus;
      try {
        ownership = opts.checkServiceOwnership();
      } catch {
        ownership = 'unknown';
      }
      if (ownership !== 'owned') {
        // An inconclusive read keeps the pending commit timer alive; a confirmed loss stops for good.
        if (ownership === 'unknown') scheduleDebounce(retryMs);
        else stop();
        return;
      }
    }
    let paused: boolean;
    try {
      paused = isHookPaused(worktreePath);
    } catch (error) {
      process.stderr.write(`[worker-commit-cadence] cannot check auto-commit pause for ${workerName}: ${error instanceof Error ? error.message : String(error)}\n`);
      scheduleDebounce(retryMs);
      return;
    }
    if (paused) {
      // A paused worktree produces no event when it resumes, so a pending sweep needs its own retry.
      if (initialSweep) scheduleDebounce(retryMs);
      return;
    }
    // The worker can rewrite the .git file of its worktree. Git run here would then read that repository's config and hooks, so refuse and log instead.
    const foreign = repoRoot ? untrustedWorktreeGit(repoRoot, worktreePath) : undefined;
    if (foreign) {
      console.warn(`[team] auto-commit refused for ${workerName}: ${worktreePath}/.git names ${foreign}, not ${repoRoot}`);
      return;
    }

    if (initialSweep) {
      // A rebase or merge finishing changes only refs and .git metadata, which the watcher ignores: retry the pending sweep.
      if (workerWorktreeCommitBlock(worktreePath)) {
        scheduleDebounce(retryMs);
        return;
      }
      // A launched worktree can contain leader-installed instructions. Only commit worker output.
      const { repoRoot: sweepRoot, teamName } = initialSweep;
      const overlay = isInstalledRootAgentsOverlay(sweepRoot, teamName, workerName, worktreePath);
      if (overlay === undefined) {
        // The overlay could not be verified: commit nothing and keep the sweep pending until it can be read.
        process.stderr.write(`[worker-commit-cadence] initial sweep deferred for ${workerName}: root AGENTS overlay could not be read\n`);
        scheduleDebounce(retryMs);
        return;
      }
      const error = autoCommitWorkerWorktree(
        worktreePath,
        [...(overlay ? ['AGENTS.md'] : []), CLAUDE_HOOK_SETTINGS_PATH],
        `${AUTO_COMMIT_MARKER}${workerName} at ${new Date().toISOString()}`,
      );
      if (error) {
        process.stderr.write(`[worker-commit-cadence] initial sweep failed for ${workerName}: ${error}\n`);
        scheduleDebounce(retryMs);
      } else {
        initialSweep = undefined;
      }
      return;
    }
    const cmd = buildHookCommand(workerName);
    exec(cmd, { cwd: worktreePath }, (_err) => {
      // Errors are intentionally swallowed here — empty-diff case exits non-zero
      // from the sh -c preamble, and we do not want to crash the poller on
      // transient git errors. Persistent errors surface through normal git state.
    });
  };

  const scheduleDebounce = (delayMs = debounceMs): void => {
    if (stopped) return;
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
    }
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      try {
        runAutoCommit();
      } catch (error) {
        try {
          process.stderr.write(`[worker-commit-cadence] auto-commit failed for ${workerName}: ${error instanceof Error ? error.message : String(error)}\n`);
        } catch {
          // best-effort report
        }
        scheduleDebounce(retryMs);
      }
    }, delayMs);
  };

  // Watch the worktree root recursively (node:fs.watch with recursive flag).
  // On macOS/Linux this uses FSEvents/inotify.
  const watcher = fsWatch(worktreePath, { recursive: true }, (eventType, filename) => {
    if (stopped) return;
    // Ignore .git internal changes to avoid feedback loops. Compare the first path segment,
    // so `.github/` and `.gitignore` still trigger a commit.
    if (filename && filename.split(/[\\/]/)[0] === '.git') return;
    scheduleDebounce();
  });
  watcher.on('error', (error) => {
    if (stopped) return;
    try {
      process.stderr.write(`[worker-commit-cadence] watcher failed for ${workerName}: ${error instanceof Error ? error.message : String(error)}\n`);
    } catch {
      // best-effort report
    }
    stop();
  });
  watcherRef.current = watcher;

  // Attach first so edits during the handoff share the same debounce as the initial sweep.
  if (initialSweep) scheduleDebounce();

  return { stop, isStopped: () => stopped };
}

// ---------------------------------------------------------------------------
// installCommitCadence / uninstallCommitCadence / pauseCommitCadence / resumeCommitCadence
// (higher-level façade used by merge-orchestrator / runtime-v2 integration)
// ---------------------------------------------------------------------------

/**
 * Installs the appropriate commit cadence for the worker agent type.
 * - claude  → PostToolUse hook in .claude/settings.local.json
 * - codex / gemini / cursor / antigravity → fallback fs-watch poller (caller owns the handle)
 *
 * Returns the chosen method. The fallback-poll handle is NOT started here;
 * callers that need the poller should call startFallbackPoller directly.
 */
export async function installCommitCadence(
  ctx: WorkerCadenceContext & Partial<CadenceOwnership>,
): Promise<{ method: CadenceMethod }> {
  return serializeCadence<{ method: CadenceMethod }>(ctx.worktreePath, async () => {
    if (!registerCadenceOwner(ctx)) return { method: 'none' };
    if (!ctx.enabled) {
      return { method: 'none' };
    }

    if (ctx.agentType === 'claude') {
      // Already queued here: the unqueued body, or the call would wait behind this very task.
      const method = await writePostToolUseHook(ctx.worktreePath, ctx.workerName);
      return { method };
    }

    // codex / gemini / cursor / antigravity: no PostToolUse hook; caller starts the fallback poller.
    return { method: 'fallback-poll' };
  });
}

/**
 * Removes the auto-commit PostToolUse hook from .claude/settings.local.json.
 * For fallback-poll workers the caller is responsible for stopping the poller handle.
 */
export async function uninstallCommitCadence(
  ctx: WorkerCadenceContext & Partial<CadenceOwnership>,
  io: { readFile: typeof readFile; writeFile: typeof writeFile } = { readFile, writeFile },
): Promise<void> {
  return serializeCadence<void>(ctx.worktreePath, async () => {
    if (!ownsCadence(ctx)) return;
    const key = resolve(ctx.worktreePath);
    const owner = cadenceOwners.get(key);
    const ownsRegisteredGeneration = owner && ctx.serviceGeneration !== undefined
      && owner.serviceGeneration === ctx.serviceGeneration && owner.attemptId === ctx.attemptId;
    if (ctx.agentType !== 'claude') {
      if (ownsRegisteredGeneration) cadenceOwners.delete(key);
      return;
    }

    const claudeDir = join(ctx.worktreePath, '.claude');
    await removeAutoCommitHookFrom(join(claudeDir, 'settings.local.json'), io);
    await removeAutoCommitHookFrom(join(claudeDir, 'settings.json'), io);
    if (ownsRegisteredGeneration) cadenceOwners.delete(key);
  });
}

/**
 * Pauses commit cadence by touching the sentinel file.
 * Used by the orchestrator before fanning out a rebase.
 */
export async function pauseCommitCadence(ctx: WorkerCadenceContext): Promise<void> {
  await pauseHookViaSentinel(ctx.worktreePath);
}

/**
 * Resumes commit cadence by removing the sentinel file.
 * Used by the orchestrator after rebase conflict resolution.
 */
export async function resumeCommitCadence(ctx: WorkerCadenceContext): Promise<void> {
  await resumeHookViaSentinel(ctx.worktreePath);
}
