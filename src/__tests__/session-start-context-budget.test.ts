import { afterAll, describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { copyHookLibDir } from "./helpers/hook-lib.js";
import { repoMapTool } from "../tools/repo-map-tools.js";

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
