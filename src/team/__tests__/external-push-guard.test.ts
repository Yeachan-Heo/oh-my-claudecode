import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  externalWorkerPushGuardEnv,
  installExternalPushGuard,
} from "../external-push-guard.js";

const OWN = "omc-team/t/w1";
const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const BASE_ENV: NodeJS.ProcessEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
);
BASE_ENV.GIT_CONFIG_GLOBAL = process.platform === "win32" ? "NUL" : "/dev/null";
BASE_ENV.GIT_CONFIG_SYSTEM = BASE_ENV.GIT_CONFIG_GLOBAL;
BASE_ENV.GIT_AUTHOR_NAME = "tester";
BASE_ENV.GIT_AUTHOR_EMAIL = "tester@example.com";
BASE_ENV.GIT_COMMITTER_NAME = "tester";
BASE_ENV.GIT_COMMITTER_EMAIL = "tester@example.com";

function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = BASE_ENV) {
  return spawnSync("git", args, { cwd, env, encoding: "utf8" });
}

// Hook scripts are written with forward slashes so that sh sees the same paths on Windows.
function posix(path: string): string {
  return path.replace(/\\/g, "/");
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

// A clone with a user hooks directory (core.hooksPath set in the clone's own config) that has a pre-commit and a
// pre-push hook writing marker files, and a bare origin.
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
  hook(join(userHooks, "pre-commit"), `echo ran >> '${posix(commitMarker)}'`);
  hook(join(userHooks, "pre-push"), `echo ran >> '${posix(pushMarker)}'`);
  git(work, ["config", "core.hooksPath", userHooks]);
  git(work, ["remote", "add", "origin", origin]);
  return { root, origin, work, userHooks, guardDir, commitMarker, pushMarker };
}

function guardFor(f: Fixture, ownBranch?: string): NodeJS.ProcessEnv {
  return {
    ...BASE_ENV,
    ...installExternalPushGuard({
      worktree: f.work,
      guardDir: f.guardDir,
      inherited: {},
      ...(ownBranch === undefined ? {} : { ownBranch }),
    }),
  };
}

function remoteRefs(origin: string): string {
  return git(origin, ["for-each-ref", "--format=%(refname)", "refs/heads"]).stdout;
}

describe("external worker push guard", () => {
  it("refuses a push of an external worker and leaves the remote unchanged", () => {
    const f = fixture();
    const env = guardFor(f);
    const pushed = git(f.work, ["push", "origin", "HEAD:refs/heads/feature"], env);
    expect(pushed.status).not.toBe(0);
    expect(pushed.stderr).toContain("may not push");
    expect(remoteRefs(f.origin)).toBe("");
    expect(existsSync(f.pushMarker)).toBe(false);
  });

  it("refuses a push to a URL, which the guard does not name as origin", () => {
    const f = fixture();
    const env = guardFor(f, OWN);
    const pushed = git(f.work, ["push", f.origin, `HEAD:refs/heads/${OWN}`], env);
    expect(pushed.status).not.toBe(0);
    expect(remoteRefs(f.origin)).toBe("");
  });

  it("refuses a push to a pushurl that differs from origin under the PR flow", () => {
    const f = fixture();
    const other = join(f.root, "other.git");
    git(f.root, ["init", "-q", "--bare", other]);
    git(f.work, ["config", "remote.origin.pushurl", other]);
    const pushed = git(f.work, ["push", "origin", `HEAD:refs/heads/${OWN}`], guardFor(f, OWN));
    expect(pushed.status).not.toBe(0);
    expect(remoteRefs(other)).toBe("");
    expect(remoteRefs(f.origin)).toBe("");
  });

  it("lets the user push through, and the user's own pre-push hook runs as before", () => {
    const f = fixture();
    const pushed = git(f.work, ["push", "origin", "HEAD:refs/heads/feature"]);
    expect(pushed.status, pushed.stderr).toBe(0);
    expect(remoteRefs(f.origin)).toContain("refs/heads/feature");
    expect(readFileSync(f.pushMarker, "utf8")).toBe("ran\n");
  });

  it("keeps the user's other hooks running for the external worker's commits", () => {
    const f = fixture();
    const committed = git(f.work, ["commit", "-q", "--allow-empty", "-m", "helper"], guardFor(f));
    expect(committed.status, committed.stderr).toBe(0);
    expect(readFileSync(f.commitMarker, "utf8")).toBe("ran\n");
  });

  it("under the PR flow lets the worker publish its own branch to origin and nothing else", () => {
    const f = fixture();
    const env = guardFor(f, OWN);
    const other = git(f.work, ["push", "origin", "HEAD:refs/heads/main"], env);
    expect(other.status).not.toBe(0);
    const own = git(f.work, ["push", "origin", `HEAD:refs/heads/${OWN}`], env);
    expect(own.status, own.stderr).toBe(0);
    expect(remoteRefs(f.origin)).toContain(`refs/heads/${OWN}`);
    expect(remoteRefs(f.origin)).not.toContain("refs/heads/main");
  });

  it("under the PR flow refuses a force push and a delete of the worker's own branch", () => {
    const f = fixture();
    const env = guardFor(f, OWN);
    git(f.work, ["commit", "-q", "--allow-empty", "-m", "b"]);
    expect(git(f.work, ["push", "origin", `HEAD:refs/heads/${OWN}`], env).status).toBe(0);
    git(f.work, ["reset", "-q", "--hard", "HEAD~1"]);
    git(f.work, ["commit", "-q", "--allow-empty", "-m", "c"]);
    const force = git(f.work, ["push", "origin", `HEAD:refs/heads/${OWN}`], env);
    expect(force.status).not.toBe(0);
    const del = git(f.work, ["push", "origin", `:refs/heads/${OWN}`], env);
    expect(del.status).not.toBe(0);
    expect(remoteRefs(f.origin)).toContain(`refs/heads/${OWN}`);
  });

  it("under the PR flow runs the user's pre-push with the same stdin and arguments", () => {
    const f = fixture();
    const seen = join(f.root, "seen");
    hook(
      join(f.userHooks, "pre-push"),
      `cat > '${posix(seen)}.stdin'; printf '%s\\n' "$@" > '${posix(seen)}.args'`,
    );
    const pushed = git(f.work, ["push", "origin", `HEAD:refs/heads/${OWN}`], guardFor(f, OWN));
    expect(pushed.status, pushed.stderr).toBe(0);
    expect(readFileSync(`${seen}.args`, "utf8")).toBe(`origin\n${f.origin}\n`);
    expect(readFileSync(`${seen}.stdin`, "utf8")).toContain(`refs/heads/${OWN}`);
  });

  it("under the PR flow returns the user's pre-push refusal, so the push fails", () => {
    const f = fixture();
    hook(join(f.userHooks, "pre-push"), "echo 'tests failed' >&2\nexit 3");
    const pushed = git(f.work, ["push", "origin", `HEAD:refs/heads/${OWN}`], guardFor(f, OWN));
    expect(pushed.status).not.toBe(0);
    expect(pushed.stderr).toContain("tests failed");
    expect(remoteRefs(f.origin)).toBe("");
  });

  it("runs a husky 9 layout whose hooks directory is set after the guard was installed", () => {
    const f = fixture();
    git(f.work, ["config", "--unset", "core.hooksPath"]);
    const env = guardFor(f);
    const husky = join(f.work, ".husky");
    mkdirSync(join(husky, "_"), { recursive: true });
    const marker = join(f.root, "husky-ran");
    // The husky 9 wrapper: it finds the user's script from its own path ($0), so the real path must be run.
    hook(
      join(husky, "_", "pre-commit"),
      'n=pre-commit\ns=$(dirname "$(dirname "$0")")/$n\n[ ! -f "$s" ] && exit 0\nsh -e "$s" "$@"',
    );
    hook(join(husky, "pre-commit"), `echo husky >> '${posix(marker)}'`);
    git(f.work, ["config", "core.hooksPath", ".husky/_"]);
    const committed = git(f.work, ["commit", "-q", "--allow-empty", "-m", "husky"], env);
    expect(committed.status, committed.stderr).toBe(0);
    expect(readFileSync(marker, "utf8")).toBe("husky\n");
  });

  it("runs a hook created after the guard was installed in the default hooks directory", () => {
    const f = fixture();
    git(f.work, ["config", "--unset", "core.hooksPath"]);
    const env = guardFor(f);
    const late = join(f.root, "late-ran");
    hook(join(f.work, ".git", "hooks", "pre-commit"), `echo ran >> '${posix(late)}'`);
    const committed = git(f.work, ["commit", "-q", "--allow-empty", "-m", "late"], env);
    expect(committed.status, committed.stderr).toBe(0);
    expect(readFileSync(late, "utf8")).toBe("ran\n");
  });

  it("forwards pushes of another repository to that repository's own hooks", () => {
    const f = fixture();
    const other = join(f.root, "other");
    const otherOrigin = join(f.root, "other-origin.git");
    git(f.root, ["init", "-q", "--bare", otherOrigin]);
    git(f.root, ["init", "-q", other]);
    git(other, ["commit", "-q", "--allow-empty", "-m", "o"]);
    git(other, ["remote", "add", "origin", otherOrigin]);
    const pushed = git(other, ["push", "origin", "HEAD:refs/heads/feature"], guardFor(f, OWN));
    expect(pushed.status, pushed.stderr).toBe(0);
    expect(remoteRefs(otherOrigin)).toContain("refs/heads/feature");
  });

  it("changes no file of the user: the config and the user's hooks directory stay as they were", () => {
    const f = fixture();
    const before = readdirSync(f.userHooks).sort();
    const configBefore = readFileSync(join(f.work, ".git", "config"), "utf8");
    installExternalPushGuard({ worktree: f.work, guardDir: f.guardDir, inherited: {} });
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
      inherited: {},
    });
    expect(env).toEqual({});
    expect(existsSync(join(f.root, ".omc"))).toBe(false);
  });

  it("points an external worker's git at its guard directory, appended after the inherited config", () => {
    const f = fixture();
    const env = externalWorkerPushGuardEnv({
      agentType: "codex",
      cwd: f.root,
      teamName: "t",
      workerName: "w1",
      worktree: f.work,
      prFlow: false,
      inherited: { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "user.name", GIT_CONFIG_VALUE_0: "x" },
    });
    expect(env.GIT_CONFIG_COUNT).toBe("2");
    expect(env.GIT_CONFIG_KEY_1).toBe("core.hooksPath");
    expect(env.GIT_CONFIG_KEY_0).toBeUndefined();
    expect(env.GIT_CONFIG_VALUE_1).toContain(join("external-push-guard", "w1"));
    expect(existsSync(join(env.GIT_CONFIG_VALUE_1, "pre-push"))).toBe(true);
    expect(existsSync(join(env.GIT_CONFIG_VALUE_1, "pre-commit"))).toBe(true);
  });

  it("names the worker when the guard cannot be prepared", () => {
    const f = fixture();
    const blocker = join(f.root, "not-a-directory");
    writeFileSync(blocker, "x");
    expect(() =>
      externalWorkerPushGuardEnv({
        agentType: "codex",
        cwd: blocker,
        teamName: "t",
        workerName: "w1",
        worktree: f.work,
        prFlow: false,
        inherited: {},
      }),
    ).toThrow(/external worker "w1"/);
  });
});
