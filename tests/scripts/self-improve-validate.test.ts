/**
 * validate.sh sealed-file check on a real repo. The improve branch is checked
 * out in its own worktree, so `git branch --list` marks it with "+".
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const SCRIPT = join(import.meta.dirname, "../../skills/self-improve/scripts/validate.sh");
const IDENTITY = {
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, ...IDENTITY } }).trim();
}

function commitFile(cwd: string, file: string, body: string): void {
  writeFileSync(join(cwd, file), body);
  git(cwd, "add", file);
  git(cwd, "commit", "-q", "-m", `edit ${file}`);
}

function validate(worktree: string, settings: string, ...extra: string[]) {
  return spawnSync("bash", [SCRIPT, "--worktree", worktree, "--settings", settings, ...extra], {
    encoding: "utf8",
  });
}

describe("check-improve-worktree.sh guards reset --hard in a self-improve worktree", () => {
  const CHECK = join(import.meta.dirname, "../../skills/self-improve/scripts/check-improve-worktree.sh");
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "test",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "test",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
  };
  const root = mkdtempSync(join(tmpdir(), "si-check-wt-"));
  let counter = 0;

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const git = (cwd: string, ...args: string[]): string =>
    execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();

  function commitFile(dir: string, name: string, text: string): string {
    writeFileSync(join(dir, name), text);
    git(dir, "add", name);
    git(dir, "commit", "-q", "-m", `write ${name}`);
    return git(dir, "rev-parse", "HEAD");
  }

  function makeRepo(): { repo: string; first: string } {
    const repo = join(root, `repo-${counter++}`);
    mkdirSync(repo);
    git(repo, "init", "-q");
    const first = commitFile(repo, "f.txt", "v1\n");
    mkdirSync(join(repo, "worktrees"));
    return { repo, first };
  }

  // Mirrors the skill: reset --hard only when the guard exits 0.
  function guardedReset(repo: string, name: string, sha: string) {
    const r = spawnSync("bash", [CHECK, repo, name], { encoding: "utf8", env });
    if (r.status === 0) {
      git(join(repo, "worktrees", name), "reset", "--hard", sha);
    }
    return r;
  }

  it("refuses a worktrees entry that symlinks to another checkout and leaves that checkout alone", () => {
    const user = makeRepo();
    const userHead = commitFile(user.repo, "f.txt", "user work\n");
    const target = makeRepo();
    symlinkSync(user.repo, join(target.repo, "worktrees", "owner_improve"));
    const r = guardedReset(target.repo, "owner_improve", user.first);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("symlink");
    expect(git(user.repo, "rev-parse", "HEAD")).toBe(userHead);
  });

  it("refuses a worktrees entry that symlinks to the repository root", () => {
    const { repo, first } = makeRepo();
    const head = commitFile(repo, "f.txt", "v2\n");
    symlinkSync(repo, join(repo, "worktrees", "owner_improve"));
    const r = guardedReset(repo, "owner_improve", first);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("symlink");
    expect(git(repo, "rev-parse", "HEAD")).toBe(head);
  });

  it("refuses a plain directory that is not a registered worktree", () => {
    const { repo, first } = makeRepo();
    mkdirSync(join(repo, "worktrees", "owner_improve"));
    const r = guardedReset(repo, "owner_improve", first);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("not a registered");
  });

  it("refuses a registered worktree whose .git file is gone, even when the main checkout is on improve/x", () => {
    const { repo, first } = makeRepo();
    git(repo, "checkout", "-q", "-b", "improve/x");
    const wt = join(repo, "worktrees", "owner_improve");
    git(repo, "worktree", "add", "-q", wt, "-b", "improve/goal");
    commitFile(wt, "g.txt", "x\n");
    renameSync(join(wt, ".git"), join(root, `saved-git-${counter++}`));
    const repoHead = git(repo, "rev-parse", "HEAD");
    const r = guardedReset(repo, "owner_improve", first);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("no .git of its own");
    expect(git(repo, "rev-parse", "HEAD")).toBe(repoHead);
  });

  it("accepts a registered improve worktree and resets only that worktree", () => {
    const { repo, first } = makeRepo();
    const wt = join(repo, "worktrees", "owner_improve");
    git(repo, "worktree", "add", "-q", wt, "-b", "improve/goal");
    commitFile(wt, "g.txt", "x\n");
    const repoHead = git(repo, "rev-parse", "HEAD");
    const r = guardedReset(repo, "owner_improve", first);
    expect(r.status).toBe(0);
    expect(git(wt, "rev-parse", "HEAD")).toBe(first);
    expect(git(repo, "rev-parse", "HEAD")).toBe(repoHead);
  });
});

describe("validate.sh sealed-file check with an improve worktree", () => {
  const root = mkdtempSync(join(tmpdir(), "si-validate-"));
  const repo = join(root, "repo");
  const improveWt = join(root, "improve-wt");
  const expWt = join(root, "exp-wt");
  const cleanWt = join(root, "clean-wt");
  const settings = join(root, "settings.json");
  let baseSha = "";

  beforeAll(() => {
    mkdirSync(repo);
    git(repo, "init", "-q", "-b", "main");
    commitFile(repo, "sealed.txt", "v0\n");
    commitFile(repo, "other.txt", "v0\n");
    baseSha = git(repo, "rev-parse", "HEAD");
    git(repo, "branch", "improve/g");
    git(repo, "worktree", "add", "-q", improveWt, "improve/g");
    git(repo, "worktree", "add", "-q", "-b", "exp/g", expWt, "improve/g");
    git(repo, "worktree", "add", "-q", "-b", "exp/clean", cleanWt, "improve/g");
    // The sealed file changes in the first experiment commit; a HEAD~1 baseline would miss it.
    commitFile(expWt, "sealed.txt", "v1\n");
    commitFile(expWt, "other.txt", "v1\n");
    commitFile(cleanWt, "other.txt", "v2\n");
    writeFileSync(settings, JSON.stringify({ sealed_files: ["sealed.txt"] }));
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("finds the improve branch although git marks it with +", () => {
    const r = validate(expWt, settings);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("Sealed file(s) were modified");
  });

  it("uses --base as the baseline", () => {
    expect(validate(expWt, settings, "--base", baseSha).status).toBe(1);
    const clean = validate(cleanWt, settings, "--base", baseSha);
    expect(clean.status).toBe(0);
    expect(clean.stdout).toContain("Sealed file check passed");
  });

  it("rejects a --base that is not a commit", () => {
    const r = validate(expWt, settings, "--base", "no-such-commit");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("--base is not a commit");
  });

  it("rejects a well-formed --base SHA that does not exist", () => {
    const r = validate(expWt, settings, "--base", "1".repeat(baseSha.length));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("--base is not a commit");
  });
});

describe("validate.sh sealed-file check: renames, untracked files and unusual names", () => {
  const root = mkdtempSync(join(tmpdir(), "si-validate-paths-"));
  let counter = 0;

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  // A fresh repo with a sealed file and a sealed directory. Returns the baseline commit and a settings file.
  function setup(sealedFiles: string[] = ["sealed.txt", "sealed/"]): { wt: string; base: string; settings: string } {
    counter += 1;
    const wt = join(root, `wt-${counter}`);
    mkdirSync(join(wt, "sealed"), { recursive: true });
    git(wt, "init", "-q", "-b", "main");
    commitFile(wt, "sealed.txt", "v0\n");
    commitFile(wt, "sealed/a.txt", "v0\n");
    commitFile(wt, "other.txt", "v0\n");
    const base = git(wt, "rev-parse", "HEAD");
    const settings = join(root, `settings-${counter}.json`);
    writeFileSync(settings, JSON.stringify({ sealed_files: sealedFiles }));
    return { wt, base, settings };
  }

  it("rejects a committed rename of a sealed file", () => {
    const { wt, base, settings } = setup();
    git(wt, "mv", "sealed.txt", "moved.txt");
    git(wt, "commit", "-q", "-m", "rename sealed file");
    const r = validate(wt, settings, "--base", base);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("sealed.txt");
  });

  it("rejects an untracked file under a sealed directory", () => {
    const { wt, base, settings } = setup();
    writeFileSync(join(wt, "sealed", "new.txt"), "x\n");
    const r = validate(wt, settings, "--base", base);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("sealed/new.txt");
  });

  it("passes an ordinary change to an unsealed file", () => {
    const { wt, base, settings } = setup();
    commitFile(wt, "other.txt", "v1\n");
    const r = validate(wt, settings, "--base", base);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("Sealed file check passed (1 modified, none sealed)");
  });

  it("passes an unsealed untracked file whose name has a space and a newline", () => {
    const { wt, base, settings } = setup();
    writeFileSync(join(wt, "odd name\nfile.txt"), "x\n");
    const r = validate(wt, settings, "--base", base);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("Sealed file check passed (1 modified, none sealed)");
  });

  it("detects sealed files whose names have a space or a newline", () => {
    const { wt, base, settings } = setup(["my sealed.txt", "odd\nsealed.txt"]);
    commitFile(wt, "my sealed.txt", "v1\n");
    const spaced = validate(wt, settings, "--base", base);
    expect(spaced.status).toBe(1);
    expect(spaced.stderr).toContain("my sealed.txt");

    commitFile(wt, "odd\nsealed.txt", "v1\n");
    const newline = validate(wt, settings, "--base", base);
    expect(newline.status).toBe(1);
    expect(newline.stderr).toContain("odd\nsealed.txt");
  });

  it("rejects a sealed change that is committed and then restored in the tree", () => {
    const { wt, base, settings } = setup();
    commitFile(wt, "sealed.txt", "v1\n");
    writeFileSync(join(wt, "sealed.txt"), "v0\n");
    const r = validate(wt, settings, "--base", base);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("sealed.txt");
  });

  it("rejects a sealed change that is only staged and then restored in the tree", () => {
    const { wt, base, settings } = setup();
    writeFileSync(join(wt, "sealed.txt"), "v1\n");
    git(wt, "add", "sealed.txt");
    writeFileSync(join(wt, "sealed.txt"), "v0\n");
    const r = validate(wt, settings, "--base", base);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("sealed.txt");
  });

  it("rejects an untracked file in a sealed directory when run from a subdirectory", () => {
    const { wt, base, settings } = setup();
    mkdirSync(join(wt, "src"));
    writeFileSync(join(wt, "sealed", "new.txt"), "x\n");
    const r = spawnSync("bash", [SCRIPT, "--worktree", wt, "--settings", settings, "--base", base], {
      encoding: "utf8",
      cwd: join(wt, "src"),
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("sealed/new.txt");
  });

  it("rejects a non-string entry in sealed_files and names its index", () => {
    const { wt, base, settings } = setup(["sealed.txt"]);
    writeFileSync(settings, JSON.stringify({ sealed_files: ["sealed.txt", 1] }));
    const r = validate(wt, settings, "--base", base);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("non-string at index (0-based): 1");
  });
});

describe("validate.sh sealed-file check: broken or missing git state", () => {
  const root = mkdtempSync(join(tmpdir(), "si-validate-state-"));
  let counter = 0;

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function newRepo(branch = "main"): string {
    counter += 1;
    const wt = join(root, `repo-${counter}`);
    mkdirSync(wt);
    git(wt, "init", "-q", "-b", branch);
    return wt;
  }

  function settingsFor(sealedFiles: string[]): string {
    const settings = join(root, `settings-${counter}.json`);
    writeFileSync(settings, JSON.stringify({ sealed_files: sealedFiles }));
    return settings;
  }

  it("rejects a corrupt .git/index when a sealed file is tracked", () => {
    const wt = newRepo();
    commitFile(wt, "sealed.txt", "v0\n");
    commitFile(wt, "other.txt", "v0\n");
    writeFileSync(join(wt, "sealed.txt"), "v1\n");
    writeFileSync(join(wt, ".git", "index"), "not an index\n");
    const r = validate(wt, settingsFor(["sealed.txt"]));
    expect(r.status).toBe(1);
  });

  it("rejects a changed sealed file with --worktree and no --base on a single master commit", () => {
    const wt = newRepo("master");
    commitFile(wt, "sealed.txt", "v0\n");
    writeFileSync(join(wt, "sealed.txt"), "v1\n");
    const r = validate(wt, settingsFor(["sealed.txt"]));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("Sealed file(s) were modified");
  });

  it("rejects a staged sealed file in a repo without commits", () => {
    const wt = newRepo();
    writeFileSync(join(wt, "sealed.txt"), "v0\n");
    git(wt, "add", "sealed.txt");
    const r = validate(wt, settingsFor(["sealed.txt"]));
    expect(r.status).toBe(1);
  });

  it("passes a directory outside any git repo when no file is sealed", () => {
    const dir = mkdtempSync(join(root, "plain-"));
    const r = validate(dir, settingsFor([]));
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("No sealed files configured");
  });

  it("rejects a truncated settings.json with an error message", () => {
    const dir = mkdtempSync(join(root, "plain-"));
    const settings = join(root, "settings-truncated.json");
    writeFileSync(settings, '{"sealed_files": ["sealed.txt"');
    const r = validate(dir, settings);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("cannot read sealed_files");
  });

  it("passes settings.json without a sealed_files key", () => {
    const dir = mkdtempSync(join(root, "plain-"));
    const settings = join(root, "settings-no-key.json");
    writeFileSync(settings, "{}");
    const r = validate(dir, settings);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("No sealed files configured");
  });
});
