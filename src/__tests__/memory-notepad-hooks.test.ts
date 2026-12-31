import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { resolveMemoryLocation } from "../lib/memory-location.js";
import { memoryOmcRoot } from "../../scripts/lib/state-root.mjs";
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

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], { cwd, stdio: "ignore" });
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
    root = realpathSync(mkdtempSync(join(tmpdir(), "omc-memory-root-")));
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
      }
    },
    HOOK_TIMEOUT_MS,
  );
});
