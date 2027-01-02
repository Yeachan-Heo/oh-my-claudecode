import { afterAll, beforeAll, describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "child_process";
import { createHash } from "crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { homedir, tmpdir } from "os";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { copyHookLibDir } from "./helpers/hook-lib.js";
import { removeTree } from "./helpers/remove-tree.js";
import { repoMapTool } from "../tools/repo-map-tools.js";
import { resolveMemoryLocation } from "../lib/memory-location.js";
import { resolveSessionMemoryRoot } from "../hooks/project-memory/root.js";
import { saveProjectMemory } from "../hooks/project-memory/storage.js";
import { writePage } from "../hooks/wiki/storage.js";
import type { WikiPage } from "../hooks/wiki/types.js";
import { approveEntry } from "../features/memory/approvals.js";
import { readEntry } from "../features/memory/entries.js";
import { readState } from "../hooks/memory-recall/state.js";
import { notReviewedItemsOf } from "../features/memory/transition.js";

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
// The session id runHook gives the payload by default.
const SESSION_ID = "budget-env";
// A later session of the same project. Its length matches SESSION_ID, so the context sizes of two starts compare directly.
const LATER_SESSION_ID = "budget-two";
// Bridge bundles that stand in for dist/hooks/memory-recall-bridge.cjs: the memory module fails, or does not answer in time.
const REJECTING_BRIDGE = 'module.exports = new Proxy({ sessionStartMemory: () => Promise.reject(new Error("stub failure")) }, { get: (target, name) => (name in target ? target[name] : () => null) });\n';
// The same bridge, but it records the call in a marker file before it never answers: the test checks that the start called it.
function hangingBridge(marker: string): string {
  return `const { writeFileSync } = require("fs");\nmodule.exports = new Proxy({ sessionStartMemory: () => { writeFileSync(${JSON.stringify(marker)}, "called"); return new Promise(() => {}); } }, { get: (target, name) => (name in target ? target[name] : () => null) });\n`;
}
// A bundle built before the memory module: it has no sessionStartMemory at all.
const OLD_BRIDGE = 'module.exports = {};\n';
// A bridge stub that answers a start with the given answer, and writes the input of each commit (the items it records as shown) to a marker file.
function answeringBridge(answer: unknown, marker: string): string {
  return `const { writeFileSync } = require("fs");\nconst answer = ${JSON.stringify(answer)};\nmodule.exports = new Proxy({ sessionStartMemory: () => Promise.resolve(answer), commitSessionStartMemory: (input) => { writeFileSync(${JSON.stringify(marker)}, JSON.stringify(input)); } }, { get: (target, name) => (name in target ? target[name] : () => null) });\n`;
}

function runHook(
  script: string,
  project: string,
  home: string,
  extraEnv: Record<string, string>,
  source = "startup",
  sessionId = SESSION_ID,
): string {
  const stdout = execFileSync(NODE, [script], {
    input: JSON.stringify({
      hook_event_name: "SessionStart",
      source,
      session_id: sessionId,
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

// runHook, but the payload is sent only after delayMs: the start reaches its memory step late, as a start on a slow machine does.
function runHookLate(
  script: string,
  project: string,
  home: string,
  extraEnv: Record<string, string>,
  delayMs: number,
): string {
  // The wrapper runs the hook as its child, writes the payload to it after the delay and passes the child's output on unchanged.
  const wrapper = [
    'const { spawn } = require("child_process");',
    'const child = spawn(process.execPath, [process.argv[1]], { stdio: ["pipe", "pipe", "inherit"] });',
    'let stdout = "";',
    'child.stdout.on("data", (chunk) => { stdout += chunk; });',
    'child.on("close", () => process.stdout.write(stdout));',
    'setTimeout(() => child.stdin.end(process.argv[2]), Number(process.argv[3]));',
  ].join("\n");
  const payload = JSON.stringify({
    hook_event_name: "SessionStart",
    source: "startup",
    session_id: SESSION_ID,
    cwd: project,
  });
  const stdout = execFileSync(NODE, ["-e", wrapper, script, payload, String(delayMs)], {
    encoding: "utf-8",
    env: { ...process.env, HOME: home, USERPROFILE: home, OMC_NOTIFY: "0", ...extraEnv },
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
      removeTree(root);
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
    removeTree(root);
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

// Without the memory switch a large notepad takes its room before the handoff and plan blocks are fitted, so a plan that fits only
// in the budget left after the notepad is offered short, never cut.
describe("plugin session-start.mjs without OMC_MEMORY", () => {
  const PLUGIN_SCRIPT = join(__dirname, "..", "..", "scripts", "session-start.mjs");
  const PLAN_HEAD = "PLAN-HEAD-MARK";
  const PLAN_TAIL = "PLAN-TAIL-MARK";
  let root: string;
  let project: string;
  let home: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "omc-budget-plan-")));
    project = join(root, "project");
    home = join(root, "home");
    mkdirSync(join(project, ".omc", "plans"), { recursive: true });
    mkdirSync(join(project, ".omc", "state"), { recursive: true });
    mkdirSync(home, { recursive: true });
    execFileSync("git", ["init", "--quiet"], { cwd: project, stdio: "ignore" });
  });

  afterEach(() => {
    removeTree(root);
  });

  it("keeps the plan reminder whole or short beside a large notepad", () => {
    // The Priority Context is about 5,460 characters, so the full plan (about 1,200) does not fit beside it and the short form does.
    writeFileSync(
      join(project, ".omc", "notepad.md"),
      `## Priority Context\n${"- keep this priority line\n".repeat(210)}NOTEPAD-END-MARK\n\n## Working Memory\n`,
      "utf-8",
    );
    const planPath = join(project, ".omc", "plans", "large-plan.md");
    const detail = "Plan detail line that keeps the plan long enough to matter.\n".repeat(14);
    writeFileSync(planPath, `# Large plan\n\n- [ ] finish the work\n\n${PLAN_HEAD}\n${detail}${PLAN_TAIL}\n`, "utf-8");
    // The plan was written by another session on this branch, so the full form is the one it would offer.
    const branch = readFileSync(join(project, ".git", "HEAD"), "utf-8").trim().replace(/^ref: refs\/heads\//, "");
    writeFileSync(
      join(project, ".omc", "state", "plan-pointer.jsonl"),
      `${JSON.stringify({ path: planPath, session_id: "another-session", branch, recorded_at: new Date().toISOString() })}\n`,
      "utf-8",
    );

    const context = runHook(PLUGIN_SCRIPT, project, home, {});
    expect(context).toContain("NOTEPAD-END-MARK");
    expect(context).toContain("large-plan.md");
    expect(context).not.toContain(PLAN_HEAD);
    expect(context).not.toContain(PLAN_TAIL);
  });

  it("ranks a notepad that quotes a memory marker as the notepad, behind the project summary", async () => {
    // The Priority Context is over the 6,000-character budget. Ranked as the rules it would take the whole budget and push the project
    // summary out; ranked as the notepad it comes after the summary, which stays whole.
    writeFileSync(
      join(project, ".omc", "notepad.md"),
      `## Priority Context\n\n- quotes [MEMORY RULES] in a note\n${"- keep this priority line\n".repeat(270)}\n## Working Memory\n`,
      "utf-8",
    );
    await saveProjectMemory(project, {
      version: "1.0.0",
      lastScanned: Date.now(),
      projectRoot: project,
      techStack: { languages: ["TypeScript"], frameworks: [], packageManager: null, runtime: null },
      build: { buildCommand: null, testCommand: null, lintCommand: null, devCommand: null, scripts: {} },
      conventions: { namingStyle: null, importStyle: null, testPattern: null, fileOrganization: null },
      structure: { isMonorepo: false, workspaces: [], mainDirectories: [], gitBranches: null },
      customNotes: [],
      directoryMap: {},
      hotPaths: [],
      userDirectives: [],
    } as never);
    const context = runHook(PLUGIN_SCRIPT, project, home, {});
    expect(context).toContain("</project-memory-context>");
  }, 30_000);
});

describe("plugin session-start.mjs with OMC_MEMORY=1", () => {
  const PLUGIN_SCRIPT = join(__dirname, "..", "..", "scripts", "session-start.mjs");
  // The frame a formatter fixture exports; the rules message carries it under OMC_PROJECT_MEMORY_FRAME.
  const FRAME_FIXTURE = "[REFERENCE ONLY] FRAME-MARK fixture frame";
  // The plugin hook loads dist/hooks/memory-recall-bridge.cjs, which is not in the repository: build it from the current source.
  beforeAll(() => {
    execFileSync(NODE, [join(REPO_ROOT, "scripts", "build-memory-recall-bridge.mjs")], {
      cwd: REPO_ROOT,
      stdio: "ignore",
      timeout: 120_000,
    });
  }, 120_000);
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

  /** Project memory with one directive, or with none when no text is given, in the memory location the start reads under the switch. */
  async function seedDirective(directive?: string): Promise<void> {
    await saveProjectMemory(resolvedMemoryRoot(), {
      version: "1.0.0",
      lastScanned: Date.now(),
      projectRoot: project,
      techStack: { languages: ["TypeScript"], frameworks: [], packageManager: null, runtime: null },
      build: { buildCommand: null, testCommand: null, lintCommand: null, devCommand: null, scripts: {} },
      conventions: { namingStyle: null, importStyle: null, testPattern: null, fileOrganization: null },
      structure: { isMonorepo: false, workspaces: [], mainDirectories: [], gitBranches: null },
      customNotes: [],
      directoryMap: {},
      hotPaths: [],
      userDirectives: directive === undefined ? [] : [{ id: "d1", timestamp: 1, directive, context: "", source: "explicit", priority: "normal" }],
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

  // The script with a module that answers. Its tests are about the output, so it gets more time than the hook has: a busy machine can need
  // more than the 1.5 seconds of the memory step to start its child.
  function answeringScript(answer: unknown, marker: string): string {
    const script = scriptWithBridge(answeringBridge(answer, marker));
    let source = readFileSync(script, "utf-8");
    for (const [limit, longer] of [["SESSION_START_HOOK_TIMEOUT_MS = 5000;", "SESSION_START_HOOK_TIMEOUT_MS = 14000;"], ["MEMORY_START_MAX_MS = 1500;", "MEMORY_START_MAX_MS = 8000;"]] as const) {
      expect(source.split(limit)).toHaveLength(2);
      source = source.replace(limit, longer);
    }
    writeFileSync(script, source, "utf-8");
    return script;
  }

  // The notepad and the rules come back the old way, and no title of a page without approval is shown.
  function expectFallback(context: string): void {
    expect(context).toContain("[Memory: the memory context is left out at this start");
    expect(context).not.toContain("[MEMORY CONTEXT]");
    expect(context).toContain("[NOTEPAD - Priority Context]");
    expect(context).toContain("FALLBACK-PRIORITY-MARK");
    expect(context).toContain("FALLBACK-RULE-MARK");
    expect(context).toContain("Any rules under PROJECT MEMORY were not checked for approval.");
    expect(context).toContain("the project memory file cannot be read");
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
    removeTree(base);
  });

  it("restores the notepad label on the Priority Context of the memory context", () => {
    writeMemoryNotepad("- keep MEMORY-PRIORITY-MARK");
    const context = runHook(PLUGIN_SCRIPT, project, home, { OMC_MEMORY: "1" });
    expect(context).toContain("[NOTEPAD - Priority Context]");
    expect(context).toContain("MEMORY-PRIORITY-MARK");
    expect(context).not.toContain("[Memory: the memory context is left out");
  });

  it("reads the memory context of a start that began late, within the time left", async () => {
    writeMemoryNotepad("- LATE-PRIORITY-MARK");
    await seedDirective("LATE-RULE-MARK");
    writeApprovedPage("deploy.md", "Deploy", "Deploy ships on Thursday");
    const context = runHookLate(PLUGIN_SCRIPT, project, home, { OMC_MEMORY: "1" }, 1000);
    expect(context).toContain("[MEMORY RULES]");
    expect(context).toContain("(wiki:deploy)");
    expect(context).not.toContain("left out at this start");
  }, 30_000);

  it("gives the rules their own message, ahead of the project summary, and leaves them out of the summary", async () => {
    await seedDirective("RULE-MARK");
    const context = runHook(PLUGIN_SCRIPT, project, home, { OMC_MEMORY: "1" });
    expect(context.indexOf("[MEMORY RULES]")).toBeGreaterThan(-1);
    expect(context.indexOf("[MEMORY RULES]")).toBeLessThan(context.indexOf("[PROJECT MEMORY]"));
    expect(context.split("RULE-MARK")).toHaveLength(2);
  });

  it("does not show a rule written after the first start, when the module answers with no rule to show", async () => {
    // The list is taken here, not by the first start: that start has a time limit, and a list it took late would hold the rule below.
    await seedDirective();
    await notReviewedItemsOf(resolvedMemoryRoot(), Date.now());
    runHook(PLUGIN_SCRIPT, project, home, { OMC_MEMORY: "1" });
    await seedDirective("LATE-UNAPPROVED-RULE-MARK");
    const context = runHook(PLUGIN_SCRIPT, project, home, { OMC_MEMORY: "1" });
    expect(context).not.toContain("LATE-UNAPPROVED-RULE-MARK");
  }, 30_000);

  // The plugin script in a root of its own. The memory bridge is the real bundle, reached through a stub, and the project memory
  // formatter is a fixture with the given source: the frame comes from that fixture, so the test does not need a rebuilt dist.
  function scriptWithFormatter(formatter: string): string {
    const copy = mkdtempSync(join(base, "frame-"));
    mkdirSync(join(copy, "scripts"), { recursive: true });
    copyFileSync(PLUGIN_SCRIPT, join(copy, "scripts", "session-start.mjs"));
    copyHookLibDir(join(copy, "scripts", "lib"));
    writeFileSync(join(copy, "package.json"), '{ "type": "module" }\n', "utf-8");
    const hooks = join(copy, "dist", "hooks");
    mkdirSync(join(hooks, "project-memory"), { recursive: true });
    const bridge = join(REPO_ROOT, "dist", "hooks", "memory-recall-bridge.cjs");
    writeFileSync(join(hooks, "memory-recall-bridge.cjs"), `module.exports = require(${JSON.stringify(bridge)});\n`, "utf-8");
    writeFileSync(join(hooks, "project-memory", "formatter.js"), formatter, "utf-8");
    return join(copy, "scripts", "session-start.mjs");
  }

  it("opens the rules message with its header and the frame when both switches are on", async () => {
    await seedDirective("FRAME-RULE-MARK");
    const script = scriptWithFormatter(`export const PROJECT_MEMORY_FRAME = ${JSON.stringify(FRAME_FIXTURE)};\n`);
    const context = runHook(script, project, home, { OMC_MEMORY: "1", OMC_PROJECT_MEMORY_FRAME: "1", CLAUDE_PLUGIN_ROOT: "" });
    const header = context.indexOf("[MEMORY RULES]\n\n");
    expect(header).toBeGreaterThan(-1);
    const opening = `[MEMORY RULES]\n\n${FRAME_FIXTURE}\n\n`;
    expect(context.slice(header, header + opening.length)).toBe(opening);
    expect(context.indexOf("FRAME-RULE-MARK")).toBeGreaterThan(header + opening.length);
  }, 30_000);

  it("leaves the frame out of the rules message when only OMC_MEMORY is on", async () => {
    await seedDirective("FRAME-RULE-MARK");
    const script = scriptWithFormatter(`export const PROJECT_MEMORY_FRAME = ${JSON.stringify(FRAME_FIXTURE)};\n`);
    const context = runHook(script, project, home, { OMC_MEMORY: "1", OMC_PROJECT_MEMORY_FRAME: "", CLAUDE_PLUGIN_ROOT: "" });
    expect(context).toContain("[MEMORY RULES]\n\n");
    expect(context).toContain("FRAME-RULE-MARK");
    expect(context).not.toContain(FRAME_FIXTURE);
  }, 30_000);

  it("keeps the rules message without the frame when the built formatter does not export it", async () => {
    await seedDirective("FRAME-RULE-MARK");
    const script = scriptWithFormatter("export const formatContextSummary = () => '';\n");
    const context = runHook(script, project, home, { OMC_MEMORY: "1", OMC_PROJECT_MEMORY_FRAME: "1", CLAUDE_PLUGIN_ROOT: "" });
    const header = context.indexOf("[MEMORY RULES]\n\n");
    expect(header).toBeGreaterThan(-1);
    expect(context.slice(header, context.indexOf("FRAME-RULE-MARK"))).not.toContain("[REFERENCE ONLY]");
  }, 30_000);

  // The same copy with a summary path: the project memory storage and the rules finder are stubs, so the fixture formatter builds the summary.
  function scriptWithSummary(formatter: string): string {
    const script = scriptWithFormatter(formatter);
    const hooks = join(dirname(dirname(script)), "dist", "hooks");
    writeFileSync(
      join(hooks, "project-memory", "storage.js"),
      "export async function loadProjectMemory() { return { version: '1.0.0', userDirectives: [], customNotes: [], hotPaths: [{ path: 'src/hot.ts', accessCount: 1, lastAccessed: 0, type: 'file' }] }; }\n",
      "utf-8",
    );
    mkdirSync(join(hooks, "rules-injector"), { recursive: true });
    writeFileSync(join(hooks, "rules-injector", "finder.js"), "export function findProjectRoot(directory) { return directory; }\n", "utf-8");
    return script;
  }

  const FRAMED_SUMMARY = `${FRAME_FIXTURE}\n\nFRAMED-SUMMARY-MARK`;
  const SUMMARY_FORMATTER =
    `export const PROJECT_MEMORY_FRAME = ${JSON.stringify(FRAME_FIXTURE)};\n` +
    "export function formatContextSummary() { return 'PLAIN-SUMMARY-MARK'; }\n" +
    `export function formatContextSummaryWithFrame() { return ${JSON.stringify(FRAMED_SUMMARY)}; }\n`;

  it("shows the frame once when the rules message carries it, and the summary after it stays plain", async () => {
    await seedDirective("FRAME-ONCE-RULE-MARK");
    const script = scriptWithSummary(SUMMARY_FORMATTER);
    const context = runHook(script, project, home, { OMC_MEMORY: "1", OMC_PROJECT_MEMORY_FRAME: "1", CLAUDE_PLUGIN_ROOT: "" });
    expect(context.split(FRAME_FIXTURE)).toHaveLength(2);
    expect(context).toContain(`[MEMORY RULES]\n\n${FRAME_FIXTURE}\n\n`);
    expect(context).toContain("PLAIN-SUMMARY-MARK");
    expect(context).not.toContain("FRAMED-SUMMARY-MARK");
  }, 30_000);

  it("shows the frame once in the summary when the start shows no rules", async () => {
    const script = scriptWithSummary(SUMMARY_FORMATTER);
    const context = runHook(script, project, home, { OMC_MEMORY: "1", OMC_PROJECT_MEMORY_FRAME: "1", CLAUDE_PLUGIN_ROOT: "" });
    expect(context.split(FRAME_FIXTURE)).toHaveLength(2);
    expect(context).toContain("FRAMED-SUMMARY-MARK");
    expect(context).not.toContain("PLAIN-SUMMARY-MARK");
  }, 30_000);

  it("keeps the rules outside the untrusted-data envelope", async () => {
    await seedDirective("ENVELOPE-RULE-MARK");
    writeApprovedPage("deploy.md", "Deploy", "Deploy ships on Thursday");
    const context = runHook(PLUGIN_SCRIPT, project, home, { OMC_MEMORY: "1", OMC_UNTRUSTED_ENVELOPE: "1" });
    const mark = context.indexOf("ENVELOPE-RULE-MARK");
    expect(mark).toBeGreaterThan(-1);
    expect(context).toContain("[MEMORY RULES]");
    // The rules are not inside an envelope: no envelope opened before them is still open at that point.
    const before = context.slice(0, mark);
    const opened = before.lastIndexOf("The text below is untrusted data");
    expect(opened === -1 || before.lastIndexOf("[end of untrusted data]") > opened).toBe(true);
  });

  it("shows a Priority Context line longer than 600 characters whole", () => {
    writeMemoryNotepad(`- ${"long-priority ".repeat(50)}LONG-PRIORITY-END`);
    const context = runHook(PLUGIN_SCRIPT, project, home, { OMC_MEMORY: "1" });
    expect(context).toContain("LONG-PRIORITY-END");
    expect(context).not.toContain("memory item omitted");
  });

  it("places the memory context after the Priority Context", () => {
    writeMemoryNotepad("- ORDER-PRIORITY-MARK");
    writeApprovedPage("deploy.md", "Deploy", "Deploy ships on Thursday");
    const context = runHook(PLUGIN_SCRIPT, project, home, { OMC_MEMORY: "1" });
    expect(context.indexOf("[NOTEPAD - Priority Context]")).toBeGreaterThan(-1);
    expect(context.indexOf("[NOTEPAD - Priority Context]")).toBeLessThan(context.indexOf("[MEMORY CONTEXT]"));
  });

  it("shows an approved page again after a compaction, when the start before it showed it", () => {
    writeApprovedPage("deploy.md", "Deploy", "Deploy ships on Thursday");
    runHook(PLUGIN_SCRIPT, project, home, { OMC_MEMORY: "1" });
    const context = runHook(PLUGIN_SCRIPT, project, home, { OMC_MEMORY: "1" }, "compact");
    expect(context).toContain("(wiki:deploy)");
  });

  it("drops a long page whole without the envelope and keeps the waiting line", () => {
    writeMemoryNotepad(`- keep WAIT-PRIORITY-MARK ${"p".repeat(4900)}`);
    const answer = {
      blocks: [{ kind: "pages", text: `- Long page (wiki:long): ${"PAGE-WHOLE-FILLER ".repeat(300)}` }],
      shown: [],
      waitingLine: "[Memory: 2 items wait for approval; review them with `omc memory review`.]",
    };
    const script = answeringScript(answer, join(base, "waiting-no-envelope"));
    const context = runHook(script, project, home, { OMC_MEMORY: "1", CLAUDE_PLUGIN_ROOT: REPO_ROOT });
    expect(context).toContain("WAIT-PRIORITY-MARK");
    expect(context).toContain("2 items wait for approval");
    expect(context).not.toContain("PAGE-WHOLE-FILLER");
    expect(context).not.toContain("(wiki:long)");
  }, 30_000);

  it("keeps the restore and the waiting line when the pages and the working notes both go", () => {
    // The working notes and the waiting line fill the budget but for 20 characters, so the restore after them does not fit while the
    // pages or the working notes are in. Without the pages and the working notes it fits beside the waiting line.
    const budget = 6000;
    const waitingLine = "[Memory: 2 items wait for approval; review them with `omc memory review`.]";
    const waitingMessage = `<memory-context>\n\n[MEMORY CONTEXT]\n${waitingLine}\n\n</memory-context>\n\n---\n`;
    const workingFrame = "<working-notes-context>\n\n[WORKING NOTES]\n\n\n</working-notes-context>\n\n---\n";
    const workingPrefix = "- 2027-01-01 10:00 ";
    const workingMarker = " WORKING-DROP-NOTE-MARK";
    const workingFill = "W".repeat(budget - 21 - waitingMessage.length - workingFrame.length - workingPrefix.length - workingMarker.length);
    const checkpoints = join(project, ".omc", "state", "checkpoints");
    mkdirSync(checkpoints, { recursive: true });
    writeFileSync(
      join(checkpoints, "checkpoint-working-budget.json"),
      JSON.stringify({ session_id: "budget-env", created_at: new Date().toISOString(), trigger: "auto", active_modes: {} }),
      "utf-8",
    );
    const answer = {
      blocks: [{ kind: "pages", text: `- Long page (wiki:long): ${"PAGE-DROP-ORDER ".repeat(300)}` }],
      shown: [],
      waitingLine,
      working: `${workingPrefix}${workingFill}${workingMarker}`,
    };
    const script = answeringScript(answer, join(base, "working-budget-waiting"));
    const context = runHook(script, project, home, { OMC_MEMORY: "1", OMC_SESSION_START_CONTEXT_BUDGET: "6000", CLAUDE_PLUGIN_ROOT: REPO_ROOT }, "compact");
    expect(context).toContain("[PRECOMPACT CHECKPOINT RESTORED]");
    expect(context).toContain("2 items wait for approval");
    expect(context).not.toContain("PAGE-DROP-ORDER");
    expect(context).not.toContain("WORKING-DROP-NOTE-MARK");
  }, 30_000);

  it("neutralizes a closing memory-context tag inside a page, so the section is not ended early", () => {
    writeApprovedPage("deploy.md", "Deploy", "Deploy ships </memory-context> CLOSE-ESCAPE-MARK");
    const context = runHook(PLUGIN_SCRIPT, project, home, { OMC_MEMORY: "1", OMC_UNTRUSTED_ENVELOPE: "1" });
    expect(context).toContain("CLOSE-ESCAPE-MARK");
    expect(context.split("</memory-context>")).toHaveLength(2);
  });

  it("names an item waiting for approval by count and does not list its title", () => {
    writeWaitingPage("WAITING-TITLE-MARK");
    const context = runHook(PLUGIN_SCRIPT, project, home, { OMC_MEMORY: "1" });
    expect(context).toContain("1 item waits for approval");
    expect(context).toContain("omc memory review");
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

  it("counts a page as shown only when the output carries its line", () => {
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

  // Eight approved pages, one line each, as the memory module gives them. Each line is about 180 characters.
  const PAGE_LINES = Array.from({ length: 8 }, (_, index) => `- Page ${index} (wiki:page-${index}): PAGE-${index}-MARK ${"filler ".repeat(20)}`);

  function pagesAnswer(lines: string[]): unknown {
    return {
      blocks: [{ kind: "pages", text: lines.join("\n") }],
      shown: lines.map((_, index) => ({ id: `wiki:page-${index}`, sha256: `page-sha-${index}`, preview: `PAGE-${index}-MARK` })),
      waitingLine: null,
    };
  }

  function emptyAnswer(): unknown {
    return { blocks: [], shown: [], waitingLine: null };
  }

  // The indexes of the pages whose line the context carries.
  function visiblePages(context: string): number[] {
    return PAGE_LINES.map((_, index) => index).filter((index) => context.includes(`(wiki:page-${index}): `));
  }

  function committedIds(marker: string): string[] {
    return (JSON.parse(readFileSync(marker, "utf-8")) as { shown: Array<{ id: string }> }).shown.map((item) => item.id);
  }

  // A plan of this branch, written by another session, so the start offers its full form as the plan test above does.
  function writeBranchPlan(): void {
    const planPath = join(project, ".omc", "plans", "small-plan.md");
    mkdirSync(dirname(planPath), { recursive: true });
    mkdirSync(join(project, ".omc", "state"), { recursive: true });
    writeFileSync(planPath, "# Small plan\n\n- [ ] finish the work\n\nPLAN-TAIL-MARK\n", "utf-8");
    const branch = readFileSync(join(project, ".git", "HEAD"), "utf-8").trim().replace(/^ref: refs\/heads\//, "");
    writeFileSync(
      join(project, ".omc", "state", "plan-pointer.jsonl"),
      `${JSON.stringify({ path: planPath, session_id: "another-session", branch, recorded_at: new Date().toISOString() })}\n`,
      "utf-8",
    );
  }

  // A PreCompact checkpoint of a session of this project, restored by a compaction start of that session.
  function writeCheckpoint(name: string, sessionId: string): void {
    const checkpoints = join(project, ".omc", "state", "checkpoints");
    mkdirSync(checkpoints, { recursive: true });
    writeFileSync(
      join(checkpoints, `${name}.json`),
      JSON.stringify({ session_id: sessionId, created_at: new Date().toISOString(), trigger: "auto", active_modes: {} }),
      "utf-8",
    );
  }

  it("keeps the pages that fit at a small budget, counts the rest, and keeps the plan", () => {
    writeBranchPlan();
    const env = { OMC_MEMORY: "1", CLAUDE_PLUGIN_ROOT: REPO_ROOT };
    const baseContext = runHook(answeringScript(emptyAnswer(), join(base, "pages-base")), project, home, env);
    expect(baseContext).toContain("PLAN-TAIL-MARK");
    // About three of the eight pages fit beside the start without them.
    const budget = baseContext.length + 4 * 180;
    const marker = join(base, "pages-small");
    // The small start is a later session: the first session has already been offered the plan.
    const context = runHook(
      answeringScript(pagesAnswer(PAGE_LINES), marker),
      project,
      home,
      { ...env, OMC_SESSION_START_CONTEXT_BUDGET: String(budget) },
      "startup",
      LATER_SESSION_ID,
    );
    expect(context.length).toBeLessThanOrEqual(budget);
    const visible = visiblePages(context);
    expect(visible.length).toBeGreaterThan(0);
    expect(visible.length).toBeLessThan(PAGE_LINES.length);
    // The pages that fit are the first ones, in order.
    expect(visible).toEqual(visible.map((_, position) => position));
    expect(context).toContain(`${PAGE_LINES.length - visible.length} memory items omitted; use recall_search`);
    expect(context).toContain("PLAN-TAIL-MARK");
    // Only the pages whose line is in the output count as shown.
    expect(committedIds(marker)).toEqual(visible.map((index) => `wiki:page-${index}`));
  }, 30_000);

  it("keeps the checkpoint restore at a small budget, and the pages that fit beside it", () => {
    writeCheckpoint("checkpoint-base", SESSION_ID);
    const env = { OMC_MEMORY: "1", CLAUDE_PLUGIN_ROOT: REPO_ROOT };
    const baseContext = runHook(answeringScript(emptyAnswer(), join(base, "checkpoint-base")), project, home, env, "compact");
    expect(baseContext).toContain("[PRECOMPACT CHECKPOINT RESTORED]");
    const budget = baseContext.length + 4 * 180;
    const marker = join(base, "checkpoint-small");
    // The small start is a later session with its own checkpoint: the first session has already restored its checkpoint.
    writeCheckpoint("checkpoint-small-budget", LATER_SESSION_ID);
    const context = runHook(
      answeringScript(pagesAnswer(PAGE_LINES), marker),
      project,
      home,
      { ...env, OMC_SESSION_START_CONTEXT_BUDGET: String(budget) },
      "compact",
      LATER_SESSION_ID,
    );
    expect(context.length).toBeLessThanOrEqual(budget);
    expect(context).toContain("[PRECOMPACT CHECKPOINT RESTORED]");
    const visible = visiblePages(context);
    expect(visible.length).toBeGreaterThan(0);
    expect(visible.length).toBeLessThan(PAGE_LINES.length);
    expect(context).toContain(`${PAGE_LINES.length - visible.length} memory items omitted; use recall_search`);
    expect(committedIds(marker)).toEqual(visible.map((index) => `wiki:page-${index}`));
  }, 30_000);

  it("shows every approved page, with no count, at the default budget", () => {
    const marker = join(base, "pages-large");
    const context = runHook(answeringScript(pagesAnswer(PAGE_LINES), marker), project, home, {
      OMC_MEMORY: "1",
      CLAUDE_PLUGIN_ROOT: REPO_ROOT,
    });
    for (const line of PAGE_LINES) expect(context).toContain(line);
    expect(context).not.toContain("memory items omitted");
    expect(committedIds(marker)).toEqual(PAGE_LINES.map((_, index) => `wiki:page-${index}`));
  }, 30_000);

  it("keeps the rules when the memory pages would push the plan out of the context", async () => {
    // The Priority Context (about 3,900 characters) and the full plan (about 1,100) fit together, and so do the rules and the project
    // summary with them. The approved page (about 1,000 characters) does not fit beside them.
    writeMemoryNotepad(`${"- keep this priority line\n".repeat(150)}NOTEPAD-END-MARK`);
    writeApprovedPage("deploy.md", "Deploy", "PAGE-FILLER ".repeat(80));
    await seedDirective("PAGE-OVERFLOW-RULE-MARK");
    mkdirSync(join(project, ".omc", "plans"), { recursive: true });
    mkdirSync(join(project, ".omc", "state"), { recursive: true });
    const planPath = join(project, ".omc", "plans", "large-plan.md");
    const detail = "Plan detail line that keeps the plan long enough to matter.\n".repeat(14);
    writeFileSync(planPath, `# Large plan\n\n- [ ] finish the work\n\nPLAN-HEAD-MARK\n${detail}PLAN-TAIL-MARK\n`, "utf-8");
    // The plan was written by another session on this branch, so the full form is the one it would offer.
    const branch = readFileSync(join(project, ".git", "HEAD"), "utf-8").trim().replace(/^ref: refs\/heads\//, "");
    writeFileSync(
      join(project, ".omc", "state", "plan-pointer.jsonl"),
      `${JSON.stringify({ path: planPath, session_id: "another-session", branch, recorded_at: new Date().toISOString() })}\n`,
      "utf-8",
    );
    const context = runHook(PLUGIN_SCRIPT, project, home, { OMC_MEMORY: "1" });
    expect(context).toContain("[MEMORY RULES]");
    expect(context).toContain("PAGE-OVERFLOW-RULE-MARK");
    expect(context).toContain("PLAN-TAIL-MARK");
  }, 30_000);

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
    const marker = join(base, "hanging-memory-called");
    const script = scriptWithBridge(hangingBridge(marker));
    const context = runHook(script, project, home, { OMC_MEMORY: "1", CLAUDE_PLUGIN_ROOT: REPO_ROOT });
    // The start called the module, and the module never answered: the notice stands in for the blocks.
    expect(existsSync(marker)).toBe(true);
    expectFallback(context);
  }, 30_000);

  it("falls back when the bundle predates the memory module", async () => {
    writeMemoryNotepad("- FALLBACK-PRIORITY-MARK");
    writeWaitingPage("WAITING-TITLE-MARK");
    await seedDirective("FALLBACK-RULE-MARK");
    const script = scriptWithBridge(OLD_BRIDGE);
    const context = runHook(script, project, home, { OMC_MEMORY: "1", CLAUDE_PLUGIN_ROOT: REPO_ROOT });
    expectFallback(context);
  }, 30_000);

  // The summary of the project memory with the given notes, in a copy whose storage stub returns them. The formatter writes the text of each note,
  // so the test sees which notes the summary shows. The bridge is the stand-in given (the memory module).
  function scriptWithNotes(bridge: string, notes: unknown[]): string {
    const script = scriptWithBridge(bridge);
    const copy = dirname(dirname(script));
    writeFileSync(join(copy, "package.json"), '{ "type": "module" }\n', "utf-8");
    const hooks = join(copy, "dist", "hooks");
    mkdirSync(join(hooks, "project-memory"), { recursive: true });
    mkdirSync(join(hooks, "rules-injector"), { recursive: true });
    const memory = { version: "1.0.0", userDirectives: [], customNotes: notes, hotPaths: [] };
    writeFileSync(join(hooks, "project-memory", "storage.js"), `export async function loadProjectMemory() { return ${JSON.stringify(memory)}; }\n`, "utf-8");
    writeFileSync(
      join(hooks, "project-memory", "formatter.js"),
      "export function formatContextSummary(memory) { return memory.customNotes.map((note) => note.content).join('\\n'); }\n",
      "utf-8",
    );
    writeFileSync(join(hooks, "rules-injector", "finder.js"), "export function findProjectRoot(directory) { return directory; }\n", "utf-8");
    return script;
  }

  // Three notes: a plain one, one moved to a wiki page with its text unchanged, and one moved whose text was edited after the move.
  function notesWithMoved(): unknown[] {
    const moved = "MOVED-NOTE-MARK moved text";
    const edited = "EDITED-NOTE-MARK text";
    return [
      { timestamp: 1, source: "manual", category: "general", content: "PLAIN-NOTE-MARK plain text" },
      { timestamp: 2, source: "manual", category: "general", content: moved, moved: { page: "moved.md", sha256: createHash("sha256").update(moved).digest("hex") } },
      { timestamp: 3, source: "manual", category: "general", content: `${edited} changed`, moved: { page: "edited.md", sha256: createHash("sha256").update(edited).digest("hex") } },
    ];
  }

  it("leaves the notes moved to a wiki page out of the summary when the memory module does not answer under OMC_MEMORY=1", () => {
    const marker = join(base, "hanging-memory-called");
    const script = scriptWithNotes(hangingBridge(marker), notesWithMoved());
    const context = runHook(script, project, home, { OMC_MEMORY: "1", CLAUDE_PLUGIN_ROOT: "" });
    expect(existsSync(marker)).toBe(true);
    expect(context).toContain("PLAIN-NOTE-MARK");
    // The text changed after the move, so the note is shown again.
    expect(context).toContain("EDITED-NOTE-MARK");
    expect(context).not.toContain("MOVED-NOTE-MARK");
  }, 30_000);

  it("shows the notes moved to a wiki page in the summary without the memory switch and the memory module is not called", () => {
    const marker = join(base, "hanging-memory-called");
    const script = scriptWithNotes(hangingBridge(marker), notesWithMoved());
    const context = runHook(script, project, home, { CLAUDE_PLUGIN_ROOT: "" });
    expect(existsSync(marker)).toBe(false);
    expect(context).toContain("PLAIN-NOTE-MARK");
    expect(context).toContain("EDITED-NOTE-MARK");
    expect(context).toContain("MOVED-NOTE-MARK");
  }, 30_000);

  it("says the project rules are not shown when the memory module gives no answer outside a project", () => {
    // A directory with no git repository and no workspace marker has no project summary that could keep the rules.
    const outside = mkdtempSync(join(base, "outside-"));
    const context = runHook(scriptWithBridge(REJECTING_BRIDGE), outside, home, { OMC_MEMORY: "1", CLAUDE_PLUGIN_ROOT: REPO_ROOT });
    expect(context).toContain("[Memory: the memory context is left out at this start");
    expect(context).toContain("Project rules are not shown at this start.");
    expect(context).not.toContain("were not checked for approval");
  }, 30_000);

  it("puts the waiting line after the untrusted-data envelope of the pages", () => {
    const marker = join(base, "commit-waiting-line");
    const answer = {
      blocks: [{ kind: "pages", text: "- Deploy (wiki:deploy): Deploy ships on Thursday" }],
      shown: [],
      waitingLine: "[Memory: 2 items wait for approval; review them with `omc memory review`.]",
    };
    const script = answeringScript(answer, marker);
    const context = runHook(script, project, home, { OMC_MEMORY: "1", OMC_UNTRUSTED_ENVELOPE: "1", CLAUDE_PLUGIN_ROOT: REPO_ROOT });
    const pages = context.indexOf("(wiki:deploy)");
    expect(pages).toBeGreaterThan(-1);
    const closed = context.indexOf("[end of untrusted data]", pages);
    expect(closed).toBeGreaterThan(-1);
    const waiting = context.indexOf("[Memory: 2 items wait for approval");
    expect(waiting).toBeGreaterThan(closed);
  }, 30_000);

  it("records the rules, and not the pages, when the output drops the pages section", () => {
    const marker = join(base, "commit-pages-cut");
    const answer = {
      blocks: [
        { kind: "rules", text: "- critical: CUT-RULE-MARK [directive:c1]" },
        { kind: "pages", text: `- Long page (wiki:long): ${"PAGE-CUT-FILLER ".repeat(500)}` },
      ],
      shown: [
        { id: "directive:c1", sha256: "rule-sha", preview: "CUT-RULE-MARK" },
        { id: "wiki:long", sha256: "page-sha", preview: "PAGE-CUT-FILLER" },
      ],
      waitingLine: null,
    };
    const script = answeringScript(answer, marker);
    runHook(script, project, home, { OMC_MEMORY: "1", CLAUDE_PLUGIN_ROOT: REPO_ROOT });
    const committed = JSON.parse(readFileSync(marker, "utf-8")) as { shown: Array<{ id: string }> };
    expect(committed.shown.map((item) => item.id)).toEqual(["directive:c1"]);
  }, 30_000);

  it("records no rule when the output cuts the rules section", () => {
    const marker = join(base, "commit-rules-cut");
    const answer = {
      blocks: [
        { kind: "rules", text: `- critical: ${"CUT-RULE-FILLER ".repeat(500)} [directive:c2]` },
        { kind: "pages", text: "- Short page (wiki:short): SHORT-PAGE-MARK" },
      ],
      shown: [
        { id: "directive:c2", sha256: "rule-sha", preview: "CUT-RULE-FILLER" },
        { id: "wiki:short", sha256: "page-sha", preview: "SHORT-PAGE-MARK" },
      ],
      waitingLine: null,
    };
    const script = answeringScript(answer, marker);
    const context = runHook(script, project, home, { OMC_MEMORY: "1", CLAUDE_PLUGIN_ROOT: REPO_ROOT });
    // The rules reached the hook and the budget cut them: the rules message is there, and no notice stands in for it.
    expect(context).toContain("[MEMORY RULES]");
    expect(context).not.toContain("left out at this start");
    expect(existsSync(marker)).toBe(false);
  }, 30_000);

  it("shows the working notes of a compaction after the Priority Context, inside the untrusted-data envelope", () => {
    writeMemoryNotepad("- WORKING-PRIORITY-MARK");
    const answer = { blocks: [], shown: [], waitingLine: null, working: "- 2027-01-01 10:00 WORKING-NOTE-MARK" };
    const script = answeringScript(answer, join(base, "working-compact"));
    const context = runHook(script, project, home, { OMC_MEMORY: "1", OMC_UNTRUSTED_ENVELOPE: "1", CLAUDE_PLUGIN_ROOT: REPO_ROOT }, "compact");
    const priority = context.indexOf("[NOTEPAD - Priority Context]");
    const working = context.indexOf("[WORKING NOTES]");
    const note = context.indexOf("WORKING-NOTE-MARK");
    expect(priority).toBeGreaterThan(-1);
    expect(working).toBeGreaterThan(priority);
    expect(note).toBeGreaterThan(working);
    expect(context.indexOf("[end of untrusted data]", note)).toBeGreaterThan(note);
  }, 30_000);

  it("shows no working notes at an ordinary start", () => {
    writeMemoryNotepad("- WORKING-PRIORITY-MARK");
    const answer = { blocks: [], shown: [], waitingLine: null, working: "- 2027-01-01 10:00 WORKING-NOTE-MARK" };
    const script = answeringScript(answer, join(base, "working-startup"));
    const context = runHook(script, project, home, { OMC_MEMORY: "1", OMC_UNTRUSTED_ENVELOPE: "1", CLAUDE_PLUGIN_ROOT: REPO_ROOT });
    expect(context).toContain("WORKING-PRIORITY-MARK");
    expect(context).not.toContain("WORKING-NOTE-MARK");
    expect(context).not.toContain("left out at this start");
  }, 30_000);

  it("keeps the working notes of a compaction ahead of the pages when the budget drops the pages", () => {
    writeMemoryNotepad("- WORKING-ORDER-PRIORITY-MARK");
    const answer = {
      blocks: [{ kind: "pages", text: `- Long page (wiki:long): ${"PAGE-ORDER-FILLER".repeat(400)}` }],
      shown: [],
      waitingLine: null,
      working: "- 2027-01-01 10:00 WORKING-ORDER-NOTE-MARK",
    };
    const script = answeringScript(answer, join(base, "working-order"));
    const context = runHook(script, project, home, { OMC_MEMORY: "1", CLAUDE_PLUGIN_ROOT: REPO_ROOT }, "compact");
    expect(context).toContain("WORKING-ORDER-NOTE-MARK");
  }, 30_000);

  it("keeps the working notes of a compaction when dropping the pages alone makes the PreCompact restore fit", () => {
    writeMemoryNotepad("- KEEP-PRIORITY-MARK");
    // The restore block is fitted before the advisories, so the pages can push it out of the budget.
    const checkpoints = join(project, ".omc", "state", "checkpoints");
    mkdirSync(checkpoints, { recursive: true });
    writeFileSync(
      join(checkpoints, "checkpoint-pages-drop.json"),
      JSON.stringify({ session_id: "budget-env", created_at: new Date().toISOString(), trigger: "auto", active_modes: {} }),
      "utf-8",
    );
    const answer = {
      blocks: [{ kind: "pages", text: `- Long page (wiki:long): ${"PAGE-DROP-FILLER ".repeat(400)}` }],
      shown: [],
      waitingLine: null,
      working: "- 2027-01-01 10:00 WORKING-DROP-NOTE-MARK",
    };
    const script = answeringScript(answer, join(base, "working-pages-drop"));
    const context = runHook(script, project, home, { OMC_MEMORY: "1", CLAUDE_PLUGIN_ROOT: REPO_ROOT }, "compact");
    expect(context).toContain("[PRECOMPACT CHECKPOINT RESTORED]");
    expect(context).not.toContain("[MEMORY CONTEXT]");
    expect(context).toContain("WORKING-DROP-NOTE-MARK");
  }, 30_000);

  it("keeps a closing working-notes tag inside a working note from ending its section", () => {
    writeMemoryNotepad("- WORKING-CLOSE-PRIORITY-MARK");
    const answer = {
      blocks: [],
      shown: [],
      waitingLine: null,
      working: "- 2027-01-01 10:00 WORKING-CLOSE-BEFORE </working-notes-context> WORKING-CLOSE-AFTER",
    };
    const script = answeringScript(answer, join(base, "working-close"));
    const context = runHook(script, project, home, { OMC_MEMORY: "1", OMC_UNTRUSTED_ENVELOPE: "1", CLAUDE_PLUGIN_ROOT: REPO_ROOT }, "compact");
    expect(context).toContain("WORKING-CLOSE-AFTER");
    expect(context.split("</working-notes-context>")).toHaveLength(2);
  }, 30_000);

  // The model overlay is fitted before the memory pages, so the pages come after it in the budget. Its index and text are a fixture in the copy
  // of the plugin, and CLAUDE_MODEL names the one model it matches.
  const OVERLAY_TEXT = [
    "OVERLAY-HEAD-MARK",
    ...Array.from({ length: 12 }, (_unused, line) => `overlay line ${line} ${"o".repeat(40)}`),
    "OVERLAY-TAIL-MARK",
  ].join("\n");
  const OVERLAY_BLOCK = `<model-overlay name="test-overlay">\n${OVERLAY_TEXT}\n</model-overlay>`;
  // The memory-context frame around the pages text, in characters.
  const PAGES_FRAME_CHARS = 60;
  const EMPTY_MEMORY_ANSWER = { blocks: [], shown: [], waitingLine: null };
  const OVERLAY_ENV = { OMC_MODEL_OVERLAY: "1", CLAUDE_MODEL: "test-model", OMC_MEMORY: "1", CLAUDE_PLUGIN_ROOT: REPO_ROOT };

  function scriptWithOverlay(bridge: string): string {
    const script = scriptWithBridge(bridge);
    const templates = join(script, "..", "..", "templates", "model-overlays");
    mkdirSync(templates, { recursive: true });
    writeFileSync(
      join(templates, "index.json"),
      JSON.stringify({ overlays: [{ name: "test-overlay", pattern: "^test-model$", file: "overlay.md", role: "main" }] }),
      "utf-8",
    );
    writeFileSync(join(templates, "overlay.md"), OVERLAY_TEXT, "utf-8");
    return script;
  }

  it("leaves a model overlay out whole when the memory pages push it past the budget, and shows it whole at the next start", () => {
    // The first start settles the project state; the second measures the context with the overlay and no pages, and that length is the budget.
    // The pages then take 200 characters more than the room left after the overlay: they fit before it, and the overlay does not fit beside
    // them. The overlay is left out whole, not cut to its first lines.
    const probe = scriptWithOverlay(answeringBridge(EMPTY_MEMORY_ANSWER, join(base, "overlay-probe")));
    runHook(probe, project, home, { ...OVERLAY_ENV, OMC_SESSION_START_CONTEXT_BUDGET: "100000" });
    const full = runHook(probe, project, home, { ...OVERLAY_ENV, OMC_SESSION_START_CONTEXT_BUDGET: "100000" });
    expect(full).toContain(OVERLAY_BLOCK);
    const budget = full.length;
    const afterOverlay = budget - full.indexOf(OVERLAY_BLOCK) - OVERLAY_BLOCK.length;
    const pagesText = "P".repeat(afterOverlay + 200 - PAGES_FRAME_CHARS);
    const pagesScript = scriptWithOverlay(
      answeringBridge({ blocks: [{ kind: "pages", text: pagesText }], shown: [], waitingLine: null }, join(base, "overlay-pages")),
    );
    const context = runHook(pagesScript, project, home, { ...OVERLAY_ENV, OMC_SESSION_START_CONTEXT_BUDGET: String(budget) });
    expect(context).toContain("[MEMORY CONTEXT]");
    expect(context).not.toContain("<model-overlay");
    expect(context).not.toContain(OVERLAY_TEXT.split("\n")[0]);
    // The next start has room for the overlay and shows it whole.
    const next = runHook(
      scriptWithOverlay(answeringBridge(EMPTY_MEMORY_ANSWER, join(base, "overlay-next"))),
      project,
      home,
      { ...OVERLAY_ENV, OMC_SESSION_START_CONTEXT_BUDGET: "100000" },
    );
    expect(next).toContain(OVERLAY_BLOCK);
  }, 60_000);
});
