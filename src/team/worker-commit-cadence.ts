// src/team/worker-commit-cadence.ts
//
// PostToolUse hook installer + fs-watch fallback poller for worker auto-commit cadence.
//
// Two commit-cadence mechanisms:
//   hook   — writes {worktreePath}/.claude/settings.json with a PostToolUse hook that
//             auto-commits after every Write/Edit/MultiEdit tool use (Claude Code only).
//   fallback-poll — uses node:fs.watch with a 3 s debounce to detect filesystem changes
//             and auto-commit (for codex/gemini workers that lack PostToolUse support).
//
// Both mechanisms respect a sentinel file (.hook-paused in the worktree root) that
// suppresses commits during rebase conflict resolution.

import { existsSync, watch as fsWatch } from 'fs';
import { readFile, writeFile, mkdir, unlink } from 'fs/promises';
import { join, dirname, resolve } from 'path';
import type { CliAgentType } from './model-contract.js';
import { exec, execFileSync } from 'child_process';
import { autoCommitWorkerWorktree, isInstalledRootAgentsOverlay, untrackedFilesUnder } from './git-worktree.js';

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
 *   2. Stages all changes.
 *   3. Commits only when there is a non-empty diff (skips empty diffs).
 *
 * `workerName` is interpolated into a single-quoted shell body, so it must
 * pass `WORKER_NAME_RE` to prevent shell injection.
 */
function buildHookCommand(workerName: string): string {
  assertSafeWorkerName(workerName);
  // Single-line POSIX sh command (no newlines — settings.json is a flat string).
  // The sentinel must be tested with one dot (`..hook-paused` never matches). It is tested
  // under the worktree root, because the hook runs from the agent's cwd, which may be a
  // subdirectory, while the pause writes the sentinel to the root.
  return (
    `sh -c 'top=$(git rev-parse --show-toplevel 2>/dev/null || printf %s .); ` +
    `rebase_dir=$(git rev-parse --git-path rebase-merge 2>/dev/null || printf %s .git/rebase-merge); ` +
    `merge_head=$(git rev-parse --git-path MERGE_HEAD 2>/dev/null || printf %s .git/MERGE_HEAD); ` +
    `if [ -d "$rebase_dir" ] || [ -f "$merge_head" ] || [ -e "$top/${SENTINEL_FILENAME}" ]; then exit 0; fi; ` +
    `git add -A && (git diff --cached --quiet || git commit -m "${AUTO_COMMIT_MARKER}${workerName} at $(date -Iseconds)")'`
  );
}

// ---------------------------------------------------------------------------
// settings.json shape helpers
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

/**
 * Reads existing settings.json (if any) and merges the PostToolUse hook into it.
 * Returns the merged settings object.
 */
async function mergeSettingsWithHook(
  settingsPath: string,
  hookCommand: string,
): Promise<ClaudeSettings> {
  let existing: ClaudeSettings = { hooks: { PostToolUse: [] } };
  try {
    const raw = await readFile(settingsPath, 'utf-8');
    const parsed = JSON.parse(raw) as Partial<ClaudeSettings>;
    existing = {
      ...parsed,
      hooks: {
        PostToolUse: [],
        ...(parsed.hooks ?? {}),
      },
    };
  } catch {
    // File absent or unparseable — start fresh.
  }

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
 * Writes `{worktreePath}/.claude/settings.json` containing a PostToolUse hook
 * that auto-commits after every Write/Edit/MultiEdit.
 *
 * Skips installation if the .hook-paused sentinel is present.
 */
export async function installPostToolUseHook(
  worktreePath: string,
  workerName: string,
): Promise<void> {
  return serializeCadence(worktreePath, () => writePostToolUseHook(worktreePath, workerName));
}

/** Unqueued body of installPostToolUseHook. Callers must already hold the worktree's cadence queue. */
async function writePostToolUseHook(worktreePath: string, workerName: string): Promise<void> {
  // Validate up-front so callers cannot pass an injectable name that would
  // later land in the shell hook body. Throws synchronously on bad input.
  assertSafeWorkerName(workerName);

  if (isHookPaused(worktreePath)) {
    return;
  }

  const claudeDir = join(worktreePath, '.claude');
  await mkdir(claudeDir, { recursive: true });

  const settingsPath = join(claudeDir, 'settings.json');
  const hookCommand = buildHookCommand(workerName);
  const merged = await mergeSettingsWithHook(settingsPath, hookCommand);

  await writeFile(settingsPath, JSON.stringify(merged, null, 2) + '\n', 'utf-8');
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
  return existsSync(join(worktreePath, SENTINEL_FILENAME));
}

/**
 * Why a worker worktree must not be committed right now, undefined when it may be. It applies the preamble of the auto-commit hook:
 * an unfinished rebase or merge, or the `.hook-paused` sentinel the leader sets while it rebases the worktree.
 */
export function workerWorktreeCommitBlock(worktreePath: string): string | undefined {
  if (isHookPaused(worktreePath)) return 'a paused auto-commit (.hook-paused)';
  const gitDirEntries: Array<[string, string]> = [
    ['rebase-merge', 'a rebase in progress (rebase-merge)'],
    ['rebase-apply', 'a rebase in progress (rebase-apply)'],
    ['MERGE_HEAD', 'a merge in progress (MERGE_HEAD)'],
  ];
  for (const [name, reason] of gitDirEntries) {
    if (existsSync(gitDirEntryPath(worktreePath, name))) return reason;
  }
  return undefined;
}

/** Path of a git-dir entry of a worktree as `git rev-parse --git-path` resolves it; the hook's fallback when git cannot say. */
function gitDirEntryPath(worktreePath: string, name: string): string {
  try {
    const resolved = execFileSync('git', ['rev-parse', '--git-path', name], { cwd: worktreePath, encoding: 'utf-8', stdio: 'pipe', windowsHide: true }).trim();
    return resolve(worktreePath, resolved);
  } catch {
    return join(worktreePath, '.git', name);
  }
}

// ---------------------------------------------------------------------------
// startFallbackPoller
// ---------------------------------------------------------------------------

export interface FallbackPollerHandle {
  stop: () => void;
}

/**
 * Starts a filesystem watcher on `worktreePath` with a debounce.
 * On each debounce-fire, runs the same auto-commit command respecting the
 * .hook-paused sentinel. Returns a stop handle.
 *
 * Intended for codex/gemini workers that lack PostToolUse hook support.
 */
export function startFallbackPoller(
  worktreePath: string,
  workerName: string,
  opts?: {
    intervalMs?: number;
    ownsService?: () => boolean;
    initialSweep?: { repoRoot: string; teamName: string };
  },
): FallbackPollerHandle {
  // Validate up-front so a malicious name cannot reach `buildHookCommand` from
  // a debounce-timer callback (where the throw would be lost to the runtime).
  assertSafeWorkerName(workerName);

  const debounceMs = opts?.intervalMs ?? DEFAULT_POLL_DEBOUNCE_MS;
  const retryMs = debounceMs > 0 ? debounceMs : DEFAULT_POLL_DEBOUNCE_MS;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  let initialSweep = opts?.initialSweep && { ...opts.initialSweep, claudeNewFiles: new Set<string>() };

  const runAutoCommit = (): void => {
    if (stopped) return;
    if (opts?.ownsService && !opts.ownsService()) {
      // A transient config read can fail the ownership check before the first sweep.
      if (initialSweep) scheduleDebounce(retryMs);
      return;
    }
    if (isHookPaused(worktreePath)) return;

    if (initialSweep) {
      // A launched worktree can contain leader-installed instructions. Only commit worker output.
      if (workerWorktreeCommitBlock(worktreePath)) return;
      const { repoRoot, teamName, claudeNewFiles } = initialSweep;
      const overlay = isInstalledRootAgentsOverlay(repoRoot, teamName, workerName, worktreePath);
      const untracked = untrackedFilesUnder(worktreePath, ['.claude']);
      let error: string | undefined;
      if ('error' in untracked) {
        error = untracked.error;
      } else {
        // A failed unstage leaves these files staged and invisible to the next untracked listing.
        for (const file of untracked.files) claudeNewFiles.add(file);
        error = autoCommitWorkerWorktree(
          worktreePath, overlay ? ['AGENTS.md'] : [], [...claudeNewFiles], `${AUTO_COMMIT_MARKER}${workerName} at ${new Date().toISOString()}`,
        );
      }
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
      runAutoCommit();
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

  // Attach first so edits during the handoff share the same debounce as the initial sweep.
  if (initialSweep) scheduleDebounce();

  return {
    stop(): void {
      stopped = true;
      if (debounceTimer !== null) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      watcher.close();
    },
  };
}

// ---------------------------------------------------------------------------
// installCommitCadence / uninstallCommitCadence / pauseCommitCadence / resumeCommitCadence
// (higher-level façade used by merge-orchestrator / runtime-v2 integration)
// ---------------------------------------------------------------------------

/**
 * Installs the appropriate commit cadence for the worker agent type.
 * - claude  → PostToolUse hook in .claude/settings.json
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
      await writePostToolUseHook(ctx.worktreePath, ctx.workerName);
      return { method: 'hook' };
    }

    // codex / gemini / cursor / antigravity: no PostToolUse hook; caller starts the fallback poller.
    return { method: 'fallback-poll' };
  });
}

/**
 * Removes the auto-commit PostToolUse hook from .claude/settings.json.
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

    const settingsPath = join(ctx.worktreePath, '.claude', 'settings.json');
    let raw: string;
    try {
      raw = await io.readFile(settingsPath, 'utf-8');
    } catch (error: unknown) {
      if (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT') {
        if (ownsRegisteredGeneration) cadenceOwners.delete(key);
        return;
      }
      throw error;
    }
    const parsed = JSON.parse(raw) as ClaudeSettings;
    const updated: ClaudeSettings = {
      ...parsed,
      hooks: {
        ...parsed.hooks,
        PostToolUse: withoutAutoCommitHooks(parsed.hooks?.PostToolUse ?? []),
      },
    };
    await io.writeFile(settingsPath, JSON.stringify(updated, null, 2) + '\n', 'utf-8');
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
