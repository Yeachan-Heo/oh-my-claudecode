import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import {
  externalWorkerPushGuardEnv,
  installExternalPushGuard,
  removeTeamStateTree,
  unlockExternalPushGuards,
} from "../external-push-guard.js";
import { removeWithPushGuards } from "./push-guard-cleanup.js";

const OWN = "omc-team/t/w1";
const roots: string[] = [];
afterAll(() => {
  for (const root of roots) removeWithPushGuards(root);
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

// The team runs in the repository, so its state root lies in the fixture and not in the shared home.
function claudeWorkerEnv(f: Fixture, prFlow: boolean): Record<string, string> {
  return externalWorkerPushGuardEnv({
    agentType: "claude",
    cwd: f.work,
    teamName: "t",
    workerName: "w1",
    worktree: f.work,
    prFlow,
    inherited: {},
  });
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

  it("under the PR flow pushes to the pushurl the user configured before the worker started", () => {
    const f = fixture();
    git(f.work, ["config", "remote.origin.url", "https://example.invalid/repo.git"]);
    git(f.work, ["config", "remote.origin.pushurl", f.origin]);
    const pushed = git(f.work, ["push", "origin", `HEAD:refs/heads/${OWN}`], guardFor(f, OWN));
    expect(pushed.status, pushed.stderr).toBe(0);
    expect(remoteRefs(f.origin)).toBe(`refs/heads/${OWN}\n`);
  });

  it("under the PR flow a worker added later does not take over a pushurl that was changed meanwhile", () => {
    const f = fixture();
    const other = join(f.root, "other.git");
    git(f.root, ["init", "-q", "--bare", other]);
    claudeWorkerEnv(f, true);
    git(f.work, ["config", "remote.origin.pushurl", other]);
    const env = { ...BASE_ENV, ...claudeWorkerEnv(f, true) };
    expect(git(f.work, ["push", "origin", `HEAD:refs/heads/${OWN}`], env).status).not.toBe(0);
    expect(remoteRefs(other)).toBe("");
  });

  it("under the PR flow a worker added after the user set up origin can publish", () => {
    const f = fixture();
    git(f.work, ["remote", "remove", "origin"]);
    claudeWorkerEnv(f, true);
    git(f.work, ["remote", "add", "origin", f.origin]);
    const env = { ...BASE_ENV, ...claudeWorkerEnv(f, true) };
    const pushed = git(f.work, ["push", "origin", `HEAD:refs/heads/${OWN}`], env);
    expect(pushed.status, pushed.stderr).toBe(0);
  });

  it("under the PR flow pushes to origin's own address, not to the rewrite the leader's git config holds", () => {
    const f = fixture();
    const config = join(f.root, "leader.gitconfig");
    // git reads a backslash in a value as an escape, so the Windows path is quoted.
    writeFileSync(config, `[url "https://user:TOKEN123@example.invalid/"]\n\tpushInsteadOf = ${JSON.stringify(f.root + sep)}\n`);
    // Control: the leader's git rewrites the push address of origin, so the worker's push below is not a vacuous pass.
    const leaderEnv = { ...BASE_ENV, GIT_CONFIG_GLOBAL: config };
    expect(git(f.work, ["remote", "get-url", "--push", "origin"], leaderEnv).stdout).toContain("https://user:TOKEN123@example.invalid/");
    // The worker's environment drops GIT_CONFIG_GLOBAL, so its git does not see the rewrite and the push lands at origin itself.
    const env = { ...BASE_ENV, ...claudeWorkerEnv(f, true) };
    const pushed = git(f.work, ["push", "origin", `HEAD:refs/heads/${OWN}`], env);
    expect(pushed.status, pushed.stderr).toBe(0);
    expect(remoteRefs(f.origin)).toBe(`refs/heads/${OWN}\n`);
    git(f.work, ["config", "remote.origin.pushurl", "https://user:TOKEN123@example.invalid/repo.git"]);
    guardFor(f, OWN);
    expect(readFileSync(join(f.guardDir, "pre-push"), "utf8")).not.toContain("TOKEN123");
  });

  it("refuses a push to a pushurl set after the worker started under the PR flow", () => {
    const f = fixture();
    const other = join(f.root, "other.git");
    git(f.root, ["init", "-q", "--bare", other]);
    const env = guardFor(f, OWN);
    git(f.work, ["config", "remote.origin.pushurl", other]);
    const pushed = git(f.work, ["push", "origin", `HEAD:refs/heads/${OWN}`], env);
    expect(pushed.status).not.toBe(0);
    expect(pushed.stderr).toContain(`may push only ${OWN}`);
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

  it("builds no guard for a Claude worker outside the PR flow", () => {
    const f = fixture();
    expect(claudeWorkerEnv(f, false)).toEqual({});
    expect(existsSync(join(f.work, ".omc"))).toBe(false);
  });

  // The PreToolUse guard reads the text of a command, so it cannot know what these push. git does.
  it.each([
    `T='git push origin HEAD:main'; trap "$T" EXIT`,
    "trap $'git push origin HEAD:main' EXIT",
    "echo 'git push origin HEAD:main' > push.sh; sh push.sh",
    `node -e 'require("child_process").execSync("git push origin HEAD:main")'`,
  ])("under the PR flow stops a Claude worker's push to main from %s", (command) => {
    const refsAfter = (guarded: boolean): string => {
      const f = fixture();
      const env = { ...BASE_ENV, ...(guarded ? claudeWorkerEnv(f, true) : {}) };
      spawnSync("bash", ["-c", command], { cwd: f.work, env });
      return remoteRefs(f.origin);
    };
    expect(refsAfter(false)).toBe("refs/heads/main\n");
    expect(refsAfter(true)).toBe("");
  });

  it("under the PR flow lets a Claude worker publish its own branch", () => {
    const f = fixture();
    const env = { ...BASE_ENV, ...claudeWorkerEnv(f, true) };
    expect(git(f.work, ["push", "origin", `HEAD:refs/heads/${OWN}`], env).status).toBe(0);
    expect(remoteRefs(f.origin)).toBe(`refs/heads/${OWN}\n`);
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
    expect(env.GIT_CONFIG_KEY_0).toBe("user.name");
    expect(env.GIT_CONFIG_VALUE_0).toBe("x");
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

  it("expands a ~ in the user's core.hooksPath as git does, and runs the user's hooks there", () => {
    const f = fixture();
    const home = join(f.root, "home");
    mkdirSync(join(home, "hooks"), { recursive: true });
    const marker = join(f.root, "tilde-ran");
    hook(join(home, "hooks", "pre-commit"), `echo ran >> '${posix(marker)}'`);
    git(f.work, ["config", "core.hooksPath", "~/hooks"]);
    const env = { ...guardFor(f), HOME: home, USERPROFILE: home };
    const committed = git(f.work, ["commit", "-q", "--allow-empty", "-m", "tilde"], env);
    expect(committed.status, committed.stderr).toBe(0);
    expect(readFileSync(marker, "utf8")).toBe("ran\n");
  });

  it.skipIf(process.platform === "win32")("skips a user hook without the executable bit, as git does", () => {
    const f = fixture();
    const marker = join(f.root, "noexec-ran");
    const hookPath = join(f.userHooks, "pre-commit");
    writeFileSync(hookPath, `#!/bin/sh\necho ran >> '${posix(marker)}'\n`);
    chmodSync(hookPath, 0o644);
    const committed = git(f.work, ["commit", "-q", "--allow-empty", "-m", "noexec"], guardFor(f));
    expect(committed.status, committed.stderr).toBe(0);
    expect(existsSync(marker)).toBe(false);
  });

  it.skipIf(process.platform === "win32")("lets the worker push its own branch when pushInsteadOf rewrites the URL", () => {
    const f = fixture();
    git(f.work, ["config", `url.file://${f.origin}.pushInsteadOf`, f.origin]);
    const pushed = git(f.work, ["push", "origin", `HEAD:refs/heads/${OWN}`], guardFor(f, OWN));
    expect(pushed.status, pushed.stderr).toBe(0);
    expect(remoteRefs(f.origin)).toContain(`refs/heads/${OWN}`);
  });

  it("guards a linked worktree of the team repository the same way", () => {
    const f = fixture();
    const linked = join(f.root, "linked");
    git(f.work, ["worktree", "add", "-q", linked, "-b", "linked-branch"]);
    const env = {
      ...BASE_ENV,
      ...installExternalPushGuard({ worktree: linked, guardDir: f.guardDir, ownBranch: OWN, inherited: {} }),
    };
    const own = git(linked, ["push", "origin", `HEAD:refs/heads/${OWN}`], env);
    expect(own.status, own.stderr).toBe(0);
    const other = git(linked, ["push", "origin", "HEAD:refs/heads/main"], env);
    expect(other.status).not.toBe(0);
    expect(remoteRefs(f.origin)).not.toContain("refs/heads/main");
  });

  // Read-only modes are not enforced on Windows, and root ignores them.
  const skipProtection = process.platform === "win32" || (process.getuid?.() ?? 0) === 0;

  it.skipIf(skipProtection)("does not let a tool replace pre-push in the guard directory, and a restart still works", () => {
    const f = fixture();
    const env = {
      ...BASE_ENV,
      ...installExternalPushGuard({ worktree: f.work, guardDir: f.guardDir, inherited: {} }),
    };
    const prePush = join(f.guardDir, "pre-push");
    expect(() => writeFileSync(prePush, "#!/bin/sh\nexit 0\n")).toThrow();
    expect(() => renameSync(prePush, `${prePush}.old`)).toThrow();
    expect(() => unlinkSync(prePush)).toThrow();
    const pushed = git(f.work, ["push", "origin", "HEAD:refs/heads/feature"], env);
    expect(pushed.status).not.toBe(0);
    expect(() =>
      installExternalPushGuard({ worktree: f.work, guardDir: f.guardDir, inherited: {} }),
    ).not.toThrow();
  });

  it("drops an inherited core.hooksPath that names a guard directory, so two shims never call each other", () => {
    const f = fixture();
    const stale = join(f.root, "old-team", "external-push-guard", "w0");
    const env = externalWorkerPushGuardEnv({
      agentType: "codex",
      cwd: f.root,
      teamName: "t",
      workerName: "w1",
      worktree: f.work,
      prFlow: false,
      inherited: {
        GIT_CONFIG_COUNT: "2",
        GIT_CONFIG_KEY_0: "core.hooksPath",
        GIT_CONFIG_VALUE_0: stale,
        GIT_CONFIG_KEY_1: "user.name",
        GIT_CONFIG_VALUE_1: "x",
      },
    });
    expect(env.GIT_CONFIG_COUNT).toBe("2");
    expect(env.GIT_CONFIG_KEY_0).toBe("user.name");
    expect(env.GIT_CONFIG_VALUE_0).toBe("x");
    expect(env.GIT_CONFIG_KEY_1).toBe("core.hooksPath");
    expect(env.GIT_CONFIG_VALUE_1).toContain(join("external-push-guard", "w1"));
    expect(Object.values(env)).not.toContain(stale);
  });

  it.skipIf(process.platform === "win32")("unlocks neither a link nor its target outside the state root", () => {
    const f = fixture();
    const teamRoot = join(f.root, "team");
    const guardRoot = join(teamRoot, "external-push-guard");
    const guardDir = join(guardRoot, "w1");
    installExternalPushGuard({ worktree: f.work, guardDir, inherited: {} });
    const outsideDir = join(f.root, "outside-dir");
    const outsideFile = join(f.root, "outside-file");
    mkdirSync(outsideDir);
    chmodSync(outsideDir, 0o700);
    writeFileSync(outsideFile, "keep");
    chmodSync(outsideFile, 0o600);
    // A file link inside a guard directory and a directory link in the guard root, both pointing outside the state root.
    chmodSync(guardDir, 0o755);
    symlinkSync(outsideFile, join(guardDir, "pre-commit-link"));
    chmodSync(guardDir, 0o555);
    symlinkSync(outsideDir, join(guardRoot, "outside-link"));
    unlockExternalPushGuards(teamRoot);
    expect(statSync(outsideFile).mode & 0o777).toBe(0o600);
    expect(statSync(outsideDir).mode & 0o777).toBe(0o700);
    expect(lstatSync(join(guardDir, "pre-commit-link")).isSymbolicLink()).toBe(true);
    expect(lstatSync(join(guardRoot, "outside-link")).isSymbolicLink()).toBe(true);
  });

  it.skipIf(skipProtection)("removes a team state root that holds a read-only guard directory", async () => {
    const f = fixture();
    const teamRoot = join(f.root, "team");
    installExternalPushGuard({
      worktree: f.work,
      guardDir: join(teamRoot, "external-push-guard", "w1"),
      inherited: {},
    });
    // A plain removal fails on the read-only guard directory, as it did for a worker that is not root.
    expect(() => rmSync(teamRoot, { recursive: true, force: true })).toThrow();
    await removeTeamStateTree(teamRoot);
    expect(existsSync(teamRoot)).toBe(false);
  });

  it("carries the GIT_CONFIG_* variables passed through to the worker, and appends the guard after them", () => {
    const f = fixture();
    const saved = { ...process.env };
    try {
      process.env.OMC_TEAM_WORKER_ENV_PASSTHROUGH = "GIT_CONFIG_COUNT,GIT_CONFIG_KEY_0,GIT_CONFIG_VALUE_0";
      process.env.GIT_CONFIG_COUNT = "1";
      process.env.GIT_CONFIG_KEY_0 = "http.extraheader";
      process.env.GIT_CONFIG_VALUE_0 = "X-Test: 1";
      const env = externalWorkerPushGuardEnv({
        agentType: "codex",
        cwd: f.root,
        teamName: "t",
        workerName: "w1",
        worktree: f.work,
        prFlow: false,
        inherited: {},
      });
      expect(env.GIT_CONFIG_COUNT).toBe("2");
      expect(env.GIT_CONFIG_KEY_0).toBe("http.extraheader");
      expect(env.GIT_CONFIG_VALUE_0).toBe("X-Test: 1");
      expect(env.GIT_CONFIG_KEY_1).toBe("core.hooksPath");
    } finally {
      for (const key of Object.keys(process.env)) {
        if (!(key in saved)) delete process.env[key];
      }
      Object.assign(process.env, saved);
    }
  });

  it("runs the user's hooks from a core.hooksPath that reaches the worker through GIT_CONFIG_*", () => {
    const f = fixture();
    git(f.work, ["config", "--unset", "core.hooksPath"]);
    const passed = join(f.root, "passed-hooks");
    mkdirSync(passed);
    const marker = join(f.root, "passed-ran");
    hook(join(passed, "pre-commit"), `echo ran >> '${posix(marker)}'`);
    const env = {
      ...BASE_ENV,
      ...installExternalPushGuard({
        worktree: f.work,
        guardDir: f.guardDir,
        inherited: { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: passed },
      }),
    };
    const committed = git(f.work, ["commit", "-q", "--allow-empty", "-m", "passed"], env);
    expect(committed.status, committed.stderr).toBe(0);
    expect(readFileSync(marker, "utf8")).toBe("ran\n");
  });

  it("refuses the PR-flow push when origin has more than one pushurl", () => {
    const f = fixture();
    const other = join(f.root, "other.git");
    git(f.root, ["init", "-q", "--bare", other]);
    git(f.work, ["config", "--add", "remote.origin.pushurl", other]);
    git(f.work, ["config", "--add", "remote.origin.pushurl", f.origin]);
    const pushed = git(f.work, ["push", "origin", `HEAD:refs/heads/${OWN}`], guardFor(f, OWN));
    expect(pushed.status).not.toBe(0);
    expect(pushed.stderr).toContain("origin has several push URLs; the worker push guard allows exactly one.");
    expect(remoteRefs(other)).toBe("");
    expect(remoteRefs(f.origin)).toBe("");
  });

  describe("refuseEverywhere", () => {
    // The folder is a repository (the team repository) and holds a nested repository, backend, with its own origin.
    function nestedFixture() {
      const root = realpathSync.native(mkdtempSync(join(tmpdir(), "omc-push-guard-")));
      roots.push(root);
      const origin = join(root, "backend-origin.git");
      const workspace = join(root, "ws");
      const backend = join(workspace, "backend");
      git(root, ["init", "-q", "--bare", origin]);
      git(root, ["init", "-q", workspace]);
      git(workspace, ["commit", "-q", "--allow-empty", "-m", "init"]);
      git(root, ["init", "-q", backend]);
      git(backend, ["commit", "-q", "--allow-empty", "-m", "init"]);
      git(backend, ["remote", "add", "origin", origin]);
      return { root, origin, workspace, backend, guardDir: join(root, "guard") };
    }

    it("refuses a push from the nested repository when the option is set", () => {
      const f = nestedFixture();
      const env = {
        ...BASE_ENV,
        ...installExternalPushGuard({
          worktree: f.workspace,
          guardDir: f.guardDir,
          inherited: {},
          refuseEverywhere: true,
        }),
      };
      const pushed = git(f.backend, ["push", "origin", "HEAD:refs/heads/feature"], env);
      expect(pushed.status).not.toBe(0);
      expect(pushed.stderr).toContain("may not push");
      expect(remoteRefs(f.origin)).toBe("");
    });

    it("lets the same push through without the option, since the guard names only the folder's own repository", () => {
      const f = nestedFixture();
      const env = {
        ...BASE_ENV,
        ...installExternalPushGuard({ worktree: f.workspace, guardDir: f.guardDir, inherited: {} }),
      };
      const pushed = git(f.backend, ["push", "origin", "HEAD:refs/heads/feature"], env);
      expect(pushed.status, pushed.stderr).toBe(0);
      expect(remoteRefs(f.origin)).toBe("refs/heads/feature\n");
    });

    it("passes the option from the worker environment to the guard", () => {
      const f = nestedFixture();
      const env = {
        ...BASE_ENV,
        ...externalWorkerPushGuardEnv({
          agentType: "codex",
          cwd: f.workspace,
          teamName: "team-push",
          workerName: "w1",
          worktree: f.workspace,
          prFlow: false,
          inherited: {},
          refuseEverywhere: true,
        }),
      };
      const pushed = git(f.backend, ["push", "origin", "HEAD:refs/heads/feature"], env);
      expect(pushed.status).not.toBe(0);
      expect(pushed.stderr).toContain("may not push");
      expect(remoteRefs(f.origin)).toBe("");
    });
  });
});
