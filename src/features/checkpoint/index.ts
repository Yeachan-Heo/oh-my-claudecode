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
import { lstatSync, mkdtempSync, rmSync, writeFileSync } from "fs";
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
}

/** Run git and return its raw stdout (paths in -z output are bytes, not UTF-8 text). */
function gitBytes(args: readonly string[], options: GitOptions = {}): Buffer {
  try {
    return execFileSync("git", args, {
      cwd: options.cwd ?? process.cwd(),
      env: options.env ?? process.env,
      input: options.input,
      maxBuffer: GIT_MAX_BUFFER_BYTES,
      timeout: GIT_TIMEOUT_MS,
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
    if (options.exclude && options.exclude.length > 0) {
      // Stage an explicit path list without the excluded paths, so a nested checkout without a checked-out commit
      // cannot make git add fail, while ignored files stay ignored and literal names stay literal.
      const excluded = options.exclude.map((path) => Buffer.from(path.replace(/\/+$/, "")));
      const isExcluded = (path: Buffer): boolean =>
        excluded.some((prefix) =>
          path.length === prefix.length
            ? path.equals(prefix)
            : path.length > prefix.length && path.subarray(0, prefix.length).equals(prefix) && path[prefix.length] === 0x2f,
        );
      const splitNul = (out: Buffer): Buffer[] => {
        const entries: Buffer[] = [];
        let start = 0;
        for (let index = 0; index < out.length; index += 1) {
          if (out[index] === 0) {
            if (index > start) entries.push(out.subarray(start, index));
            start = index + 1;
          }
        }
        if (start < out.length) entries.push(out.subarray(start));
        return entries;
      };
      const toplevelPrefix = Buffer.from(toplevel.endsWith("/") ? toplevel : `${toplevel}/`);
      const pathForFs = (relative: Buffer): string | Buffer =>
        process.platform === "win32" ? join(toplevel, relative.toString("utf8")) : Buffer.concat([toplevelPrefix, relative]);
      const lstatRelative = (relative: Buffer): ReturnType<typeof lstatSync> | undefined => {
        try {
          return lstatSync(pathForFs(relative));
        } catch {
          return undefined;
        }
      };
      const pathExists = (path: Buffer): boolean => lstatRelative(path) !== undefined;
      const blockingAncestorCache = new Map<string, boolean>();
      const hasBlockingAncestor = (path: Buffer): boolean => {
        let prefix: Buffer | null = null;
        let segmentStart = 0;
        for (let index = 0; index < path.length; index += 1) {
          if (path[index] !== 0x2f) continue;
          const segment = path.subarray(segmentStart, index);
          if (segment.length > 0) {
            prefix = prefix === null ? segment : Buffer.concat([prefix, Buffer.from("/"), segment]);
            const key = prefix.toString("latin1");
            let blocking = blockingAncestorCache.get(key);
            if (blocking === undefined) {
              const stat = lstatRelative(prefix);
              blocking = stat !== undefined && !stat.isDirectory();
              blockingAncestorCache.set(key, blocking);
            }
            if (blocking) return true;
          }
          segmentStart = index + 1;
        }
        return false;
      };
      const tracked = splitNul(gitBytes(["ls-files", "-t", "-z"], { cwd: toplevel }))
        .filter((entry) => entry.length >= 2 && entry[1] === 0x20)
        .map((entry) => ({ skipWorktree: entry[0] === 0x53, path: entry.subarray(2) }));
      const obsoleteTracked: Buffer[] = [];
      const stagedTracked: Buffer[] = [];
      for (const entry of tracked) {
        if (isExcluded(entry.path)) continue;
        // A blocked ancestor can make lstat return ENOTDIR, so check it before deciding a skip-worktree file is absent.
        if (hasBlockingAncestor(entry.path)) {
          obsoleteTracked.push(entry.path);
          continue;
        }
        // An absent skip-worktree entry stays as seeded from the real index; a present one is staged normally.
        if (entry.skipWorktree && !pathExists(entry.path)) continue;
        stagedTracked.push(entry.path);
      }
      const paths = [
        ...stagedTracked,
        ...splitNul(gitBytes(["ls-files", "--others", "--exclude-standard", "-z"], { cwd: toplevel })).filter(
          (path) => !isExcluded(path) && !hasBlockingAncestor(path),
        ),
      ];
      if (obsoleteTracked.length > 0) {
        // A tracked path beneath a replacement non-directory cannot be staged as a pathspec; remove its seeded entry.
        gitBytes(["update-index", "-z", "--force-remove", "--stdin"], {
          cwd: toplevel,
          env: tmpIndexEnv,
          input: Buffer.concat(obsoleteTracked.flatMap((path) => [path, Buffer.from([0])])),
        });
      }
      if (paths.length > 0) {
        const specs = join(tmpIndexDir, "pathspecs");
        writeFileSync(specs, Buffer.concat(paths.flatMap((path) => [path, Buffer.from([0])])));
        git(["--literal-pathspecs", "add", "-A", `--sparse`, `--pathspec-from-file=${specs}`, "--pathspec-file-nul"], {
          cwd: toplevel,
          env: tmpIndexEnv,
        });
      }
    } else {
      git(["add", "-A", "--"], { cwd: toplevel, env: tmpIndexEnv });
    }
    // Drop the excluded paths from the temporary index only. An exclude pathspec would refuse a path the ignore rules
    // match, so removal from the index is the form that works whatever the ignore rules say.
    if (options.exclude && options.exclude.length > 0) {
      // Literal pathspecs keep configured names from being read as Git pathspec magic independently of an inherited
      // GIT_LITERAL_PATHSPECS setting, and -f overrides the up-to-date check so a concurrent change in an excluded
      // checkout (such as a fork worktree) cannot fail it.
      git(["--literal-pathspecs", "rm", "--sparse", "-r", "--cached", "--quiet", "--ignore-unmatch", "-f", "--", ...options.exclude], { cwd: toplevel, env: tmpIndexEnv });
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
    git(["update-ref", `${REF_PREFIX}${commit}`, commit], { cwd: toplevel });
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
