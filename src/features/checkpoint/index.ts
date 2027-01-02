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
 * - Git-first: OMC already requires git for its core workflows, and shadow
 *   commits are the only snapshot mechanism that is cheap (no file copying),
 *   complete (includes untracked files), and safe (nothing outside
 *   refs/omc/ changes at snapshot time). Outside a repository, automatic
 *   checkpoints fall back to a shadow git directory under the OMC state root.
 * - Rollback removes only the files the pre-rollback point holds and the checkpoint lacks, so ignored files and untracked secrets stay.
 *   A secret file that an automatic point left out stays too, whether it is untracked, tracked or changed now.
 *   It requires --force when the working tree is dirty, because it discards uncommitted work.
 *   Every rollback first records a `pre-rollback` point, so it can be undone.
 * - The `.omc/` state directory is never part of an automatic checkpoint and never removed
 *   by a rollback: OMC writes its own state there while the run is active. A sandbox snapshot keeps it (`includeOmcState`).
 */

import { createHash } from "crypto";
import { spawnSync, type SpawnSyncOptionsWithBufferEncoding } from "child_process";
import { closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, type Stats, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "fs";
import { homedir, hostname, tmpdir } from "os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "path";
import { getGlobalOmcStateRoot } from "../../utils/paths.js";
import { pointerSecretPath } from "../../../scripts/lib/jev-pointer-secret-path.mjs";
import { preserveMaxBytesFromEnv } from "../../../scripts/lib/preserve-worktree.mjs";

const GIT_TIMEOUT_MS = 60_000;
/**
 * Config of every git call: no fsmonitor daemon and no repository hook. Their programs would run before the user approves anything,
 * and a checkpoint needs neither. core.ignorestat would mark index entries assume-unchanged, and a snapshot would miss later edits.
 */
const SAFE_GIT_CONFIG = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "core.ignorestat=false"] as const;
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
const AUTO_KEEP_DEFAULT = 50;
const AUTO_DAYS_DEFAULT = 7;
/** Pathspec that keeps the OMC state directory out of snapshots (at any depth). */
const OMC_STATE_EXCLUDE = ":(exclude,glob)**/.omc/**";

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

/**
 * What a snapshot does with a nested repository. `skip` leaves it out (automatic checkpoints, rollback and diffs). `record`
 * stores it as a gitlink, so the caller can check what the snapshot captured and refuse what it cannot restore.
 */
export type NestedRepositoryMode = "skip" | "record";

export interface CheckpointOptions {
  /** Snapshot outside a git repository into a shadow repository under the OMC state root. */
  readonly shadowFallback?: boolean;
  /** Soft limit for the whole snapshot, in milliseconds. */
  readonly timeoutMs?: number;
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
  /** Whether a nested repository is left out of the snapshot (`skip`, the default) or recorded as a gitlink (`record`). */
  readonly nested?: NestedRepositoryMode;
  /**
   * Keeps the OMC state directory (`.omc/`) in the snapshot: its tracked files with their uncommitted changes, and its untracked
   * files that the ignore rules do not cover. Automatic checkpoints leave it out. A sandbox fork restores the whole tree, so a
   * state file missing from it would look deleted, or never have been written.
   */
  readonly includeOmcState?: boolean;
}

/** A nested repository without a commit, which the snapshot cannot record. `path` is its directory, relative to the worktree. */
export class UnbornNestedRepositoryError extends CheckpointError {
  constructor(readonly path: string) {
    super(`nested repository ${path} has no commit checked out`);
    this.name = "UnbornNestedRepositoryError";
  }
}

/**
 * The inputs of a checkpoint, validated at runtime as the exported API requires. Written without a schema library: the
 * hooks load this module from a plugin install that has no node_modules.
 */
function checkpointRequest(
  label: string,
  exclude: readonly string[] | undefined,
  refPrefix: string | undefined,
  gitTimeoutMs: number = GIT_TIMEOUT_MS,
  nested: NestedRepositoryMode = "skip",
): { exclude: readonly string[] | undefined; refPrefix: string | undefined; gitTimeoutMs: number; nested: NestedRepositoryMode } {
  if (typeof label !== "string" || label.trim().length === 0) throw new CheckpointError("checkpoint label must not be empty");
  if (exclude !== undefined && (!Array.isArray(exclude) || !exclude.every((path) => typeof path === "string"))) {
    throw new CheckpointError("checkpoint exclude must be a list of paths");
  }
  if (refPrefix !== undefined && !/^refs\/[^\s]+$/.test(refPrefix)) {
    throw new CheckpointError("checkpoint ref prefix must be a ref under refs/");
  }
  if (!Number.isInteger(gitTimeoutMs) || gitTimeoutMs <= 0) {
    throw new CheckpointError("checkpoint git timeout must be a positive whole number of milliseconds");
  }
  if (nested !== "skip" && nested !== "record") {
    throw new CheckpointError('checkpoint nested must be "skip" or "record"');
  }
  return { exclude, refPrefix, gitTimeoutMs, nested };
}

/** A git invocation context: the directory and environment every git call of one operation uses. */
interface Repo {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  /** True for the shadow repository of a directory outside git. */
  readonly shadow: boolean;
  /** Epoch milliseconds after which git calls fail (the soft limit of an automatic checkpoint). */
  readonly deadline?: number;
  /** The persisted index files of this context, as git names them: read once per context. */
  readonly indexFiles?: Map<SnapshotIndexName, string>;
}

interface GitOptions {
  input?: Buffer;
  env?: NodeJS.ProcessEnv;
  /** An exit status that means "none matched" (`git check-ignore` exits 1 when nothing is ignored), read as empty output. */
  readonly noMatchStatus?: number;
  /** False keeps git in the caller's process group, so Ctrl+C reaches it. Used by rollback, which must not outlive an interrupt. */
  readonly detached?: boolean;
}

/** Timeout of one git call: the per-call bound, cut to what is left of the soft limit of the whole snapshot. */
function gitTimeout(repo: Repo): number {
  if (repo.deadline === undefined) return activeCheckpointTimeoutMs;
  const remaining = repo.deadline - Date.now();
  if (remaining <= 0) throw new CheckpointError("checkpoint time limit reached");
  return Math.min(activeCheckpointTimeoutMs, remaining);
}

/** Run git in a repo context and return its raw stdout (paths in -z output are bytes, not UTF-8 text). */
function gitBytes(repo: Repo, args: readonly string[], options: GitOptions = {}): Buffer {
  const timeoutMs = gitTimeout(repo);
  const detached = options.detached !== false && process.platform !== "win32";
  // stderr goes to a file, not a pipe: a clean filter that outlives git would otherwise keep the pipe open and
  // block the timeout path from ever reaching the process-group kill below.
  // A private directory per call: a name in the shared temp directory could be a symlink planted by another user.
  const stderrDir = mkdtempSync(join(tmpdir(), "omc-git-"));
  const stderrPath = join(stderrDir, "stderr");
  const stderrFd = openSync(stderrPath, "w");
  try {
    const spawnOptions: SpawnSyncOptionsWithBufferEncoding & { detached: boolean } = {
      cwd: repo.cwd,
      env: pathspecFreeEnv(options.env ?? repo.env),
      input: options.input,
      maxBuffer: GIT_MAX_BUFFER_BYTES,
      timeout: timeoutMs,
      encoding: "buffer",
      stdio: ["pipe", "pipe", stderrFd],
      detached,
      windowsHide: true,
    };
    const result = spawnSync("git", [...SAFE_GIT_CONFIG, ...args], spawnOptions);
    const failure = result.error as { code?: unknown; message?: unknown } | undefined;
    const timedOut = failure?.code === "ETIMEDOUT" || result.signal != null;
    if (timedOut && detached && result.pid) {
      try {
        process.kill(-result.pid, "SIGKILL");
      } catch {
        // The group is already gone.
      }
    }
    if (!failure && options.noMatchStatus !== undefined && result.status === options.noMatchStatus) return Buffer.alloc(0);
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
function gitBytesGroupKilled(repo: Repo, args: readonly string[], options: GitOptions = {}): Buffer {
  if (process.platform === "win32" || !existsSync("/usr/bin/setsid")) return gitBytes(repo, args, options);
  const timeoutMs = gitTimeout(repo);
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
    const result = spawnSync("sh", ["-c", script, "sh", ...SAFE_GIT_CONFIG, ...args], {
      cwd: repo.cwd,
      env: { ...pathspecFreeEnv(options.env ?? repo.env), OMC_GIT_TIMEOUT: String(Math.max(timeoutMs / 1000, 0.1)) },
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

function git(repo: Repo, args: readonly string[], options: GitOptions = {}): string {
  return gitBytes(repo, args, options).toString("utf8").trim();
}

/** A plain repository context: the enclosing git toplevel, with the process environment. */
function plainRepo(cwd: string): Repo {
  return { cwd, env: process.env, shadow: false };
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
function isSparseCheckout(repo: Repo): boolean {
  try {
    return git(repo, ["config", "--bool", "core.sparseCheckout"]) === "true";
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
 * the real index holds for them, within `scope`, the pathspec the snapshot stages. Paths stay raw bytes: a name need not be
 * UTF-8, and re-encoding it would change it.
 */
function restoreSkippedEntries(repo: Repo, indexEnv: NodeJS.ProcessEnv, scope: readonly string[]): void {
  const toplevel = repo.cwd;
  const skipped = new Set(
    nulRecords(gitBytes(repo, ["ls-files", "-z", "-t"]))
      // "S " marks a skip-worktree entry; the path follows the two-byte tag.
      .filter((record) => record[0] === 0x53 && record[1] === 0x20)
      .map((record) => record.subarray(2).toString("hex")),
  );
  if (skipped.size === 0) return;
  const entries = nulRecords(gitBytes(repo, ["ls-files", "--stage", "-z", "--", ...scope])).filter((record) => {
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
  gitBytes(repo, ["update-index", "-z", "--index-info"], {
    env: indexEnv,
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
function isIgnored(repo: Repo, path: string): boolean {
  try {
    git(repo, ["check-ignore", "--quiet", "--", path]);
    return true;
  } catch {
    return false;
  }
}

/** Resolve the enclosing repository toplevel; throws outside git. */
function repoToplevel(cwd: string, deadline?: number): string {
  // LC_ALL=C: the not-a-repository check of resolveRepo matches git's English message.
  const toplevel = git({ ...plainRepo(cwd), env: { ...process.env, LC_ALL: "C" }, deadline }, ["rev-parse", "--show-toplevel"]);
  if (!toplevel) {
    throw new CheckpointError("not inside a git repository");
  }
  return toplevel;
}

/**
 * The shadow repository of a directory outside git: a bare git directory under the OMC state root whose work tree is
 * the directory itself. Its info/exclude keeps the usual dependency and state directories out of snapshots.
 */
function shadowRepo(cwd: string, deadline?: number): Repo {
  const worktree = resolve(cwd);
  // A snapshot of the home directory or of the filesystem root would copy secrets and grow without bound.
  if (realPath(worktree) === realPath(homedir()) || dirname(worktree) === worktree) {
    throw new CheckpointError("no shadow checkpoint for the home directory or the filesystem root; start the session in a project");
  }
  // One shadow repository per directory: the project identifier can be shared by every directory of a workspace marker.
  const gitDir = join(getGlobalOmcStateRoot(), "checkpoints", `${createHash("sha256").update(worktree).digest("hex").slice(0, 32)}.git`);
  if (!existsSync(join(gitDir, "HEAD"))) {
    mkdirSync(dirname(gitDir), { recursive: true });
    const outside = { ...plainRepo(worktree), deadline };
    const make = (path: string): void => {
      git(outside, ["init", "--bare", "-q", path]);
      git(outside, ["--git-dir", path, "config", "core.bare", "false"]);
      writeFileSync(join(path, "info", "exclude"), ".git/\nnode_modules/\n.omc/\n");
    };
    // Other sessions of the directory use the repository as soon as it is there, so it gets its name only when it is complete.
    const made = mkdtempSync(`${gitDir}.`);
    try {
      make(made);
      renameSync(made, gitDir);
    } catch (error) {
      rmSync(made, { recursive: true, force: true });
      if (!existsSync(gitDir)) throw error;
      // With HEAD, another session was first and its repository is complete. Without, a killed `git init` left the directory: complete it there,
      // because removing it could take the points of a session that does the same.
      if (!existsSync(join(gitDir, "HEAD"))) make(gitDir);
    }
  }
  return {
    cwd: worktree,
    env: { ...process.env, GIT_DIR: gitDir, GIT_WORK_TREE: worktree },
    shadow: true,
    deadline,
    indexFiles: new Map(),
  };
}

/** The git context of a directory: its repository, or the shadow repository when the caller allows one. */
function resolveRepo(cwd: string, shadowFallback: boolean, deadline?: number): Repo {
  try {
    return { ...plainRepo(repoToplevel(cwd, deadline)), deadline, indexFiles: new Map() };
  } catch (error) {
    // Only a directory outside git gets the shadow repository; any other git failure stays an error.
    const outsideGit = error instanceof CheckpointError && /not (a|inside a) git repository/.test(error.message);
    if (!shadowFallback || !outsideGit) throw error;
    return shadowRepo(cwd, deadline);
  }
}

/**
 * The persisted snapshot indexes. The default one holds every file a snapshot takes. The work points' one leaves out the untracked files
 * over their size limit, so a limited work point never removes from the index a file the default one keeps.
 */
type SnapshotIndexName = "omc-checkpoint-index" | "omc-checkpoint-index-work";

/** The index of a snapshot: the work points' one when a size limit leaves files out, the default one otherwise. */
function indexNameFor(limited: boolean): SnapshotIndexName {
  return limited ? "omc-checkpoint-index-work" : "omc-checkpoint-index";
}

/** The index file of the snapshots of a repository: one per repository and name, in its git directory, kept between snapshots. */
function snapshotIndexFile(repo: Repo, name: SnapshotIndexName = "omc-checkpoint-index"): string {
  const known = repo.indexFiles?.get(name);
  if (known !== undefined) return known;
  const env = { ...repo.env };
  delete env.GIT_INDEX_FILE;
  const file = resolve(repo.cwd, git({ ...repo, env }, ["rev-parse", "--git-path", name]));
  repo.indexFiles?.set(name, file);
  return file;
}

interface IndexRecord {
  readonly path: Buffer;
  readonly sha: string;
  /** The `ls-files --stage` line of the entry: `<mode> <sha> <stage>TAB<path>`. */
  readonly line: Buffer;
  readonly key: string;
}

/** The entries of an `ls-files --stage -z` output, by path as raw bytes (latin1 keeps each byte). */
function indexRecords(output: Buffer): Map<string, IndexRecord> {
  const records = new Map<string, IndexRecord>();
  for (const line of nulRecords(output)) {
    const tab = line.indexOf(0x09);
    if (tab < 0) continue;
    const [mode, sha, stage] = line.subarray(0, tab).toString("latin1").split(" ");
    // Unmerged entries (stages 1 to 3) are not carried over: a conflicted path is staged from its worktree file.
    if (stage !== "0") continue;
    const path = line.subarray(tab + 1);
    records.set(path.toString("latin1"), { path, sha, line, key: `${mode} ${sha}` });
  }
  return records;
}

/**
 * Brings the snapshot index to the tracked entries of the real index (mode and blob). An entry that differs is replaced, and one the
 * real index lacks is removed, so a file committed or staged since the last snapshot is taken as it is now. An entry that matches
 * keeps its stat data, so `git add` re-reads only the files whose stat data changed.
 *
 * The real index lacks the untracked files too, but a snapshot's earlier untracked entries are kept (see untrackedKept): removing them
 * would make `git add` hash every untracked file again on each snapshot. `untracked` lists the untracked files, raw names, on demand.
 */
function syncSnapshotIndex(repo: Repo, indexEnv: NodeJS.ProcessEnv, scope: readonly string[], untracked: () => Buffer[]): void {
  const real = indexRecords(gitBytes(repo, ["ls-files", "--stage", "-z", "--", ...scope]));
  const snapshot = indexRecords(gitBytes(repo, ["ls-files", "--stage", "-z", "--", ...scope], { env: indexEnv }));
  const kept = untrackedKept(repo, untracked, [...snapshot.values()].filter((entry) => !real.has(entry.path.toString("latin1"))));
  const changes: Buffer[] = [];
  for (const [path, entry] of real) {
    if (snapshot.get(path)?.key !== entry.key) changes.push(entry.line);
  }
  for (const [path, entry] of snapshot) {
    // Mode 0 removes the entry.
    if (!real.has(path) && !kept.has(path)) changes.push(Buffer.concat([Buffer.from(`0 ${"0".repeat(entry.sha.length)} 0\t`), entry.path]));
  }
  if (changes.length === 0) return;
  gitBytes(repo, ["update-index", "-z", "--index-info"], {
    env: indexEnv,
    input: Buffer.concat(changes.flatMap((line) => [line, Buffer.from([0])])),
  });
}

/**
 * The paths among `candidates` (snapshot entries the real index lacks) that stay in the snapshot index: the ones still untracked and not
 * ignored, whose blob the object store has. The blob check keeps the index from naming an object a prune removed; such a path is hashed
 * again. A candidate that is gone from the worktree, or now ignored, is not kept, so the snapshot drops it as before.
 */
function untrackedKept(repo: Repo, untracked: () => Buffer[], candidates: readonly IndexRecord[]): Set<string> {
  if (candidates.length === 0) return new Set();
  const listed = new Set(untracked().map((path) => path.toString("latin1")));
  const present = candidates.filter((entry) => listed.has(entry.path.toString("latin1")));
  if (present.length === 0) return new Set();
  const missing = missingObjects(repo, [...new Set(present.map((entry) => entry.sha))]);
  return new Set(present.filter((entry) => !missing.has(entry.sha)).map((entry) => entry.path.toString("latin1")));
}

/** The object ids among `shas` that the object store of the repository lacks. */
function missingObjects(repo: Repo, shas: readonly string[]): Set<string> {
  // The format names the id only: the default one reads every object's header, which costs five times as much for a loose object.
  const listed = git(repo, ["cat-file", "--batch-check=%(objectname)"], { input: Buffer.from(shas.map((sha) => `${sha}\n`).join("")) });
  return new Set(listed.split("\n").filter((line) => line.endsWith(" missing")).map((line) => line.slice(0, -" missing".length)));
}

/**
 * Build a tree object from the live worktree on the snapshot index given. The user's real index and HEAD are never touched.
 */
function snapshotTreeOn(
  repo: Repo,
  indexEnv: NodeJS.ProcessEnv,
  exclude: readonly string[],
  nested: NestedRepositoryMode,
  includeOmcState: boolean,
  excludeSecrets: boolean,
  oversized: OversizedLimit | undefined,
): string {
  if (nested === "record") {
    const unborn = unbornNestedRepository(repo, exclude, includeOmcState);
    if (unborn !== undefined) throw new UnbornNestedRepositoryError(unborn);
  }
  // The OMC state directory is left out of the sync and of the staging unless the caller keeps it; both share this scope.
  const scope = includeOmcState ? ["."] : [".", OMC_STATE_EXCLUDE];
  // One listing of the untracked files serves the sync, the secret names and the size limit: each listing walks the worktree.
  let listing: Buffer[] | undefined;
  const untrackedListing = (): Buffer[] => {
    listing ??= nulRecords(gitBytes(repo, ["ls-files", "--others", "--exclude-standard", "-z", "--", ...scope]));
    return listing;
  };
  syncSnapshotIndex(repo, indexEnv, scope, untrackedListing);
  // The index a snapshot starts from may hold OMC state entries (a sandbox snapshot keeps them). The scope never lists them, so they are dropped here.
  if (!includeOmcState) {
    const omcEntries = gitBytes(repo, ["ls-files", "-z", "--", ":(glob)**/.omc/**"], { env: indexEnv });
    if (omcEntries.length > 0) gitBytes(repo, ["update-index", "--force-remove", "-z", "--stdin"], { env: indexEnv, input: omcEntries });
  }
  // A sparse checkout's cone refuses a path outside it, and the sandbox's own files sit outside the cone whenever `.omc/` is not part
  // of it. Staging with `--sparse` allows them, and the exclusions are applied while staging so an excluded path is never visited at
  // all: a sandbox worktree with no commit checked out would otherwise fail the add. The files the checkout leaves out are then put
  // back from the real index: without their skip-worktree flag, staging would have recorded them as deletions.
  const sparse = isSparseCheckout(repo);
  // An exclude pathspec makes a matching path explicit to `git add`, which then refuses one the ignore rules cover; only the excludes
  // the ignore rules do not already cover need it, and only those can be visited and trip the staging. A nested repository is left out
  // with the caller's excludes unless the caller records it: `git add` would record each as a gitlink, and a nested repository without a
  // commit fails the whole snapshot. Only the sandbox records one, so it can refuse what a fork cannot restore.
  // Untracked files that look like secrets (the pointer expansion's list of secret paths) stay out of every snapshot.
  const untracked = excludeSecrets || oversized !== undefined ? untrackedListing().map((record) => record.toString("utf8")) : [];
  const secrets = excludeSecrets ? untracked.filter((path) => snapshotSecretPath(path)) : [];
  if (oversized !== undefined) oversized.omitted.push(...oversizedFiles(repo, untracked, oversized.maxBytes));
  const excluded = [
    ...exclude,
    ...secrets,
    ...(oversized?.omitted ?? []),
    ...(nested === "skip" ? nestedRepositories(repo) : []),
  ];
  const exclusions = excluded.filter((path) => !isIgnored(repo, path)).map((path) => `:(exclude,literal)${path}`);
  gitBytesGroupKilled(repo, ["add", "-A", ...(sparse ? ["--sparse"] : []), "--", ...scope, ...exclusions], { env: indexEnv });
  if (sparse) restoreSkippedEntries(repo, indexEnv, scope);
  // Drop the excluded paths from the snapshot index only. An exclude pathspec would refuse a path the ignore rules match, and
  // `git rm --cached` is limited to the sparse cone, so the entries are listed from the index and removed by name.
  if (excluded.length > 0) {
    const listed = gitBytes(repo, ["ls-files", "-z", "--", ...excluded.map((path) => `:(literal)${path}`)], { env: indexEnv });
    if (listed.length > 0) {
      gitBytes(repo, ["update-index", "--force-remove", "-z", "--stdin"], { env: indexEnv, input: listed });
    }
  }
  return git(repo, ["write-tree"], { env: indexEnv });
}

/**
 * Build a tree object from the live worktree on a private copy of the repository's snapshot index (see withPrivateIndex). The
 * user's real index and HEAD are never touched. `excludeSecrets` leaves untracked secret-looking files out of the tree.
 */
function snapshotTree(
  repo: Repo,
  exclude: readonly string[] = [],
  nested: NestedRepositoryMode = "skip",
  includeOmcState = false,
  excludeSecrets = false,
  oversized?: OversizedLimit,
): string {
  return withPrivateIndex(repo, indexNameFor(oversized !== undefined), (indexEnv) =>
    snapshotTreeOn(repo, indexEnv, exclude, nested, includeOmcState, excludeSecrets, oversized),
  );
}

/** Untracked files over `maxBytes` that a snapshot leaves out; `omitted` receives their paths. */
interface OversizedLimit {
  readonly maxBytes: number;
  readonly omitted: string[];
}

/** Name of a private index copy or its lock: `omc-checkpoint-index[-work].<pid>.<base36 time>.<random>.tmp`, with `.lock` when git holds it. */
const INDEX_COPY_NAME = /^omc-checkpoint-index(?:-work)?\.\d+\.([0-9a-z]+)\.[0-9a-z]+\.tmp(?:\.lock)?$/;
/** A copy older than this was left by a killed snapshot; a live snapshot finishes in seconds (its timeout is 8 s). */
const STALE_INDEX_COPY_MS = 10 * 60 * 1000;

/** Removes the copies and locks of killed snapshots from the directory of the persisted index, by name and only there. */
function removeStaleIndexCopies(persisted: string): void {
  const dir = dirname(persisted);
  const now = Date.now();
  for (const name of readdirSync(dir)) {
    const match = INDEX_COPY_NAME.exec(name);
    if (!match) continue;
    // A copy keeps the persisted index's mtime, which can be arbitrarily old, so its age comes from the creation time in its
    // name. A name whose time cannot be parsed is left alone: removing it could delete a live copy.
    const createdAt = Number.parseInt(match[1], 36);
    if (!Number.isFinite(createdAt) || now - createdAt <= STALE_INDEX_COPY_MS) continue;
    const stats = lstatSync(join(dir, name), { throwIfNoEntry: false });
    if (stats && !stats.isDirectory()) rmSync(join(dir, name), { force: true });
  }
}

/**
 * The persisted index a private copy starts from: its own when it exists. A work point's index that does not exist yet starts from the
 * default one, which holds the same files without the size limit, so the first limited snapshot does not hash the whole repository.
 * A turn point's index never starts from the work points' one.
 */
function seedIndexFile(repo: Repo, name: SnapshotIndexName): string | undefined {
  const own = snapshotIndexFile(repo, name);
  if (existsSync(own)) return own;
  if (name === "omc-checkpoint-index") return undefined;
  const fallback = snapshotIndexFile(repo, "omc-checkpoint-index");
  return existsSync(fallback) ? fallback : undefined;
}

/**
 * Runs one snapshot on a private copy of the persisted snapshot index. The copy replaces the persisted index only when the snapshot
 * succeeds. A snapshot that fails or is killed removes its copy and the copy's lock, so no lock outlives it and two sessions never
 * write one index file. A persisted index with unmerged entries (a merge or rebase in progress) or with assume-unchanged entries is
 * not reused: the snapshot starts from the real index. The copy starts from the seed (see seedIndexFile); the seed is never written.
 */
function withPrivateIndex<T>(repo: Repo, name: SnapshotIndexName, run: (indexEnv: NodeJS.ProcessEnv) => T): T {
  const persisted = snapshotIndexFile(repo, name);
  removeStaleIndexCopies(persisted);
  const copy = `${persisted}.${process.pid}.${Date.now().toString(36)}.${Math.random().toString(36).slice(2)}.tmp`;
  const indexEnv = { ...repo.env, GIT_INDEX_FILE: copy };
  try {
    const seed = seedIndexFile(repo, name);
    if (seed !== undefined) {
      // Git decides which entries are racily clean from the index file's mtime. copyFileSync stamps the copy with now, which
      // would hide a same-size edit made in the same second as the snapshot; keep the seed's time, rounded down so the copy
      // is never later than the original, before git reads it.
      const { atimeMs, mtimeMs } = statSync(seed);
      copyFileSync(seed, copy);
      utimesSync(copy, Math.floor(atimeMs / 1000), Math.floor(mtimeMs / 1000));
      if (!reusableIndex(repo, indexEnv)) rmSync(copy, { force: true });
    }
    const result = run(indexEnv);
    renameSync(copy, persisted);
    return result;
  } finally {
    rmSync(copy, { force: true });
    rmSync(`${copy}.lock`, { force: true });
  }
}

/**
 * Whether the index at indexEnv can seed a snapshot: every entry is at stage 0 and none is marked assume-unchanged. An index git cannot
 * read is not usable either.
 */
function reusableIndex(repo: Repo, indexEnv: NodeJS.ProcessEnv): boolean {
  try {
    return nulRecords(gitBytes(repo, ["ls-files", "--stage", "-v", "-z"], { env: indexEnv })).every((record) => {
      const tab = record.indexOf(0x09);
      // With -v, a lowercase tag marks an assume-unchanged entry; the snapshot would not re-read its file.
      return tab >= 0 && record[0] < 0x61 && record.subarray(0, tab).toString("latin1").endsWith(" 0");
    });
  } catch {
    return false;
  }
}

/**
 * Untracked files that hold secrets and stay out of automatic snapshots and the pre-rollback point: the pointer expansion's list
 * (scripts/lib/jev-pointer-secret-path.mjs) plus key, credential, htpasswd and Terraform files. Manual checkpoints keep them.
 */
const SNAPSHOT_SECRET_NAME = /^(?:.*\.key|credentials|credentials\.json|secrets\.(?:ya?ml|json|env|toml)|\.htpasswd|.*\.tfstate(?:\.backup)?|.*\.tfvars)$/i;

function snapshotSecretPath(path: string): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return pointerSecretPath(path) || SNAPSHOT_SECRET_NAME.test(name);
}

/** A path with its symbolic links resolved; a path that does not exist stays as it is. */
function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * A repository root no automatic checkpoint takes: the filesystem root, the home directory, or a directory that holds the home
 * directory. Both sides are compared by real path, so a home directory reached through a link is no way around it.
 */
function unsafeCheckpointRoot(root: string): boolean {
  const top = realPath(root);
  const home = realPath(homedir());
  if (dirname(top) === top) return true;
  return home === top || home.startsWith(top.endsWith(sep) ? top : `${top}${sep}`);
}

/**
 * Nested repositories: untracked directories that git itself takes for a repository root, at any depth below an untracked
 * directory. The snapshot leaves them out and the rollback never removes them: the pre-rollback point does not hold them.
 * Ignored directories are not walked: the snapshot never holds anything in them.
 */
function nestedRepositories(repo: Repo): string[] {
  const nested: string[] = [];
  // git lists an untracked directory as one entry and does not look inside it, so the walk starts from those entries.
  let level = nulRecords(gitBytes(repo, ["ls-files", "--others", "--directory", "--exclude-standard", "-z"]))
    .map((record) => record.toString("utf8"))
    .filter((path) => path.endsWith("/"))
    .map((path) => path.slice(0, -1));
  while (level.length > 0) {
    const children: string[] = [];
    for (const dir of level) {
      // A `.git` entry is only a candidate: git decides whether it makes a repository root.
      if (isNestedRepository(repo, dir)) {
        nested.push(dir);
        continue;
      }
      for (const name of subdirectories(join(repo.cwd, dir))) children.push(`${dir}/${name}`);
    }
    const ignored = ignoredAmong(repo, children);
    level = children.filter((child) => !ignored.has(child));
  }
  return nested;
}

/**
 * The first nested repository that the snapshot would record and that has no commit: `git add` cannot write a gitlink for it,
 * and fails the whole snapshot with a message that names no fix. The state directory is searched only when the snapshot keeps
 * it, and the caller's excludes are left out of the search, as the snapshot leaves them out.
 */
function unbornNestedRepository(repo: Repo, exclude: readonly string[], includeOmcState: boolean): string | undefined {
  return nestedRepositories(repo).find(
    (dir) =>
      (includeOmcState || !dir.split("/").includes(".omc")) &&
      !exclude.some((path) => dir === path || dir.startsWith(`${path}/`)) &&
      !repositoryHasCommit(repo, dir),
  );
}

/** Whether the repository at `dir` (relative to the worktree) has a commit checked out. */
function repositoryHasCommit(repo: Repo, dir: string): boolean {
  // The variables of the snapshot's own repository must not steer discovery from the nested directory.
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  try {
    git({ cwd: join(repo.cwd, dir), env, shadow: false, deadline: repo.deadline }, ["rev-parse", "--verify", "--quiet", "HEAD"]);
    return true;
  } catch (error) {
    if (repo.deadline !== undefined && Date.now() >= repo.deadline) throw error;
    return false;
  }
}

/**
 * The nested repository a full rollback would write into or replace, with the checkpoint path that reaches it, or undefined.
 * The restore writes every checkpoint file, so a repository on or above such a path is in the way whatever the ignore rules
 * say: the pre-rollback point does not hold its contents. A gitlink names a repository by its directory and writes nothing
 * into it, so it is not a checkpoint path. A directory standing where a checkpoint file goes is searched, since the restore
 * replaces it. A symbolic link is never searched through, nor is a path that leads through one: git does not write
 * through a link either. Only the directories above a gitlink are reached, one of which may hold the repository it sits in.
 */
function nestedRepositoryInTheWay(repo: Repo, full: string): { dir: string; path: string } | undefined {
  // Each directory that a checkpoint file reaches, with the first such file.
  const reached = new Map<string, string>();
  const files: string[] = [];
  for (const record of nulRecords(gitBytes(repo, ["ls-tree", "-r", "-z", full]))) {
    const tab = record.indexOf(0x09);
    if (tab < 0) continue;
    const gitlink = record.subarray(0, tab).toString("utf8").startsWith("160000 ");
    const file = record.subarray(tab + 1).toString("utf8");
    const parts = file.split("/");
    // A gitlink is no checkpoint file, but the directories above it are reached: one may hold the repository it sits in.
    if (!gitlink) files.push(file);
    const last = gitlink ? parts.length - 1 : parts.length;
    for (let depth = 1; depth <= last; depth += 1) {
      const dir = parts.slice(0, depth).join("/");
      if (!reached.has(dir)) reached.set(dir, file);
    }
  }
  for (const [dir, path] of reached) {
    if (isNestedRepository(repo, dir)) return { dir, path };
  }
  for (const file of files) {
    if (!isRealDirectory(repo.cwd, file)) continue;
    const dir = repositoryBelow(repo, file);
    if (dir !== undefined) return { dir, path: file };
  }
  return undefined;
}

/**
 * Whether `dir` (relative to the worktree) is a directory reached through real directories only: no component on the
 * way is a symbolic link, so the path does not lead into another tree. A path that cannot be read is not a directory here.
 */
function isRealDirectory(worktree: string, dir: string): boolean {
  let path = worktree;
  for (const part of dir.split("/")) {
    path = join(path, part);
    try {
      if (!lstatSync(path).isDirectory()) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * The first repository at or below `dir` (relative to the worktree), or undefined. The ignore rules do not apply here, as the
 * restore does not apply them. A `.git` directory is not searched into: it belongs to the repository that holds it.
 */
function repositoryBelow(repo: Repo, dir: string): string | undefined {
  if (isNestedRepository(repo, dir)) return dir;
  for (const name of subdirectories(join(repo.cwd, dir))) {
    if (name === ".git") continue;
    const found = repositoryBelow(repo, `${dir}/${name}`);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** Whether `dir` (relative to the worktree) holds a `.git` that git takes for a repository root. */
function isNestedRepository(repo: Repo, dir: string): boolean {
  return (
    existsSync(join(repo.cwd, dir, ".git")) &&
    isRealDirectory(repo.cwd, dir) &&
    isRepositoryRoot(repo.cwd, dir, repo.deadline)
  );
}

/** The names of the subdirectories of `dir`. A directory that cannot be read, or vanished, holds nothing the snapshot takes. */
function subdirectories(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EACCES" || code === "ENOENT") return [];
    throw error;
  }
}

/** The paths (relative to the worktree) that the ignore rules cover, out of `paths`: one git call for the whole list. */
function ignoredAmong(repo: Repo, paths: readonly string[]): Set<string> {
  if (paths.length === 0) return new Set<string>();
  const listed = gitBytes(repo, ["check-ignore", "-z", "--stdin"], {
    input: Buffer.from(paths.map((path) => `${path}\0`).join("")),
    noMatchStatus: 1,
  });
  return new Set(nulRecords(listed).map((record) => record.toString("utf8")));
}

/**
 * Whether git takes `dir` (relative to the worktree) for a repository root, which means its own toplevel is that directory.
 * A `.git` entry git does not accept (an empty directory, a file pointing nowhere) leaves the directory plain files.
 */
function isRepositoryRoot(worktree: string, dir: string, deadline?: number): boolean {
  const target = join(worktree, dir);
  // The variables of the snapshot's own repository must not steer discovery from the candidate directory.
  const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: "C" };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  try {
    const toplevel = git({ cwd: target, env, shadow: false, deadline }, ["rev-parse", "--show-toplevel"]);
    return realpathSync(toplevel) === realpathSync(target);
  } catch (error) {
    if (deadline !== undefined && Date.now() >= deadline) throw error;
    // git refuses a repository another user owns ("dubious ownership"). It is still a repository, and `git add` would
    // record it as a gitlink.
    return error instanceof CheckpointError && /dubious ownership/.test(error.message);
  }
}

interface RefEntry {
  readonly ref: string;
  readonly sha: string;
  readonly tree: string;
  readonly createdAt: string;
  readonly label: string;
}

/** Checkpoint refs, oldest first. */
function listRefs(repo: Repo): RefEntry[] {
  const raw = git(repo, [
    "for-each-ref",
    "--format=%(refname)%09%(objectname)%09%(tree)%09%(creatordate:iso-strict)%09%(subject)",
    "--sort=creatordate",
    REF_PREFIX,
  ]);
  if (!raw) return [];
  return raw.split("\n").map((line) => {
    const [ref, sha, tree, createdAt, subject = ""] = line.split("\t");
    return { ref, sha, tree, createdAt, label: subject.replace(/^omc checkpoint: /, "") };
  });
}

/**
 * The newest checkpoint commit of the user's points, or undefined when none exists. Work points are left out: a rollback restores a
 * user's point, so the changes it would discard are those the user's points do not hold.
 */
function latestCheckpointSha(repo: Repo): string | undefined {
  for (const line of git(repo, ["for-each-ref", "--format=%(refname)%09%(objectname)", "--sort=-creatordate", REF_PREFIX]).split("\n")) {
    const [ref, sha] = line.split("\t");
    if (sha && !ref.startsWith(WORK_PREFIX)) return sha;
  }
  return undefined;
}

/** Write a shadow commit of the worktree under its checkpoint ref. Returns the full sha. */
function snapshotCommit(
  repo: Repo,
  label: string,
  options: {
    exclude?: readonly string[];
    refPrefix?: string;
    tree?: string;
    nested?: NestedRepositoryMode;
    includeOmcState?: boolean;
    excludeSecrets?: boolean;
    omitted?: readonly string[];
  } = {},
): string {
  const { exclude, refPrefix = REF_PREFIX, nested, includeOmcState, excludeSecrets, omitted } = options;
  const subject = label.replace(/\s+/g, " ").trim();
  const tree = options.tree ?? snapshotTree(repo, exclude, nested, includeOmcState, excludeSecrets === true);

  // Parent onto HEAD when the repository has commits; orphan trees are
  // valid snapshots for freshly-initialized repositories and shadow repositories.
  let hasHead = true;
  try {
    git(repo, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  } catch {
    hasHead = false;
  }
  const parentArgs = hasHead ? ["-p", "HEAD"] : [];
  // The message comes on stdin: a list of many paths would exceed the size of one argument.
  const body = omitted === undefined ? "" : `\n\n${OMITTED_LINE}${JSON.stringify(omitted)}`;
  const commit = git(repo, [...SHADOW_IDENTITY, "commit-tree", tree, ...parentArgs], { input: Buffer.from(`omc checkpoint: ${subject}${body}\n`) });
  git(repo, ["update-ref", `${refPrefix}${commit}`, commit]);
  return commit;
}

/**
 * Snapshot the whole working tree (including untracked non-ignored files)
 * as a shadow commit and store it under refs/omc/checkpoints/.
 *
 * Returns the 12-char checkpoint id (abbreviated commit sha). Nested repositories are skipped unless `options.nested` is `record`.
 */
export function createCheckpoint(cwd: string, label: string, options: CheckpointOptions = {}): string {
  const { exclude, refPrefix, gitTimeoutMs, nested } = checkpointRequest(
    label,
    options.exclude,
    options.refPrefix,
    options.gitTimeoutMs,
    options.nested,
  );
  const deadline = options.timeoutMs === undefined ? undefined : Date.now() + options.timeoutMs;
  return withCheckpointGitTimeout(gitTimeoutMs, () => {
    const repo = resolveRepo(cwd, options.shadowFallback === true, deadline);
    return snapshotCommit(repo, label, {
      exclude,
      refPrefix,
      nested,
      includeOmcState: options.includeOmcState === true,
    }).slice(0, 12);
  });
}

/**
 * Ref namespace of turn aliases: `refs/omc/turns/<worktree>/<session>/<turn>` names the checkpoint that holds the turn's first write
 * in that worktree. Refs are shared by every worktree of a repository, so the worktree keeps each one's aliases apart.
 */
const TURN_PREFIX = "refs/omc/turns/";
const TURN_REF = /^refs\/omc\/turns\/([0-9a-f]{32})\/([A-Za-z0-9_-]{1,128})\/(\d+)$/;

/** The worktree segment of turn aliases: a digest of the worktree's real path, since a ref name cannot hold the path. */
function turnWorktree(repo: Repo): string {
  return createHash("sha256").update(realPath(repo.cwd)).digest("hex").slice(0, 32);
}

function refExists(repo: Repo, ref: string): boolean {
  try {
    git(repo, ["rev-parse", "--verify", "--quiet", ref]);
    return true;
  } catch {
    return false;
  }
}

/** Work points lie under the checkpoint namespace, so listing and rollback find them. */
const WORK_PREFIX = `${REF_PREFIX}work/`;
/** A long turn can write one work point per call, so more are kept than of the turn points. */
const WORK_POINTS_KEPT = 200;
const WORK_POINT_REUSE_MS = 60 * 60 * 1000;
/** The commit message line of a work point that names the untracked files it left out for their size: a JSON array of paths. */
const OMITTED_LINE = "omc omitted: ";

interface AutomaticPointOptions {
  shadowFallback?: boolean;
  timeoutMs?: number;
}

interface WorkPointOptions extends AutomaticPointOptions {
  /** Untracked files larger than this many bytes stay out of the point, and their paths are returned. */
  readonly maxFileBytes?: number;
}

/** The untracked files of `untracked` (paths from the snapshot's listing) over `maxBytes`, secret-looking names left out. */
function oversizedFiles(repo: Repo, untracked: readonly string[], maxBytes: number): string[] {
  return untracked.filter((path) => {
    if (snapshotSecretPath(path)) return false;
    const stats = lstatSync(join(repo.cwd, path), { throwIfNoEntry: false });
    return stats?.isFile() === true && stats.size > maxBytes;
  });
}

/**
 * The untracked files a work point left out, read from its commit message. Undefined for a commit that keeps no list: a turn or manual
 * point, or a work point of an older version. A list that does not parse fails the call: a rollback must not guess which files to keep.
 */
function omittedPaths(repo: Repo, sha: string): string[] | undefined {
  const commit = gitBytes(repo, ["cat-file", "commit", sha]).toString("utf8");
  const bodyAt = commit.indexOf("\n\n");
  if (bodyAt < 0) return undefined;
  const line = commit.slice(bodyAt + 2).split("\n").find((text) => text.startsWith(OMITTED_LINE));
  if (line === undefined) return undefined;
  let paths: unknown;
  try {
    paths = JSON.parse(line.slice(OMITTED_LINE.length));
  } catch {
    paths = undefined;
  }
  if (!Array.isArray(paths) || !paths.every((path) => typeof path === "string")) {
    throw new CheckpointError(`checkpoint ${sha.slice(0, 12)} has an unreadable list of left-out files`);
  }
  return paths;
}

/** Whether two lists of paths name the same files. */
function sameList(a: readonly string[] | undefined, b: readonly string[]): boolean {
  return a !== undefined && a.length === b.length && a.every((path) => b.includes(path));
}

/** The tree of an automatic point, taken from the live worktree. */
function automaticTree(cwd: string, label: string, options: WorkPointOptions) {
  const { exclude } = checkpointRequest(label, undefined, undefined);
  const deadline = options.timeoutMs === undefined ? undefined : Date.now() + options.timeoutMs;
  const repo = resolveRepo(cwd, options.shadowFallback === true, deadline);
  // Refused here and not in resolveRepo: a manual point, a rollback or a fork in the home directory works as it does in any repository.
  if (unsafeCheckpointRoot(repo.cwd)) {
    throw new CheckpointError(`refusing an automatic checkpoint of ${repo.cwd}: it is the home directory, the filesystem root, or holds the home directory`);
  }
  // The automatic point leaves untracked secrets out (see snapshotSecretPath), and with a size limit the files over it too.
  const oversized = options.maxFileBytes === undefined ? undefined : { maxBytes: options.maxFileBytes, omitted: [] as string[] };
  const tree = snapshotTree(repo, exclude, "skip", false, true, oversized);
  // A snapshot that completes ends the warm-up attempts of its index: the next warm-up of that index counts from zero.
  rmSync(warmupFiles(repo, indexNameFor(options.maxFileBytes !== undefined)).attempts, { force: true });
  return { repo, exclude, tree, omitted: oversized?.omitted ?? [] };
}

/**
 * Record the work tree before a program runs, unless one of the newer work points already holds the same tree. Sessions in several
 * worktrees share the refs, so the newest point is often another worktree's. A point that is old, or in the older half of those kept,
 * is not reused: pruning could remove it soon after the program destroyed the work.
 * Returns the untracked files over `maxFileBytes` that the point leaves out. The point is reused only when a recent one holds the same tree
 * and names the same left-out files; otherwise a new point is written, so the list of a point is always the current one.
 */
export function recordWorkPoint(cwd: string, label: string, options: WorkPointOptions = {}): string[] {
  const { repo, exclude, tree, omitted } = automaticTree(cwd, label, options);
  const since = Date.now() - Math.min(WORK_POINT_REUSE_MS, autoCheckpointLimits().maxAgeMs / 2);
  const reusable = workPoints(repo).slice(-WORK_POINTS_KEPT / 2);
  if (reusable.some((entry) => entry.tree === tree && Date.parse(entry.createdAt) > since && sameList(omittedPaths(repo, entry.sha), omitted))) {
    return omitted;
  }
  const saved = snapshotCommit(repo, label, { exclude, tree, refPrefix: WORK_PREFIX, omitted });
  try {
    // The program waits for this, so the pruning ends at the deadline of the snapshot (repo.deadline).
    pruneWorkEntries(repo, saved);
  } catch {
    // The work is saved. The next point prunes again.
  }
  return omitted;
}

/** The work points, oldest first. Their own ref namespace tells them from a user's checkpoint with a similar label. */
function workPoints(repo: Repo): RefEntry[] {
  return listRefs(repo).filter((entry) => entry.ref.startsWith(WORK_PREFIX));
}

/** Remove the work points beyond the newest 200 or older than OMC_AUTO_CHECKPOINT_DAYS. Returns the count. */
export function pruneWorkPoints(cwd: string, options: { shadowFallback?: boolean } = {}): number {
  return pruneWorkEntries(resolveRepo(cwd, options.shadowFallback === true));
}

/** pruneEntries always keeps the last entry, so the point just `saved` goes last: the dates count whole seconds, and another point can sort after it. */
function pruneWorkEntries(repo: Repo, saved?: string): number {
  const points = workPoints(repo).sort((a, b) => Number(a.sha === saved) - Number(b.sha === saved));
  return pruneEntries(repo, points, { keep: WORK_POINTS_KEPT, maxAgeMs: autoCheckpointLimits().maxAgeMs });
}

/** Budget of a background warm-up of a snapshot index, and the age from which its lock counts as left by a dead warm-up. */
const WARMUP_BUDGET_MS = 5 * 60_000;
const WARMUP_LOCK_STALE_MS = 6 * 60_000;
/** Warm-ups of one index that leave no point before they stop: a repository the snapshot cannot finish gets no more processes. */
const WARMUP_MAX_ATTEMPTS = 2;
/** Attempts older than this no longer count. */
const WARMUP_RETRY_MS = 24 * 60 * 60_000;

export type WarmupState = "free" | "busy" | "given-up";
export type WarmupResult = "done" | "busy" | "given-up" | "skipped";

/** The lock directory and the attempt file that sit beside a persisted index. */
function warmupFiles(repo: Repo, name: SnapshotIndexName): { lock: string; attempts: string } {
  const base = snapshotIndexFile(repo, name);
  return { lock: `${base}.warmup.lock`, attempts: `${base}.warmup.json` };
}

interface WarmupAttempts {
  readonly attempts: number;
  readonly lastAt: number;
}

/** The attempts in a warm-up file. A missing or unreadable file counts as none. */
function readWarmupAttempts(file: string): WarmupAttempts {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<WarmupAttempts>;
    return { attempts: Number(parsed.attempts) || 0, lastAt: Number(parsed.lastAt) || 0 };
  } catch {
    return { attempts: 0, lastAt: 0 };
  }
}

/** The attempts that still count now. */
function recentAttempts(state: WarmupAttempts, now: number): number {
  return now - state.lastAt < WARMUP_RETRY_MS ? state.attempts : 0;
}

/** Whether a warm-up holds the lock: a lock younger than WARMUP_LOCK_STALE_MS. */
function warmupLockHeld(lock: string): boolean {
  const stats = statSync(lock, { throwIfNoEntry: false });
  return stats !== undefined && Date.now() - stats.mtimeMs < WARMUP_LOCK_STALE_MS;
}

/**
 * Takes the warm-up lock, taking over a stale one. Returns false while a live warm-up holds it. The stale lock is renamed away rather than
 * removed by its path: a rename moves the very directory that was found stale, so a lock another warm-up took in between is not deleted.
 * A live lock that was moved this way is put back.
 */
function takeWarmupLock(lock: string): boolean {
  for (let round = 0; round < 2; round += 1) {
    try {
      mkdirSync(lock);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    if (warmupLockHeld(lock)) return false;
    const taken = `${lock}.${process.pid}.${Date.now().toString(36)}.${Math.random().toString(36).slice(2)}.stale`;
    try {
      renameSync(lock, taken);
    } catch (error) {
      // Gone already: another process took the stale lock over, so the next round tries to make a lock again.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      continue;
    }
    if (warmupLockHeld(taken)) {
      try {
        renameSync(taken, lock);
      } catch {
        // Another warm-up made a lock meanwhile: that one stays, and the moved directory is dropped.
        rmSync(taken, { recursive: true, force: true });
      }
      return false;
    }
    rmSync(taken, { recursive: true, force: true });
  }
  return false;
}

/**
 * Whether a background warm-up of `cwd` may start: `busy` while one holds the lock, `given-up` when the directory has no repository to
 * warm or its attempts have used up the limit, and `free` otherwise.
 */
export function snapshotWarmupState(cwd: string, options: WorkPointOptions = {}): WarmupState {
  let files: { lock: string; attempts: string };
  try {
    const repo = resolveRepo(cwd, options.shadowFallback === true, Date.now() + 2000);
    files = warmupFiles(repo, indexNameFor(options.maxFileBytes !== undefined));
  } catch {
    return "given-up";
  }
  if (warmupLockHeld(files.lock)) return "busy";
  return recentAttempts(readWarmupAttempts(files.attempts), Date.now()) >= WARMUP_MAX_ATTEMPTS ? "given-up" : "free";
}

/**
 * Takes the snapshot of the working tree on the persisted index, with no commit and no ref, so the next snapshot of that index hashes only
 * the files that changed since. It runs in the background (scripts/checkpoint-warmup.mjs), where a snapshot too slow for its turn can
 * finish. Returns `busy` while another warm-up holds the lock, `given-up` once the attempts have used up the limit, and `skipped` where
 * no snapshot is taken: a directory no checkpoint takes, or a repository with a clean or process filter.
 */
export function warmSnapshotIndex(cwd: string, options: WorkPointOptions = {}): WarmupResult {
  const timeoutMs = options.timeoutMs ?? WARMUP_BUDGET_MS;
  return withCheckpointGitTimeout(timeoutMs, (): WarmupResult => {
    const repo = resolveRepo(cwd, options.shadowFallback === true, Date.now() + timeoutMs);
    if (unsafeCheckpointRoot(repo.cwd) || filtersIn(repo).length > 0) return "skipped";
    const { lock, attempts } = warmupFiles(repo, indexNameFor(options.maxFileBytes !== undefined));
    if (!takeWarmupLock(lock)) return "busy";
    try {
      const now = Date.now();
      const used = recentAttempts(readWarmupAttempts(attempts), now);
      if (used >= WARMUP_MAX_ATTEMPTS) return "given-up";
      // Counted before the work, so a warm-up that is killed or fails still used its attempt.
      writeFileSync(attempts, JSON.stringify({ attempts: used + 1, lastAt: now }));
      const oversized = options.maxFileBytes === undefined ? undefined : { maxBytes: options.maxFileBytes, omitted: [] as string[] };
      snapshotTree(repo, [], "skip", false, true, oversized);
      return "done";
    } finally {
      rmSync(lock, { recursive: true, force: true });
    }
  });
}

/**
 * Record the first write of a turn of a session. A tree equal to the newest checkpoint of the same session writes no new
 * point, provided the next pruning keeps that point (see survivesPruning): the turn's alias names that point, which holds the
 * state the turn started from. Otherwise the point is written under the label. The alias is set by the first call of the turn
 * only. Returns the checkpoint id the turn points to.
 */
export function recordTurnPoint(
  cwd: string,
  session: string,
  turn: number,
  label: string,
  options: AutomaticPointOptions = {},
): string {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(session) || !Number.isInteger(turn) || turn < 1) {
    throw new CheckpointError(`invalid session "${session}" or turn ${turn}`);
  }
  const { repo, exclude, tree } = automaticTree(cwd, label, options);
  const listed = listRefs(repo);
  const sessionPoints = listed.filter((entry) => AUTO_TURN_LABEL.exec(entry.label)?.[2] === session);
  const newest = sessionPoints[sessionPoints.length - 1];
  const point = newest !== undefined && newest.tree === tree && survivesPruning(listed, newest)
    ? newest.sha
    : snapshotCommit(repo, label, { exclude, tree });
  const alias = `${TURN_PREFIX}${turnWorktree(repo)}/${session}/${turn}`;
  if (!refExists(repo, alias)) git(repo, ["update-ref", alias, point]);
  return point.slice(0, 12);
}

/**
 * Whether the next pruning keeps an automatic point: it lies in the newer half of the kept auto points and is younger than half the
 * age limit, the bounds recordWorkPoint reuses by. A point outside them can be removed right after a turn names it, and the turn's
 * alias would then point to nothing.
 */
function survivesPruning(listed: readonly RefEntry[], entry: RefEntry): boolean {
  const { keep, maxAgeMs } = autoCheckpointLimits();
  // The prefix pruneCheckpoints is called with by the automatic point hook.
  const auto = listed.filter((candidate) => candidate.label.startsWith("auto "));
  const newerHalf = auto.slice(Math.max(0, auto.length - Math.floor(keep / 2)));
  return newerHalf.some((candidate) => candidate.ref === entry.ref) && Date.parse(entry.createdAt) > Date.now() - maxAgeMs / 2;
}

export interface CheckpointEntry {
  readonly id: string;
  readonly label: string;
  readonly createdAt: string;
}

/** List checkpoints (oldest first) for the enclosing repository, or the shadow repository of the directory. */
export function listCheckpoints(cwd: string, options: { shadowFallback?: boolean } = {}): CheckpointEntry[] {
  return listRefs(resolveRepo(cwd, options.shadowFallback === true)).map((entry) => ({
    id: entry.sha.slice(0, 12),
    createdAt: entry.createdAt,
    label: entry.label,
  }));
}

/** Label of an automatic checkpoint: `auto t<turn> <session>/<agent>: <prompt>`. */
const AUTO_TURN_LABEL = /^auto t(\d+) ([A-Za-z0-9_-]{1,128})\//;

/**
 * Id of the first automatic checkpoint of a turn in this worktree. A turn that has its point only in another worktree is refused.
 * Turn numbers count within one session, so the turn is looked up in one session: the given one, or the only session that has
 * that turn. When several sessions have it, the call refuses and lists them.
 */
export function checkpointIdForTurn(
  cwd: string,
  turn: number,
  options: { shadowFallback?: boolean; session?: string } = {},
): string {
  const repo = resolveRepo(cwd, options.shadowFallback === true);
  const worktree = turnWorktree(repo);
  const turnRefs = git(repo, ["for-each-ref", "--format=%(refname)%09%(objectname)%09%(creatordate:unix)%09%(creatordate:iso-strict)%09%(subject)", TURN_PREFIX]);
  const found: { session: string; date: number; entry: CheckpointEntry }[] = [];
  for (const line of turnRefs.split("\n")) {
    const [ref, sha, unix, createdAt, subject = ""] = line.split("\t");
    const match = TURN_REF.exec(ref ?? "");
    if (!match || match[1] !== worktree || Number(match[3]) !== turn) continue;
    found.push({
      session: match[2],
      date: Number(unix),
      entry: { id: sha.slice(0, 12), createdAt, label: subject.replace(/^omc checkpoint: /, "") },
    });
  }
  // Oldest turn first, so the sessions are listed in the order their turns started; equal dates fall back to the session name.
  found.sort((a, b) => a.date - b.date || (a.session < b.session ? -1 : a.session > b.session ? 1 : 0));
  const firstOfSession = new Map(found.map((item): [string, CheckpointEntry] => [item.session, item.entry]));
  if (options.session !== undefined) {
    const entry = firstOfSession.get(options.session);
    if (!entry) throw new CheckpointError(`no automatic checkpoint for turn ${turn} in session ${options.session} of this worktree`);
    return entry.id;
  }
  if (firstOfSession.size === 0) throw new CheckpointError(`no automatic checkpoint for turn ${turn} in this worktree`);
  if (firstOfSession.size > 1) {
    const list = [...firstOfSession].map(([session, entry]) => `  ${session}  ${entry.id}  ${entry.createdAt}`).join("\n");
    throw new CheckpointError(
      `turn ${turn} exists in ${firstOfSession.size} sessions; choose one with --session <id>:\n${list}`,
    );
  }
  return [...firstOfSession.values()][0].id;
}

/** Whether the repo context has changes that a rollback would discard. */
function isDirty(repo: Repo): boolean {
  if (repo.shadow) {
    // A shadow repository has no HEAD: its baseline is the newest user checkpoint.
    const latest = latestCheckpointSha(repo);
    if (!latest) return true;
    return git(repo, ["rev-parse", `${latest}^{tree}`]) !== snapshotTree(repo);
  }
  return git(repo, ["--no-optional-locks", "status", "--porcelain", "--", ".", OMC_STATE_EXCLUDE]).length > 0;
}

/**
 * True when the working tree differs from HEAD (tracked modifications or
 * untracked non-ignored files). Used to gate rollback behind --force.
 */
export function isWorktreeDirty(cwd: string, options: { shadowFallback?: boolean } = {}): boolean {
  return isDirty(resolveRepo(cwd, options.shadowFallback === true));
}

/**
 * The local clean and process filters of the repository (`filter.<name>.clean` or `.process`). A snapshot runs them through
 * `git add`, so the automatic checkpoints of a repository that configures one are not taken.
 */
export function snapshotFilters(cwd: string, options: AutomaticPointOptions = {}): string[] {
  const deadline = options.timeoutMs === undefined ? undefined : Date.now() + options.timeoutMs;
  return filtersIn(resolveRepo(cwd, options.shadowFallback === true, deadline));
}

/** The clean and process filters that `repo` configures itself, see snapshotFilters. */
function filtersIn(repo: Repo): string[] {
  // --includes follows include.path. With --show-scope each value is preceded by its scope, both NUL-terminated.
  const fields = nulRecords(
    gitBytes(repo, ["config", "--includes", "--show-scope", "-z", "--name-only", "--get-regexp", "^filter\\..+\\.(clean|process)$"], { noMatchStatus: 1 }),
  ).map((record) => record.toString("utf8"));
  const names: string[] = [];
  for (let index = 0; index + 1 < fields.length; index += 2) {
    // The repository's own filters (local, or the worktree's config). Global and system filters, git lfs for one, are the user's own programs.
    if (fields[index] === "local" || fields[index] === "worktree") names.push(fields[index + 1]);
  }
  return names;
}

/** A checkpoint named by its id: the full sha of its commit, and whether it is a work point (its ref lies under the work namespace). */
interface ResolvedCheckpoint {
  readonly sha: string;
  readonly work: boolean;
  /** Whether the point was taken without the untracked secrets (see leavesSecretsOut). */
  readonly secretsLeftOut: boolean;
}

/**
 * Whether a point was taken without the untracked secret files (see snapshotSecretPath): a work point, an automatic turn point, or a
 * pre-rollback point. A manual point holds them. Labels are the ones the automatic hooks and the rollback write (see AUTO_TURN_LABEL).
 */
function leavesSecretsOut(entry: RefEntry): boolean {
  return entry.ref.startsWith(WORK_PREFIX) || AUTO_TURN_LABEL.test(entry.label) || entry.label.startsWith("pre-rollback ");
}

/** Resolve a checkpoint id (a sha prefix) to its commit, see ResolvedCheckpoint. */
function resolveCheckpoint(repo: Repo, checkpointId: string): ResolvedCheckpoint {
  if (!/^[0-9a-f]{4,40}$/.test(checkpointId)) {
    throw new CheckpointError(`invalid checkpoint id "${checkpointId}"`);
  }
  // Resolve against the checkpoints namespace by sha prefix. Ref names do
  // not support prefix lookup (unlike object shas), so match candidates via
  // for-each-ref; ambiguity is an error rather than a guess.
  const candidates = listRefs(repo).filter((entry) => entry.sha.startsWith(checkpointId));
  if (candidates.length === 0) {
    throw new CheckpointError(`unknown checkpoint "${checkpointId}" (see: omc checkpoint list)`);
  }
  if (candidates.length > 1) {
    throw new CheckpointError(`ambiguous checkpoint id "${checkpointId}"; use more characters`);
  }
  const [found] = candidates;

  // The resolved sha must be a commit (a shadow checkpoint), never a blob or
  // tree an attacker planted at a colliding ref path. Fail closed otherwise.
  const objectType = git(repo, ["cat-file", "-t", found.sha]);
  if (objectType !== "commit") {
    throw new CheckpointError(`checkpoint "${checkpointId}" is not a valid snapshot`);
  }
  return { sha: found.sha, work: found.ref.startsWith(WORK_PREFIX), secretsLeftOut: leavesSecretsOut(found) };
}

/**
 * The untracked files a checkpoint leaves out. A rollback to it never removes them, and a diff shows them as left out. A work point keeps
 * the list it was taken with. A work point of an older version has none: the untracked files over the copy limit now stand in for it.
 * A turn or manual point leaves none out.
 */
function leftOutOf(repo: Repo, point: ResolvedCheckpoint): Set<string> {
  if (!point.work) return new Set();
  const listed = omittedPaths(repo, point.sha);
  if (listed !== undefined) return new Set(listed);
  const untracked = nulRecords(gitBytes(repo, ["ls-files", "--others", "--exclude-standard", "-z"])).map((record) => record.toString("utf8"));
  return new Set(oversizedFiles(repo, untracked, preserveMaxBytesFromEnv(process.env.OMC_PRESERVE_MAX_BYTES)));
}

export interface CheckpointChange {
  /**
   * git status letter: A (added in the worktree), M (modified), D (deleted), O (in the worktree, not in the checkpoint because the work point
   * left it out for its size).
   */
  readonly status: string;
  readonly path: string;
}

/**
 * Whether an untracked secret that the point holds differs on disk now. A link is compared by its target, a file by its content, each
 * hashed without `-w`, so the new content never reaches the object store. A file hashed with its path applies the same clean filters as a
 * snapshot does.
 */
function secretChanged(repo: Repo, sha: string, path: string): boolean {
  const record = nulRecords(gitBytes(repo, ["ls-tree", "-z", sha, "--", path]))[0];
  if (record === undefined) return true;
  const [mode, , blob] = record.subarray(0, record.indexOf(0x09)).toString("latin1").split(" ");
  const abs = join(repo.cwd, path);
  const stats = lstatSync(abs, { throwIfNoEntry: false });
  if (stats === undefined) return true;
  if (stats.isSymbolicLink()) {
    if (mode !== "120000") return true;
    const target = readlinkSync(abs, { encoding: "buffer" });
    return gitBytes(repo, ["hash-object", "--no-filters", "--stdin"], { input: target }).toString("utf8").trim() !== blob;
  }
  if (!stats.isFile() || mode === "120000") return true;
  return gitBytesGroupKilled(repo, ["hash-object", `--path=${path}`, "--", path]).toString("utf8").trim() !== blob;
}

/**
 * Paths that differ between a checkpoint and the current worktree, untracked non-ignored files included. Untracked secrets are left
 * out, as in an automatic point, so a diff never writes their content into the object store.
 */
export function diffCheckpoint(cwd: string, checkpointId: string, options: { shadowFallback?: boolean } = {}): CheckpointChange[] {
  const repo = resolveRepo(cwd, options.shadowFallback === true);
  const point = resolveCheckpoint(repo, checkpointId);
  const leftOut = leftOutOf(repo, point);
  const tree = snapshotTree(repo, [], "skip", false, true);
  // Compare the checkpoint's commit with the tree of the current worktree; -z keeps unusual names byte for byte.
  const fields = gitBytes(repo, ["diff-tree", "-r", "-z", "--name-status", "--no-renames", point.sha, tree])
    .toString("utf8")
    .split("\0")
    .filter((field) => field.length > 0);
  const changes: CheckpointChange[] = [];
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const path = fields[index + 1];
    // The tree above leaves an untracked secret out, so the point's copy of one still on disk is not a deletion: it is a change when its
    // content differs from the point's.
    if (fields[index] === "D" && snapshotSecretPath(path) && lstatSync(join(repo.cwd, path), { throwIfNoEntry: false }) !== undefined) {
      if (secretChanged(repo, point.sha, path)) changes.push({ status: "M", path });
      continue;
    }
    const status = fields[index] === "A" && leftOut.has(path) ? "O" : fields[index];
    changes.push({ status, path });
  }
  return changes;
}

/** A path the user typed for a path rollback, and the repository-relative spec it names. */
interface PathTarget {
  readonly path: string;
  readonly spec: string;
}

/**
 * The repository-relative spec of each path the user typed, as seen from `cwd`. A spec is read literally by git (`:(literal)`),
 * never as a pattern, and a path that names the whole repository or lies in .omc/ or .git/ is refused.
 */
function pathTargets(repo: Repo, cwd: string, paths: readonly string[]): PathTarget[] {
  return paths.map((path) => {
    const spec = relative(repo.cwd, resolve(cwd, path)).split(sep).join("/");
    if (spec === "") {
      throw new CheckpointError(`path "${path}" is the whole repository; roll back without --path to restore all of it`);
    }
    if (spec === ".." || spec.startsWith("../") || isAbsolute(spec)) {
      throw new CheckpointError(`path "${path}" is outside the repository and cannot be restored`);
    }
    const parts = spec.split("/");
    if (parts.includes(".omc") || parts.includes(".git")) {
      throw new CheckpointError(`path "${path}" is in .omc/ or .git/ and cannot be restored`);
    }
    return { path, spec };
  });
}

/** Whether `file` is `spec` or lies under it. */
function within(spec: string, file: string): boolean {
  return file === spec || file.startsWith(`${spec}/`);
}

/**
 * Decodes one path git printed as raw bytes. A name that is not valid UTF-8 does not survive decoding, so its lookup on disk
 * would miss the real file: it is recorded in `undecodable` and the rollback refuses it.
 */
function decodePath(raw: Buffer, undecodable: Set<string>): string {
  const file = raw.toString("utf8");
  if (!Buffer.from(file, "utf8").equals(raw)) undecodable.add(file);
  return file;
}

/** A file or link of a checkpoint as the restore plans it: its mode and blob id. */
interface CheckpointFile {
  readonly mode: string;
  readonly sha: string;
}

/** What a rollback changes on disk. Nothing is changed until the plan is carried out. */
interface RestorePlan {
  /** Files and links removed from the index and the worktree before the restore. */
  readonly remove: string[];
  /** Directories removed when empty: those standing where the checkpoint has a file, and the parents of the removed files. */
  readonly dirs: string[];
  /** Untracked files the rollback leaves in place: the checkpoint leaves them out, so it would have removed them otherwise. */
  readonly kept: string[];
}

/**
 * Plans a restore of the checkpoint's files in scope over the worktree; `snapshot` holds the files of the pre-rollback point. The plan
 * refuses, naming every offending path, what the restore would overwrite, write through or remove without the pre-rollback point
 * holding it. A file or link where the checkpoint has a directory, and a directory where it has a file, go first when the pre-rollback
 * point holds them, so either way round the restore goes through. Files the checkpoint leaves out (`leftOut`) are never removed:
 * they are listed as kept, and one in the way of the restore refuses it. Nothing is changed here: a refused rollback writes no point.
 */
function planRestore(
  worktree: string,
  checkpoint: ReadonlyMap<string, CheckpointFile>,
  snapshot: ReadonlySet<string>,
  inScope: (file: string) => boolean,
  undecodable: ReadonlySet<string>,
  leftOut: ReadonlySet<string>,
): RestorePlan {
  const remove = new Set<string>();
  const dirs = new Set<string>();
  const kept: string[] = [];
  const refused: string[] = [];
  for (const file of undecodable) {
    if (inScope(file)) refused.push(`"${file}" has a name that is not valid UTF-8`);
  }
  for (const [file, entry] of checkpoint) {
    if (!inScope(file)) continue;
    const ancestor = firstNonDirectoryAncestor(worktree, file);
    if (ancestor !== undefined) {
      if (leftOut.has(ancestor)) refused.push(`"${file}" lies under "${ancestor}", which the checkpoint leaves out`);
      else if (snapshot.has(ancestor)) remove.add(ancestor);
      else refused.push(`"${file}" lies under "${ancestor}", which is neither a directory nor in the pre-rollback point`);
      continue;
    }
    const stats = lstatSync(join(worktree, file), { throwIfNoEntry: false });
    if (!stats) continue;
    if (stats.isDirectory()) {
      // A submodule is a gitlink: the snapshot holds its commit, not its files, so its directory is not searched.
      if (entry.mode !== "160000") collectDirectoryInTheWay(worktree, file, snapshot, leftOut, remove, dirs, refused);
    } else if (!snapshot.has(file) && !identicalToCheckpoint(join(worktree, file), stats, entry)) {
      refused.push(`"${file}" differs from the checkpoint and is not in the pre-rollback point (ignored, nested or secret)`);
    }
  }
  for (const file of snapshot) {
    if (!inScope(file) || checkpoint.has(file)) continue;
    if (leftOut.has(file)) kept.push(file);
    else remove.add(file);
  }
  for (const file of remove) {
    if (file.split("/").some((part) => part === ".git" || part === ".omc")) {
      refused.push(`"${file}" is in .omc/ or .git/ and cannot be removed`);
    } else if (ancestorReplaced(worktree, Buffer.from(file, "utf8"))) {
      refused.push(`"${file}" lies under a path that is no longer a directory`);
    } else if (lstatSync(join(worktree, file), { throwIfNoEntry: false })?.isDirectory()) {
      refused.push(`"${file}" is a directory in the worktree where the pre-rollback point holds a file`);
    }
  }
  if (refused.length > 0) {
    throw new CheckpointError(`the rollback is refused and nothing was changed; these paths block it:\n${refused.map((line) => `  ${line}`).join("\n")}`);
  }
  return { remove: [...remove], dirs: [...dirs], kept };
}

/** The first ancestor of `file` in the worktree that is a file or a link, or undefined. Only lstat is used, never a link is followed. */
function firstNonDirectoryAncestor(worktree: string, file: string): string | undefined {
  const parts = file.split("/");
  for (let depth = 1; depth < parts.length; depth += 1) {
    const ancestor = parts.slice(0, depth).join("/");
    const stats = lstatSync(join(worktree, ancestor), { throwIfNoEntry: false });
    if (!stats) return undefined;
    if (!stats.isDirectory()) return ancestor;
  }
  return undefined;
}

/**
 * Walks the directory that stands where the checkpoint has a file. Each file or link in it goes when the pre-rollback point holds it;
 * anything else (ignored, nested or secret) refuses the rollback and is named. A directory that holds nothing has nothing to lose.
 */
function collectDirectoryInTheWay(
  worktree: string,
  dir: string,
  snapshot: ReadonlySet<string>,
  leftOut: ReadonlySet<string>,
  remove: Set<string>,
  dirs: Set<string>,
  refused: string[],
): void {
  dirs.add(dir);
  for (const entry of readdirSync(join(worktree, dir), { withFileTypes: true })) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) collectDirectoryInTheWay(worktree, path, snapshot, leftOut, remove, dirs, refused);
    else if (leftOut.has(path)) refused.push(`"${path}" is in the way of "${dir}" and the checkpoint leaves it out`);
    else if (snapshot.has(path)) remove.add(path);
    else refused.push(`"${path}" is in the way of "${dir}" and is not in the pre-rollback point (ignored, nested or secret)`);
  }
}

/** Whether the worktree file holds the bytes of the checkpoint's blob, so restoring it changes nothing. */
function identicalToCheckpoint(
  abs: string,
  stats: { isFile(): boolean },
  entry: { readonly mode: string; readonly sha: string },
): boolean {
  if (!stats.isFile() || (entry.mode !== "100644" && entry.mode !== "100755")) return false;
  const body = readFileSync(abs);
  // The id git gives these bytes. A checkpoint of another hash, or one written through a clean filter, compares unequal
  // and the file is refused.
  return createHash("sha1").update(`blob ${body.length}\0`).update(body).digest("hex") === entry.sha;
}

/** The intent-to-add and skip-worktree names that leave the index. `--index-info` restores their entries, but not these flags. */
interface IndexFlags {
  /** Names of intent-to-add entries (`git add -N`). */
  readonly intentToAdd: ReadonlySet<string>;
  /** Paths of skip-worktree entries, as raw bytes. */
  readonly skipWorktree: Buffer[];
}

/** The flags of the given names, read before their entries are removed from the index. */
function indexFlagsOf(repo: Repo, names: ReadonlySet<string>): IndexFlags {
  const intentToAdd = new Set(
    nulRecords(gitBytes(repo, ["diff-files", "--name-only", "--diff-filter=A", "-z"], { detached: false }))
      .map((record) => record.toString("utf8"))
      .filter((file) => names.has(file)),
  );
  const skipWorktree = nulRecords(gitBytes(repo, ["ls-files", "-t", "-z"], { detached: false }))
    // "S " marks a skip-worktree entry; the path follows the two-byte tag.
    .filter((record) => record[0] === 0x53 && record[1] === 0x20)
    .map((record) => record.subarray(2))
    .filter((path) => names.has(path.toString("utf8")));
  return { intentToAdd, skipWorktree };
}

/**
 * Sets intent-to-add entries for files that git cannot reach, for example under a directory without search permission. `git add -N`
 * needs a file only for its name and mode, so it runs in a temporary work tree that holds an empty file for each record, or a link for
 * each symbolic link. Each mode has its own try: a failure puts that mode's records back without the flag, and the other modes still run.
 */
function addUnreachable(
  repo: Repo,
  records: readonly Buffer[],
  nameOf: (record: Buffer) => string,
  put: (records: readonly Buffer[]) => void,
): IndexRestore {
  const workTree = mkdtempSync(join(tmpdir(), "omc-git-"));
  const restored: IndexRestore = { entries: true, flags: true };
  try {
    const gitDir = git(repo, ["rev-parse", "--absolute-git-dir"], { detached: false });
    // git runs in the temporary work tree, so a relative GIT_INDEX_FILE is resolved against the repository here.
    const indexFile = repo.env.GIT_INDEX_FILE;
    const env = indexFile ? { ...repo.env, GIT_INDEX_FILE: resolve(repo.cwd, indexFile) } : undefined;
    for (const mode of ["100644", "100755", "120000"]) {
      const modeRecords = records.filter((record) => record.toString("latin1", 0, 6) === mode);
      if (modeRecords.length === 0) continue;
      try {
        const names = modeRecords.map(nameOf);
        for (const name of names) {
          mkdirSync(dirname(join(workTree, name)), { recursive: true });
          if (mode === "120000") symlinkSync("x", join(workTree, name));
          else writeFileSync(join(workTree, name), "");
        }
        // A link has no executable bit to set: git takes its mode from the link itself, so no --chmod is given.
        const chmod = mode === "100755" ? ["--chmod=+x"] : mode === "100644" ? ["--chmod=-x"] : [];
        const options = ["-N", "-f", ...(isSparseCheckout(repo) ? ["--sparse"] : []), ...chmod];
        gitBytes(repo, [`--git-dir=${gitDir}`, `--work-tree=${workTree}`, "add", ...options, "--", ...names.map((name) => `:(literal)${name}`)], {
          detached: false,
          env,
        });
      } catch {
        // The records go back without the flag: a failed add leaves them out of the intent-to-add state.
        restored.flags = false;
        try {
          put(modeRecords);
        } catch {
          restored.entries = false;
        }
      }
    }
  } finally {
    rmSync(workTree, { recursive: true, force: true });
  }
  return restored;
}

/** What restoreIndexEntries could not put back: the entries, and their intent-to-add or skip-worktree flags. `false` names the lost part. */
interface IndexRestore {
  entries: boolean;
  flags: boolean;
}

/**
 * Puts the dropped `ls-files --stage` records back in the index with their flags. An intent-to-add entry whose file is gone (ENOENT,
 * ENOTDIR, or in `removed`, the files this rollback deleted) stays out: it would come back as a staged empty file. Each step has its own
 * try, so a failure of one does not skip the others.
 */
function restoreIndexEntries(repo: Repo, dropped: readonly Buffer[], flags: IndexFlags, removed: ReadonlySet<string>): IndexRestore {
  const restored: IndexRestore = { entries: true, flags: true };
  const put = (records: readonly Buffer[]): void => {
    if (records.length === 0) return;
    gitBytes(repo, ["update-index", "-z", "--index-info"], {
      input: Buffer.concat(records.flatMap((r) => [r, Buffer.from([0])])),
      detached: false,
    });
  };
  const nameOf = (record: Buffer): string => record.subarray(record.indexOf(0x09) + 1).toString("utf8");
  try {
    put(dropped.filter((record) => !flags.intentToAdd.has(nameOf(record))));
  } catch {
    // The intent-to-add entries below can still go back.
    restored.entries = false;
  }
  // `git add -N` takes the mode from the file, so the executable bit of the record is given to it. Git refuses that option for a link.
  const intentToAdd = new Map<string, Buffer[]>();
  const unreachable: Buffer[] = [];
  for (const record of dropped) {
    if (!flags.intentToAdd.has(nameOf(record)) || removed.has(nameOf(record))) continue;
    let stats: Stats | undefined;
    try {
      stats = lstatSync(join(repo.cwd, nameOf(record)), { throwIfNoEntry: false });
    } catch (error) {
      // ENOENT and ENOTDIR mean the file is gone. After any other failure, such as EACCES, it may still be there.
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") unreachable.push(record);
      continue;
    }
    if (stats === undefined || !(stats.isFile() || stats.isSymbolicLink())) continue;
    const mode = record.toString("latin1", 0, 6);
    const chmod = !stats.isFile() ? "" : mode === "100755" ? "--chmod=+x" : mode === "100644" ? "--chmod=-x" : "";
    intentToAdd.set(chmod, [...(intentToAdd.get(chmod) ?? []), record]);
  }
  try {
    if (unreachable.length > 0) {
      const outcome = addUnreachable(repo, unreachable, nameOf, put);
      restored.entries = restored.entries && outcome.entries;
      restored.flags = restored.flags && outcome.flags;
    }
  } catch {
    restored.entries = false;
  }
  for (const [chmod, records] of intentToAdd) {
    try {
      // -f: the file may be ignored. --sparse: it may lie outside the sparse cone.
      const options = ["-N", "-f", ...(isSparseCheckout(repo) ? ["--sparse"] : []), ...(chmod ? [chmod] : [])];
      gitBytes(repo, ["add", ...options, "--", ...records.map((record) => `:(literal)${nameOf(record)}`)], { detached: false });
    } catch {
      // An entry without the flag is better than none: it goes back as a plain entry, and the flag is lost.
      restored.flags = false;
      try {
        put(records);
      } catch {
        restored.entries = false;
      }
    }
  }
  try {
    if (flags.skipWorktree.length > 0) {
      gitBytes(repo, ["update-index", "--skip-worktree", "-z", "--stdin"], {
        input: Buffer.concat(flags.skipWorktree.flatMap((path) => [path, Buffer.from([0])])),
        detached: false,
      });
    }
  } catch {
    restored.flags = false;
  }
  return restored;
}

/**
 * Carries out a plan: the removals, then the restore. The removals come first, while the disk is still the state the plan checked:
 * a restore that replaces a directory or link in the way would otherwise send them through the new entry. Each removal checks its
 * ancestors again with lstat and unlinks the entry itself, never through a link, so a link's target stays.
 */
function applyRestore(repo: Repo, plan: RestorePlan, restore: () => void): void {
  const dropFromIndex = [...plan.remove, ...plan.kept];
  let dropped: Buffer[] = [];
  let flags: IndexFlags = { intentToAdd: new Set(), skipWorktree: [] };
  const removed = new Set<string>();
  if (dropFromIndex.length > 0) {
    // The kept files leave the index too, with the removed ones: a staged or committed kept file would otherwise be deleted by the restore,
    // which takes the index to the checkpoint's tree and, without overlay, deletes what that tree lacks. Only the index entry goes; the
    // file stays on disk with its bytes.
    // The dropped entries are kept, so a failure below can put them back.
    const names = new Set(dropFromIndex);
    dropped = nulRecords(gitBytes(repo, ["ls-files", "--stage", "-z"], { detached: false })).filter((r) =>
      names.has(r.subarray(r.indexOf(0x09) + 1).toString("utf8")),
    );
    flags = indexFlagsOf(repo, names);
    gitBytes(repo, ["update-index", "--force-remove", "-z", "--stdin"], {
      input: Buffer.from(dropFromIndex.map((file) => `${file}\0`).join("")),
      detached: false,
    });
  }
  try {
    const dirs = new Set(plan.dirs);
    for (const file of plan.remove) {
      if (ancestorReplaced(repo.cwd, Buffer.from(file, "utf8"))) {
        throw new CheckpointError(`"${file}" lies under a path that is no longer a directory; the rollback stopped here`);
      }
      // unlink never follows a link: a symlink is removed itself and its target stays.
      if (lstatSync(join(repo.cwd, file), { throwIfNoEntry: false })) unlinkSync(join(repo.cwd, file));
      removed.add(file);
      for (let dir = dirname(file); dir !== "."; dir = dirname(dir)) dirs.add(dir);
    }
    // Deepest first, so a directory is empty by the time its turn comes; one that still holds something is kept.
    for (const dir of [...dirs].sort((a, b) => b.length - a.length)) {
      if (ancestorReplaced(repo.cwd, Buffer.from(dir, "utf8"))) continue;
      if (lstatSync(join(repo.cwd, dir), { throwIfNoEntry: false })?.isDirectory()) {
        try {
          rmdirSync(join(repo.cwd, dir));
        } catch {
          // Not empty.
        }
      }
    }
    restore();
  } catch (error) {
    // Deleted files are not restored: the pre-rollback point holds them. Only the index entries go back, with their flags.
    // The pre-rollback point holds the worktree's files, not the index, so the message names the files only.
    if (dropped.length > 0) {
      const restored = restoreIndexEntries(repo, dropped, flags, removed);
      if (error instanceof Error && (!restored.entries || !restored.flags)) {
        if (!restored.entries) error.message += " Some staged entries could not be put back in the index; check git status.";
        if (!restored.flags) error.message += " Some intent-to-add or skip-worktree flags were not put back; check git status.";
        error.message += " The pre-rollback checkpoint holds the files as they were, except the ones it left out for their size or as secrets.";
      }
    }
    throw error;
  }
}

/**
 * The checkpoint's entries and the files of the pre-rollback point, names decoded. A name that is not valid UTF-8 does not survive
 * decoding, so it is collected apart: a rollback that would touch it is refused.
 */
function restoreListings(
  repo: Repo,
  full: string,
  preTree: string,
): { checkpoint: Map<string, CheckpointFile>; snapshot: Set<string>; undecodable: Set<string> } {
  const undecodable = new Set<string>();
  const checkpoint = new Map<string, CheckpointFile>();
  // latin1 maps every byte to one character, so the UTF-8 round trip in decodePath shows whether decoding lost any.
  for (const record of gitBytes(repo, ["ls-tree", "-r", "-z", full]).toString("latin1").split("\0")) {
    if (record === "") continue;
    const tab = record.indexOf("\t");
    const [mode, , sha] = record.slice(0, tab).split(" ");
    checkpoint.set(decodePath(Buffer.from(record.slice(tab + 1), "latin1"), undecodable), { mode, sha });
  }
  const snapshot = new Set(nulRecords(gitBytes(repo, ["ls-tree", "-r", "-z", "--name-only", preTree])).map((raw) => decodePath(raw, undecodable)));
  return { checkpoint, snapshot, undecodable };
}

export interface RollbackOptions {
  /** Restore only these paths from the checkpoint; the rest of the worktree stays as it is. */
  readonly paths?: readonly string[];
  readonly shadowFallback?: boolean;
}

/**
 * Restore the worktree and index from a checkpoint.
 *
 * A `pre-rollback <id>` checkpoint of the current state is written first, so the rollback itself can be undone.
 * A full rollback removes the files the pre-rollback point holds and the checkpoint lacks, and nothing else (ignored files, nested repositories and untracked secrets stay)
 * and refuses when the worktree is dirty unless force is set. A file the checkpoint leaves out, an untracked one for its size or a secret
 * an automatic point left out, is never removed and is returned in `kept`. A full rollback also refuses, before anything is written, when a
 * checkpoint path lies in or over a nested repository, which the pre-rollback point does not hold. A path rollback restores
 * only the listed paths; it refuses a listed path the checkpoint leaves out.
 */
export function rollbackToCheckpoint(
  cwd: string,
  checkpointId: string,
  force = false,
  options: RollbackOptions = {},
): RollbackResult {
  const repo = resolveRepo(cwd, options.shadowFallback === true);
  const point = resolveCheckpoint(repo, checkpointId);
  const full = point.sha;
  const paths = options.paths ?? [];

  if (paths.length === 0 && !force && isDirty(repo)) {
    throw new CheckpointError(
      "working tree has uncommitted changes; rollback would discard them. Re-run with --force to proceed.",
      2,
    );
  }

  const targets = paths.length > 0 ? pathTargets(repo, cwd, paths) : undefined;
  if (targets === undefined) {
    const blocked = nestedRepositoryInTheWay(repo, full);
    if (blocked !== undefined) {
      throw new CheckpointError(
        `nested repository ${blocked.dir} is in the way of checkpoint path ${blocked.path}; a full rollback would overwrite it, and the pre-rollback point does not hold it. Nothing was changed.`,
      );
    }
  }
  // Every refusal is decided before the pre-rollback point is written and before anything changes. The point leaves untracked
  // secrets out, so only files it holds are ever removed. The `.omc` state is never restored or removed.
  const preTree = snapshotTree(repo, [], "skip", false, true);
  const { checkpoint, snapshot, undecodable } = restoreListings(repo, full, preTree);
  // An automatic point leaves the untracked secrets out, so a secret file it lacks may have existed before it. Whether it is untracked,
  // tracked or changed now, the rollback keeps it: it is listed as kept and as a kept secret, and the restore leaves it alone. A manual point holds its secrets.
  const secretsKept = point.secretsLeftOut ? [...snapshot].filter((file) => snapshotSecretPath(file) && !checkpoint.has(file)) : [];
  const leftOut = new Set([...leftOutOf(repo, point), ...secretsKept]);
  const inScope = (file: string): boolean =>
    !file.split("/").includes(".omc") && (targets === undefined || targets.some((target) => within(target.spec, file)));
  for (const target of targets ?? []) {
    if (leftOut.has(target.spec) && !checkpoint.has(target.spec)) {
      throw new CheckpointError(
        `path "${target.path}" is not in the checkpoint: the point left it out (for its size, or as a secret), so a rollback does not touch it; nothing was changed`,
      );
    }
    if (![...checkpoint.keys(), ...snapshot].some((file) => within(target.spec, file) && !file.split("/").includes(".omc"))) {
      throw new CheckpointError(
        `path "${target.path}" is in neither the checkpoint nor the worktree snapshot (ignored, nested and .omc paths are in neither); nothing was changed`,
      );
    }
  }
  const plan = planRestore(repo.cwd, checkpoint, snapshot, inScope, undecodable, leftOut);
  snapshotCommit(repo, `pre-rollback ${checkpointId}`, { tree: preTree });
  applyRestore(repo, plan, () => {
    // `:/` is a pathspec: GIT_LITERAL_PATHSPECS would read it as a literal file name and the restore would match nothing.
    // Rollback runs git outside its own process group (see GitOptions.detached), so Ctrl+C reaches it. A timeout here stops git
    // only, not the clean or smudge filters it started, which can outlive it. Killing the whole group would detach git from Ctrl+C
    // again, so that cost is accepted.
    if (targets === undefined) {
      git(repo, ["restore", "--source", full, "--staged", "--worktree", "--", ":/", OMC_STATE_EXCLUDE], { detached: false });
      return;
    }
    const specs = targets.filter((target) => [...checkpoint.keys()].some((file) => within(target.spec, file)));
    if (specs.length > 0) {
      git(repo, ["restore", "--source", full, "--staged", "--worktree", "--no-recurse-submodules", "--", ...specs.map((target) => `:(literal)${target.spec}`), OMC_STATE_EXCLUDE], {
        detached: false,
      });
    }
  });
  const secretNames = new Set(secretsKept);
  return { kept: plan.kept, keptSecrets: plan.kept.filter((file) => secretNames.has(file)) };
}

/**
 * What a rollback did: `kept` names the untracked files it left in place because the checkpoint leaves them out. `keptSecrets` is the part
 * of `kept` that looks like credentials, which an automatic point leaves out as possible secrets.
 */
export interface RollbackResult {
  readonly kept: readonly string[];
  readonly keptSecrets: readonly string[];
}

/**
 * Drop the turn aliases whose checkpoint is gone, then collect the objects that only the removed points held. Every worktree's
 * aliases are checked: the checkpoints they name are shared by all of them. An alias of an older layout, with no worktree segment,
 * names no turn this version reads, so it is dropped too. A shadow repository holds nothing but checkpoints, so its garbage is ours
 * to collect. Objects younger than an hour are kept: another process may have written them and not yet pointed a ref at them (the
 * window between `git add` and `update-ref`). A user's repository is left to its own gc: its objects are not ours to prune.
 */
function dropDanglingAliases(repo: Repo): void {
  const live = new Set(listRefs(repo).map((entry) => entry.sha));
  for (const line of git(repo, ["for-each-ref", "--format=%(refname)%09%(objectname)", TURN_PREFIX]).split("\n")) {
    const [ref, sha] = line.split("\t");
    if (ref && (!TURN_REF.test(ref) || !live.has(sha))) git(repo, ["update-ref", "-d", ref]);
  }
  if (repo.shadow) collectShadowGarbage(repo);
}

/**
 * git gc in the shadow repository. A gc killed on its time limit leaves its lock (gc.pid) and the temporary packs it was writing
 * (objects/pack/tmp_pack_*); this removes them once the gc has ended, and only in this repository. A gc that already holds the lock
 * makes this one fail at once: that gc collects, and this one touches nothing.
 */
function collectShadowGarbage(repo: Repo): void {
  const gitDir = repo.env.GIT_DIR;
  if (gitDir === undefined) return;
  // A gc that cannot start, because the time limit of the snapshot has passed, writes nothing: it has nothing to clean up after.
  gitTimeout(repo);
  const before = temporaryPacks(gitDir);
  try {
    // LC_ALL=C: the message that names a running gc is matched in English.
    git({ ...repo, env: { ...repo.env, LC_ALL: "C" } }, ["gc", "--prune=1.hour.ago", "--quiet"]);
  } catch (error) {
    const message = String(error instanceof Error ? error.message : error);
    if (/gc is already running/.test(message)) return;
    // A gc that ran out of its time limit was stopped by a signal, and git removes its lock on that signal. The packs it wrote are the
    // ones that were not in the repository when it started; file times cannot tell them apart when the clock or the filesystem lags.
    removeGcLeftovers(gitDir, { before, timedOut: /timed out after/.test(message) });
    throw error;
  }
}

/** The temporary packs in the pack directory now, by name. */
function temporaryPacks(gitDir: string): Set<string> {
  const pack = join(gitDir, "objects", "pack");
  return new Set(existsSync(pack) ? readdirSync(pack).filter((name) => name.startsWith("tmp_pack_")) : []);
}

/**
 * Removes what a gc left behind: its lock, and the temporary packs it wrote. A lock that names a live process belongs to a gc that runs
 * now: nothing is removed. Without `timedOut` (the gc failed for another reason) a repository without a lock was never taken by a gc:
 * then nothing is removed either. A timed-out gc may have removed its own lock on the signal, so when it timed out only the packs that
 * were not there before it started are removed; a dead gc that left its lock owns every temporary pack in the repository.
 */
function removeGcLeftovers(gitDir: string, gc: { before: ReadonlySet<string>; timedOut: boolean }): void {
  // List the packs before looking at the lock: a gc that starts later is not in the list, and one that started earlier holds the lock.
  const packs = temporaryPacks(gitDir);
  const lock = join(gitDir, "gc.pid");
  if (existsSync(lock) && gcLockHeld(lock)) return;
  if (!existsSync(lock) && !gc.timedOut) return;
  rmSync(lock, { force: true });
  for (const name of packs) {
    if (gc.timedOut && gc.before.has(name)) continue;
    rmSync(join(gitDir, "objects", "pack", name), { force: true });
  }
}

/**
 * Whether a gc lock names a process that still runs on this machine. git writes "<pid> <host>". A lock that cannot be read as that, or
 * names another machine, counts as held: it is left alone.
 */
function gcLockHeld(lock: string): boolean {
  let text: string;
  try {
    text = readFileSync(lock, "utf8");
  } catch (error) {
    // Gone: no gc holds it. Unreadable for another reason: it counts as held.
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
  const [pidText, host] = text.trim().split(/\s+/);
  const pid = Number(pidText);
  if (host !== hostname() || !Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export interface PruneOptions {
  /** Only checkpoints whose label starts with this prefix are pruned, e.g. "auto ". */
  readonly prefix: string;
  /** Keep this many of the newest matching checkpoints. */
  readonly keep: number;
  /** Remove matching checkpoints created at or before this many milliseconds ago. */
  readonly maxAgeMs: number;
  readonly shadowFallback?: boolean;
}

/** Remove checkpoints that match the prefix and are beyond the newest `keep`, or older than `maxAgeMs`. Returns the count. */
export function pruneCheckpoints(cwd: string, options: PruneOptions): number {
  const repo = resolveRepo(cwd, options.shadowFallback === true);
  return pruneEntries(repo, listRefs(repo).filter((entry) => entry.label.startsWith(options.prefix)), options);
}

function pruneEntries(repo: Repo, matching: readonly RefEntry[], limits: { keep: number; maxAgeMs: number }): number {
  const cutoff = Date.now() - limits.maxAgeMs;
  const beyondKeep = Math.max(0, matching.length - Math.max(0, limits.keep));
  let removed = 0;
  matching.forEach((entry, index) => {
    // The newest point is kept by age too: a turn that changed nothing must not leave the run without a point to return to.
    if (index >= beyondKeep && (index === matching.length - 1 || Date.parse(entry.createdAt) > cutoff)) return;
    git(repo, ["update-ref", "-d", entry.ref]);
    removed += 1;
  });
  if (removed > 0) dropDanglingAliases(repo);
  return removed;
}

/**
 * Automatic checkpoint limits from the environment: the newest auto checkpoints kept (OMC_AUTO_CHECKPOINT_KEEP, default 50)
 * and the age in days after which they are removed (OMC_AUTO_CHECKPOINT_DAYS, default 7).
 */
export function autoCheckpointLimits(env: NodeJS.ProcessEnv = process.env): { keep: number; maxAgeMs: number } {
  const keep = Number.parseInt(env.OMC_AUTO_CHECKPOINT_KEEP ?? "", 10);
  const days = Number.parseFloat(env.OMC_AUTO_CHECKPOINT_DAYS ?? "");
  return {
    keep: Number.isFinite(keep) && keep >= 0 ? keep : AUTO_KEEP_DEFAULT,
    maxAgeMs: (Number.isFinite(days) && days >= 0 ? days : AUTO_DAYS_DEFAULT) * 24 * 60 * 60 * 1000,
  };
}
