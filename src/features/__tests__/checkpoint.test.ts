/**
 * Checkpoint feature tests: shadow-commit snapshot, listing, and rollback
 * semantics on real temporary git repositories.
 */

import { execFileSync, type SpawnSyncOptions } from "child_process";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync, existsSync, lstatSync } from "fs";
import { tmpdir } from "os";
import { dirname, join, relative } from "path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  CheckpointError,
  checkpointIdForTurn,
  createCheckpoint,
  diffCheckpoint,
  isWorktreeDirty,
  listCheckpoints,
  pruneCheckpoints,
  recordTurnPoint,
  recordWorkPoint,
  rollbackToCheckpoint,
  snapshotFilters,
  warmSnapshotIndex,
} from "../checkpoint/index.js";

/** Simulated git failures of the restore path: an intent-to-add `add -N`, and `restore`. Off except inside the test that turns them on. */
const gitFailures = vi.hoisted(() => ({ intentToAdd: false, restore: false }));

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("child_process")>();
  return {
    ...actual,
    spawnSync: (command: string, args: string[], options: SpawnSyncOptions) => {
      const failing = command === "git" && ((gitFailures.intentToAdd && args.includes("-N")) || (gitFailures.restore && args.includes("restore")));
      if (failing) return { pid: 0, output: [], stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), status: 1, signal: null };
      return actual.spawnSync(command, args, options);
    },
  };
});

const tempDirs: string[] = [];

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function commit(cwd: string, message: string): void {
  git(cwd, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", message]);
}

/** The persisted snapshot index file of `dir`. */
function checkpointIndex(dir: string): string {
  return join(dir, git(dir, ["rev-parse", "--git-path", "omc-checkpoint-index"]));
}

/** Every object of the repository's store as text, so a blob written there shows in it. */
function objectStore(dir: string): string {
  return execFileSync("git", ["cat-file", "--batch-all-objects", "--batch"], { cwd: dir, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
}

/** Create a real git repo with one commit and a .gitignore. */
function makeRepo(): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "omc-checkpoint-")));
  tempDirs.push(dir);
  git(dir, ["init", "-q"]);
  // Restored files are compared byte for byte, whatever core.autocrlf the machine sets.
  git(dir, ["config", "core.autocrlf", "false"]);
  git(dir, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-q", "-m", "init"]);
  writeFileSync(join(dir, ".gitignore"), "ignored.txt\n");
  writeFileSync(join(dir, "base.txt"), "v1\n");
  git(dir, ["add", "."]);
  git(dir, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "add base"]);
  return dir;
}

/** A linked worktree of `dir`, checked out at a detached HEAD in a directory of its own. */
function linkedWorktree(dir: string): string {
  const parent = realpathSync.native(mkdtempSync(join(tmpdir(), "omc-checkpoint-worktree-")));
  tempDirs.push(parent);
  const worktree = join(parent, "wt");
  git(dir, ["worktree", "add", "-q", "--detach", worktree]);
  return worktree;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe("nested repositories, turn points and pruning", () => {
  it("leaves a nested repository out of the snapshot and keeps it through a rollback", () => {
    const dir = makeRepo();
    git(dir, ["init", "-q", "nested"]);
    git(join(dir, "nested"), ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-q", "-m", "nested"]);
    const id = createCheckpoint(dir, "with nested");

    expect(git(dir, ["ls-tree", "-r", "--name-only", id]).split("\n")).not.toContain("nested");
    writeFileSync(join(dir, "nested", "work.txt"), "nested work\n");
    rollbackToCheckpoint(dir, id, true);
    expect(readFileSync(join(dir, "nested", "work.txt"), "utf8")).toBe("nested work\n");
    expect(existsSync(join(dir, "nested", ".git"))).toBe(true);
  });

  it("writes no point for an unchanged tree, and --turn still finds the state of that turn", () => {
    const dir = makeRepo();
    writeFileSync(join(dir, "base.txt"), "v2\n");
    const first = recordTurnPoint(dir, "sess1", 1, "auto t1 sess1/main: first");
    const second = recordTurnPoint(dir, "sess1", 2, "auto t2 sess1/main: second");

    expect(second).toBe(first);
    expect(listCheckpoints(dir)).toHaveLength(1);
    expect(checkpointIdForTurn(dir, 2)).toBe(first);
    expect(checkpointIdForTurn(dir, 1)).toBe(first);

    writeFileSync(join(dir, "base.txt"), "v3\n");
    const third = recordTurnPoint(dir, "sess1", 3, "auto t3 sess1/main: third");
    expect(third).not.toBe(first);
    expect(checkpointIdForTurn(dir, 3)).toBe(third);
  });

  it("drops the turn aliases of pruned points, so no alias keeps a removed point alive", () => {
    const dir = makeRepo();
    writeFileSync(join(dir, "base.txt"), "v2\n");
    recordTurnPoint(dir, "sess1", 1, "auto t1 sess1/main: first");
    writeFileSync(join(dir, "base.txt"), "v3\n");
    recordTurnPoint(dir, "sess1", 2, "auto t2 sess1/main: second");

    expect(pruneCheckpoints(dir, { prefix: "auto ", keep: 1, maxAgeMs: Number.MAX_SAFE_INTEGER })).toBe(1);
    expect(listCheckpoints(dir)).toHaveLength(1);
    expect(git(dir, ["for-each-ref", "refs/omc/turns/"]).split("\n").filter(Boolean)).toHaveLength(1);
  });

  it("keeps the turn alias of each worktree apart, so --turn finds the point of the worktree it runs in", () => {
    const dir = makeRepo();
    const worktree = linkedWorktree(dir);
    writeFileSync(join(dir, "base.txt"), "main\n");
    const main = recordTurnPoint(dir, "sess1", 1, "auto t1 sess1/main: first");
    writeFileSync(join(worktree, "base.txt"), "linked\n");
    const linked = recordTurnPoint(worktree, "sess1", 1, "auto t1 sess1/main: first");

    expect(linked).not.toBe(main);
    expect(checkpointIdForTurn(dir, 1)).toBe(main);
    expect(checkpointIdForTurn(worktree, 1)).toBe(linked);
    expect(git(worktree, ["show", `${checkpointIdForTurn(worktree, 1)}:base.txt`])).toBe("linked");
  });

  it("refuses --turn in a worktree whose turn has its point only in another worktree", () => {
    const dir = makeRepo();
    const worktree = linkedWorktree(dir);
    writeFileSync(join(dir, "base.txt"), "main\n");
    recordTurnPoint(dir, "sess1", 1, "auto t1 sess1/main: first");

    expect(() => checkpointIdForTurn(worktree, 1)).toThrow(CheckpointError);
  });

  it("drops the aliases of the older layout when it prunes, and keeps the alias of a live point", () => {
    const dir = makeRepo();
    writeFileSync(join(dir, "base.txt"), "v2\n");
    recordTurnPoint(dir, "sess1", 1, "manual turn one");
    const kept = git(dir, ["rev-parse", checkpointIdForTurn(dir, 1)]);
    git(dir, ["update-ref", "refs/omc/turns/sess1/7", kept]);
    writeFileSync(join(dir, "base.txt"), "v3\n");
    recordTurnPoint(dir, "sess1", 2, "auto t2 sess1/main: second");

    expect(pruneCheckpoints(dir, { prefix: "auto ", keep: 0, maxAgeMs: Number.MAX_SAFE_INTEGER })).toBe(1);
    const aliases = git(dir, ["for-each-ref", "--format=%(refname)", "refs/omc/turns/"]).split("\n").filter(Boolean);
    expect(aliases).toHaveLength(1);
    expect(aliases[0]).toMatch(/\/sess1\/1$/);
    expect(checkpointIdForTurn(dir, 1)).toBe(kept.slice(0, 12));
  });
});

describe("createCheckpoint", () => {
  it("captures modified and untracked files without touching HEAD", () => {
    const dir = makeRepo();
    writeFileSync(join(dir, "base.txt"), "v2\n");
    writeFileSync(join(dir, "untracked.txt"), "new\n");

    const headBefore = git(dir, ["rev-parse", "HEAD"]);
    const id = createCheckpoint(dir, "test snapshot");

    expect(id).toMatch(/^[0-9a-f]{12}$/);
    expect(git(dir, ["rev-parse", "HEAD"])).toBe(headBefore);
    // HEAD and worktree untouched by snapshot.
    expect(readFileSync(join(dir, "base.txt"), "utf8")).toBe("v2\n");
  });

  it("takes a later edit when the user sets core.ignorestat", () => {
    const dir = makeRepo();
    git(dir, ["config", "core.ignorestat", "true"]);
    createCheckpoint(dir, "first");
    writeFileSync(join(dir, "base.txt"), "v3\n");

    const id = createCheckpoint(dir, "second");

    expect(git(dir, ["show", `${id}:base.txt`])).toBe("v3");
  });

  it("does not reuse a snapshot index that marks a file assume-unchanged", () => {
    const dir = makeRepo();
    createCheckpoint(dir, "first");
    execFileSync("git", ["update-index", "--assume-unchanged", "base.txt"], {
      cwd: dir,
      env: { ...process.env, GIT_INDEX_FILE: checkpointIndex(dir) },
    });
    writeFileSync(join(dir, "base.txt"), "v3\n");

    const id = createCheckpoint(dir, "second");

    expect(git(dir, ["show", `${id}:base.txt`])).toBe("v3");
  });

  it("labels the shadow commit", () => {
    const dir = makeRepo();
    const id = createCheckpoint(dir, "my label");
    const entries = listCheckpoints(dir);
    expect(entries).toHaveLength(1);
    expect(entries[0].id).toBe(id);
    expect(entries[0].label).toBe("my label");
    expect(entries[0].createdAt).toBeTruthy();
  });

  it("publishes the shadow commit under a custom ref prefix", () => {
    const dir = makeRepo();
    const id = createCheckpoint(dir, "scoped", { refPrefix: "refs/omc/sandboxes/abc/" });

    expect(git(dir, ["for-each-ref", "refs/omc/checkpoints/"])).toBe("");
    expect(git(dir, ["for-each-ref", "refs/omc/sandboxes/abc/"])).toContain(id);
    // The checkpoint namespace, and so list and rollback, does not see a scoped snapshot.
    expect(listCheckpoints(dir)).toEqual([]);
  });

  it("captures a materialized file a sparse checkout still marks skip-worktree", () => {
    const dir = makeRepo();
    mkdirSync(join(dir, "sub"), { recursive: true });
    mkdirSync(join(dir, "other"), { recursive: true });
    writeFileSync(join(dir, "sub", "included.txt"), "in\n");
    writeFileSync(join(dir, "other", "tracked.txt"), "out\n");
    git(dir, ["add", "."]);
    git(dir, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "add dirs"]);
    git(dir, ["sparse-checkout", "init", "--cone"]);
    git(dir, ["sparse-checkout", "set", "sub"]);
    // Materialized again and edited, but the index still marks it skip-worktree.
    mkdirSync(join(dir, "other"), { recursive: true });
    writeFileSync(join(dir, "other", "tracked.txt"), "edited\n");
    git(dir, ["update-index", "--skip-worktree", "other/tracked.txt"]);

    const id = createCheckpoint(dir, "materialized");

    const tree = git(dir, ["rev-parse", `${id}^{tree}`]);
    expect(git(dir, ["show", `${tree}:other/tracked.txt`])).toBe("edited");
  });

  it("rejects a ref prefix outside refs/", () => {
    const dir = makeRepo();
    expect(() => createCheckpoint(dir, "x", { refPrefix: "heads/main/" })).toThrow(CheckpointError);
  });

  it("captures a live replacement of a sparse-excluded directory", () => {
    const dir = makeRepo();
    mkdirSync(join(dir, "outside"), { recursive: true });
    writeFileSync(join(dir, "outside", "child.txt"), "child\n");
    mkdirSync(join(dir, "sub"), { recursive: true });
    writeFileSync(join(dir, "sub", "included.txt"), "in\n");
    git(dir, ["add", "."]);
    git(dir, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "add dirs"]);
    git(dir, ["sparse-checkout", "init", "--cone"]);
    git(dir, ["sparse-checkout", "set", "sub"]);
    // The excluded directory is replaced by a regular file while its old child stays skip-worktree.
    rmSync(join(dir, "outside"), { recursive: true, force: true });
    writeFileSync(join(dir, "outside"), "replacement\n");

    const id = createCheckpoint(dir, "replacement");

    const tree = git(dir, ["rev-parse", `${id}^{tree}`]);
    expect(git(dir, ["show", `${tree}:outside`])).toBe("replacement");
    expect(git(dir, ["ls-tree", "-r", "--name-only", tree]).split("\n")).not.toContain("outside/child.txt");
  });

  const posixIt = process.platform === "win32" ? it.skip : it;

  posixIt("refuses a path holding a worktree-only name that is not valid UTF-8, and changes nothing", () => {
    const dir = makeRepo();
    mkdirSync(join(dir, "conf"), { recursive: true });
    writeFileSync(join(dir, "conf", "keep.txt"), "keep\n");
    git(dir, ["add", "."]);
    git(dir, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "add conf"]);
    const id = createCheckpoint(dir, "before");
    // Created after the checkpoint: the rollback would remove it, and its name cannot be decoded for that.
    const rawName = Buffer.concat([Buffer.from(`${dir}/conf/new`), Buffer.from([0xff]), Buffer.from(".txt")]);
    writeFileSync(rawName, "raw\n");

    expect(() => rollbackToCheckpoint(dir, id, false, { paths: ["conf"] })).toThrow(/not valid UTF-8/);
    expect(existsSync(rawName)).toBe(true);
    expect(readFileSync(join(dir, "conf", "keep.txt"), "utf8")).toBe("keep\n");
  });

  posixIt("keeps a non-UTF-8 filename outside the sparse cone", () => {
    const dir = makeRepo();
    mkdirSync(join(dir, "sub"), { recursive: true });
    writeFileSync(join(dir, "sub", "included.txt"), "in\n");
    mkdirSync(join(dir, "other"), { recursive: true });
    const rawName = Buffer.concat([Buffer.from("other/"), Buffer.from([0xff]), Buffer.from(".txt")]);
    writeFileSync(Buffer.concat([Buffer.from(`${dir}/`), rawName]), "raw\n");
    git(dir, ["add", "."]);
    git(dir, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "add raw name"]);
    git(dir, ["sparse-checkout", "init", "--cone"]);
    git(dir, ["sparse-checkout", "set", "sub"]);
    mkdirSync(join(dir, ".omc"), { recursive: true });
    writeFileSync(join(dir, ".omc", "x"), "");

    const id = createCheckpoint(dir, "raw", { exclude: [".omc"] });
    const tree = git(dir, ["rev-parse", `${id}^{tree}`]);
    const names = execFileSync("git", ["ls-tree", "-r", "--name-only", "-z", tree], { cwd: dir });

    // The path is restored byte for byte, not through a UTF-8 round trip that would replace 0xff with U+FFFD.
    expect(names.includes(rawName)).toBe(true);
    expect(names.includes(Buffer.from("other/\ufffd.txt", "utf8"))).toBe(false);
  });

  it("snapshots a sparse checkout whose excluded path sits outside the cone", () => {
    const dir = makeRepo();
    mkdirSync(join(dir, "sub"), { recursive: true });
    mkdirSync(join(dir, "other"), { recursive: true });
    writeFileSync(join(dir, "sub", "included.txt"), "in\n");
    writeFileSync(join(dir, "other", "tracked.txt"), "out\n");
    git(dir, ["add", "."]);
    git(dir, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "add sub"]);
    git(dir, ["sparse-checkout", "init", "--cone"]);
    git(dir, ["sparse-checkout", "set", "sub"]);
    // The provider's own bookkeeping sits outside the cone and is not ignored.
    mkdirSync(join(dir, ".omc", "state", "sandbox"), { recursive: true });
    writeFileSync(join(dir, ".omc", "state", "sandbox", "registry-1.json.lock"), "");

    const id = createCheckpoint(dir, "sparse", { exclude: [".omc"] });

    const tree = git(dir, ["rev-parse", `${id}^{tree}`]);
    // The tracked file outside the cone is absent from the working tree but still part of the snapshot.
    expect(git(dir, ["ls-tree", "-r", "--name-only", tree]).split("\n").sort()).toEqual([
      ".gitignore",
      "base.txt",
      "other/tracked.txt",
      "sub/included.txt",
    ]);
  });

  it("fails outside a git repository", () => {
    const outside = mkdtempSync(join(tmpdir(), "omc-no-repo-"));
    tempDirs.push(outside);
    expect(() => createCheckpoint(outside, "x")).toThrow(CheckpointError);
  });

  it("reports the stderr git wrote when a required clean filter fails", () => {
    const dir = makeRepo();
    git(dir, ["config", "filter.refuse.clean", "sh -c 'echo refused-by-filter >&2; exit 1'"]);
    git(dir, ["config", "filter.refuse.required", "true"]);
    writeFileSync(join(dir, ".gitattributes"), "*.txt filter=refuse\n");

    expect(() => createCheckpoint(dir, "filtered")).toThrow(/git add failed: .*refused-by-filter/);
  });

  it("rejects empty labels", () => {
    const dir = makeRepo();
    expect(() => createCheckpoint(dir, "   ")).toThrow(CheckpointError);
  });
});

describe("rollback across swapped entry types and links, refusals that name paths, and the automatic point's secret names", () => {
  function outsideDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "omc-checkpoint-out-"));
    tempDirs.push(dir);
    return dir;
  }

  it("replaces a link with a directory inside the repository and keeps the link target", () => {
    const dir = makeRepo();
    mkdirSync(join(dir, "releases", "v1"), { recursive: true });
    writeFileSync(join(dir, "releases", "v1", "app.js"), "APP tracked\n");
    symlinkSync("releases/v1", join(dir, "cur"));
    git(dir, ["add", "-A"]);
    commit(dir, "link");
    const id = createCheckpoint(dir, "before");

    rmSync(join(dir, "cur"));
    mkdirSync(join(dir, "cur"));
    writeFileSync(join(dir, "cur", "app.js"), "copy\n");
    rollbackToCheckpoint(dir, id, true);

    expect(lstatSync(join(dir, "cur")).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(dir, "releases", "v1", "app.js"), "utf8")).toBe("APP tracked\n");
  });

  it("replaces a link to a directory outside the repository and leaves the outside files alone", () => {
    const dir = makeRepo();
    const outside = outsideDir();
    writeFileSync(join(outside, "conf.ini"), "OUTSIDE USER DATA\n");
    symlinkSync(relative(dir, outside), join(dir, "ext"));
    git(dir, ["add", "-A"]);
    commit(dir, "link outside");
    const id = createCheckpoint(dir, "before");

    rmSync(join(dir, "ext"));
    mkdirSync(join(dir, "ext"));
    writeFileSync(join(dir, "ext", "conf.ini"), "local copy\n");
    rollbackToCheckpoint(dir, id, true);

    expect(lstatSync(join(dir, "ext")).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(outside, "conf.ini"), "utf8")).toBe("OUTSIDE USER DATA\n");
  });

  it("turns a file into a directory and back", () => {
    const dir = makeRepo();
    writeFileSync(join(dir, "x"), "file-x\n");
    git(dir, ["add", "-A"]);
    commit(dir, "file x");
    const id = createCheckpoint(dir, "before");

    rmSync(join(dir, "x"));
    mkdirSync(join(dir, "x"));
    writeFileSync(join(dir, "x", "n.txt"), "n\n");
    writeFileSync(join(dir, "zz-new.txt"), "new\n");
    rollbackToCheckpoint(dir, id, true);

    expect(lstatSync(join(dir, "x")).isFile()).toBe(true);
    expect(readFileSync(join(dir, "x"), "utf8")).toBe("file-x\n");
    expect(existsSync(join(dir, "zz-new.txt"))).toBe(false);
  });

  it("turns a directory into a file", () => {
    const dir = makeRepo();
    mkdirSync(join(dir, "d"));
    writeFileSync(join(dir, "d", "a.txt"), "a\n");
    writeFileSync(join(dir, "d", "b.txt"), "b\n");
    git(dir, ["add", "-A"]);
    commit(dir, "dir d");
    const id = createCheckpoint(dir, "before");

    rmSync(join(dir, "d"), { recursive: true });
    writeFileSync(join(dir, "d"), "now a file\n");
    writeFileSync(join(dir, "zz-new.txt"), "new\n");
    rollbackToCheckpoint(dir, id, true);

    expect(readFileSync(join(dir, "d", "a.txt"), "utf8")).toBe("a\n");
    expect(existsSync(join(dir, "zz-new.txt"))).toBe(false);
  });

  it("turns a directory into a link to a directory outside, and back", () => {
    const dir = makeRepo();
    const outside = outsideDir();
    writeFileSync(join(outside, "a.txt"), "OUTSIDE3\n");
    mkdirSync(join(dir, "d"));
    writeFileSync(join(dir, "d", "a.txt"), "a\n");
    git(dir, ["add", "-A"]);
    commit(dir, "dir d");
    const id = createCheckpoint(dir, "before");

    rmSync(join(dir, "d"), { recursive: true });
    symlinkSync(relative(dir, outside), join(dir, "d"));
    rollbackToCheckpoint(dir, id, true);

    expect(lstatSync(join(dir, "d")).isDirectory()).toBe(true);
    expect(readFileSync(join(dir, "d", "a.txt"), "utf8")).toBe("a\n");
    expect(readFileSync(join(outside, "a.txt"), "utf8")).toBe("OUTSIDE3\n");
  });

  it("turns a link into a file and back", () => {
    const dir = makeRepo();
    symlinkSync("base.txt", join(dir, "l"));
    git(dir, ["add", "-A"]);
    commit(dir, "link l");
    const id = createCheckpoint(dir, "before");

    rmSync(join(dir, "l"));
    writeFileSync(join(dir, "l"), "now a file\n");
    rollbackToCheckpoint(dir, id, true);

    expect(lstatSync(join(dir, "l")).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(dir, "base.txt"), "utf8")).toBe("v1\n");
  });

  it("turns a file into a link to a file outside, and never writes through the link", () => {
    const dir = makeRepo();
    const outside = outsideDir();
    writeFileSync(join(outside, "secret.txt"), "OUTSIDE7\n");
    writeFileSync(join(dir, "f"), "file-f\n");
    git(dir, ["add", "-A"]);
    commit(dir, "file f");
    const id = createCheckpoint(dir, "before");

    rmSync(join(dir, "f"));
    symlinkSync(relative(dir, join(outside, "secret.txt")), join(dir, "f"));
    rollbackToCheckpoint(dir, id, true);

    expect(lstatSync(join(dir, "f")).isFile()).toBe(true);
    expect(readFileSync(join(dir, "f"), "utf8")).toBe("file-f\n");
    expect(readFileSync(join(outside, "secret.txt"), "utf8")).toBe("OUTSIDE7\n");
  });

  it("refuses a whole-tree rollback when a secret in a directory in the way is not in the pre-rollback point, and names it", () => {
    const dir = makeRepo();
    writeFileSync(join(dir, "x"), "file-x\n");
    git(dir, ["add", "-A"]);
    commit(dir, "file x");
    const id = createCheckpoint(dir, "before");
    rmSync(join(dir, "x"));
    mkdirSync(join(dir, "x"));
    writeFileSync(join(dir, "x", "n.txt"), "n\n");
    writeFileSync(join(dir, "x", ".env"), "ONLY-COPY\n");
    writeFileSync(join(dir, "zz-new.txt"), "new\n");
    const points = listCheckpoints(dir).length;

    expect(() => rollbackToCheckpoint(dir, id, true)).toThrow(/x\/\.env/);
    expect(readFileSync(join(dir, "x", ".env"), "utf8")).toBe("ONLY-COPY\n");
    expect(existsSync(join(dir, "zz-new.txt"))).toBe(true);
    expect(listCheckpoints(dir)).toHaveLength(points);
  });

  it("refuses a --path rollback of the same directory and names the secret", () => {
    const dir = makeRepo();
    writeFileSync(join(dir, "x"), "file-x\n");
    git(dir, ["add", "-A"]);
    commit(dir, "file x");
    const id = createCheckpoint(dir, "before");
    rmSync(join(dir, "x"));
    mkdirSync(join(dir, "x"));
    writeFileSync(join(dir, "x", ".env"), "ONLY-COPY\n");

    expect(() => rollbackToCheckpoint(dir, id, true, { paths: ["x"] })).toThrow(/x\/\.env/);
    expect(readFileSync(join(dir, "x", ".env"), "utf8")).toBe("ONLY-COPY\n");
  });

  it("refuses to overwrite a secret that was tracked at the point and is untracked now, for the whole tree and for --path", () => {
    const dir = makeRepo();
    writeFileSync(join(dir, ".env"), "V=1\n");
    git(dir, ["add", "-A"]);
    commit(dir, "env");
    const id = createCheckpoint(dir, "before");
    git(dir, ["rm", "-q", "--cached", ".env"]);
    commit(dir, "untrack");
    writeFileSync(join(dir, ".env"), "V=REAL\n");

    expect(() => rollbackToCheckpoint(dir, id, true)).toThrow(/"\.env" differs from the checkpoint/);
    expect(() => rollbackToCheckpoint(dir, id, true, { paths: [".env"] })).toThrow(/"\.env" differs from the checkpoint/);
    expect(readFileSync(join(dir, ".env"), "utf8")).toBe("V=REAL\n");
  });

  it("keeps source and documentation files named like secrets in the automatic point, and leaves out real secret files", () => {
    const dir = makeRepo();
    const names = ["src/credentials.ts", "src/secrets.py", "docs/credentials-rotation.md", "src/sort.key", ".env", "api.key", "credentials", "credentials.json", "secrets.yaml", "secrets.yml", "secrets.json", "secrets.env", "secrets.toml", ".htpasswd"];
    for (const name of names) {
      mkdirSync(join(dir, dirname(name)), { recursive: true });
      writeFileSync(join(dir, name), "v\n");
    }
    const id = recordTurnPoint(dir, "sess1", 1, "auto t1 sess1/main: narrow");
    const held = git(dir, ["ls-tree", "-r", "--name-only", id]).split("\n");

    expect(held).toEqual(expect.arrayContaining(["src/credentials.ts", "src/secrets.py", "docs/credentials-rotation.md"]));
    for (const name of names.slice(3)) expect(held).not.toContain(name);
  });

  const automaticPoints: Array<[string, (dir: string) => string]> = [
    ["a work point", (dir) => {
      recordWorkPoint(dir, "work s/a in r: before Bash");
      return listCheckpoints(dir)[0].id;
    }],
    ["a turn point", (dir) => recordTurnPoint(dir, "sess1", 1, "auto t1 sess1/main: before the edit")],
  ];
  for (const [name, takePoint] of automaticPoints) {
    it(`keeps a secret file that ${name} did not hold, tracked and changed since, with its content`, () => {
      const dir = makeRepo();
      writeFileSync(join(dir, "credentials.json"), '{"token":"fake-value"}\n');
      const id = takePoint(dir);
      git(dir, ["add", "credentials.json"]);
      commit(dir, "track credentials");
      writeFileSync(join(dir, "credentials.json"), '{"token":"edited"}\n');

      const result = rollbackToCheckpoint(dir, id, true);

      expect(readFileSync(join(dir, "credentials.json"), "utf8")).toBe('{"token":"edited"}\n');
      expect(result.kept).toContain("credentials.json");
    });
  }

  it("still removes a file that a manual point lacks, when it is tracked now", () => {
    const dir = makeRepo();
    const id = createCheckpoint(dir, "manual");
    writeFileSync(join(dir, "credentials.json"), "created later\n");
    git(dir, ["add", "credentials.json"]);
    commit(dir, "track credentials");

    const result = rollbackToCheckpoint(dir, id, true);

    expect(existsSync(join(dir, "credentials.json"))).toBe(false);
    expect(result.kept).toEqual([]);
  });

  it("removes the copies of killed snapshots older than ten minutes, and nothing else", () => {
    const dir = makeRepo();
    const gitDir = join(dir, ".git");
    const oldTime = (Date.now() - 11 * 60 * 1000).toString(36);
    const nowTime = Date.now().toString(36);
    const stale = join(gitDir, `omc-checkpoint-index.111.${oldTime}.bbb.tmp`);
    const staleLock = `${stale}.lock`;
    const fresh = join(gitDir, `omc-checkpoint-index.222.${nowTime}.ddd.tmp`);
    const unparseable = join(gitDir, "omc-checkpoint-index.333.abc.tmp");
    const unrelated = join(gitDir, "omc-checkpoint-index-notes.txt");
    for (const path of [stale, staleLock, fresh, unparseable, unrelated]) writeFileSync(path, "x");
    const past = new Date(Date.now() - 11 * 60 * 1000);
    for (const path of [unparseable, unrelated]) utimesSync(path, past, past);
    writeFileSync(join(dir, "base.txt"), "v2\n");

    createCheckpoint(dir, "after stale copies");

    expect(existsSync(stale)).toBe(false);
    expect(existsSync(staleLock)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(unparseable)).toBe(true);
    expect(existsSync(unrelated)).toBe(true);
  });

  it("keeps a fresh index copy whose mtime is old, as when the persisted index is old", () => {
    const dir = makeRepo();
    const fresh = join(dir, ".git", `omc-checkpoint-index.111.${Date.now().toString(36)}.bbb.tmp`);
    writeFileSync(fresh, "x");
    const past = new Date(Date.now() - 11 * 60 * 1000);
    utimesSync(fresh, past, past);
    writeFileSync(join(dir, "base.txt"), "v2\n");

    createCheckpoint(dir, "after fresh copy with old mtime");

    expect(existsSync(fresh)).toBe(true);
  });

  it("removes an index copy whose name time is old even when its mtime is recent", () => {
    const dir = makeRepo();
    const oldTime = (Date.now() - 11 * 60 * 1000).toString(36);
    const stale = join(dir, ".git", `omc-checkpoint-index.111.${oldTime}.bbb.tmp`);
    writeFileSync(stale, "x");
    writeFileSync(join(dir, "base.txt"), "v2\n");

    createCheckpoint(dir, "after old copy with recent mtime");

    expect(existsSync(stale)).toBe(false);
  });

  it("takes the age of index copy locks from the name, not the mtime", () => {
    const dir = makeRepo();
    const oldTime = (Date.now() - 11 * 60 * 1000).toString(36);
    const freshLock = join(dir, ".git", `omc-checkpoint-index.111.${Date.now().toString(36)}.bbb.tmp.lock`);
    const staleLock = join(dir, ".git", `omc-checkpoint-index.222.${oldTime}.ccc.tmp.lock`);
    writeFileSync(freshLock, "x");
    writeFileSync(staleLock, "x");
    const past = new Date(Date.now() - 11 * 60 * 1000);
    utimesSync(freshLock, past, past);
    writeFileSync(join(dir, "base.txt"), "v2\n");

    createCheckpoint(dir, "after old and fresh locks");

    expect(existsSync(freshLock)).toBe(true);
    expect(existsSync(staleLock)).toBe(false);
  });

  it("leaves untracked secrets out of a diff, so their content never reaches the object store", () => {
    const dir = makeRepo();
    const base = createCheckpoint(dir, "base");
    writeFileSync(join(dir, "api.key"), "SECRETKEY-XYZ\n");
    writeFileSync(join(dir, "plain.txt"), "p\n");

    expect(diffCheckpoint(dir, base)).toEqual([{ status: "A", path: "plain.txt" }]);
    const blob = git(dir, ["hash-object", "api.key"]);
    expect(() => git(dir, ["cat-file", "-e", blob])).toThrow();
  });

  it("counts the repository's clean filters and not a global one such as git lfs", () => {
    const dir = makeRepo();
    const home = mkdtempSync(join(tmpdir(), "omc-checkpoint-global-"));
    tempDirs.push(home);
    writeFileSync(join(home, "global.cfg"), '[filter "lfs"]\n\tclean = cat\n');
    const previous = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = join(home, "global.cfg");
    try {
      expect(snapshotFilters(dir)).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = previous;
    }
    git(dir, ["config", "filter.f.clean", "cat"]);
    expect(snapshotFilters(dir)).toEqual(["filter.f.clean"]);
  });
});

describe("rollbackToCheckpoint", () => {
  it("restores modified content and removes files created after the snapshot", () => {
    const dir = makeRepo();
    const id = createCheckpoint(dir, "before changes");

    // Simulate an autonomous run gone wrong: modify, create, and leave junk.
    writeFileSync(join(dir, "base.txt"), "v2-broken\n");
    writeFileSync(join(dir, "generated.txt"), "junk\n");
    writeFileSync(join(dir, "ignored.txt"), "kept\n");

    rollbackToCheckpoint(dir, id, true);

    expect(readFileSync(join(dir, "base.txt"), "utf8")).toBe("v1\n");
    expect(existsSync(join(dir, "generated.txt"))).toBe(false);
    // Ignored paths survive (clean -fd keeps them).
    expect(readFileSync(join(dir, "ignored.txt"), "utf8")).toBe("kept\n");
    expect(git(dir, ["status", "--porcelain"])).toBe("");
  });

  it("restores the snapshot under any inherited pathspec environment", () => {
    for (const name of ["GIT_LITERAL_PATHSPECS", "GIT_GLOB_PATHSPECS", "GIT_NOGLOB_PATHSPECS", "GIT_ICASE_PATHSPECS"]) {
      const dir = makeRepo();
      const id = createCheckpoint(dir, `rollback under ${name}`);
      writeFileSync(join(dir, "base.txt"), "v2-broken\n");
      writeFileSync(join(dir, "generated.txt"), "junk\n");
      const previous = process.env[name];
      process.env[name] = "1";
      try {
        rollbackToCheckpoint(dir, id, true);
        expect(readFileSync(join(dir, "base.txt"), "utf8")).toBe("v1\n");
        expect(existsSync(join(dir, "generated.txt"))).toBe(false);
      } finally {
        if (previous === undefined) delete process.env[name];
        else process.env[name] = previous;
      }
    }
  });

  it("refuses to discard uncommitted changes without force", () => {
    const dir = makeRepo();
    const id = createCheckpoint(dir, "safe point");
    writeFileSync(join(dir, "base.txt"), "v2\n");

    expect(() => rollbackToCheckpoint(dir, id)).toThrow(/--force/);
    // Worktree untouched by the refused rollback.
    expect(readFileSync(join(dir, "base.txt"), "utf8")).toBe("v2\n");
  });

  const posixIt = process.platform === "win32" ? it.skip : it;

  posixIt("puts the index entries back when the restore fails after they were dropped", () => {
    const dir = makeRepo();
    writeFileSync(join(dir, ".gitattributes"), "*.dat filter=boom\n");
    writeFileSync(join(dir, "a.dat"), "v1\n");
    git(dir, ["add", ".gitattributes", "a.dat"]);
    commit(dir, "add a.dat");
    git(dir, ["config", "filter.boom.clean", "cat"]);
    const id = createCheckpoint(dir, "before changes");
    writeFileSync(join(dir, "a.dat"), "v2\n");
    writeFileSync(join(dir, "new.txt"), "new\n");
    git(dir, ["add", "new.txt"]);
    git(dir, ["config", "filter.boom.smudge", "false"]);
    git(dir, ["config", "filter.boom.required", "true"]);

    expect(() => rollbackToCheckpoint(dir, id, true)).toThrow(/git restore failed/);
    expect(git(dir, ["ls-files", "new.txt"])).toBe("new.txt");
  });

  posixIt("names the lost flags when a failed intent-to-add add puts the entry back as a plain one", () => {
    const dir = makeRepo();
    writeFileSync(join(dir, "credentials.json"), '{"token":"fake-value"}\n');
    // The automatic point leaves the untracked secret out, so the rollback keeps it and drops its index entry.
    const id = recordTurnPoint(dir, "sess1", 1, "auto t1 sess1/main: narrow");
    git(dir, ["add", "-N", "credentials.json"]);
    gitFailures.intentToAdd = true;
    gitFailures.restore = true;
    try {
      expect(() => rollbackToCheckpoint(dir, id, true)).toThrow(/Some intent-to-add or skip-worktree flags were not put back/);
    } finally {
      gitFailures.intentToAdd = false;
      gitFailures.restore = false;
    }
    expect(git(dir, ["ls-files", "credentials.json"])).toBe("credentials.json");
  });

  posixIt("restores the executable bit of a tracked file and removes from the index a file the checkpoint lacks", () => {
    const dir = makeRepo();
    writeFileSync(join(dir, "run.sh"), "#!/bin/sh\n");
    chmodSync(join(dir, "run.sh"), 0o755);
    git(dir, ["add", "run.sh"]);
    commit(dir, "add run.sh");
    const id = createCheckpoint(dir, "before");
    chmodSync(join(dir, "run.sh"), 0o644);
    writeFileSync(join(dir, "new.txt"), "new\n");
    git(dir, ["add", "new.txt"]);

    rollbackToCheckpoint(dir, id, true);

    expect(statSync(join(dir, "run.sh")).mode & 0o111).not.toBe(0);
    expect(git(dir, ["ls-files", "-s", "run.sh"]).split(" ")[0]).toBe("100755");
    expect(existsSync(join(dir, "new.txt"))).toBe(false);
    expect(git(dir, ["ls-files", "new.txt"])).toBe("");
  });

  it("rejects unknown checkpoint ids", () => {
    const dir = makeRepo();
    expect(() => rollbackToCheckpoint(dir, "deadbeefdead")).toThrow(/unknown checkpoint/);
  });

  it("refuses a full rollback that a checkpoint file would write into a nested repository created after the point", () => {
    const dir = makeRepo();
    mkdirSync(join(dir, "lib"));
    writeFileSync(join(dir, "lib", "a.txt"), "from the point\n");
    const id = createCheckpoint(dir, "before the repository");

    rmSync(join(dir, "lib"), { recursive: true, force: true });
    git(dir, ["init", "-q", "lib"]);
    writeFileSync(join(dir, "lib", "own.txt"), "own\n");

    expect(() => rollbackToCheckpoint(dir, id, true)).toThrow(/nested repository lib is in the way of checkpoint path lib\/a\.txt/);
    // Nothing written: the nested repository keeps its file, and no pre-rollback point was taken.
    expect(readFileSync(join(dir, "lib", "own.txt"), "utf8")).toBe("own\n");
    expect(existsSync(join(dir, "lib", "a.txt"))).toBe(false);
    expect(listCheckpoints(dir)).toHaveLength(1);
  });

  it("refuses a full rollback that a checkpoint file would replace a nested repository with", () => {
    const dir = makeRepo();
    writeFileSync(join(dir, "lib"), "a plain file\n");
    const id = createCheckpoint(dir, "file at lib");

    rmSync(join(dir, "lib"), { force: true });
    git(dir, ["init", "-q", "lib"]);
    writeFileSync(join(dir, "lib", "own.txt"), "own\n");

    expect(() => rollbackToCheckpoint(dir, id, true)).toThrow(/nested repository lib is in the way of checkpoint path lib/);
    expect(existsSync(join(dir, "lib", ".git"))).toBe(true);
    expect(readFileSync(join(dir, "lib", "own.txt"), "utf8")).toBe("own\n");
    expect(listCheckpoints(dir)).toHaveLength(1);
  });

  it("rejects traversal-shaped ids", () => {
    const dir = makeRepo();
    expect(() => rollbackToCheckpoint(dir, "../../etc")).toThrow(/invalid checkpoint id/);
  });
});

describe("isWorktreeDirty / listCheckpoints", () => {
  it("reports dirty state and lists checkpoints oldest first", () => {
    const dir = makeRepo();
    expect(isWorktreeDirty(dir)).toBe(false);
    const first = createCheckpoint(dir, "first");
    writeFileSync(join(dir, "extra.txt"), "x\n");
    const second = createCheckpoint(dir, "second");

    const entries = listCheckpoints(dir);
    // Both checkpoints can land in the same second (creatordate has second
    // granularity), so compare as a set; order is verified by --sort=creatordate.
    expect([...entries.map((e) => e.id)].sort()).toEqual([first, second].sort());

    // Snapshotting does not commit anything: extra.txt is still untracked
    // relative to HEAD even though the second checkpoint captured it.
    expect(isWorktreeDirty(dir)).toBe(true);
  });
});

describe("snapshots seeded from the real index", () => {
  function checkpointFiles(cwd: string, id: string): string[] {
    return git(cwd, ["ls-tree", "-r", "--name-only", id]).split("\n");
  }

  it("keeps a tracked file that matches .gitignore through a rollback", () => {
    const dir = makeRepo();
    writeFileSync(join(dir, "ignored.txt"), "tracked v1\n");
    git(dir, ["add", "-f", "ignored.txt"]);
    commit(dir, "track ignored.txt");

    const id = createCheckpoint(dir, "before build");
    expect(checkpointFiles(dir, id)).toContain("ignored.txt");

    // The run rebuilds the tracked file and breaks a source file.
    writeFileSync(join(dir, "ignored.txt"), "rebuilt\n");
    writeFileSync(join(dir, "base.txt"), "v2-broken\n");
    rollbackToCheckpoint(dir, id, true);

    expect(readFileSync(join(dir, "ignored.txt"), "utf8")).toBe("tracked v1\n");
    expect(readFileSync(join(dir, "base.txt"), "utf8")).toBe("v1\n");
    expect(git(dir, ["status", "--porcelain"])).toBe("");
  });

  it("keeps a tracked file that matches .git/info/exclude, and still leaves out untracked ignored files", () => {
    const dir = makeRepo();
    writeFileSync(join(dir, "settings.local.json"), "{}\n");
    git(dir, ["add", "settings.local.json"]);
    commit(dir, "track settings.local.json");
    mkdirSync(join(dir, ".git", "info"), { recursive: true });
    appendFileSync(join(dir, ".git", "info", "exclude"), "*.local.json\n");
    writeFileSync(join(dir, "scratch.local.json"), "untracked\n");

    const id = createCheckpoint(dir, "before");
    expect(checkpointFiles(dir, id)).toContain("settings.local.json");
    expect(checkpointFiles(dir, id)).not.toContain("scratch.local.json");

    rmSync(join(dir, "settings.local.json"));
    rollbackToCheckpoint(dir, id, true);

    expect(readFileSync(join(dir, "settings.local.json"), "utf8")).toBe("{}\n");
    expect(readFileSync(join(dir, "scratch.local.json"), "utf8")).toBe("untracked\n");
    expect(git(dir, ["status", "--porcelain"])).toBe("");
  });

  it("reads a linked worktree's own index", () => {
    const dir = makeRepo();
    const parent = mkdtempSync(join(tmpdir(), "omc-checkpoint-wt-"));
    tempDirs.push(parent);
    const worktree = join(parent, "wt");
    git(dir, ["worktree", "add", "-q", "--detach", worktree]);
    // Tracked only in the linked worktree: the main worktree's index lacks it.
    writeFileSync(join(worktree, "ignored.txt"), "tracked v1\n");
    git(worktree, ["add", "-f", "ignored.txt"]);
    commit(worktree, "track ignored.txt in the linked worktree");

    const id = createCheckpoint(worktree, "before build");
    expect(checkpointFiles(worktree, id)).toContain("ignored.txt");

    writeFileSync(join(worktree, "ignored.txt"), "rebuilt\n");
    rollbackToCheckpoint(worktree, id, true);

    expect(readFileSync(join(worktree, "ignored.txt"), "utf8")).toBe("tracked v1\n");
    expect(git(worktree, ["status", "--porcelain"])).toBe("");
  });

  it("keeps the executable bit and symlinks when core.fileMode and core.symlinks are off", () => {
    const dir = makeRepo();
    git(dir, ["config", "core.fileMode", "false"]);
    git(dir, ["config", "core.symlinks", "false"]);
    writeFileSync(join(dir, "run.sh"), "#!/bin/sh\n");
    git(dir, ["add", "run.sh"]);
    git(dir, ["update-index", "--chmod=+x", "run.sh"]);
    // Without core.symlinks, a symlink is checked out as a file holding its target.
    writeFileSync(join(dir, "link"), "base.txt");
    const blob = git(dir, ["hash-object", "-w", "link"]);
    git(dir, ["update-index", "--add", "--cacheinfo", `120000,${blob},link`]);
    commit(dir, "add run.sh and link");

    const id = createCheckpoint(dir, "before");
    const tree = git(dir, ["ls-tree", id]);
    expect(tree).toMatch(/^100755 blob [0-9a-f]+\trun\.sh$/m);
    expect(tree).toMatch(/^120000 blob [0-9a-f]+\tlink$/m);

    writeFileSync(join(dir, "base.txt"), "v2-broken\n");
    rollbackToCheckpoint(dir, id, true);

    expect(git(dir, ["status", "--porcelain"])).toBe("");
  });

  it.skipIf(process.platform === "win32")("reads exclusion names literally under any inherited pathspec environment", () => {
    const dir = makeRepo();
    mkdirSync(join(dir, "leave-out"));
    writeFileSync(join(dir, "leave-out", "private.txt"), "private\n");
    git(dir, ["add", "leave-out"]);
    commit(dir, "add excluded tracked path");
    writeFileSync(join(dir, "a*b"), "pattern\n");
    writeFileSync(join(dir, "aXb"), "kept\n");
    writeFileSync(join(dir, "Secret.txt"), "kept\n");
    for (const name of ["GIT_LITERAL_PATHSPECS", "GIT_GLOB_PATHSPECS", "GIT_NOGLOB_PATHSPECS", "GIT_ICASE_PATHSPECS"]) {
      const previous = process.env[name];
      process.env[name] = "1";
      try {
        const id = createCheckpoint(dir, `inherited ${name}`, { exclude: ["leave-out", "a*b", "secret.txt"] });
        const files = checkpointFiles(dir, id);
        expect(files).toContain("base.txt");
        expect(files).toContain("aXb");
        expect(files).toContain("Secret.txt");
        expect(files).not.toContain("leave-out/private.txt");
        expect(files).not.toContain("a*b");
      } finally {
        if (previous === undefined) delete process.env[name];
        else process.env[name] = previous;
      }
    }
  });

  it.skipIf(process.platform === "win32")("leaves out an excluded path that the ignore rules cover under any inherited pathspec environment", () => {
    const dir = makeRepo();
    // makeRepo ignores ignored.txt: the exclusion names a path that `git check-ignore` already covers.
    writeFileSync(join(dir, "ignored.txt"), "ignored\n");
    writeFileSync(join(dir, "base.txt"), "v2\n");
    for (const name of ["GIT_LITERAL_PATHSPECS", "GIT_GLOB_PATHSPECS", "GIT_NOGLOB_PATHSPECS", "GIT_ICASE_PATHSPECS"]) {
      const previous = process.env[name];
      process.env[name] = "1";
      try {
        const id = createCheckpoint(dir, `ignored exclusion under ${name}`, { exclude: ["ignored.txt"] });
        const files = checkpointFiles(dir, id);
        expect(files).toContain("base.txt");
        expect(files).not.toContain("ignored.txt");
      } finally {
        if (previous === undefined) delete process.env[name];
        else process.env[name] = previous;
      }
    }
  });

  it("keeps a submodule that is not checked out", () => {
    const dir = makeRepo();
    // As after a clone without --recurse-submodules: a gitlink and an empty directory.
    mkdirSync(join(dir, "sub"));
    const head = git(dir, ["rev-parse", "HEAD"]);
    git(dir, ["update-index", "--add", "--cacheinfo", `160000,${head},sub`]);
    commit(dir, "add sub");

    const id = createCheckpoint(dir, "before");
    expect(git(dir, ["ls-tree", id, "sub"])).toMatch(/^160000 commit [0-9a-f]+\tsub$/);

    writeFileSync(join(dir, "base.txt"), "v2-broken\n");
    rollbackToCheckpoint(dir, id, true);

    expect(existsSync(join(dir, "sub"))).toBe(true);
    expect(git(dir, ["status", "--porcelain"])).toBe("");
  });

  it("snapshots a conflicted merge as the worktree has it", () => {
    const dir = makeRepo();
    git(dir, ["checkout", "-q", "-b", "other"]);
    writeFileSync(join(dir, "base.txt"), "other\n");
    git(dir, ["add", "base.txt"]);
    commit(dir, "other");
    git(dir, ["checkout", "-q", "-"]);
    writeFileSync(join(dir, "base.txt"), "mine\n");
    git(dir, ["add", "base.txt"]);
    commit(dir, "mine");
    expect(() => git(dir, ["-c", "user.name=t", "-c", "user.email=t@t", "merge", "-q", "other"])).toThrow();
    expect(git(dir, ["status", "--porcelain"])).toBe("UU base.txt");

    const id = createCheckpoint(dir, "mid-merge");
    expect(git(dir, ["show", `${id}:base.txt`])).toContain("<<<<<<<");
  });

  it("snapshots a repository with no commits and no index", () => {
    const dir = mkdtempSync(join(tmpdir(), "omc-checkpoint-"));
    tempDirs.push(dir);
    git(dir, ["init", "-q"]);
    git(dir, ["config", "core.autocrlf", "false"]);
    writeFileSync(join(dir, "a.txt"), "a\n");

    const id = createCheckpoint(dir, "first");
    expect(checkpointFiles(dir, id)).toEqual(["a.txt"]);
  });
});

describe("turn lookup", () => {
  it("refuses a turn that two sessions have, lists them, and picks one with the session option", () => {
    const dir = makeRepo();
    writeFileSync(join(dir, "base.txt"), "v2\n");
    const a = recordTurnPoint(dir, "sA", 1, "auto t1 sA/main: a");
    writeFileSync(join(dir, "base.txt"), "v3\n");
    const b = recordTurnPoint(dir, "sB", 1, "auto t1 sB/main: b");

    expect(() => checkpointIdForTurn(dir, 1)).toThrow(/exists in 2 sessions/);
    expect(checkpointIdForTurn(dir, 1, { session: "sA" })).toBe(a);
    expect(checkpointIdForTurn(dir, 1, { session: "sB" })).toBe(b);
  });
});

describe("diffCheckpoint", () => {
  it("lists modified and new paths relative to the checkpoint", () => {
    const dir = makeRepo();
    writeFileSync(join(dir, "a.txt"), "v1\n");
    git(dir, ["add", "a.txt"]);
    commit(dir, "add a");
    const id = createCheckpoint(dir, "P");

    writeFileSync(join(dir, "a.txt"), "v2\n");
    writeFileSync(join(dir, "b.txt"), "new\n");

    const paths = diffCheckpoint(dir, id).map((entry) => entry.path);
    expect(paths).toEqual(expect.arrayContaining(["a.txt", "b.txt"]));
    expect(paths).not.toContain("base.txt");
  });

  it("detects a same-size edit made in the same second as the checkpoint", () => {
    const dir = makeRepo();
    const second = 1_700_000_000;
    writeFileSync(join(dir, "a.txt"), "v1\n");
    utimesSync(join(dir, "a.txt"), second, second);
    git(dir, ["add", "a.txt"]);
    commit(dir, "add a");
    const id = createCheckpoint(dir, "P");
    // The checkpoint was taken in the same second as the file's cached mtime.
    utimesSync(checkpointIndex(dir), second, second);
    writeFileSync(join(dir, "a.txt"), "v2\n");
    utimesSync(join(dir, "a.txt"), second, second);

    expect(diffCheckpoint(dir, id).map((entry) => entry.path)).toContain("a.txt");
  });

  it("leaves a secret that the manual point holds out of the diff while it is unchanged on disk", () => {
    const dir = makeRepo();
    writeFileSync(join(dir, "credentials.json"), '{"token":"t0p-secret"}\n');
    const id = createCheckpoint(dir, "P");

    expect(diffCheckpoint(dir, id)).toEqual([]);
  });

  it("reports a secret that the manual point holds as D once it is deleted", () => {
    const dir = makeRepo();
    writeFileSync(join(dir, "credentials.json"), '{"token":"t0p-secret"}\n');
    const id = createCheckpoint(dir, "P");

    rmSync(join(dir, "credentials.json"));
    expect(diffCheckpoint(dir, id)).toEqual([{ status: "D", path: "credentials.json" }]);
  });

  it("reports a secret that the manual point holds as M once its content changes, without writing the new content", () => {
    const dir = makeRepo();
    writeFileSync(join(dir, "credentials.json"), '{"token":"t0p-secret"}\n');
    const id = createCheckpoint(dir, "P");

    writeFileSync(join(dir, "credentials.json"), '{"token":"n3w-secret"}\n');
    expect(diffCheckpoint(dir, id)).toEqual([{ status: "M", path: "credentials.json" }]);
    expect(objectStore(dir)).not.toContain("n3w-secret");
  });

  it("compares a secret link that the manual point holds by its target", () => {
    const dir = makeRepo();
    symlinkSync("target-one", join(dir, "api.key"));
    const id = createCheckpoint(dir, "P");
    expect(diffCheckpoint(dir, id)).toEqual([]);

    rmSync(join(dir, "api.key"));
    symlinkSync("target-two", join(dir, "api.key"));
    expect(diffCheckpoint(dir, id)).toEqual([{ status: "M", path: "api.key" }]);
    expect(objectStore(dir)).not.toContain("target-two");
  });

  it("still reports a deleted ordinary untracked file as D", () => {
    const dir = makeRepo();
    writeFileSync(join(dir, "plain.txt"), "plain\n");
    const id = createCheckpoint(dir, "P");

    rmSync(join(dir, "plain.txt"));
    expect(diffCheckpoint(dir, id)).toEqual([{ status: "D", path: "plain.txt" }]);
  });

  it("does not write an untracked secret into the object store", () => {
    const dir = makeRepo();
    const id = createCheckpoint(dir, "P");
    writeFileSync(join(dir, "later.key"), "PRIVATE-KEY-BODY\n");

    expect(diffCheckpoint(dir, id)).toEqual([]);
    expect(objectStore(dir)).not.toContain("PRIVATE-KEY-BODY");
  });
});

describe("partial and full rollback with a pre-rollback point", () => {
  function setupTwoVersions(): { dir: string; id: string } {
    const dir = makeRepo();
    writeFileSync(join(dir, "a.txt"), "v1\n");
    git(dir, ["add", "a.txt"]);
    commit(dir, "add a");
    const id = createCheckpoint(dir, "P");
    writeFileSync(join(dir, "a.txt"), "v2\n");
    writeFileSync(join(dir, "b.txt"), "new\n");
    return { dir, id };
  }

  it("restores only the given path and keeps the other changes, without force", () => {
    const { dir, id } = setupTwoVersions();

    rollbackToCheckpoint(dir, id, false, { paths: ["a.txt"] });

    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("v1\n");
    expect(readFileSync(join(dir, "b.txt"), "utf8")).toBe("new\n");
  });

  it("full rollback removes later files, records pre-rollback, and that point restores the later state", () => {
    const { dir, id } = setupTwoVersions();

    rollbackToCheckpoint(dir, id, true);
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("v1\n");
    expect(existsSync(join(dir, "b.txt"))).toBe(false);

    const preRollback = listCheckpoints(dir).find((entry) => entry.label === `pre-rollback ${id}`);
    expect(preRollback).toBeDefined();
    rollbackToCheckpoint(dir, preRollback!.id, true);
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("v2\n");
    expect(readFileSync(join(dir, "b.txt"), "utf8")).toBe("new\n");
  });

  it("restores a same-size edit made in the same second and keeps it in the pre-rollback point", () => {
    const dir = makeRepo();
    const second = 1_700_000_000;
    writeFileSync(join(dir, "a.txt"), "v1\n");
    utimesSync(join(dir, "a.txt"), second, second);
    git(dir, ["add", "a.txt"]);
    commit(dir, "add a");
    const id = createCheckpoint(dir, "P");
    utimesSync(checkpointIndex(dir), second, second);
    // The real index was written in that second too, as it is when a file is staged and checkpointed in one second.
    utimesSync(join(dir, ".git", "index"), second, second);
    writeFileSync(join(dir, "a.txt"), "v2\n");
    utimesSync(join(dir, "a.txt"), second, second);

    rollbackToCheckpoint(dir, id, true);
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("v1\n");
    const preRollback = listCheckpoints(dir).find((entry) => entry.label === `pre-rollback ${id}`);
    expect(preRollback).toBeDefined();
    expect(git(dir, ["show", `${preRollback!.id}:a.txt`])).toBe("v2");
    rollbackToCheckpoint(dir, preRollback!.id, true);
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("v2\n");
  });
});

describe("pruneCheckpoints and checkpointIdForTurn", () => {
  it("removes the oldest auto checkpoints beyond keep and leaves other labels alone", () => {
    const dir = makeRepo();
    createCheckpoint(dir, "manual");
    for (let turn = 1; turn <= 3; turn++) {
      writeFileSync(join(dir, "base.txt"), `v${turn + 1}\n`);
      // Refs are ordered by commit time with one-second resolution: one second apart keeps the order of the turns.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1100);
      createCheckpoint(dir, `auto t${turn} main: task`);
    }

    const removed = pruneCheckpoints(dir, { prefix: "auto ", keep: 2, maxAgeMs: Number.MAX_SAFE_INTEGER });

    expect(removed).toBe(1);
    // The oldest auto checkpoint (t1) is the one removed; the newer two and the manual point stay.
    const labels = listCheckpoints(dir).map((entry) => entry.label);
    expect([...labels].sort()).toEqual(["auto t2 main: task", "auto t3 main: task", "manual"]);
  });

  it("takes an automatic point when the latest point is a manual one with the same tree", () => {
    const dir = makeRepo();
    writeFileSync(join(dir, "base.txt"), "v2\n");
    createCheckpoint(dir, "auto t1 main: task");
    writeFileSync(join(dir, "base.txt"), "v3\n");
    createCheckpoint(dir, "manual");

    createCheckpoint(dir, "auto t2 main: task");

    expect(listCheckpoints(dir).map((entry) => entry.label)).toContain("auto t2 main: task");
  });

  it("removes auto checkpoints older than maxAgeMs, but keeps the newest", async () => {
    const dir = makeRepo();
    createCheckpoint(dir, "auto t1 main: task");
    // Second-resolution dates: wait so the two points are told apart by age order.
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const newest = createCheckpoint(dir, "auto t2 main: task");
    const removed = pruneCheckpoints(dir, { prefix: "auto ", keep: 50, maxAgeMs: 0 });
    expect(removed).toBe(1);
    expect(listCheckpoints(dir).map((entry) => entry.id)).toEqual([newest]);
  });

  it("finds a checkpoint of a turn by its label, and fails when the turn has none", () => {
    const dir = makeRepo();
    const id = recordTurnPoint(dir, "s1", 2, "auto t2 s1/main: task");
    expect(checkpointIdForTurn(dir, 2)).toBe(id);
    expect(() => checkpointIdForTurn(dir, 9)).toThrow(CheckpointError);
  });

  it("refuses a turn that two sessions have, lists them, and picks one with the session option", async () => {
    const dir = makeRepo();
    const older = recordTurnPoint(dir, "s-old", 1, "auto t1 s-old/main: task");
    writeFileSync(join(dir, "base.txt"), "v2\n");
    // Dates are second-resolution: wait so the listing is told apart by age, oldest first.
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const newer = recordTurnPoint(dir, "s-new", 1, "auto t1 s-new/main: task");

    expect(() => checkpointIdForTurn(dir, 1)).toThrow(/--session[\s\S]*s-old[\s\S]*s-new/);
    expect(checkpointIdForTurn(dir, 1, { session: "s-new" })).toBe(newer);
    expect(checkpointIdForTurn(dir, 1, { session: "s-old" })).toBe(older);
  });

  /** Runs `run` with the given environment variables set, and restores the previous values afterwards. */
  function withEnv(values: Record<string, string>, run: () => void): void {
    const previous = Object.fromEntries(Object.keys(values).map((name) => [name, process.env[name]]));
    Object.assign(process.env, values);
    try {
      run();
    } finally {
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  }

  it("writes a new turn point for an unchanged tree when the session's newest point is older than the age limit", () => {
    const dir = makeRepo();
    writeFileSync(join(dir, "base.txt"), "v2\n");
    const older = recordTurnPoint(dir, "s1", 1, "auto t1 s1/main: task");
    // Dates have one-second resolution: wait so the older point is past a zero age limit.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1100);

    let newer = "";
    withEnv({ OMC_AUTO_CHECKPOINT_DAYS: "0" }, () => {
      newer = recordTurnPoint(dir, "s1", 2, "auto t2 s1/main: task");
    });
    expect(newer).not.toBe(older);
    expect(checkpointIdForTurn(dir, 2)).toBe(newer);

    // The alias of turn 2 names the point that is kept: the older point is the one removed.
    expect(pruneCheckpoints(dir, { prefix: "auto ", keep: 50, maxAgeMs: 0 })).toBe(1);
    expect(checkpointIdForTurn(dir, 2)).toBe(newer);
    expect(listCheckpoints(dir).map((entry) => entry.label)).toEqual(["auto t2 s1/main: task"]);
  });

  it("writes a new turn point for an unchanged tree when the session's newest point is outside the newer half of the kept points", () => {
    const dir = makeRepo();
    writeFileSync(join(dir, "base.txt"), "v2\n");
    const first = recordTurnPoint(dir, "s1", 1, "auto t1 s1/main: task");
    writeFileSync(join(dir, "base.txt"), "v3\n");
    // Dates have one-second resolution: wait so the points are told apart by age order.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1100);
    recordTurnPoint(dir, "s2", 1, "auto t1 s2/main: task");
    writeFileSync(join(dir, "base.txt"), "v2\n");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1100);
    recordTurnPoint(dir, "s3", 1, "auto t1 s3/main: task");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1100);

    // The tree is the one of `first`, but with 2 kept points only the newest of the three is in the newer half.
    let second = "";
    withEnv({ OMC_AUTO_CHECKPOINT_KEEP: "2" }, () => {
      second = recordTurnPoint(dir, "s1", 2, "auto t2 s1/main: task");
    });
    expect(second).not.toBe(first);
    expect(checkpointIdForTurn(dir, 2)).toBe(second);

    // The alias of turn 2 still names an existing point after pruning: the point it names is the newest and is kept.
    expect(pruneCheckpoints(dir, { prefix: "auto ", keep: 2, maxAgeMs: Number.MAX_SAFE_INTEGER })).toBe(2);
    expect(checkpointIdForTurn(dir, 2)).toBe(second);
    expect(listCheckpoints(dir).map((entry) => entry.label)).toEqual(["auto t1 s3/main: task", "auto t2 s1/main: task"]);
  });
});

describe("rollback of .omc files and of paths", () => {
  it("keeps tracked .omc files through a full rollback", () => {
    const dir = makeRepo();
    mkdirSync(join(dir, ".omc"));
    writeFileSync(join(dir, ".omc", "notes.md"), "kept\n");
    git(dir, ["add", "-f", ".omc/notes.md"]);
    commit(dir, "track .omc notes");
    const id = createCheckpoint(dir, "before changes");
    writeFileSync(join(dir, ".omc", "notes.md"), "edited\n");

    rollbackToCheckpoint(dir, id, true);

    expect(readFileSync(join(dir, ".omc", "notes.md"), "utf8")).toBe("edited\n");
    expect(git(dir, ["ls-files", ".omc"])).toBe(".omc/notes.md");
  });

  it("restores a path given relative to the current directory and removes a path the checkpoint does not hold", () => {
    const dir = makeRepo();
    mkdirSync(join(dir, "pkg"));
    writeFileSync(join(dir, "pkg", "a.txt"), "v1\n");
    git(dir, ["add", "."]);
    commit(dir, "add pkg");
    const id = createCheckpoint(dir, "before changes");
    writeFileSync(join(dir, "pkg", "a.txt"), "v2\n");
    writeFileSync(join(dir, "pkg", "new.txt"), "new\n");

    rollbackToCheckpoint(join(dir, "pkg"), id, false, { paths: ["a.txt", "new.txt"] });

    expect(readFileSync(join(dir, "pkg", "a.txt"), "utf8")).toBe("v1\n");
    expect(existsSync(join(dir, "pkg", "new.txt"))).toBe(false);
  });

  it("keeps the tracked .omc files of a directory that a path rollback restores", () => {
    const dir = makeRepo();
    mkdirSync(join(dir, "pkg", ".omc", "skills"), { recursive: true });
    writeFileSync(join(dir, "pkg", "a.txt"), "v1\n");
    writeFileSync(join(dir, "pkg", ".omc", "skills", "x.md"), "kept\n");
    git(dir, ["add", "-f", "pkg"]);
    commit(dir, "add pkg with tracked .omc");
    const id = createCheckpoint(dir, "before changes");
    writeFileSync(join(dir, "pkg", "a.txt"), "v2\n");
    writeFileSync(join(dir, "pkg", ".omc", "skills", "x.md"), "edited\n");

    rollbackToCheckpoint(dir, id, false, { paths: ["pkg"] });

    expect(readFileSync(join(dir, "pkg", "a.txt"), "utf8")).toBe("v1\n");
    expect(readFileSync(join(dir, "pkg", ".omc", "skills", "x.md"), "utf8")).toBe("edited\n");
    expect(git(dir, ["ls-files", "pkg/.omc"])).toBe("pkg/.omc/skills/x.md");
  });

  it("removes no ignored, nested, linked, .git or .omc path when a path rollback names it", () => {
    const dir = makeRepo();
    writeFileSync(join(dir, "ignored.txt"), "ignored before\n");
    git(dir, ["init", "-q", "nested"]);
    git(join(dir, "nested"), ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-q", "-m", "nested"]);
    writeFileSync(join(dir, "nested", "work.txt"), "nested work\n");
    const outside = mkdtempSync(join(tmpdir(), "omc-checkpoint-outside-"));
    tempDirs.push(outside);
    writeFileSync(join(outside, "victim.txt"), "outside\n");
    symlinkSync(outside, join(dir, "link"));
    const id = createCheckpoint(dir, "before changes");
    writeFileSync(join(dir, "ignored.txt"), "agent overwrite\n");

    for (const path of ["ignored.txt", "nested", "link/victim.txt", ".git"]) {
      expect(() => rollbackToCheckpoint(dir, id, false, { paths: [path] })).toThrow(CheckpointError);
    }

    expect(readFileSync(join(dir, "ignored.txt"), "utf8")).toBe("agent overwrite\n");
    expect(readFileSync(join(dir, "nested", "work.txt"), "utf8")).toBe("nested work\n");
    expect(existsSync(join(dir, "nested", ".git"))).toBe(true);
    expect(readFileSync(join(outside, "victim.txt"), "utf8")).toBe("outside\n");
    expect(existsSync(join(dir, "link"))).toBe(true);
    expect(existsSync(join(dir, ".git"))).toBe(true);
  });

  it("does not write through a link the checkpoint holds once a directory with a copy stands in its place", () => {
    const dir = makeRepo();
    const outside = mkdtempSync(join(tmpdir(), "omc-checkpoint-outside-"));
    tempDirs.push(outside);
    writeFileSync(join(outside, "victim.txt"), "outside\n");
    symlinkSync(outside, join(dir, "link"));
    const id = createCheckpoint(dir, "before changes");
    rmSync(join(dir, "link"));
    mkdirSync(join(dir, "link"));
    writeFileSync(join(dir, "link", "victim.txt"), "copy\n");

    rollbackToCheckpoint(dir, id, false, { paths: ["link"] });

    expect(readFileSync(join(outside, "victim.txt"), "utf8")).toBe("outside\n");
    expect(lstatSync(join(dir, "link")).isSymbolicLink()).toBe(true);
  });

  it("refuses to overwrite an ignored file that differs from the checkpoint and leaves it unchanged", () => {
    const dir = makeRepo();
    writeFileSync(join(dir, ".env"), "TOKEN=old\n");
    const id = createCheckpoint(dir, "before changes");
    appendFileSync(join(dir, ".gitignore"), ".env\n");
    writeFileSync(join(dir, ".env"), "TOKEN=real\n");

    expect(() => rollbackToCheckpoint(dir, id, false, { paths: [".env"] })).toThrow(CheckpointError);

    expect(readFileSync(join(dir, ".env"), "utf8")).toBe("TOKEN=real\n");
  });

  it("refuses a file replaced by a directory that holds an ignored file and leaves the directory unchanged", () => {
    const dir = makeRepo();
    appendFileSync(join(dir, ".gitignore"), "secret\n");
    writeFileSync(join(dir, "a"), "file\n");
    const id = createCheckpoint(dir, "before changes");
    rmSync(join(dir, "a"));
    mkdirSync(join(dir, "a"));
    writeFileSync(join(dir, "a", "secret"), "keep\n");

    expect(() => rollbackToCheckpoint(dir, id, false, { paths: ["a"] })).toThrow(CheckpointError);

    expect(readFileSync(join(dir, "a", "secret"), "utf8")).toBe("keep\n");
  });

  it("restores a path while an ignored file lies next to it, and leaves the ignored file alone", () => {
    const dir = makeRepo();
    writeFileSync(join(dir, "ignored.txt"), "before\n");
    const id = createCheckpoint(dir, "before changes");
    writeFileSync(join(dir, "base.txt"), "v2\n");
    writeFileSync(join(dir, "ignored.txt"), "after\n");

    rollbackToCheckpoint(dir, id, false, { paths: ["base.txt"] });

    expect(readFileSync(join(dir, "base.txt"), "utf8")).toBe("v1\n");
    expect(readFileSync(join(dir, "ignored.txt"), "utf8")).toBe("after\n");
  });

  it("changes nothing and writes no point when one of two paths is refused", () => {
    const dir = makeRepo();
    appendFileSync(join(dir, ".gitignore"), "secret\n");
    writeFileSync(join(dir, "a"), "file\n");
    const id = createCheckpoint(dir, "before changes");
    writeFileSync(join(dir, "base.txt"), "v2\n");
    rmSync(join(dir, "a"));
    mkdirSync(join(dir, "a"));
    writeFileSync(join(dir, "a", "secret"), "keep\n");
    const points = listCheckpoints(dir).length;

    expect(() => rollbackToCheckpoint(dir, id, false, { paths: ["base.txt", "a"] })).toThrow(CheckpointError);

    expect(readFileSync(join(dir, "base.txt"), "utf8")).toBe("v2\n");
    expect(readFileSync(join(dir, "a", "secret"), "utf8")).toBe("keep\n");
    expect(listCheckpoints(dir)).toHaveLength(points);
  });

  it("swaps a file for a directory and back when the paths hold only snapshot files", () => {
    const dir = makeRepo();
    writeFileSync(join(dir, "a"), "file\n");
    const fileId = createCheckpoint(dir, "file");
    rmSync(join(dir, "a"));
    mkdirSync(join(dir, "a"));
    writeFileSync(join(dir, "a", "new.txt"), "new\n");

    rollbackToCheckpoint(dir, fileId, false, { paths: ["a"] });

    expect(lstatSync(join(dir, "a")).isFile()).toBe(true);
    expect(readFileSync(join(dir, "a"), "utf8")).toBe("file\n");

    const other = makeRepo();
    mkdirSync(join(other, "a"));
    writeFileSync(join(other, "a", "x.txt"), "x\n");
    const dirId = createCheckpoint(other, "directory");
    rmSync(join(other, "a"), { recursive: true });
    writeFileSync(join(other, "a"), "file\n");

    rollbackToCheckpoint(other, dirId, false, { paths: ["a"] });

    expect(readFileSync(join(other, "a", "x.txt"), "utf8")).toBe("x\n");
  });

  it("refuses the whole repository for --path . and reads a glob path literally", () => {
    const dir = makeRepo();
    const id = createCheckpoint(dir, "before changes");

    expect(() => rollbackToCheckpoint(dir, id, false, { paths: ["."] })).toThrow(/whole repository/);
    expect(() => rollbackToCheckpoint(dir, id, false, { paths: ["*"] })).toThrow(/neither the checkpoint nor the worktree snapshot/);
    expect(git(dir, ["ls-files", "base.txt"])).toBe("base.txt");
  });

  (process.platform === "linux" ? it : it.skip)("refuses a path rollback over a name that is not valid UTF-8, and changes nothing", () => {
    const dir = makeRepo();
    mkdirSync(join(dir, "conf"));
    // The byte 0xFF is not UTF-8, so the file is created through a Buffer path.
    const name = Buffer.concat([Buffer.from(join(dir, "conf", "klucz")), Buffer.from([0xff])]);
    writeFileSync(name, "checkpointed\n");
    const id = createCheckpoint(dir, "before changes");
    appendFileSync(join(dir, ".gitignore"), "conf/\n");
    writeFileSync(name, "ignored work\n");

    expect(() => rollbackToCheckpoint(dir, id, false, { paths: ["conf"] })).toThrow(CheckpointError);

    expect(readFileSync(name, "utf8")).toBe("ignored work\n");
  });

  it("restores a path that holds an initialized submodule and leaves the submodule intact", () => {
    const dir = makeRepo();
    const lib = mkdtempSync(join(tmpdir(), "omc-checkpoint-submodule-"));
    tempDirs.push(lib);
    git(lib, ["init", "-q"]);
    writeFileSync(join(lib, "lib.txt"), "lib\n");
    git(lib, ["add", "."]);
    commit(lib, "lib");
    mkdirSync(join(dir, "vendor"));
    writeFileSync(join(dir, "vendor", "own.txt"), "v1\n");
    git(dir, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", lib, "vendor/lib"]);
    git(dir, ["add", "vendor/own.txt"]);
    commit(dir, "add a submodule and a file beside it");
    const id = createCheckpoint(dir, "before changes");
    writeFileSync(join(dir, "vendor", "own.txt"), "v2\n");
    // A change inside the submodule, with submodule.recurse=true: the restore must not recurse into the submodule.
    writeFileSync(join(dir, "vendor", "lib", "lib.txt"), "lib changed\n");
    git(dir, ["config", "submodule.recurse", "true"]);

    rollbackToCheckpoint(dir, id, false, { paths: ["vendor"] });

    expect(readFileSync(join(dir, "vendor", "own.txt"), "utf8")).toBe("v1\n");
    expect(existsSync(join(dir, "vendor", "lib", "lib.txt"))).toBe(true);
    expect(readFileSync(join(dir, "vendor", "lib", "lib.txt"), "utf8")).toBe("lib changed\n");
  });

  it("refuses a path under an ignored link to a directory outside the repository, and leaves the link and its target alone", () => {
    const dir = makeRepo();
    mkdirSync(join(dir, "d"));
    writeFileSync(join(dir, "d", "x"), "x\n");
    const id = createCheckpoint(dir, "before changes");
    appendFileSync(join(dir, ".gitignore"), "d\n");
    rmSync(join(dir, "d"), { recursive: true });
    const outside = mkdtempSync(join(tmpdir(), "omc-checkpoint-outside-"));
    tempDirs.push(outside);
    writeFileSync(join(outside, "x"), "outside\n");
    symlinkSync(outside, join(dir, "d"));

    expect(() => rollbackToCheckpoint(dir, id, false, { paths: ["d/x"] })).toThrow(CheckpointError);

    expect(lstatSync(join(dir, "d")).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(outside, "x"), "utf8")).toBe("outside\n");
  });

  it("refuses a path under a directory that became a repository after the checkpoint, and keeps the changed file", () => {
    const dir = makeRepo();
    mkdirSync(join(dir, "app"));
    writeFileSync(join(dir, "app", "f"), "v1\n");
    const id = createCheckpoint(dir, "before changes");
    git(join(dir, "app"), ["init", "-q"]);
    writeFileSync(join(dir, "app", "f"), "v2\n");

    expect(() => rollbackToCheckpoint(dir, id, false, { paths: ["app/f"] })).toThrow(CheckpointError);

    expect(readFileSync(join(dir, "app", "f"), "utf8")).toBe("v2\n");
    expect(existsSync(join(dir, "app", ".git"))).toBe(true);
  });
});

describe("snapshots of directories outside the tracked tree", () => {
  it("leaves out a repository inside an untracked directory, and keeps a directory whose .git git does not accept", () => {
    const dir = makeRepo();
    mkdirSync(join(dir, "vendor", "foo"), { recursive: true });
    git(join(dir, "vendor", "foo"), ["init", "-q"]);
    writeFileSync(join(dir, "vendor", "foo", "x.txt"), "x\n");
    mkdirSync(join(dir, "broken", ".git"), { recursive: true });
    writeFileSync(join(dir, "broken", "x.txt"), "kept\n");

    const id = createCheckpoint(dir, "nested in untracked parent");
    const files = git(dir, ["ls-tree", "-r", "--name-only", id]).split("\n");
    expect(files).toContain("broken/x.txt");
    expect(files.some((file) => file.startsWith("vendor/"))).toBe(false);

    rollbackToCheckpoint(dir, id, true);
    expect(existsSync(join(dir, "vendor", "foo", ".git"))).toBe(true);
  });
});

describe("OMC state directory in a snapshot that keeps it", () => {
  it("leaves the state entries of a sandbox snapshot out of the next snapshot taken from the same index", () => {
    const dir = makeRepo();
    mkdirSync(join(dir, ".omc"));
    writeFileSync(join(dir, ".omc", "notes.md"), "state\n");
    createCheckpoint(dir, "sandbox", { includeOmcState: true });

    const id = createCheckpoint(dir, "plain");

    expect(git(dir, ["ls-tree", "-r", "--name-only", id]).split("\n")).not.toContain(".omc/notes.md");
  });

  it("keeps a tracked state file that a sparse checkout leaves out of the working tree", () => {
    const dir = makeRepo();
    mkdirSync(join(dir, ".omc", "skills"), { recursive: true });
    writeFileSync(join(dir, ".omc", "skills", "README.md"), "committed\n");
    mkdirSync(join(dir, "sub"));
    writeFileSync(join(dir, "sub", "included.txt"), "in\n");
    git(dir, ["add", "."]);
    git(dir, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "add state and sub"]);
    git(dir, ["sparse-checkout", "init", "--cone"]);
    git(dir, ["sparse-checkout", "set", "sub"]);
    expect(existsSync(join(dir, ".omc", "skills", "README.md"))).toBe(false);

    const id = createCheckpoint(dir, "sparse state", { includeOmcState: true });

    expect(git(dir, ["show", `${id}:.omc/skills/README.md`])).toBe("committed");
    expect(git(dir, ["show", `${id}:sub/included.txt`])).toBe("in");
  });

  it("keeps an untracked state file that the ignore rules do not cover, and an automatic point leaves it out", () => {
    const dir = makeRepo();
    mkdirSync(join(dir, ".omc", "skills", "new"), { recursive: true });
    writeFileSync(join(dir, ".omc", "skills", "new", "SKILL.md"), "new skill\n");

    const automatic = createCheckpoint(dir, "automatic");
    expect(git(dir, ["ls-tree", "-r", "--name-only", automatic]).split("\n")).not.toContain(".omc/skills/new/SKILL.md");

    const id = createCheckpoint(dir, "with state", { includeOmcState: true });
    expect(git(dir, ["show", `${id}:.omc/skills/new/SKILL.md`])).toBe("new skill");
  });

  it("keeps the other files of a snapshot when a tracked state directory became a symbolic link", () => {
    const dir = makeRepo();
    mkdirSync(join(dir, ".omc", "skills"), { recursive: true });
    writeFileSync(join(dir, ".omc", "skills", "README.md"), "committed\n");
    git(dir, ["add", "."]);
    git(dir, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "track state"]);
    const outside = mkdtempSync(join(tmpdir(), "omc-checkpoint-outside-"));
    tempDirs.push(outside);
    rmSync(join(dir, ".omc"), { recursive: true, force: true });
    symlinkSync(outside, join(dir, ".omc"));

    const id = createCheckpoint(dir, "state link", { includeOmcState: true });

    expect(git(dir, ["show", `${id}:base.txt`])).toBe("v1");
  });

  it("refuses a full rollback where a checkpoint file would replace a repository that an ignore rule covers", () => {
    const dir = makeRepo();
    writeFileSync(join(dir, "lib"), "a plain file\n");
    const id = createCheckpoint(dir, "file at lib");
    rmSync(join(dir, "lib"), { force: true });
    appendFileSync(join(dir, ".gitignore"), "lib/\n");
    git(dir, ["init", "-q", "lib"]);
    writeFileSync(join(dir, "lib", "own.txt"), "own\n");

    expect(() => rollbackToCheckpoint(dir, id, true)).toThrow(/nested repository lib is in the way of checkpoint path lib/);
    expect(readFileSync(join(dir, "lib", "own.txt"), "utf8")).toBe("own\n");
    expect(listCheckpoints(dir)).toHaveLength(1);
  });

  it("refuses a full rollback where a checkpoint file would replace a directory holding an ignored repository", () => {
    const dir = makeRepo();
    writeFileSync(join(dir, "lib"), "a plain file\n");
    const id = createCheckpoint(dir, "file at lib");
    rmSync(join(dir, "lib"), { force: true });
    appendFileSync(join(dir, ".gitignore"), "lib/\n");
    mkdirSync(join(dir, "lib", "inner"), { recursive: true });
    git(join(dir, "lib", "inner"), ["init", "-q"]);
    writeFileSync(join(dir, "lib", "inner", "own.txt"), "own\n");

    expect(() => rollbackToCheckpoint(dir, id, true)).toThrow(
      /nested repository lib\/inner is in the way of checkpoint path lib/,
    );
    expect(readFileSync(join(dir, "lib", "inner", "own.txt"), "utf8")).toBe("own\n");
  });

  it("does not refuse a full rollback over a checkpoint gitlink, which names the repository already there", () => {
    const dir = makeRepo();
    mkdirSync(join(dir, "lib"));
    git(join(dir, "lib"), ["init", "-q"]);
    writeFileSync(join(dir, "lib", "lib.txt"), "lib\n");
    git(join(dir, "lib"), ["add", "."]);
    commit(join(dir, "lib"), "lib");
    const id = createCheckpoint(dir, "record lib", { nested: "record" });
    expect(git(dir, ["ls-tree", id, "lib"])).toContain("160000 commit");

    expect(() => rollbackToCheckpoint(dir, id, true)).not.toThrow();
    expect(existsSync(join(dir, "lib", ".git"))).toBe(true);
    expect(readFileSync(join(dir, "lib", "lib.txt"), "utf8")).toBe("lib\n");
  });

  it("does not refuse a full rollback over a tracked symbolic link to a sibling repository", () => {
    const dir = makeRepo();
    git(dir, ["init", "-q", "sibling"]);
    writeFileSync(join(dir, "sibling", "s.txt"), "s\n");
    git(join(dir, "sibling"), ["add", "."]);
    commit(join(dir, "sibling"), "sibling");
    symlinkSync("sibling", join(dir, "link"));
    git(dir, ["add", "link"]);
    commit(dir, "link to sibling");
    const id = createCheckpoint(dir, "link to sibling");
    expect(git(dir, ["ls-tree", id, "link"])).toContain("120000");

    expect(() => rollbackToCheckpoint(dir, id, true)).not.toThrow();
    expect(lstatSync(join(dir, "link")).isSymbolicLink()).toBe(true);
    expect(existsSync(join(dir, "sibling", ".git"))).toBe(true);
  });

  it("does not refuse a full rollback over a tracked symbolic link to a submodule", () => {
    const dir = makeRepo();
    mkdirSync(join(dir, "vendor", "sub"), { recursive: true });
    git(join(dir, "vendor", "sub"), ["init", "-q"]);
    writeFileSync(join(dir, "vendor", "sub", "s.txt"), "s\n");
    git(join(dir, "vendor", "sub"), ["add", "."]);
    commit(join(dir, "vendor", "sub"), "sub");
    git(dir, ["add", "vendor/sub"]);
    symlinkSync(join("vendor", "sub"), join(dir, "current"));
    git(dir, ["add", "current"]);
    commit(dir, "submodule and link");
    const id = createCheckpoint(dir, "link to submodule");
    expect(git(dir, ["ls-tree", id, "current"])).toContain("120000");
    expect(git(dir, ["ls-tree", id, "vendor/sub"])).toContain("160000 commit");

    expect(() => rollbackToCheckpoint(dir, id, true)).not.toThrow();
    expect(lstatSync(join(dir, "current")).isSymbolicLink()).toBe(true);
    expect(existsSync(join(dir, "vendor", "sub", ".git"))).toBe(true);
  });

  it("does not refuse a full rollback over a tracked symbolic link to the worktree root", () => {
    const dir = makeRepo();
    symlinkSync(".", join(dir, "dot"));
    git(dir, ["add", "dot"]);
    commit(dir, "dot link");
    const id = createCheckpoint(dir, "dot link");

    expect(() => rollbackToCheckpoint(dir, id, true)).not.toThrow();
    expect(lstatSync(join(dir, "dot")).isSymbolicLink()).toBe(true);
  });

  it("refuses a full rollback where a checkpoint gitlink lies in a repository, and writes nothing", () => {
    const dir = makeRepo();
    mkdirSync(join(dir, "vendor", "lib"), { recursive: true });
    git(join(dir, "vendor", "lib"), ["init", "-q"]);
    writeFileSync(join(dir, "vendor", "lib", "lib.txt"), "lib\n");
    git(join(dir, "vendor", "lib"), ["add", "."]);
    commit(join(dir, "vendor", "lib"), "lib");
    const id = createCheckpoint(dir, "record vendor lib", { nested: "record" });
    expect(git(dir, ["ls-tree", id, "vendor/lib"])).toContain("160000 commit");

    rmSync(join(dir, "vendor"), { recursive: true, force: true });
    mkdirSync(join(dir, "vendor"));
    git(join(dir, "vendor"), ["init", "-q"]);
    writeFileSync(join(dir, "vendor", "lib"), "own\n");

    expect(() => rollbackToCheckpoint(dir, id, true)).toThrow(
      /nested repository vendor is in the way of checkpoint path vendor\/lib/,
    );
    expect(readFileSync(join(dir, "vendor", "lib"), "utf8")).toBe("own\n");
    expect(existsSync(join(dir, "vendor", ".git"))).toBe(true);
    expect(listCheckpoints(dir)).toHaveLength(1);
  });
});

describe("shadow repositories of directories outside git", () => {
  /** Runs `run` with OMC_HOME pointed at a fresh state home, and restores the previous value afterwards. */
  function withStateHome(run: (stateHome: string) => void): void {
    const stateHome = mkdtempSync(join(tmpdir(), "omc-checkpoint-home-"));
    tempDirs.push(stateHome);
    const previous = process.env.OMC_HOME;
    process.env.OMC_HOME = stateHome;
    try {
      run(stateHome);
    } finally {
      if (previous === undefined) delete process.env.OMC_HOME;
      else process.env.OMC_HOME = previous;
    }
  }

  it("keeps the points of two directories under one .omc-workspace marker apart", () => {
    withStateHome(() => {
      const parent = mkdtempSync(join(tmpdir(), "omc-checkpoint-workspace-"));
      tempDirs.push(parent);
      writeFileSync(join(parent, ".omc-workspace"), "{}");
      const first = join(parent, "first");
      const second = join(parent, "second");
      mkdirSync(first);
      mkdirSync(second);
      createCheckpoint(first, "point of first", { shadowFallback: true });
      createCheckpoint(second, "point of second", { shadowFallback: true });

      expect(listCheckpoints(first, { shadowFallback: true }).map((entry) => entry.label)).toEqual(["point of first"]);
      expect(listCheckpoints(second, { shadowFallback: true }).map((entry) => entry.label)).toEqual(["point of second"]);
    });
  });

  it("keeps an object written just before a prune when the prune frees the shadow repository", () => {
    withStateHome((stateHome) => {
      const dir = mkdtempSync(join(tmpdir(), "omc-checkpoint-plain-"));
      tempDirs.push(dir);
      createCheckpoint(dir, "auto t1 s1/main: one", { shadowFallback: true });
      writeFileSync(join(dir, "f.txt"), "two\n");
      createCheckpoint(dir, "auto t2 s1/main: two", { shadowFallback: true });
      const [shadowName = ""] = readdirSync(join(stateHome, "state", "checkpoints"));
      const shadow = join(stateHome, "state", "checkpoints", shadowName);
      // An object another process has written but not referenced yet: the prune must keep it.
      const blob = execFileSync("git", ["--git-dir", shadow, "hash-object", "-w", "--stdin"], { input: "pending\n", encoding: "utf8" }).trim();

      expect(pruneCheckpoints(dir, { prefix: "auto ", keep: 1, maxAgeMs: Number.MAX_SAFE_INTEGER, shadowFallback: true })).toBe(1);
      expect(() => execFileSync("git", ["--git-dir", shadow, "cat-file", "-e", blob])).not.toThrow();
    });
  });
});

describe("background warm-up of the snapshot index", () => {
  it("takes over a stale warm-up lock, and leaves a live one to its warm-up", () => {
    const dir = makeRepo();
    const lock = `${checkpointIndex(dir)}.warmup.lock`;
    mkdirSync(lock);
    const stale = new Date(Date.now() - 10 * 60_000);
    utimesSync(lock, stale, stale);

    expect(warmSnapshotIndex(dir)).toBe("done");
    expect(existsSync(lock)).toBe(false);

    mkdirSync(lock);
    expect(warmSnapshotIndex(dir)).toBe("busy");
    rmSync(lock, { recursive: true, force: true });
  });

  /** The paths the snapshot index `name` of `dir` holds. */
  function indexPaths(dir: string, name: string): string[] {
    const index = join(dir, git(dir, ["rev-parse", "--git-path", name]));
    return execFileSync("git", ["ls-files"], { cwd: dir, encoding: "utf8", env: { ...process.env, GIT_INDEX_FILE: index } })
      .split("\n")
      .filter((path) => path !== "");
  }

  it("indexes the untracked files without a commit, a ref or a change to the real index", () => {
    const dir = makeRepo();
    writeFileSync(join(dir, "big.txt"), "x".repeat(2048));
    const before = git(dir, ["status", "--porcelain"]);

    expect(warmSnapshotIndex(dir)).toBe("done");
    expect(indexPaths(dir, "omc-checkpoint-index")).toContain("big.txt");
    expect(listCheckpoints(dir)).toHaveLength(0);
    expect(git(dir, ["status", "--porcelain"])).toBe(before);
  });

  it("reports busy while a fresh lock is held", () => {
    const dir = makeRepo();
    mkdirSync(`${checkpointIndex(dir)}.warmup.lock`);

    expect(warmSnapshotIndex(dir)).toBe("busy");
  });

  it("gives up after two warm-ups that leave no point, until a point is recorded", () => {
    const dir = makeRepo();
    const attemptsFile = `${checkpointIndex(dir)}.warmup.json`;
    writeFileSync(join(dir, "big.txt"), "x".repeat(2048));

    expect(warmSnapshotIndex(dir)).toBe("done");
    expect(warmSnapshotIndex(dir)).toBe("done");
    expect(warmSnapshotIndex(dir)).toBe("given-up");

    recordTurnPoint(dir, "sess1", 1, "auto t1 sess1/main: first");
    expect(existsSync(attemptsFile)).toBe(false);
    expect(warmSnapshotIndex(dir)).toBe("done");
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("counts the attempt and fails when a file cannot be read", () => {
    const dir = makeRepo();
    const locked = join(dir, "locked.txt");
    writeFileSync(locked, "secret\n");
    chmodSync(locked, 0);
    try {
      expect(() => warmSnapshotIndex(dir)).toThrow();
      expect(JSON.parse(readFileSync(`${checkpointIndex(dir)}.warmup.json`, "utf8")).attempts).toBe(1);
    } finally {
      chmodSync(locked, 0o644);
    }
  });

  it("keeps a file over the work point limit out of the work point index only", () => {
    const dir = makeRepo();
    writeFileSync(join(dir, "big.txt"), "x".repeat(100));
    expect(warmSnapshotIndex(dir)).toBe("done");

    expect(recordWorkPoint(dir, "work x", { maxFileBytes: 10 })).toEqual(["big.txt"]);
    expect(indexPaths(dir, "omc-checkpoint-index")).toContain("big.txt");
    expect(indexPaths(dir, "omc-checkpoint-index-work")).not.toContain("big.txt");
  });

  /** The blob the index `name` of `dir` holds for `path`. */
  function indexBlob(dir: string, name: string, path: string): string {
    const index = join(dir, git(dir, ["rev-parse", "--git-path", name]));
    return execFileSync("git", ["ls-files", "-s", "--", path], { cwd: dir, encoding: "utf8", env: { ...process.env, GIT_INDEX_FILE: index } }).split(" ")[1];
  }

  it("seeds the first work point index from the default one and leaves the default one as it is", () => {
    const dir = makeRepo();
    // Git trusts the stat data of an entry it has not seen change. With core.trustctime off, an entry whose content changed
    // at the same size and mtime keeps its old blob, so a seeded copy names "aaaa" where a fresh hash would name "bbbb".
    git(dir, ["config", "core.trustctime", "false"]);
    const past = new Date((Math.floor(Date.now() / 1000) - 60) * 1000);
    writeFileSync(join(dir, "stale.txt"), "aaaa");
    utimesSync(join(dir, "stale.txt"), past, past);
    const oldBlob = git(dir, ["hash-object", "stale.txt"]);
    recordTurnPoint(dir, "sess1", 1, "auto t1 sess1/main: first");
    const defaultIndex = readFileSync(checkpointIndex(dir));
    writeFileSync(join(dir, "stale.txt"), "bbbb");
    utimesSync(join(dir, "stale.txt"), past, past);

    expect(recordWorkPoint(dir, "work x", { maxFileBytes: 1000 })).toEqual([]);
    expect(indexBlob(dir, "omc-checkpoint-index-work", "stale.txt")).toBe(oldBlob);
    expect(readFileSync(checkpointIndex(dir))).toEqual(defaultIndex);
  });

  it("starts the first work point index from nothing when the default one is missing too", () => {
    const dir = makeRepo();
    writeFileSync(join(dir, "big.txt"), "x".repeat(100));

    expect(recordWorkPoint(dir, "work x", { maxFileBytes: 10 })).toEqual(["big.txt"]);
    expect(indexPaths(dir, "omc-checkpoint-index-work")).toContain("base.txt");
    expect(indexPaths(dir, "omc-checkpoint-index-work")).not.toContain("big.txt");
    expect(existsSync(checkpointIndex(dir))).toBe(false);
  });

  it("does not seed a turn point's index from the work point index", () => {
    const dir = makeRepo();
    writeFileSync(join(dir, "big.txt"), "x".repeat(100));
    expect(recordWorkPoint(dir, "work x", { maxFileBytes: 10 })).toEqual(["big.txt"]);

    recordTurnPoint(dir, "sess1", 1, "auto t1 sess1/main: first");
    expect(indexPaths(dir, "omc-checkpoint-index")).toContain("big.txt");
  });

  it("skips the warm-up where a local clean filter runs", () => {
    const dir = makeRepo();
    git(dir, ["config", "filter.x.clean", "cat"]);

    expect(warmSnapshotIndex(dir)).toBe("skipped");
  });
});
