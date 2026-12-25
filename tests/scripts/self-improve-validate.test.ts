/**
 * validate.sh sealed-file check on a real repo. The improve branch is checked
 * out in its own worktree, so `git branch --list` marks it with "+".
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
});
