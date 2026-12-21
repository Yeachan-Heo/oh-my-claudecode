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

import { execFileSync } from "child_process";
import { existsSync, mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const GIT_TIMEOUT_MS = 60_000;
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
  timeoutMs?: number;
}

/** Run git and return its raw stdout (paths in -z output are bytes, not UTF-8 text). */
function gitBytes(args: readonly string[], options: GitOptions = {}): Buffer {
  try {
    return execFileSync("git", args, {
      cwd: options.cwd ?? process.cwd(),
      env: options.env ?? process.env,
      input: options.input,
      maxBuffer: GIT_MAX_BUFFER_BYTES,
      timeout: options.timeoutMs ?? GIT_TIMEOUT_MS,
      windowsHide: true,
    });
  } catch (error) {
    const err = error as { stderr?: Buffer; message: string };
    const detail = (err.stderr?.toString("utf8") ?? err.message ?? "").trim();
    throw new CheckpointError(`git ${args[0]} failed: ${detail}`, 1);
  }
}

function git(args: readonly string[], options: GitOptions = {}): string {
  return gitBytes(args, options).toString("utf8").trim();
}

/** Resolve the enclosing repository toplevel, failing closed outside git. */
function repoToplevel(cwd: string, timeoutMs?: number): string {
  const toplevel = git(["rev-parse", "--show-toplevel"], { cwd, timeoutMs });
  if (!toplevel) {
    throw new CheckpointError("not inside a git repository");
  }
  return toplevel;
}

export interface CheckpointOptions {
  /** Paths relative to the repository toplevel that the checkpoint leaves out, whatever the ignore rules say. */
  readonly exclude?: readonly string[];
  /** Ref namespace for the shadow commit; defaults to `refs/omc/checkpoints/`, the checkpoint CLI's namespace. */
  readonly refPrefix?: string;
  /** Bound on one git call; defaults to 60 s. */
  readonly gitTimeoutMs?: number;
}

/** True when the worktree is a sparse checkout: `git add` then needs `--sparse` to update paths outside the cone. */
function isSparseCheckout(toplevel: string, timeoutMs?: number): boolean {
  try {
    return git(["config", "--get", "--bool", "core.sparseCheckout"], { cwd: toplevel, timeoutMs }) === "true";
  } catch {
    return false;
  }
}

/** Splits `git -z` output into records without decoding the paths. */
function splitNul(buffer: Buffer): Buffer[] {
  const records: Buffer[] = [];
  let start = 0;
  for (let index = 0; index < buffer.length; index++) {
    if (buffer[index] === 0) {
      records.push(buffer.subarray(start, index));
      start = index + 1;
    }
  }
  if (start < buffer.length) records.push(buffer.subarray(start));
  return records;
}

/**
 * Copies the skip-worktree bits of unmaterialized entries into the temporary index. Without them, `git add --sparse`
 * treats the files outside a sparse checkout's cone as deletions; a materialized file keeps the bit off so its
 * on-disk edits are captured.
 */
function copySkipWorktree(toplevel: string, env: NodeJS.ProcessEnv, timeoutMs?: number): void {
  if (!isSparseCheckout(toplevel, timeoutMs)) return;
  const paths: Buffer[] = [];
  for (const record of splitNul(gitBytes(["ls-files", "-v", "-z"], { cwd: toplevel, timeoutMs }))) {
    // "S <path>" marks a skip-worktree entry; other tags carry no flag this checkpoint needs.
    if (record[0] !== 0x53 || record[1] !== 0x20) continue;
    const path = record.subarray(2);
    if (!existsSync(join(toplevel, path.toString("utf8")))) paths.push(path);
  }
  if (paths.length === 0) return;
  const input = Buffer.concat(paths.flatMap((path) => [path, Buffer.from([0])]));
  gitBytes(["update-index", "--skip-worktree", "-z", "--stdin"], { cwd: toplevel, env, input, timeoutMs });
}

/**
 * Snapshot the whole working tree (including untracked non-ignored files)
 * as a shadow commit and store it under refs/omc/checkpoints/.
 *
 * Returns the 12-char checkpoint id (abbreviated commit sha).
 */
export function createCheckpoint(cwd: string, label: string, options: CheckpointOptions = {}): string {
  if (typeof label !== "string" || label.trim().length === 0) {
    throw new CheckpointError("checkpoint label must not be empty");
  }
  const refPrefix = options.refPrefix ?? REF_PREFIX;
  if (!/^refs\/[A-Za-z0-9._/-]+\/$/.test(refPrefix) || refPrefix.includes("..")) {
    throw new CheckpointError(`invalid checkpoint ref prefix: ${refPrefix}`);
  }
  const timeoutMs = options.gitTimeoutMs;
  const toplevel = repoToplevel(cwd, timeoutMs);
  const run = (args: readonly string[], gitOptions: GitOptions = {}): string => git(args, { ...gitOptions, timeoutMs });
  const runBytes = (args: readonly string[], gitOptions: GitOptions = {}): Buffer => gitBytes(args, { ...gitOptions, timeoutMs });
  // Build a tree from the live worktree using a temporary index so the
  // user's real index and HEAD are never touched.
  const tmpIndexDir = mkdtempSync(join(tmpdir(), "omc-checkpoint-"));
  try {
    const tmpIndexEnv = { ...process.env, GIT_INDEX_FILE: join(tmpIndexDir, "index") };
    // Seed the temporary index with the real index's entries (path, mode and
    // blob, without stat data) so `git add -A` sees tracked files as tracked.
    // From an empty index it skips tracked files that match an ignore rule and
    // submodules that are not checked out, and records executables and symlinks
    // as plain files when core.fileMode or core.symlinks is false. Without stat
    // data or assume-unchanged bits, every tracked file is still read from the
    // worktree; skip-worktree bits are copied next so sparse entries stay put.
    const trackedEntries = runBytes(["ls-files", "--stage", "-z"], { cwd: toplevel });
    runBytes(["update-index", "-z", "--index-info"], {
      cwd: toplevel,
      env: tmpIndexEnv,
      input: trackedEntries,
    });
    copySkipWorktree(toplevel, tmpIndexEnv, timeoutMs);
    run(["add", "-A", ...(isSparseCheckout(toplevel, timeoutMs) ? ["--sparse"] : []), "--"], { cwd: toplevel, env: tmpIndexEnv });
    // Drop the excluded paths from the temporary index only. An exclude pathspec would refuse a path the ignore rules
    // match, so removal from the index is the form that works whatever the ignore rules say. A sparse checkout keeps
    // these paths outside its cone, so their removal needs --sparse as well.
    if (options.exclude && options.exclude.length > 0) {
      const sparse = isSparseCheckout(toplevel, timeoutMs) ? ["--sparse"] : [];
      run(["rm", "-r", "--cached", ...sparse, "--quiet", "--ignore-unmatch", "--", ...options.exclude], { cwd: toplevel, env: tmpIndexEnv });
    }
    const tree = run(["write-tree"], { cwd: toplevel, env: tmpIndexEnv });

    // Parent onto HEAD when the repository has commits; orphan trees are
    // valid snapshots for freshly-initialized repositories.
    let hasHead = true;
    try {
      run(["rev-parse", "--verify", "--quiet", "HEAD"], { cwd: toplevel });
    } catch {
      hasHead = false;
    }
    const parentArgs = hasHead ? ["-p", "HEAD"] : [];
    const commit = run(
      [...SHADOW_IDENTITY, "commit-tree", tree, ...parentArgs, "-m", `omc checkpoint: ${label}`],
      { cwd: toplevel },
    );
    run(["update-ref", `${refPrefix}${commit}`, commit], { cwd: toplevel });
    return commit.slice(0, 12);
  } finally {
    rmSync(tmpIndexDir, { recursive: true, force: true });
  }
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

  git(["restore", "--source", full, "--staged", "--worktree", ":/"], { cwd: toplevel });
  git(["clean", "-fd"], { cwd: toplevel });
}
