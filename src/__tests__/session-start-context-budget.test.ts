import { afterAll, describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "child_process";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "fs";
import { homedir, tmpdir } from "os";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { copyHookLibDir } from "./helpers/hook-lib.js";
import { repoMapTool } from "../tools/repo-map-tools.js";
import { resolveMemoryLocation } from "../lib/memory-location.js";
import { resolveSessionMemoryRoot } from "../hooks/project-memory/root.js";
import { saveProjectMemory } from "../hooks/project-memory/storage.js";
import { writePage } from "../hooks/wiki/storage.js";
import type { WikiPage } from "../hooks/wiki/types.js";
import { approveEntry } from "../features/memory/approvals.js";
import { readEntry } from "../features/memory/entries.js";
import { readState } from "../hooks/memory-recall/state.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
// The standalone template imports ./lib/ at load time; the installer provides that
// directory from scripts/lib, so the fixture mirrors the installed layout.
const STANDALONE_HOOKS_ROOT = mkdtempSync(join(tmpdir(), "omc-session-start-standalone-"));
copyHookLibDir(join(STANDALONE_HOOKS_ROOT, "lib"));
copyFileSync(join(__dirname, "..", "..", "templates", "hooks", "session-start.mjs"), join(STANDALONE_HOOKS_ROOT, "session-start.mjs"));
afterAll(() => rmSync(STANDALONE_HOOKS_ROOT, { recursive: true, force: true }));
const NODE = process.execPath;
const HOOK_SCRIPTS: Array<[string, string]> = [
  ["plugin", join(__dirname, "..", "..", "scripts", "session-start.mjs")],
  [
    "template",
    join(STANDALONE_HOOKS_ROOT, "session-start.mjs"),
  ],
];
const TRUNCATION_NOTICE = "[truncated to preserve SessionStart context budget]";
const SENTINEL = "END-OF-PRIORITY-CONTEXT-SENTINEL";
const REPO_ROOT = join(__dirname, "..", "..");
// The session id runHook gives the payload.
const SESSION_ID = "budget-env";
// Bridge bundles that stand in for dist/hooks/memory-recall-bridge.cjs: the memory module fails, or does not answer in time.
const REJECTING_BRIDGE = 'module.exports = new Proxy({ sessionStartMemory: () => Promise.reject(new Error("stub failure")) }, { get: (target, name) => (name in target ? target[name] : () => null) });\n';
const HANGING_BRIDGE = 'module.exports = new Proxy({ sessionStartMemory: () => new Promise(() => {}) }, { get: (target, name) => (name in target ? target[name] : () => null) });\n';

function runHook(
  script: string,
  project: string,
  home: string,
  extraEnv: Record<string, string>,
): string {
  const stdout = execFileSync(NODE, [script], {
    input: JSON.stringify({
      hook_event_name: "SessionStart",
      source: "startup",
      session_id: "budget-env",
      cwd: project,
    }),
    encoding: "utf-8",
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      OMC_NOTIFY: "0",
      ...extraEnv,
    },
    timeout: 15000,
  });
  const parsed = JSON.parse(stdout) as {
    hookSpecificOutput?: { additionalContext?: string };
  };
  return parsed.hookSpecificOutput?.additionalContext || "";
}

describe.each(HOOK_SCRIPTS)(
  "%s session-start.mjs honors OMC_SESSION_START_CONTEXT_BUDGET",
  (_label, script) => {
    let root: string;
    let project: string;
    let home: string;

    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), "omc-budget-env-"));
      project = join(root, "project");
      home = join(root, "home");
      mkdirSync(join(project, ".omc"), { recursive: true });
      mkdirSync(home, { recursive: true });
      execFileSync("git", ["init", "--quiet"], {
        cwd: project,
        stdio: "ignore",
      });
      // 7,000 chars of Priority Context: over the default 6,000-char aggregate budget on its own.
      writeFileSync(
        join(project, ".omc", "notepad.md"),
        `## Priority Context\n${"- keep this priority line\n".repeat(280)}${SENTINEL}\n`,
        "utf-8",
      );
    });

    afterEach(() => {
      rmSync(root, { recursive: true, force: true });
    });

    it("truncates to the 6000-char default when the variable is unset", () => {
      const context = runHook(script, project, home, {
        OMC_SESSION_START_CONTEXT_BUDGET: "",
      });
      expect(context.length).toBeLessThanOrEqual(6000);
      expect(context).toContain(TRUNCATION_NOTICE);
      expect(context).not.toContain(SENTINEL);
    });

    it("delivers the whole context when the variable raises the budget", () => {
      const context = runHook(script, project, home, {
        OMC_SESSION_START_CONTEXT_BUDGET: "20000",
      });
      expect(context).toContain(SENTINEL);
      expect(context).not.toContain(TRUNCATION_NOTICE);
    });

    it("ignores values that are not positive integers", () => {
      for (const invalid of ["abc", "0", "-500", "12.5"]) {
        const context = runHook(script, project, home, {
          OMC_SESSION_START_CONTEXT_BUDGET: invalid,
        });
        expect(context.length).toBeLessThanOrEqual(6000);
        expect(context).toContain(TRUNCATION_NOTICE);
      }
    });
  },
);

describe("plugin session-start.mjs with OMC_REPO_MAP_START=1", () => {
  const PLUGIN_SCRIPT = join(__dirname, "..", "..", "scripts", "session-start.mjs");
  // The refresh child is off, so a test builds the map cache itself. OMC_STATE_DIR is empty so the cache sits in the project's .omc folder, beside the notepad.
  const MAP_ENV = { OMC_REPO_MAP_START: "1", OMC_HOOK_BACKGROUND_CHILD: "1", OMC_STATE_DIR: "" };
  let root: string;
  let project: string;
  let home: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "omc-budget-map-"));
    project = join(root, "project");
    home = join(root, "home");
    mkdirSync(join(project, ".omc"), { recursive: true });
    mkdirSync(home, { recursive: true });
    execFileSync("git", ["init", "--quiet"], { cwd: project, stdio: "ignore" });
    writeFileSync(
      join(project, ".omc", "notepad.md"),
      `## Priority Context\n${"- keep this priority line\n".repeat(280)}${SENTINEL}\n`,
      "utf-8",
    );
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  // The map block is added only while its cache exists, and the budget grows only with the block (session-start.mjs, withRepoMap).
  async function buildMapCache() {
    writeFileSync(join(project, "a.ts"), "export function alpha(): number {\n  return 1;\n}\n", "utf-8");
    const previous = process.env.OMC_STATE_DIR;
    delete process.env.OMC_STATE_DIR;
    try {
      await repoMapTool.handler({ path: project });
    } finally {
      if (previous !== undefined) process.env.OMC_STATE_DIR = previous;
    }
  }

  it("grows the default budget by the map budget", async () => {
    // The notepad block is 7,378 characters and its sentinel ends at character 7,359, past the 6,000 default.
    // With the block present the budget is min(6,000 + 4,128, 9,800) = 9,800: the block fits with 2,422 characters left for the map.
    await buildMapCache();
    const context = runHook(PLUGIN_SCRIPT, project, home, { ...MAP_ENV, OMC_SESSION_START_CONTEXT_BUDGET: "" });
    expect(context).toContain("<repo-map>");
    expect(context.length).toBeLessThanOrEqual(9800);
    expect(context).toContain(SENTINEL);
    expect(context).not.toContain(TRUNCATION_NOTICE);
  }, 20_000);

  it("keeps the 6000-char default while there is no map block", () => {
    const context = runHook(PLUGIN_SCRIPT, project, home, { ...MAP_ENV, OMC_SESSION_START_CONTEXT_BUDGET: "" });
    expect(context).not.toContain("<repo-map>");
    expect(context.length).toBeLessThanOrEqual(6000);
    expect(context).toContain(TRUNCATION_NOTICE);
    expect(context).not.toContain(SENTINEL);
  });

  it("uses an explicit budget as it is", () => {
    const context = runHook(PLUGIN_SCRIPT, project, home, { ...MAP_ENV, OMC_SESSION_START_CONTEXT_BUDGET: "6000" });
    expect(context.length).toBeLessThanOrEqual(6000);
    expect(context).toContain(TRUNCATION_NOTICE);
  });
});

describe("plugin session-start.mjs with OMC_MEMORY=1", () => {
  const PLUGIN_SCRIPT = join(__dirname, "..", "..", "scripts", "session-start.mjs");
  let base: string;
  let project: string;
  let home: string;
  let savedEnv: Record<string, string | undefined>;

  // The memory location of the project, as the hook resolves it under the switch.
  function memoryNotepadPath(): string {
    const location = resolveMemoryLocation(project, { ...process.env, OMC_MEMORY: "1" });
    if (!location.ok) throw new Error(location.reason);
    return join(location.omcRoot, "notepad.md");
  }

  function writeMemoryNotepad(priority: string): void {
    const path = memoryNotepadPath();
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `## Priority Context\n\n${priority}\n\n## Working Memory\n`, "utf-8");
  }

  function resolvedMemoryRoot(): string {
    const session = resolveSessionMemoryRoot(project);
    if (!session.ok) throw new Error("no memory root for the project");
    return session.root;
  }

  // A page with recall set. Approved, the start shows it; not approved, it is servable and the start counts it as waiting.
  function writeRecallPage(filename: string, title: string, summary: string, approved: boolean): void {
    process.env.OMC_MEMORY = "1";
    try {
      const root = resolvedMemoryRoot();
      const page: WikiPage = {
        filename,
        content: `${title} body.`,
        frontmatter: {
          title,
          tags: [],
          created: "2000-01-01T00:00:00.000Z",
          updated: "2000-01-01T00:00:00.000Z",
          sources: [],
          links: [],
          category: "decision",
          confidence: "high",
          schemaVersion: 1,
          recall: true,
          recall_summary: summary,
        },
      };
      writePage(root, page);
      if (approved) {
        const entry = readEntry(root, filename);
        if (entry === null) throw new Error(`no entry ${filename}`);
        approveEntry(root, filename, entry.sha256);
      }
    } finally {
      delete process.env.OMC_MEMORY;
    }
  }

  function writeWaitingPage(title: string): void {
    writeRecallPage("waiting.md", title, "waiting summary", false);
  }

  function writeApprovedPage(filename: string, title: string, summary: string): void {
    writeRecallPage(filename, title, summary, true);
  }

  /** Project memory with one directive, in the memory location the start reads under the switch. */
  async function seedDirective(directive: string): Promise<void> {
    await saveProjectMemory(resolvedMemoryRoot(), {
      version: "1.0.0",
      lastScanned: Date.now(),
      projectRoot: project,
      techStack: { languages: [], frameworks: [], packageManager: null, runtime: null },
      build: { buildCommand: null, testCommand: null, lintCommand: null, devCommand: null, scripts: {} },
      conventions: { namingStyle: null, importStyle: null, testPattern: null, fileOrganization: null },
      structure: { isMonorepo: false, workspaces: [], mainDirectories: [], gitBranches: null },
      customNotes: [],
      directoryMap: {},
      hotPaths: [],
      userDirectives: [{ id: "d1", timestamp: 1, directive, context: "", source: "explicit", priority: "normal" }],
    } as never);
  }

  // The plugin script in a directory of its own, beside a bridge bundle that stands in for dist/. The runtime stays the repository
  // (CLAUDE_PLUGIN_ROOT), so the project memory modules load as usual and only the memory module is the stand-in.
  function scriptWithBridge(bridge: string): string {
    const copy = mkdtempSync(join(base, "copy-"));
    mkdirSync(join(copy, "scripts"), { recursive: true });
    copyFileSync(PLUGIN_SCRIPT, join(copy, "scripts", "session-start.mjs"));
    copyHookLibDir(join(copy, "scripts", "lib"));
    mkdirSync(join(copy, "dist", "hooks"), { recursive: true });
    writeFileSync(join(copy, "dist", "hooks", "memory-recall-bridge.cjs"), bridge, "utf-8");
    return join(copy, "scripts", "session-start.mjs");
  }

  // The notepad and the rules come back the old way, and no title of a page without approval is shown.
  function expectFallback(context: string): void {
    expect(context).toContain("[Memory: the memory context is left out at this start");
    expect(context).not.toContain("[MEMORY CONTEXT]");
    expect(context).toContain("[NOTEPAD - Priority Context]");
    expect(context).toContain("FALLBACK-PRIORITY-MARK");
    expect(context).toContain("FALLBACK-RULE-MARK");
    expect(context).not.toContain("WAITING-TITLE-MARK");
  }

  beforeEach(() => {
    savedEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, OMC_MEMORY: process.env.OMC_MEMORY };
    // Memory locations are read under the home directory, so the test home and project sit under the real one.
    base = realpathSync(mkdtempSync(join(homedir(), "omc-budget-memory-")));
    project = join(base, "project");
    home = join(base, "home");
    mkdirSync(project, { recursive: true });
    mkdirSync(home, { recursive: true });
    execFileSync("git", ["init", "--quiet"], { cwd: project, stdio: "ignore" });
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    delete process.env.OMC_MEMORY;
  });

  afterEach(() => {
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(base, { recursive: true, force: true });
  });

  it("restores the notepad label on the Priority Context of the memory context", () => {
    writeMemoryNotepad("- keep MEMORY-PRIORITY-MARK");
    const context = runHook(PLUGIN_SCRIPT, project, home, { OMC_MEMORY: "1" });
    expect(context).toContain("[NOTEPAD - Priority Context]");
    expect(context).toContain("MEMORY-PRIORITY-MARK");
  });

  it("keeps the rules in the memory context and leaves them out of the project summary", async () => {
    await seedDirective("RULE-MARK");
    const context = runHook(PLUGIN_SCRIPT, project, home, { OMC_MEMORY: "1" });
    expect(context).toContain("[MEMORY CONTEXT]");
    expect(context.split("RULE-MARK")).toHaveLength(2);
  });

  it("names a page waiting for approval by count and does not list its title", () => {
    writeWaitingPage("WAITING-TITLE-MARK");
    const context = runHook(PLUGIN_SCRIPT, project, home, { OMC_MEMORY: "1" });
    expect(context).toContain("1 page waits for approval");
    expect(context).toContain("omc memory approve");
    expect(context).not.toContain("WAITING-TITLE-MARK");
  });

  it("cleans the memory context with the text cleaning switch", () => {
    writeMemoryNotepad("- MEMORY-CLEAN-MARK\u202Eafter");
    const context = runHook(PLUGIN_SCRIPT, project, home, { OMC_MEMORY: "1", OMC_CONTEXT_TEXT_SANITIZE: "1" });
    expect(context).toContain("MEMORY-CLEAN-MARK");
    expect(context).not.toContain("\u202E");
  });

  it("keeps the notepad Priority Context and no memory context when the switch is off", () => {
    mkdirSync(join(project, ".omc"), { recursive: true });
    writeFileSync(join(project, ".omc", "notepad.md"), "## Priority Context\n\n- OFF-PRIORITY-MARK\n\n## Working Memory\n");
    const context = runHook(PLUGIN_SCRIPT, project, home, { OMC_MEMORY: "" });
    expect(context).toContain("[NOTEPAD - Priority Context]");
    expect(context).toContain("OFF-PRIORITY-MARK");
    expect(context).not.toContain("[MEMORY CONTEXT]");
  });

  it("counts a page as shown only when the output carries its memory section whole", () => {
    writeApprovedPage("deploy.md", "Deploy", "Deploy ships on Thursday");
    const memoryRoot = resolvedMemoryRoot();
    // A budget that cannot hold the memory section: the section is left out, so its page is not recorded.
    runHook(PLUGIN_SCRIPT, project, home, { OMC_MEMORY: "1", OMC_SESSION_START_CONTEXT_BUDGET: "100" });
    expect(Object.keys(readState(memoryRoot, SESSION_ID).injected)).not.toContain("wiki:deploy");
    // The default budget carries the whole section, so the page is recorded.
    const context = runHook(PLUGIN_SCRIPT, project, home, { OMC_MEMORY: "1" });
    expect(context).toContain("(wiki:deploy)");
    expect(Object.keys(readState(memoryRoot, SESSION_ID).injected)).toContain("wiki:deploy");
  });

  it("falls back to the notepad and the rules, and shows no page title, when the memory module fails", async () => {
    writeMemoryNotepad("- FALLBACK-PRIORITY-MARK");
    writeWaitingPage("WAITING-TITLE-MARK");
    await seedDirective("FALLBACK-RULE-MARK");
    const script = scriptWithBridge(REJECTING_BRIDGE);
    const context = runHook(script, project, home, { OMC_MEMORY: "1", CLAUDE_PLUGIN_ROOT: REPO_ROOT });
    expectFallback(context);
  }, 30_000);

  it("falls back to the notepad and the rules, and shows no page title, when the memory module runs past the time limit", async () => {
    writeMemoryNotepad("- FALLBACK-PRIORITY-MARK");
    writeWaitingPage("WAITING-TITLE-MARK");
    await seedDirective("FALLBACK-RULE-MARK");
    const script = scriptWithBridge(HANGING_BRIDGE);
    const context = runHook(script, project, home, { OMC_MEMORY: "1", CLAUDE_PLUGIN_ROOT: REPO_ROOT });
    expectFallback(context);
  }, 30_000);
});
