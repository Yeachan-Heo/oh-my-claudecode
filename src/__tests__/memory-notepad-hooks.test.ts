import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { homedir, tmpdir } from "os";
import { delimiter, dirname, join } from "path";
import { fileURLToPath } from "url";
import { checkoutIdentity, resolveMemoryLocation } from "../lib/memory-location.js";
import { checkoutIdentityOf, memoryOmcRoot, memoryProjectRootOf } from "../../scripts/lib/memory-root.mjs";
import { copyHookLibDir } from "./helpers/hook-lib.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO = join(__dirname, "..", "..");
const NODE = process.execPath;
const HOOK_TIMEOUT_MS = 30_000;

// The standalone templates import ./lib/ at load time; the installer provides that directory from scripts/lib, so the fixture
// mirrors the installed layout.
const STANDALONE_HOOKS_ROOT = mkdtempSync(join(tmpdir(), "omc-memory-notepad-standalone-"));
copyHookLibDir(join(STANDALONE_HOOKS_ROOT, "lib"));
copyFileSync(join(REPO, "templates", "hooks", "session-start.mjs"), join(STANDALONE_HOOKS_ROOT, "session-start.mjs"));
copyFileSync(join(REPO, "templates", "hooks", "post-tool-use.mjs"), join(STANDALONE_HOOKS_ROOT, "post-tool-use.mjs"));
afterAll(() => rmSync(STANDALONE_HOOKS_ROOT, { recursive: true, force: true }));

const SESSION_START_HOOKS: Array<[string, string]> = [
  ["plugin", join(REPO, "scripts", "session-start.mjs")],
  ["template", join(STANDALONE_HOOKS_ROOT, "session-start.mjs")],
];
const TEMPLATE_POST_TOOL_USE = join(STANDALONE_HOOKS_ROOT, "post-tool-use.mjs");

const PRIORITY_TEXT = "Release checklist: run the migration check before tagging.";
const WORKING_MEMORY_TEXT = "working memory is not priority context";

function notepad(priority: string): string {
  return [
    "# Notepad",
    "<!-- Auto-managed by OMC. Manual edits preserved in MANUAL section. -->",
    "",
    "## Priority Context",
    "<!-- ALWAYS loaded. Keep under 500 chars. Critical discoveries only. -->",
    priority,
    "",
    "## Working Memory",
    "<!-- Session notes. Auto-pruned after 7 days. -->",
    "### 2026-11-12 09:30",
    WORKING_MEMORY_TEXT,
    "",
    "## MANUAL",
    "<!-- User content. Never auto-pruned. -->",
    "",
  ].join("\n");
}

// The environment of a hook run: its home is the test's, and OMC_MEMORY is off unless the test sets it.
function hookEnv(home: string, extra: Record<string, string>): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    OMC_NOTIFY: "0",
    OMC_MEMORY: "",
    OMC_MEMORY_INDEX: "0",
    ...extra,
  };
}

// The additional context a SessionStart hook answers with.
function sessionStart(script: string, cwd: string, home: string, extra: Record<string, string> = {}): string {
  const stdout = execFileSync(NODE, [script], {
    input: JSON.stringify({ hook_event_name: "SessionStart", source: "startup", session_id: "memory-notepad", cwd }),
    encoding: "utf-8",
    env: hookEnv(home, extra),
    timeout: HOOK_TIMEOUT_MS,
  });
  const parsed = JSON.parse(stdout) as { hookSpecificOutput?: { additionalContext?: string } };
  return parsed.hookSpecificOutput?.additionalContext || "";
}

// The PostToolUse of a subagent whose answer carries a priority remember tag, run through the template hook under OMC_MEMORY=1.
function rememberPriority(cwd: string, home: string, note: string): void {
  execFileSync(NODE, [TEMPLATE_POST_TOOL_USE], {
    input: JSON.stringify({
      hook_event_name: "PostToolUse",
      tool_name: "Task",
      tool_input: { prompt: "check the release" },
      tool_response: `done\n<remember priority>${note}</remember>`,
      cwd,
      session_id: "memory-notepad",
    }),
    encoding: "utf-8",
    env: hookEnv(home, { OMC_MEMORY: "1" }),
    timeout: HOOK_TIMEOUT_MS,
  });
}

// The commit identity comes from the environment, not from git configuration.
const GIT_IDENTITY = {
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "ignore", env: { ...process.env, ...GIT_IDENTITY } });
}

describe("notepad of OMC_MEMORY=1 in the session-start and post-tool-use hooks", () => {
  let root: string;
  let project: string;
  let home: string;

  beforeEach(() => {
    vi.stubEnv("OMC_STATE_DIR", undefined);
    root = realpathSync(mkdtempSync(join(tmpdir(), "omc-memory-notepad-")));
    project = join(root, "project");
    home = join(root, "home");
    mkdirSync(project);
    mkdirSync(home);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it.each(SESSION_START_HOOKS)(
    "%s hook injects the Priority Context of a folder without git from its own .omc under OMC_MEMORY=1",
    (_label, script) => {
      mkdirSync(join(project, ".omc"), { recursive: true });
      writeFileSync(join(project, ".omc", "notepad.md"), notepad(PRIORITY_TEXT), "utf-8");

      const context = sessionStart(script, project, home, { OMC_MEMORY: "1" });

      expect(context).toContain(PRIORITY_TEXT);
      expect(context).not.toContain(WORKING_MEMORY_TEXT);
    },
    HOOK_TIMEOUT_MS,
  );

  it.each(SESSION_START_HOOKS)(
    "%s hook reads no notepad of a folder without git when OMC_MEMORY is off",
    (_label, script) => {
      mkdirSync(join(project, ".omc"), { recursive: true });
      writeFileSync(join(project, ".omc", "notepad.md"), notepad(PRIORITY_TEXT), "utf-8");

      expect(sessionStart(script, project, home)).not.toContain(PRIORITY_TEXT);
    },
    HOOK_TIMEOUT_MS,
  );

  it.each(SESSION_START_HOOKS)(
    "%s hook injects the Priority Context of a repository from its .omc under OMC_MEMORY=1",
    (_label, script) => {
      git(project, "init", "-q");
      mkdirSync(join(project, ".omc"), { recursive: true });
      writeFileSync(join(project, ".omc", "notepad.md"), notepad(PRIORITY_TEXT), "utf-8");

      expect(sessionStart(script, project, home, { OMC_MEMORY: "1" })).toContain(PRIORITY_TEXT);
    },
    HOOK_TIMEOUT_MS,
  );

  it.each(SESSION_START_HOOKS)(
    "%s hook reads no notepad of a home directory under OMC_MEMORY=1, whose memory location is refused",
    (_label, script) => {
      mkdirSync(join(home, ".omc"), { recursive: true });
      writeFileSync(join(home, ".omc", "notepad.md"), notepad(PRIORITY_TEXT), "utf-8");

      expect(sessionStart(script, home, home, { OMC_MEMORY: "1" })).not.toContain(PRIORITY_TEXT);
    },
    HOOK_TIMEOUT_MS,
  );

  it.each(SESSION_START_HOOKS)(
    "%s hook reads the note a subagent left through the template PostToolUse hook from the same file",
    (_label, script) => {
      rememberPriority(project, home, "Deploy key lives in the vault.");

      expect(readFileSync(join(project, ".omc", "notepad.md"), "utf-8")).toContain("Deploy key lives in the vault.");
      expect(sessionStart(script, project, home, { OMC_MEMORY: "1" })).toContain("Deploy key lives in the vault.");
    },
    HOOK_TIMEOUT_MS,
  );
});

describe("memoryOmcRoot", () => {
  let root: string;
  let home: string;

  beforeEach(() => {
    vi.stubEnv("OMC_STATE_DIR", undefined);
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "omc-memory-root-")));
    home = join(root, "home");
    mkdirSync(home);
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it(
    "gives each kind of directory the memory location resolveMemoryLocation gives, and refuses the home directory",
    async () => {
      const repo = join(root, "repo");
      mkdirSync(repo);
      git(repo, "init", "-q");
      git(repo, "commit", "-q", "--allow-empty", "-m", "init");
      const worktree = join(root, "worktree");
      git(repo, "worktree", "add", "-q", worktree, "-b", "feature");
      mkdirSync(join(worktree, "src"));
      const plain = join(root, "plain");
      mkdirSync(plain);
      const folderInHomeRepo = join(home, "folder");
      mkdirSync(folderInHomeRepo, { recursive: true });
      git(home, "init", "-q");

      expect(await memoryOmcRoot(repo)).toBe(join(repo, ".omc"));
      expect(await memoryOmcRoot(join(worktree, "src"))).toBe(join(repo, ".omc"));
      expect(await memoryOmcRoot(plain)).toBe(join(plain, ".omc"));
      expect(await memoryOmcRoot(folderInHomeRepo)).toBe(join(folderInHomeRepo, ".omc"));
      expect(await memoryOmcRoot(home)).toBeNull();

      for (const dir of [repo, join(worktree, "src"), plain, folderInHomeRepo, home]) {
        const location = resolveMemoryLocation(dir);
        expect(await memoryOmcRoot(dir)).toBe(location.ok ? location.omcRoot : null);
        expect(memoryProjectRootOf(dir)).toBe(location.ok ? location.projectRoot : null);
      }
    },
    HOOK_TIMEOUT_MS,
  );

  it(
    "gives a linked worktree of a bare repository, and a submodule with its linked worktree, the location resolveMemoryLocation gives",
    async () => {
      const repo = join(root, "repo");
      mkdirSync(repo);
      git(repo, "init", "-q");
      git(repo, "commit", "-q", "--allow-empty", "-m", "init");
      const bare = join(root, "bare.git");
      execFileSync("git", ["clone", "-q", "--bare", repo, bare]);
      const bareWorktree = join(root, "bare-worktree");
      git(bare, "worktree", "add", "-q", bareWorktree, "-b", "feature");

      const origin = join(root, "origin");
      mkdirSync(origin);
      git(origin, "init", "-q");
      git(origin, "commit", "-q", "--allow-empty", "-m", "init");
      const superproject = join(root, "superproject");
      mkdirSync(superproject);
      git(superproject, "init", "-q");
      git(superproject, "-c", "protocol.file.allow=always", "submodule", "add", "-q", origin, "sub");
      const sub = join(superproject, "sub");
      const subWorktree = join(root, "sub-worktree");
      git(sub, "worktree", "add", "-q", subWorktree, "-b", "feature");

      expect(await memoryOmcRoot(bareWorktree)).toBe(join(bare, ".omc"));
      expect(await memoryOmcRoot(sub)).toBe(join(superproject, ".omc"));
      expect(await memoryOmcRoot(subWorktree)).toBe(join(superproject, ".omc"));
      for (const dir of [bareWorktree, sub, subWorktree]) {
        const location = resolveMemoryLocation(dir);
        expect(location.ok).toBe(true);
        expect(await memoryOmcRoot(dir)).toBe(location.ok ? location.omcRoot : null);
        expect(memoryProjectRootOf(dir)).toBe(location.ok ? location.projectRoot : null);
      }
    },
    HOOK_TIMEOUT_MS,
  );

  it(
    "centralizes a repository and a bare repository under OMC_STATE_DIR, and keeps a folder in its own .omc",
    async () => {
      const state = join(root, "state");
      vi.stubEnv("OMC_STATE_DIR", state);
      const repo = join(root, "repo");
      mkdirSync(repo);
      git(repo, "init", "-q");
      git(repo, "commit", "-q", "--allow-empty", "-m", "init");
      const bare = join(root, "bare.git");
      execFileSync("git", ["clone", "-q", "--bare", repo, bare]);
      const folder = join(root, "folder");
      mkdirSync(folder);

      expect((await memoryOmcRoot(repo))?.startsWith(state)).toBe(true);
      expect((await memoryOmcRoot(bare))?.startsWith(state)).toBe(true);
      expect(await memoryOmcRoot(bare)).not.toContain("non-git");
      expect(await memoryOmcRoot(folder)).toBe(join(folder, ".omc"));
      for (const dir of [repo, bare, folder]) {
        const location = resolveMemoryLocation(dir);
        expect(await memoryOmcRoot(dir)).toBe(location.ok ? location.omcRoot : null);
      }
    },
    HOOK_TIMEOUT_MS,
  );
});

// A workspace marker counts only outside the temp directory (isSensitiveStateLocation), so this fixture lives in the home
// directory of the run instead.
describe("memoryOmcRoot in a workspace inside a repository", () => {
  let root: string;

  beforeEach(() => {
    vi.stubEnv("OMC_STATE_DIR", undefined);
    root = realpathSync.native(mkdtempSync(join(homedir(), "omc-memory-workspace-")));
    const home = join(root, "home");
    mkdirSync(home);
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it(
    "gives the workspace its own .omc, as resolveMemoryLocation does, and does not use the repository's",
    async () => {
      const repo = join(root, "repo");
      const workspace = join(repo, "ws");
      mkdirSync(join(workspace, "app"), { recursive: true });
      git(repo, "init", "-q");
      writeFileSync(join(workspace, ".omc-workspace"), "{}\n");

      expect(await memoryOmcRoot(join(workspace, "app"))).toBe(join(workspace, ".omc"));
      expect(memoryProjectRootOf(join(workspace, "app"))).toBe(workspace);
      expect(resolveMemoryLocation(join(workspace, "app"))).toMatchObject({ ok: true, projectRoot: workspace, omcRoot: join(workspace, ".omc") });
    },
    HOOK_TIMEOUT_MS,
  );
});

// The script resolvers (memory-root.mjs) and the TypeScript ones (memory-location.ts) name the same memory root, .omc and checkout identity
// for every layout a checkout can have.
describe("script and TypeScript agree on the location and the checkout identity of every layout", () => {
  let root: string;

  beforeEach(() => {
    vi.stubEnv("OMC_STATE_DIR", undefined);
    root = realpathSync.native(mkdtempSync(join(homedir(), "omc-memory-agree-")));
    const home = join(root, "home");
    mkdirSync(home);
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  // A null identity is a refused location: both sides give null for the project root, the .omc and the identity.
  async function expectAgreement(dir: string, identity: string | null): Promise<void> {
    const location = resolveMemoryLocation(dir);
    expect(location.ok).toBe(identity !== null);
    expect(memoryProjectRootOf(dir)).toBe(location.ok ? location.projectRoot : null);
    expect(await memoryOmcRoot(dir)).toBe(location.ok ? location.omcRoot : null);
    expect(checkoutIdentityOf(dir)).toBe(checkoutIdentity(dir));
    expect(checkoutIdentityOf(dir)).toBe(identity);
  }

  // For a layout whose identity the table does not fix: the two sides still agree on the project root, the .omc and the identity.
  async function expectAgreementOnly(dir: string): Promise<void> {
    const location = resolveMemoryLocation(dir);
    expect(memoryProjectRootOf(dir)).toBe(location.ok ? location.projectRoot : null);
    expect(await memoryOmcRoot(dir)).toBe(location.ok ? location.omcRoot : null);
    expect(checkoutIdentityOf(dir)).toBe(checkoutIdentity(dir));
  }

  function repository(name: string): string {
    const repo = join(root, name);
    mkdirSync(repo);
    git(repo, "init", "-q");
    git(repo, "commit", "-q", "--allow-empty", "-m", "init");
    return repo;
  }

  it(
    "agrees for the main worktree, a linked worktree, a bare repository and a linked worktree of it",
    async () => {
      const repo = repository("repo");
      mkdirSync(join(repo, "src"));
      const linked = join(root, "linked");
      git(repo, "worktree", "add", "-q", linked, "-b", "feature");
      const bare = join(root, "bare.git");
      execFileSync("git", ["clone", "-q", "--bare", repo, bare]);
      const bareLinked = join(root, "bare-linked");
      git(bare, "worktree", "add", "-q", bareLinked, "-b", "bare-feature");

      await expectAgreement(repo, ".");
      await expectAgreement(join(repo, "src"), ".");
      await expectAgreement(linked, "worktrees/linked");
      await expectAgreement(bare, ".");
      await expectAgreement(bareLinked, "worktrees/bare-linked");
    },
    HOOK_TIMEOUT_MS,
  );

  it(
    "agrees for a container of a bare repository, and for a submodule in the main and in a linked worktree of its superproject",
    async () => {
      const origin = repository("origin");
      const container = join(root, "container");
      mkdirSync(container);
      execFileSync("git", ["clone", "-q", "--bare", origin, join(container, ".bare")]);
      writeFileSync(join(container, ".git"), "gitdir: ./.bare\n");
      const containerLinked = join(root, "container-linked");
      git(container, "worktree", "add", "-q", containerLinked, "-b", "feature");

      const superproject = repository("superproject");
      git(superproject, "-c", "protocol.file.allow=always", "submodule", "add", "-q", origin, "sub");
      git(superproject, "commit", "-q", "-m", "add sub");
      const superLinked = join(root, "super-linked");
      git(superproject, "worktree", "add", "-q", superLinked, "-b", "feature");
      git(superLinked, "-c", "protocol.file.allow=always", "submodule", "update", "--init", "-q");

      await expectAgreement(container, ".");
      expect(memoryProjectRootOf(container)).toBe(join(container, ".bare"));
      await expectAgreement(containerLinked, "worktrees/container-linked");
      await expectAgreement(join(superproject, "sub"), ".");
      await expectAgreement(join(superLinked, "sub"), "worktrees/super-linked");
    },
    HOOK_TIMEOUT_MS,
  );

  it(
    "agrees for a folder without git, a workspace holding a repository and its linked worktree, and under OMC_STATE_DIR",
    async () => {
      const folder = join(root, "folder");
      mkdirSync(folder);
      const workspace = join(root, "workspace");
      mkdirSync(workspace);
      writeFileSync(join(workspace, ".omc-workspace"), "{}\n");
      const app = join(workspace, "app");
      mkdirSync(app);
      git(app, "init", "-q");
      git(app, "commit", "-q", "--allow-empty", "-m", "init");
      const appLinked = join(workspace, "app-linked");
      git(app, "worktree", "add", "-q", appLinked, "-b", "feature");

      await expectAgreement(folder, ".");
      await expectAgreement(app, "app:.");
      await expectAgreement(appLinked, "app:worktrees/app-linked");
      vi.stubEnv("OMC_STATE_DIR", join(root, "state"));
      await expectAgreement(app, "app:.");
      await expectAgreement(appLinked, "app:worktrees/app-linked");
    },
    HOOK_TIMEOUT_MS,
  );

  it(
    "agrees for a bare repository kept in the .git directory of a folder, which is the memory project of its own",
    async () => {
      const origin = repository("origin");
      const folder = join(root, "bare-in-git");
      mkdirSync(folder);
      execFileSync("git", ["clone", "-q", "--bare", origin, join(folder, ".git")]);

      await expectAgreement(folder, ".");
      expect(memoryProjectRootOf(folder)).toBe(join(folder, ".git"));
    },
    HOOK_TIMEOUT_MS,
  );

  it(
    "refuses a linked worktree whose back pointer names another path, as checkoutIdentity does",
    async () => {
      const repo = repository("repo");
      const linked = join(root, "linked");
      git(repo, "worktree", "add", "-q", linked, "-b", "feature");
      writeFileSync(join(repo, ".git", "worktrees", "linked", "gitdir"), `${join(root, "elsewhere", ".git")}\n`);

      await expectAgreement(linked, null);
    },
    HOOK_TIMEOUT_MS,
  );

  it(
    "agrees for a submodule of a workspace, with the identity of its outermost superproject prefixed by its path from the workspace root",
    async () => {
      const workspace = join(root, "submodule-workspace");
      mkdirSync(workspace);
      writeFileSync(join(workspace, ".omc-workspace"), "{}\n");
      const origin = repository("origin");
      const superproject = join(workspace, "super");
      mkdirSync(superproject);
      git(superproject, "init", "-q");
      git(superproject, "commit", "-q", "--allow-empty", "-m", "init");
      git(superproject, "-c", "protocol.file.allow=always", "submodule", "add", "-q", origin, "sub");
      git(superproject, "commit", "-q", "-m", "add sub");

      await expectAgreement(superproject, "super:.");
      await expectAgreement(join(superproject, "sub"), "super:.");
    },
    HOOK_TIMEOUT_MS,
  );

  it(
    "agrees for a submodule the superproject has not initialized, in a clone of it",
    async () => {
      const origin = repository("origin");
      const superproject = repository("superproject");
      git(superproject, "-c", "protocol.file.allow=always", "submodule", "add", "-q", origin, "sub");
      git(superproject, "commit", "-q", "-m", "add sub");
      const copy = join(root, "copy");
      execFileSync("git", ["clone", "-q", superproject, copy]);

      await expectAgreementOnly(copy);
      await expectAgreementOnly(join(copy, "sub"));
    },
    HOOK_TIMEOUT_MS,
  );
});

// The git calls a memory location costs. A git on PATH logs each call and then runs the real program; a second question about the
// same directory in the same process asks git nothing. Windows is skipped: the shim is a shell script.
describe.skipIf(process.platform === "win32")("git calls of the memory project in the script resolver", () => {
  let root: string;
  let log: string;

  // The calls logged so far. The shim is on PATH from the start, so a question's cost is the difference of two counts.
  function gitCalls(): number {
    return existsSync(log) ? readFileSync(log, "utf-8").split("\n").filter((line) => line !== "").length : 0;
  }

  beforeEach(() => {
    vi.stubEnv("OMC_STATE_DIR", undefined);
    root = realpathSync.native(mkdtempSync(join(homedir(), "omc-memory-git-calls-")));
    const home = join(root, "home");
    mkdirSync(home);
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    const shimDir = join(root, "shim");
    mkdirSync(shimDir);
    writeFileSync(
      join(shimDir, "git"),
      '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$OMC_GIT_CALL_LOG"\nPATH="$OMC_GIT_REAL_PATH"\nexec git "$@"\n',
      { mode: 0o755 },
    );
    log = join(root, "git-calls.log");
    vi.stubEnv("OMC_GIT_CALL_LOG", log);
    vi.stubEnv("OMC_GIT_REAL_PATH", process.env.PATH ?? "");
    vi.stubEnv("PATH", `${shimDir}${delimiter}${process.env.PATH ?? ""}`);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it("asks git at most 7 times for a linked worktree, and nothing for a second question about it", () => {
    const repo = join(root, "repo");
    mkdirSync(repo);
    git(repo, "init", "-q");
    git(repo, "commit", "-q", "--allow-empty", "-m", "init");
    const linked = join(root, "linked");
    git(repo, "worktree", "add", "-q", linked, "-b", "feature");

    const before = gitCalls();
    expect(memoryProjectRootOf(linked)).toBe(repo);
    expect(gitCalls() - before).toBeLessThanOrEqual(7);

    const asked = gitCalls();
    expect(checkoutIdentityOf(linked)).toBe("worktrees/linked");
    expect(memoryProjectRootOf(linked)).toBe(repo);
    expect(gitCalls() - asked).toBe(0);
  }, HOOK_TIMEOUT_MS);

  it("asks git at most 5 times for a repository, and nothing for a second question about a directory in it", () => {
    const repo = join(root, "repo");
    mkdirSync(join(repo, "src"), { recursive: true });
    git(repo, "init", "-q");
    git(repo, "commit", "-q", "--allow-empty", "-m", "init");

    const before = gitCalls();
    expect(memoryProjectRootOf(join(repo, "src"))).toBe(repo);
    expect(gitCalls() - before).toBeLessThanOrEqual(5);

    const asked = gitCalls();
    expect(checkoutIdentityOf(join(repo, "src"))).toBe(".");
    expect(memoryProjectRootOf(join(repo, "src"))).toBe(repo);
    expect(gitCalls() - asked).toBe(0);
  }, HOOK_TIMEOUT_MS);

  it("asks git nothing for a second question about a submodule and a linked worktree, both in a workspace", () => {
    const workspace = join(root, "workspace");
    mkdirSync(workspace);
    writeFileSync(join(workspace, ".omc-workspace"), "{}\n");
    const origin = join(root, "origin");
    mkdirSync(origin);
    git(origin, "init", "-q");
    git(origin, "commit", "-q", "--allow-empty", "-m", "init");
    const superproject = join(workspace, "super");
    mkdirSync(superproject);
    git(superproject, "init", "-q");
    git(superproject, "commit", "-q", "--allow-empty", "-m", "init");
    git(superproject, "-c", "protocol.file.allow=always", "submodule", "add", "-q", origin, "sub");
    git(superproject, "commit", "-q", "-m", "add sub");
    const app = join(workspace, "app");
    mkdirSync(app);
    git(app, "init", "-q");
    git(app, "commit", "-q", "--allow-empty", "-m", "init");
    const appLinked = join(workspace, "app-linked");
    git(app, "worktree", "add", "-q", appLinked, "-b", "feature");

    const sub = join(superproject, "sub");
    expect(memoryProjectRootOf(sub)).toBe(workspace);
    expect(memoryProjectRootOf(appLinked)).toBe(workspace);
    const asked = gitCalls();
    expect(checkoutIdentityOf(sub)).toBe("super:.");
    expect(checkoutIdentityOf(appLinked)).toBe("app:worktrees/app-linked");
    expect(memoryProjectRootOf(sub)).toBe(workspace);
    expect(memoryProjectRootOf(appLinked)).toBe(workspace);
    expect(gitCalls() - asked).toBe(0);
  }, HOOK_TIMEOUT_MS);
});
