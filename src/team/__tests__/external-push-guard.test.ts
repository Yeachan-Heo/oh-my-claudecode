import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  existsSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  externalWorkerPushGuardEnv,
  installExternalPushGuard,
} from "../external-push-guard.js";

// The guard is a POSIX shell hook with a symlink; Windows is out of scope for this file.
const suite = process.platform === "win32" ? describe.skip : describe;

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const BASE_ENV: NodeJS.ProcessEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
);
BASE_ENV.GIT_CONFIG_GLOBAL = "/dev/null";
BASE_ENV.GIT_CONFIG_SYSTEM = "/dev/null";
BASE_ENV.GIT_AUTHOR_NAME = "tester";
BASE_ENV.GIT_AUTHOR_EMAIL = "tester@example.com";
BASE_ENV.GIT_COMMITTER_NAME = "tester";
BASE_ENV.GIT_COMMITTER_EMAIL = "tester@example.com";

function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = BASE_ENV) {
  return spawnSync("git", args, { cwd, env, encoding: "utf8" });
}

function hook(path: string, body: string): void {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

interface Fixture {
  root: string;
  origin: string;
  work: string;
  userHooks: string;
  guardDir: string;
  commitMarker: string;
  pushMarker: string;
}

// A clone with a user hooks directory (core.hooksPath set in the clone's own config) that has a pre-commit and a pre-push
// hook writing marker files, and a bare origin.
function fixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "omc-push-guard-"));
  roots.push(root);
  const origin = join(root, "origin.git");
  const work = join(root, "work");
  const userHooks = join(root, "user-hooks");
  const guardDir = join(root, "guard");
  const commitMarker = join(root, "commit-hook-ran");
  const pushMarker = join(root, "push-hook-ran");
  git(root, ["init", "-q", "--bare", origin]);
  git(root, ["init", "-q", work]);
  git(work, ["commit", "-q", "--allow-empty", "-m", "init"]);
  mkdirSync(userHooks);
  hook(join(userHooks, "pre-commit"), `echo ran >> '${commitMarker}'`);
  hook(join(userHooks, "pre-push"), `echo ran >> '${pushMarker}'`);
  git(work, ["config", "core.hooksPath", userHooks]);
  git(work, ["remote", "add", "origin", origin]);
  return { root, origin, work, userHooks, guardDir, commitMarker, pushMarker };
}

function remoteRefs(origin: string): string {
  return git(origin, ["for-each-ref", "--format=%(refname)", "refs/heads"]).stdout;
}

suite("external worker push guard", () => {
  it("refuses a push of an external worker and leaves the remote unchanged", () => {
    const f = fixture();
    const guard = installExternalPushGuard({ worktree: f.work, guardDir: f.guardDir });
    const pushed = git(f.work, ["push", "origin", "HEAD:refs/heads/feature"], { ...BASE_ENV, ...guard });
    expect(pushed.status).not.toBe(0);
    expect(pushed.stderr).toContain("may not push");
    expect(remoteRefs(f.origin)).toBe("");
    expect(existsSync(f.pushMarker)).toBe(false);
  });

  it("refuses a push to a URL, which the guard does not name as origin", () => {
    const f = fixture();
    const guard = installExternalPushGuard({
      worktree: f.work,
      guardDir: f.guardDir,
      ownBranch: "omc-team/t/w1",
    });
    const pushed = git(f.work, ["push", f.origin, "HEAD:refs/heads/omc-team/t/w1"], { ...BASE_ENV, ...guard });
    expect(pushed.status).not.toBe(0);
    expect(remoteRefs(f.origin)).toBe("");
  });

  it("lets the user push through, and the user's own pre-push hook runs as before", () => {
    const f = fixture();
    installExternalPushGuard({ worktree: f.work, guardDir: f.guardDir });
    const pushed = git(f.work, ["push", "origin", "HEAD:refs/heads/feature"]);
    expect(pushed.status, pushed.stderr).toBe(0);
    expect(remoteRefs(f.origin)).toContain("refs/heads/feature");
    expect(readFileSync(f.pushMarker, "utf8")).toBe("ran\n");
  });

  it("keeps the user's other hooks running for the external worker's commits", () => {
    const f = fixture();
    const guard = installExternalPushGuard({ worktree: f.work, guardDir: f.guardDir });
    const committed = git(f.work, ["commit", "-q", "--allow-empty", "-m", "helper"], { ...BASE_ENV, ...guard });
    expect(committed.status, committed.stderr).toBe(0);
    expect(readFileSync(f.commitMarker, "utf8")).toBe("ran\n");
  });

  it("under the PR flow lets the worker publish its own branch to origin and nothing else", () => {
    const f = fixture();
    const guard = installExternalPushGuard({
      worktree: f.work,
      guardDir: f.guardDir,
      ownBranch: "omc-team/t/w1",
    });
    const other = git(f.work, ["push", "origin", "HEAD:refs/heads/main"], { ...BASE_ENV, ...guard });
    expect(other.status).not.toBe(0);
    const own = git(f.work, ["push", "origin", "HEAD:refs/heads/omc-team/t/w1"], { ...BASE_ENV, ...guard });
    expect(own.status, own.stderr).toBe(0);
    expect(remoteRefs(f.origin)).toContain("refs/heads/omc-team/t/w1");
    expect(remoteRefs(f.origin)).not.toContain("refs/heads/main");
  });

  it("changes no file of the user: the config and the user's hooks directory stay as they were", () => {
    const f = fixture();
    const before = readdirSync(f.userHooks).sort();
    const configBefore = readFileSync(join(f.work, ".git", "config"), "utf8");
    installExternalPushGuard({ worktree: f.work, guardDir: f.guardDir });
    expect(readdirSync(f.userHooks).sort()).toEqual(before);
    expect(readFileSync(join(f.work, ".git", "config"), "utf8")).toBe(configBefore);
    expect(git(f.work, ["config", "--get", "core.hooksPath"]).stdout.trim()).toBe(f.userHooks);
  });

  it("builds no guard for a Claude worker, which has its own PreToolUse guard", () => {
    const f = fixture();
    const env = externalWorkerPushGuardEnv({
      agentType: "claude",
      cwd: f.root,
      teamName: "t",
      workerName: "w1",
      worktree: f.work,
      prFlow: true,
    });
    expect(env).toEqual({});
    expect(existsSync(join(f.root, ".omc"))).toBe(false);
  });

  it("points an external worker's git at its guard directory through command-scope config", () => {
    const f = fixture();
    const env = externalWorkerPushGuardEnv({
      agentType: "codex",
      cwd: f.root,
      teamName: "t",
      workerName: "w1",
      worktree: f.work,
      prFlow: false,
    });
    expect(env.GIT_CONFIG_COUNT).toBe("1");
    expect(env.GIT_CONFIG_KEY_0).toBe("core.hooksPath");
    expect(env.GIT_CONFIG_VALUE_0).toContain(join("external-push-guard", "w1"));
    expect(existsSync(join(env.GIT_CONFIG_VALUE_0, "pre-push"))).toBe(true);
  });
});
