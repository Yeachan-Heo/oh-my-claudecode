/**
 * Tests for the Hot Path Tracker scope-affinity ranking.
 */

import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { execFileSync } from "child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { getTopHotPaths, hotPathRootOf, hotPathScopeOf, trackAccess } from "../hot-path-tracker.js";
import { HotPath, ProjectMemoryContext } from "../types.js";

const NOW = Date.parse("2026-03-24T15:00:00Z");

function hotPath(path: string, accessCount: number): HotPath {
  return { path, accessCount, lastAccessed: NOW, type: "file" };
}

describe("getTopHotPaths scope affinity", () => {
  it("boosts a hot path inside the working scope when stored with Windows separators", () => {
    // trackAccess() stores hp.path from path.relative(), which returns backslash
    // separators on Windows (e.g. "src\\app\\index.ts"), while normalizeScopePath()
    // converts the working directory to forward slashes. Before the fix the two
    // never matched on Windows, so scope affinity scored 0 and the in-scope file
    // lost to a more-accessed out-of-scope file. Asserts on literal strings, so it
    // runs and guards on every OS (the separator normalization is a no-op on POSIX).
    const inScope = hotPath("src\\app\\index.ts", 3); // fewer accesses...
    const outOfScope = hotPath("docs\\guide.md", 5); // ...but more accesses

    const context: ProjectMemoryContext = {
      workingDirectory: "src/app",
      now: NOW,
    };

    const top = getTopHotPaths([outOfScope, inScope], 10, context);

    // With scope affinity working, the in-scope file outranks the more-accessed
    // out-of-scope file. Before the fix both scored 0 affinity, so the
    // out-of-scope file (higher access count) ranked first.
    expect(top[0].path).toBe("src\\app\\index.ts");
  });

  it("ranks identically whether the in-scope path uses POSIX or Windows separators", () => {
    const posix = getTopHotPaths(
      [hotPath("docs/guide.md", 5), hotPath("src/app/index.ts", 3)],
      10,
      { workingDirectory: "src/app", now: NOW },
    );
    const windows = getTopHotPaths(
      [hotPath("docs\\guide.md", 5), hotPath("src\\app\\index.ts", 3)],
      10,
      { workingDirectory: "src/app", now: NOW },
    );

    expect(posix[0].path).toBe("src/app/index.ts");
    expect(windows[0].path).toBe("src\\app\\index.ts");
  });
});

describe("trackAccess separator normalization", () => {
  it("stores hot paths with forward slashes when given Windows separators", () => {
    // A relative path with backslashes (as produced by path.relative() on
    // Windows) must be stored with forward slashes so the persisted data and
    // the scope-affinity comparison stay consistent across operating systems.
    // The input is not absolute, so this takes the same branch on every OS and
    // asserts deterministically.
    const result = trackAccess([], "src\\app\\index.ts", "/repo", "file");

    expect(result).toHaveLength(1);
    expect(result[0].path).toBe("src/app/index.ts");
  });
});

describe("hot paths follow the current work", () => {
  const HOUR = 60 * 60 * 1000;
  const DAY = 24 * HOUR;
  const ROOT = "/repo";

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function seed(count: number, accessCount: number, lastAccessed: number): HotPath[] {
    return Array.from({ length: count }, (_, i) => ({
      path: `src/old-${i}.ts`,
      accessCount,
      lastAccessed,
      type: "file" as const,
    }));
  }

  function workOn(hotPaths: HotPath[], files: string[], at: number, passes = 4): HotPath[] {
    vi.setSystemTime(at);
    for (let pass = 0; pass < passes; pass++) {
      for (const file of files) {
        hotPaths = trackAccess(hotPaths, `${ROOT}/${file}`, ROOT, "file");
      }
    }
    return hotPaths;
  }

  const topPaths = (hotPaths: HotPath[], now: number) =>
    getTopHotPaths(hotPaths, 3, { now }).map((hp) => hp.path).sort();

  it("keeps a newly touched file when the list is full of entries touched more often today", () => {
    const hotPaths = workOn(seed(50, 4, NOW), ["src/late.ts"], NOW, 1);

    expect(hotPaths).toHaveLength(50);
    expect(hotPaths.map((hp) => hp.path)).toContain("src/late.ts");
  });

  it("keeps every new file touched in the same millisecond on a full list", () => {
    const newArea = ["src/b/one.ts", "src/b/two.ts", "src/b/three.ts"];
    const hotPaths = workOn(seed(50, 1, NOW), newArea, NOW, 1);

    expect(hotPaths.map((hp) => hp.path)).toEqual(expect.arrayContaining(newArea));
  });

  it("lets several new files build up counts while the list is full of recent heavy entries", () => {
    const newArea = ["src/b/one.ts", "src/b/two.ts", "src/b/three.ts"];
    const hotPaths = workOn(seed(50, 56, NOW - 2 * DAY), newArea, NOW);

    const counts = newArea.map((file) => hotPaths.find((hp) => hp.path === file)?.accessCount);
    expect(counts).toEqual([4, 4, 4]);
  });

  it("keeps decaying a count that is touched every hour", () => {
    let hotPaths: HotPath[] = [];
    for (let hour = 0; hour < 24; hour++) {
      hotPaths = workOn(hotPaths, ["src/hourly.ts"], NOW + hour * HOUR, 1);
    }

    const expected = Array.from({ length: 24 }, (_, age) => 0.5 ** (age / 24)).reduce((a, b) => a + b);
    expect(hotPaths[0].accessCount).toBeCloseTo(expected, 6);
  });

  it("does not let one touch revive a count built weeks ago", () => {
    let hotPaths = seed(1, 1000, NOW - 30 * DAY);
    hotPaths = workOn(hotPaths, ["src/today.ts"], NOW, 8);
    hotPaths = workOn(hotPaths, ["src/old-0.ts"], NOW, 1);

    const [first] = getTopHotPaths(hotPaths, 1, { now: NOW });
    expect(first.path).toBe("src/today.ts");
  });

  it("shows the new work area within two days of switching from a heavily used one", () => {
    const oldArea = ["src/a/one.ts", "src/a/two.ts", "src/a/three.ts"];
    const newArea = ["src/b/one.ts", "src/b/two.ts", "src/b/three.ts"];
    let hotPaths: HotPath[] = [];
    for (let day = 0; day < 14; day++) {
      hotPaths = workOn(hotPaths, oldArea, NOW + day * DAY, 40);
    }
    for (let day = 14; day < 16; day++) {
      hotPaths = workOn(hotPaths, newArea, NOW + day * DAY, 40);
    }

    expect(topPaths(hotPaths, NOW + 16 * DAY)).toEqual([...newArea].sort());
  });
});

describe("hot paths of linked worktrees and symlinks", () => {
  let base: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;
  const itUnlessWindows = process.platform === "win32" ? it.skip : it;

  beforeEach(() => {
    base = realpathSync.native(mkdtempSync(join(tmpdir(), "hot-path-")));
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    mkdirSync(join(base, "home"));
    process.env.HOME = join(base, "home");
    process.env.USERPROFILE = join(base, "home");
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
  });

  function git(cwd: string, ...args: string[]): void {
    execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], { cwd, stdio: "ignore" });
  }

  function repoWithWorktree(): { repo: string; worktree: string } {
    const repo = join(base, "repo");
    mkdirSync(repo);
    git(repo, "init", "-q");
    git(repo, "commit", "-q", "--allow-empty", "-m", "init");
    mkdirSync(join(repo, "src"));
    const worktree = join(base, "worktree");
    git(repo, "worktree", "add", "-q", worktree, "-b", "feature");
    mkdirSync(join(worktree, "src"));
    return { repo, worktree };
  }

  it("counts the paths of a linked worktree from its own top level, and those of the main checkout from the project", () => {
    const { repo, worktree } = repoWithWorktree();
    expect(hotPathRootOf(repo, join(repo, "src"))).toBe(repo);
    const root = hotPathRootOf(repo, join(worktree, "src"));
    expect(root).toBe(worktree);
    expect(trackAccess([], join(worktree, "src", "app.ts"), root, "file").map((hp) => hp.path)).toEqual(["src/app.ts"]);
  });

  it("gives the entries of the working subdirectory of a linked worktree their scope bonus", () => {
    const { repo, worktree } = repoWithWorktree();
    mkdirSync(join(worktree, "docs"));
    const workingDirectory = join(worktree, "src");
    const root = hotPathRootOf(repo, workingDirectory);
    expect(hotPathScopeOf(repo, workingDirectory)).toBe("src");

    let hotPaths: HotPath[] = [];
    for (let i = 0; i < 5; i++) hotPaths = trackAccess(hotPaths, join(worktree, "docs", "guide.md"), root, "file");
    for (let i = 0; i < 3; i++) hotPaths = trackAccess(hotPaths, join(worktree, "src", "app.ts"), root, "file");

    const [first] = getTopHotPaths(hotPaths, 1, { workingDirectory: hotPathScopeOf(repo, workingDirectory), now: Date.now() });
    expect(first.path).toBe("src/app.ts");
  });

  it("counts the paths of a submodule checkout in a linked worktree of its superproject from that checkout, as its memory does", () => {
    const origin = join(base, "origin");
    mkdirSync(origin);
    git(origin, "init", "-q");
    git(origin, "commit", "-q", "--allow-empty", "-m", "init");
    const superproject = join(base, "super");
    mkdirSync(superproject);
    git(superproject, "init", "-q");
    git(superproject, "commit", "-q", "--allow-empty", "-m", "init");
    execFileSync("git", ["-c", "protocol.file.allow=always", "-c", "user.email=t@example.com", "-c", "user.name=t", "submodule", "add", "-q", origin, "sub"], { cwd: superproject, stdio: "ignore" });
    git(superproject, "commit", "-q", "-m", "add sub");
    const superWorktree = join(base, "super-worktree");
    git(superproject, "worktree", "add", "-q", superWorktree, "-b", "feature");
    execFileSync("git", ["-c", "protocol.file.allow=always", "submodule", "update", "--init", "-q"], { cwd: superWorktree, stdio: "ignore" });
    const sub = join(superproject, "sub");
    const subWorktree = join(superWorktree, "sub");
    mkdirSync(join(subWorktree, "src"));

    const root = hotPathRootOf(sub, join(subWorktree, "src"));
    expect(root).toBe(subWorktree);
    expect(trackAccess([], join(subWorktree, "src", "a.ts"), root, "file").map((hp) => hp.path)).toEqual(["src/a.ts"]);
  });

  it("counts the paths of a linked worktree of a repository whose git directory lies elsewhere from its own top level", () => {
    const separate = join(base, "separate");
    execFileSync("git", ["init", "-q", "--separate-git-dir", join(base, "separate.git-dir"), separate]);
    git(separate, "commit", "-q", "--allow-empty", "-m", "init");
    git(separate, "config", "core.worktree", separate);
    const separateWorktree = join(base, "separate-worktree");
    git(separate, "worktree", "add", "-q", separateWorktree, "-b", "feature");
    mkdirSync(join(separateWorktree, "src"));

    const root = hotPathRootOf(separate, join(separateWorktree, "src"));
    expect(root).toBe(separateWorktree);
  });

  it("does not count a linked worktree of a --separate-git-dir repository without core.worktree from its own top level, since its memory is refused", () => {
    const separate = join(base, "unnamed");
    execFileSync("git", ["init", "-q", "--separate-git-dir", join(base, "unnamed.git-dir"), separate]);
    git(separate, "commit", "-q", "--allow-empty", "-m", "init");
    const linked = join(base, "unnamed-worktree");
    git(separate, "worktree", "add", "-q", linked, "-b", "unnamed-feature");
    mkdirSync(join(linked, "src"));

    const root = hotPathRootOf(separate, join(linked, "src"));
    expect(root).toBe(separate);
    expect(trackAccess([], join(linked, "src", "a.ts"), root, "file")).toEqual([]);
  });

  itUnlessWindows("tracks a symlink inside the project under the name it has there", () => {
    const project = join(base, "project");
    mkdirSync(join(project, "real"), { recursive: true });
    writeFileSync(join(project, "real", "a.ts"), "x");
    symlinkSync(join(project, "real", "a.ts"), join(project, "link.ts"));
    expect(trackAccess([], join(project, "link.ts"), project, "file").map((hp) => hp.path)).toEqual(["link.ts"]);
  });

  itUnlessWindows("tracks a symlink that leads out of the project under its name in the project", () => {
    const project = join(base, "project");
    const outside = join(base, "outside");
    mkdirSync(project);
    mkdirSync(outside);
    writeFileSync(join(outside, "out.ts"), "x");
    symlinkSync(join(outside, "out.ts"), join(project, "out.ts"));
    expect(trackAccess([], join(project, "out.ts"), project, "file").map((hp) => hp.path)).toEqual(["out.ts"]);
  });

  itUnlessWindows("stores a file under a symlinked root by its path inside the real root", () => {
    const real = join(base, "real");
    const link = join(base, "link");
    mkdirSync(real);
    symlinkSync(real, link);
    expect(trackAccess([], join(real, "a.ts"), link, "file").map((hp) => hp.path)).toEqual(["a.ts"]);
  });
});

describe("trackAccess ignore list", () => {
  it("tracks files whose names only contain an ignored word", () => {
    let hotPaths: HotPath[] = [];
    for (const file of [".github/workflows/ci.yml", "src/distance.ts", "docs/build-guide.md", ".gitignore"]) {
      hotPaths = trackAccess(hotPaths, `/repo/${file}`, "/repo", "file");
    }
    expect(hotPaths.map((hp) => hp.path)).toEqual([
      ".github/workflows/ci.yml",
      "src/distance.ts",
      "docs/build-guide.md",
      ".gitignore",
    ]);
  });

  it("still ignores ignored directories at any depth", () => {
    let hotPaths: HotPath[] = [];
    for (const file of ["node_modules/a/index.js", "packages/x/dist/out.js", ".git/config", "build/app.js"]) {
      hotPaths = trackAccess(hotPaths, file, "/repo", "file");
    }
    expect(hotPaths).toEqual([]);
  });
});
