/**
 * Workspace checkpoints: snapshot-and-rollback for autonomous runs.
 *
 * A checkpoint is a git "shadow commit": the full working tree (tracked,
 * modified, and untracked-but-not-ignored files) is captured via a
 * temporary index and stored under `refs/omc/checkpoints/<sha>` without
 * touching HEAD, the real index, or the worktree. Rolling back restores
 * the worktree + index from that tree.
 *
 * Design constraints:
 * - Git-only by design: OMC already requires git for its core workflows,
 *   and shadow commits are the only snapshot mechanism that is cheap
 *   (no file copying), complete (includes untracked files), and safe
 *   (nothing outside refs/omc/ changes at snapshot time).
 * - Rollback removes files created after the snapshot (git clean -fd,
 *   which keeps ignored paths like node_modules) and requires --force
 *   when the working tree is dirty, because it discards uncommitted work.
 */

import { spawnSync, type SpawnSyncOptionsWithBufferEncoding } from "child_process";
import { closeSync, existsSync, lstatSync, mkdtempSync, openSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join, sep } from "path";
import { z } from "zod";

const GIT_TIMEOUT_MS = 60_000;
/** Timeout of the synchronous checkpoint call now running. */
let activeCheckpointTimeoutMs = GIT_TIMEOUT_MS;

function withCheckpointGitTimeout<T>(timeoutMs: number, fn: () => T): T {
  const previous = activeCheckpointTimeoutMs;
  activeCheckpointTimeoutMs = timeoutMs;
  try {
    return fn();
  } finally {
    activeCheckpointTimeoutMs = previous;
  }
}
/** `git ls-files --stage` prints a line per tracked file, past Node's 1 MiB default at about 10,000 files. */
const GIT_MAX_BUFFER_BYTES = 256 * 1024 * 1024;
const REF_PREFIX = "refs/omc/checkpoints/";

/** Author/committer identity for shadow commits (never uses user git config). */
const SHADOW_IDENTITY = [
  "-c", "user.name=omc checkpoint",
  "-c", "user.email=checkpoint@omc.invalid",
];

export class CheckpointError extends Error {
  constructor(message: string, readonly exitCode = 1) {
    super(message);
    this.name = "CheckpointError";
  }
}

interface GitOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  input?: Buffer;
  /** False keeps git in the caller's process group, so Ctrl+C reaches it. Used by rollback, which must not outlive an interrupt. */
  detached?: boolean;
}

/** Run git and return its raw stdout (paths in -z output are bytes, not UTF-8 text). */
function gitBytes(args: readonly string[], options: GitOptions = {}): Buffer {
  const timeoutMs = activeCheckpointTimeoutMs;
  const detached = options.detached !== false && process.platform !== "win32";
  // stderr goes to a file, not a pipe: a clean filter that outlives git would otherwise keep the pipe open and
  // block the timeout path from ever reaching the process-group kill below.
  // A private directory per call: a name in the shared temp directory could be a symlink planted by another user.
  const stderrDir = mkdtempSync(join(tmpdir(), "omc-git-"));
  const stderrPath = join(stderrDir, "stderr");
  const stderrFd = openSync(stderrPath, "w");
  try {
    const spawnOptions: SpawnSyncOptionsWithBufferEncoding & { detached: boolean } = {
      cwd: options.cwd ?? process.cwd(),
      env: options.env ?? process.env,
      input: options.input,
      maxBuffer: GIT_MAX_BUFFER_BYTES,
      timeout: timeoutMs,
      encoding: "buffer",
      stdio: ["pipe", "pipe", stderrFd],
      detached,
      windowsHide: true,
    };
    const result = spawnSync("git", args, spawnOptions);
    const failure = result.error as { code?: unknown; message?: unknown } | undefined;
    const timedOut = failure?.code === "ETIMEDOUT" || result.signal != null;
    if (timedOut && detached && result.pid) {
      try {
        process.kill(-result.pid, "SIGKILL");
      } catch {
        // The group is already gone.
      }
    }
    if (failure || result.status !== 0) {
      const detail = readFileSync(stderrPath, "utf8").trim() || String(failure?.message ?? "");
      const reason = timedOut ? `timed out after ${timeoutMs} ms` : detail;
      throw new CheckpointError(`git ${args[0]} failed: ${reason}`, 1);
    }
    return result.stdout ?? Buffer.alloc(0);
  } finally {
    closeSync(stderrFd);
    rmSync(stderrDir, { recursive: true, force: true });
  }
}

/**
 * Run git in its own session so a watchdog can kill the whole tree on timeout. Used for commands that may spawn
 * clean/smudge filters, which otherwise survive a timed-out git and keep consuming CPU.
 */
function gitBytesGroupKilled(args: readonly string[], options: GitOptions = {}): Buffer {
  if (process.platform === "win32" || !existsSync("/usr/bin/setsid")) return gitBytes(args, options);
  const timeoutMs = activeCheckpointTimeoutMs;
  // A private directory per call: a name in the shared temp directory could be a symlink planted by another user.
  const stderrDir = mkdtempSync(join(tmpdir(), "omc-git-"));
  const stderrPath = join(stderrDir, "stderr");
  const stderrFd = openSync(stderrPath, "w");
  try {
    // The watchdog is a session of its own, so killing its group also ends its `sleep`; a git that finishes first ends the
    // watchdog the same way. A subshell's `sleep` would outlive a kill of the subshell.
    const script =
      'setsid git "$@" & g=$!; ' +
      'setsid sh -c \'sleep "$1"; kill -KILL -"$2" 2>/dev/null\' sh "$OMC_GIT_TIMEOUT" "$g" >/dev/null 2>&1 & w=$!; ' +
      'wait "$g"; r=$?; kill -KILL -"$w" 2>/dev/null || kill -KILL "$w" 2>/dev/null; exit $r';
    const result = spawnSync("sh", ["-c", script, "sh", ...args], {
      cwd: options.cwd ?? process.cwd(),
      env: { ...(options.env ?? process.env), OMC_GIT_TIMEOUT: String(Math.max(timeoutMs / 1000, 0.1)) },
      input: options.input,
      maxBuffer: GIT_MAX_BUFFER_BYTES,
      encoding: "buffer",
      stdio: ["pipe", "pipe", stderrFd],
      windowsHide: true,
    });
    const timedOut = result.status === 137;
    if (result.error || result.status !== 0) {
      const detail =
        readFileSync(stderrPath, "utf8").trim() || String((result.error as { message?: unknown } | undefined)?.message ?? "");
      const reason = timedOut ? `timed out after ${timeoutMs} ms` : detail;
      throw new CheckpointError(`git ${args[0]} failed: ${reason}`, 1);
    }
    return result.stdout ?? Buffer.alloc(0);
  } finally {
    closeSync(stderrFd);
    rmSync(stderrDir, { recursive: true, force: true });
  }
}

function git(args: readonly string[], options: GitOptions = {}): string {
  return gitBytes(args, options).toString("utf8").trim();
}

/**
 * The environment for every git call that takes a path or a pathspec. Each inherited pathspec
 * variable changes how git reads those names: GIT_LITERAL_PATHSPECS turns the `:(exclude)` magic into plain text,
 * GIT_ICASE_PATHSPECS matches case variants that no magic overrides, and GIT_GLOB_PATHSPECS and GIT_NOGLOB_PATHSPECS
 * make `check-ignore` refuse the path. All four are dropped; the names are passed as they are.
 */
function pathspecFreeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const scoped = { ...env };
  delete scoped.GIT_LITERAL_PATHSPECS;
  delete scoped.GIT_GLOB_PATHSPECS;
  delete scoped.GIT_NOGLOB_PATHSPECS;
  delete scoped.GIT_ICASE_PATHSPECS;
  return scoped;
}

/** Whether the repository uses a sparse checkout, whose cone refuses a staged path outside it. */
function isSparseCheckout(toplevel: string): boolean {
  try {
    return git(["config", "--bool", "core.sparseCheckout"], { cwd: toplevel }) === "true";
  } catch {
    // Unset: the key is absent, not false.
    return false;
  }
}

/** Whether a live file or symlink replaced one of `path`'s ancestor directories in the working tree. */
function ancestorReplaced(toplevel: string, path: Buffer): boolean {
  for (let index = path.indexOf(0x2f); index >= 0; index = path.indexOf(0x2f, index + 1)) {
    const ancestor = Buffer.concat([Buffer.from(`${toplevel}${sep}`), path.subarray(0, index)]);
    const stats = lstatSync(ancestor, { throwIfNoEntry: false });
    if (stats && !stats.isDirectory()) return true;
  }
  return false;
}

/**
 * Re-applies the entries a sparse checkout keeps out of the working tree. The temporary index is seeded without the
 * skip-worktree flag, so `git add -A --sparse` reads those absent files as deletions; the snapshot keeps the content
 * the real index holds for them. Paths stay raw bytes: a name need not be UTF-8, and re-encoding it would change it.
 */
function restoreSkippedEntries(toplevel: string, tmpIndexEnv: NodeJS.ProcessEnv): void {
  const skipped = new Set(
    nulRecords(gitBytes(["ls-files", "-z", "-t"], { cwd: toplevel }))
      // "S " marks a skip-worktree entry; the path follows the two-byte tag.
      .filter((record) => record[0] === 0x53 && record[1] === 0x20)
      .map((record) => record.subarray(2).toString("hex")),
  );
  if (skipped.size === 0) return;
  const entries = nulRecords(gitBytes(["ls-files", "--stage", "-z"], { cwd: toplevel })).filter((record) => {
    const tab = record.indexOf(0x09);
    if (tab < 0) return false;
    const path = record.subarray(tab + 1);
    if (!skipped.has(path.toString("hex"))) return false;
    // A file that was materialized and edited was already staged from the worktree; only a file the sparse checkout
    // really keeps out of the working tree is restored from the index.
    if (existsSync(Buffer.concat([Buffer.from(`${toplevel}${sep}`), path]))) return false;
    // A directory replaced by a live file or symlink was staged as that replacement; restoring its old descendants
    // would evict it from the index.
    return !ancestorReplaced(toplevel, path);
  });
  if (entries.length === 0) return;
  gitBytes(["update-index", "-z", "--index-info"], {
    cwd: toplevel,
    env: tmpIndexEnv,
    input: Buffer.concat(entries.map((record) => Buffer.concat([record, Buffer.from([0])]))),
  });
}

/** The NUL-separated records of a `git ... -z` output, kept as raw bytes. */
function nulRecords(output: Buffer): Buffer[] {
  const records: Buffer[] = [];
  let start = 0;
  for (let index = 0; index < output.length; index += 1) {
    if (output[index] !== 0) continue;
    records.push(output.subarray(start, index));
    start = index + 1;
  }
  if (start < output.length) records.push(output.subarray(start));
  return records;
}

/** Whether the ignore rules already cover `path`, so staging skips it without an exclude pathspec. */
function isIgnored(toplevel: string, path: string): boolean {
  try {
    git(["check-ignore", "--quiet", "--", path], { cwd: toplevel, env: pathspecFreeEnv(process.env) });
    return true;
  } catch {
    return false;
  }
}

/** Resolve the enclosing repository toplevel, failing closed outside git. */
function repoToplevel(cwd: string): string {
  const toplevel = git(["rev-parse", "--show-toplevel"], { cwd });
  if (!toplevel) {
    throw new CheckpointError("not inside a git repository");
  }
  return toplevel;
}

export interface CheckpointOptions {
  /** Paths relative to the repository toplevel that the checkpoint leaves out, whatever the ignore rules say. */
  readonly exclude?: readonly string[];
  /**
   * Namespace the shadow commit is published under: it is stored at `<refPrefix><commit>`. Defaults to
   * `refs/omc/checkpoints/`, where `list` and rollback look. A caller that keeps its own holders names its own
   * namespace, so dropping its last holder never deletes a ref another caller relies on.
   */
  readonly refPrefix?: string;
  /** Bound on each git call; defaults to 60 s. */
  readonly gitTimeoutMs?: number;
}

/** The inputs of a checkpoint, validated at runtime as the exported API requires. */
const checkpointRequestSchema = z.object({
  label: z.string().refine((value) => value.trim().length > 0, "checkpoint label must not be empty"),
  exclude: z.array(z.string()).optional(),
  refPrefix: z.string().regex(/^refs\/[^\s]+$/, "checkpoint ref prefix must be a ref under refs/").optional(),
  gitTimeoutMs: z.number().int().positive().optional(),
});

/**
 * Snapshot the whole working tree (including untracked non-ignored files)
 * as a shadow commit and store it under refs/omc/checkpoints/.
 *
 * Returns the 12-char checkpoint id (abbreviated commit sha).
 */
export function createCheckpoint(cwd: string, label: string, options: CheckpointOptions = {}): string {
  const request = checkpointRequestSchema.safeParse({
    label,
    exclude: options.exclude,
    refPrefix: options.refPrefix,
    gitTimeoutMs: options.gitTimeoutMs,
  });
  if (!request.success) {
    throw new CheckpointError(request.error.issues[0]?.message ?? "invalid checkpoint request");
  }
  const { exclude, refPrefix: requestedPrefix, gitTimeoutMs = GIT_TIMEOUT_MS } = request.data;
  return withCheckpointGitTimeout(gitTimeoutMs, () => {
  const refPrefix = requestedPrefix ?? REF_PREFIX;
  const toplevel = repoToplevel(cwd);
  // Build a tree from the live worktree using a temporary index so the
  // user's real index and HEAD are never touched.
  const tmpIndexDir = mkdtempSync(join(tmpdir(), "omc-checkpoint-"));
  try {
    const tmpIndexEnv = { ...process.env, GIT_INDEX_FILE: join(tmpIndexDir, "index") };
    // Seed the temporary index with the real index's entries (path, mode and
    // blob, without stat data or flags) so `git add -A` sees tracked files as
    // tracked. From an empty index it skips tracked files that match an
    // ignore rule and submodules that are not checked out, and records
    // executables and symlinks as plain files when core.fileMode or
    // core.symlinks is false. Without stat data or assume-unchanged bits,
    // every tracked file is still read from the worktree.
    const trackedEntries = gitBytes(["ls-files", "--stage", "-z"], { cwd: toplevel });
    gitBytes(["update-index", "-z", "--index-info"], {
      cwd: toplevel,
      env: tmpIndexEnv,
      input: trackedEntries,
    });
    // A sparse checkout's cone refuses a path outside it, and the sandbox's own files sit outside the cone whenever
    // `.omc/` is not part of it. Staging with `--sparse` allows them, and the exclusions are applied while staging so
    // an excluded path is never visited at all: a sandbox worktree with no commit checked out would otherwise fail the
    // add. The files the checkout leaves out are then put back from the real index: without their skip-worktree flag,
    // staging would have recorded them as deletions.
    const sparse = isSparseCheckout(toplevel);
    // An exclude pathspec makes a matching path explicit to `git add`, which then refuses one the ignore rules cover; only
    // the excludes the ignore rules do not already cover need it, and only those can be visited and trip the staging.
    const exclusions = (exclude ?? [])
      .filter((path) => !isIgnored(toplevel, path))
      .map((path) => `:(exclude,literal)${path}`);
    gitBytesGroupKilled(["add", "-A", ...(sparse ? ["--sparse"] : []), "--", ...(exclusions.length > 0 ? [".", ...exclusions] : [])], {
      cwd: toplevel,
      env: pathspecFreeEnv(tmpIndexEnv),
    });
    if (sparse) restoreSkippedEntries(toplevel, tmpIndexEnv);
    // Drop the excluded paths from the temporary index only. An exclude pathspec would refuse a path the ignore rules
    // match, and `git rm --cached` is limited to the sparse cone, so the entries are listed from the index and removed
    // by name.
    if (exclude && exclude.length > 0) {
      const excluded = gitBytes(["ls-files", "-z", "--", ...exclude.map((path) => `:(literal)${path}`)], {
        cwd: toplevel,
        env: pathspecFreeEnv(tmpIndexEnv),
      });
      if (excluded.length > 0) {
        gitBytes(["update-index", "--force-remove", "-z", "--stdin"], { cwd: toplevel, env: tmpIndexEnv, input: excluded });
      }
    }
    const tree = git(["write-tree"], { cwd: toplevel, env: tmpIndexEnv });

    // Parent onto HEAD when the repository has commits; orphan trees are
    // valid snapshots for freshly-initialized repositories.
    let hasHead = true;
    try {
      git(["rev-parse", "--verify", "--quiet", "HEAD"], { cwd: toplevel });
    } catch {
      hasHead = false;
    }
    const parentArgs = hasHead ? ["-p", "HEAD"] : [];
    const commit = git(
      [...SHADOW_IDENTITY, "commit-tree", tree, ...parentArgs, "-m", `omc checkpoint: ${label}`],
      { cwd: toplevel },
    );
    git(["update-ref", `${refPrefix}${commit}`, commit], { cwd: toplevel });
    return commit.slice(0, 12);
  } finally {
    rmSync(tmpIndexDir, { recursive: true, force: true });
  }
  });
}

export interface CheckpointEntry {
  readonly id: string;
  readonly label: string;
  readonly createdAt: string;
}

/** List checkpoints (oldest first) for the enclosing repository. */
export function listCheckpoints(cwd: string): CheckpointEntry[] {
  repoToplevel(cwd);
  const raw = git(
    [
      "for-each-ref",
      `--format=%(refname:short)%09%(creatordate:iso-strict)%09%(subject)`,
      "--sort=creatordate",
      REF_PREFIX,
    ],
    { cwd },
  );
  if (!raw) return [];
  return raw.split("\n").map((line) => {
    const [ref, createdAt, subject = ""] = line.split("\t");
    return {
      id: ref.replace(/^omc\/checkpoints\//, "").slice(0, 12),
      createdAt,
      label: subject.replace(/^omc checkpoint: /, ""),
    };
  });
}

/**
 * True when the working tree differs from HEAD (tracked modifications or
 * untracked non-ignored files). Used to gate rollback behind --force.
 */
export function isWorktreeDirty(cwd: string): boolean {
  const toplevel = repoToplevel(cwd);
  const status = git(["status", "--porcelain"], { cwd: toplevel });
  return status.length > 0;
}

/**
 * Restore the worktree and index from a checkpoint.
 *
 * Files created after the snapshot are removed (git clean -fd keeps
 * ignored paths such as node_modules). Refuses when the worktree is dirty
 * unless force is set, because rollback discards uncommitted work.
 */
export function rollbackToCheckpoint(cwd: string, checkpointId: string, force = false): void {
  const toplevel = repoToplevel(cwd);

  if (!/^[0-9a-f]{4,40}$/.test(checkpointId)) {
    throw new CheckpointError(`invalid checkpoint id "${checkpointId}"`);
  }

  // Resolve against the checkpoints namespace by sha prefix. Ref names do
  // not support prefix lookup (unlike object shas), so match candidates via
  // for-each-ref; ambiguity is an error rather than a guess.
  const candidates = git(
    ["for-each-ref", "--format=%(objectname)", REF_PREFIX],
    { cwd: toplevel },
  )
    .split("\n")
    .filter((sha) => sha.startsWith(checkpointId));
  if (candidates.length === 0) {
    throw new CheckpointError(`unknown checkpoint "${checkpointId}" (see: omc checkpoint list)`);
  }
  if (candidates.length > 1) {
    throw new CheckpointError(`ambiguous checkpoint id "${checkpointId}"; use more characters`);
  }
  const full = candidates[0];

  // The resolved sha must be a commit (a shadow checkpoint), never a blob or
  // tree an attacker planted at a colliding ref path. Fail closed otherwise.
  const objectType = git(["cat-file", "-t", full], { cwd: toplevel });
  if (objectType !== "commit") {
    throw new CheckpointError(`checkpoint "${checkpointId}" is not a valid snapshot`);
  }

  if (!force && isWorktreeDirty(toplevel)) {
    throw new CheckpointError(
      "working tree has uncommitted changes; rollback would discard them. Re-run with --force to proceed.",
      2,
    );
  }

  // Rollback runs git outside its own process group (see GitOptions.detached), so Ctrl+C reaches it. A timeout here stops
  // git only, not the clean or smudge filters it started, which can outlive it. Killing the whole group would detach git
  // from Ctrl+C again, so that cost is accepted.
  // `:/` is a pathspec: GIT_LITERAL_PATHSPECS would read it as a literal file name and the restore would match nothing.
  git(["restore", "--source", full, "--staged", "--worktree", ":/"], {
    cwd: toplevel,
    env: pathspecFreeEnv(process.env),
    detached: false,
  });
  git(["clean", "-fd"], { cwd: toplevel, detached: false });
}
