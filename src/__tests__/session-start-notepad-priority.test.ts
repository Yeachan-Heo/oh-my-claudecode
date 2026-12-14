import { afterAll, describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { execFileSync } from "child_process";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import {
  addWorkingMemoryEntry,
  setPriorityContext,
} from "../hooks/notepad/index.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const NODE = process.execPath;
const PLUGIN_SCRIPT = join(__dirname, "..", "..", "scripts", "session-start.mjs");
// The standalone template imports ./lib/ at load time; the installer provides that
// directory from scripts/lib, so the fixture mirrors the installed layout.
const STANDALONE_HOOKS_ROOT = mkdtempSync(join(tmpdir(), "omc-session-start-standalone-"));
cpSync(join(__dirname, "..", "..", "scripts", "lib"), join(STANDALONE_HOOKS_ROOT, "lib"), { recursive: true });
copyFileSync(join(__dirname, "..", "..", "templates", "hooks", "session-start.mjs"), join(STANDALONE_HOOKS_ROOT, "session-start.mjs"));
afterAll(() => rmSync(STANDALONE_HOOKS_ROOT, { recursive: true, force: true }));
const HOOK_SCRIPTS: Array<[string, string]> = [
  ["plugin", PLUGIN_SCRIPT],
  ["template", join(STANDALONE_HOOKS_ROOT, "session-start.mjs")],
];

// Only a line that starts with `## ` ends the Priority Context section:
// `###` subheadings and `##` inside a line are part of it.
const PRIORITY_TEXT = [
  "Release checklist for this repo.",
  "### Constraints",
  "- never run the db migration on main",
  "#### Why",
  "Use ## only for section headings in docs.",
].join("\n");
const WORKING_MEMORY_TEXT = "working memory is not priority context";

function runHook(script: string, project: string, home: string): string {
  const stdout = execFileSync(NODE, [script], {
    input: JSON.stringify({
      hook_event_name: "SessionStart",
      source: "startup",
      session_id: "notepad-priority",
      cwd: project,
    }),
    encoding: "utf-8",
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      OMC_NOTIFY: "0",
    },
    timeout: 15000,
  });
  const parsed = JSON.parse(stdout) as {
    hookSpecificOutput?: { additionalContext?: string };
  };
  return parsed.hookSpecificOutput?.additionalContext || "";
}

describe("session-start.mjs notepad Priority Context", () => {
  let root: string;
  let project: string;
  let home: string;

  beforeEach(() => {
    vi.stubEnv("OMC_STATE_DIR", undefined);
    root = mkdtempSync(join(tmpdir(), "omc-notepad-priority-"));
    project = join(root, "project");
    home = join(root, "home");
    mkdirSync(join(project, ".omc"), { recursive: true });
    mkdirSync(home, { recursive: true });
    execFileSync("git", ["init", "--quiet"], {
      cwd: project,
      stdio: "ignore",
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it.each(HOOK_SCRIPTS.flatMap(([label, script]) => [
    [label, "LF", script, "\n"],
    [label, "CRLF", script, "\r\n"],
  ]))(
    "%s hook injects the whole %s priority section including ### and inline ##",
    (_label, _format, script, eol) => {
      writeFileSync(
        join(project, ".omc", "notepad.md"),
        [
          "# Notepad",
          "<!-- Auto-managed by OMC. Manual edits preserved in MANUAL section. -->",
          "",
          "## Priority Context",
          "<!-- ALWAYS loaded. Keep under 500 chars. Critical discoveries only. -->",
          PRIORITY_TEXT.replace(/\n/g, eol),
          "",
          "## Working Memory",
          "<!-- Session notes. Auto-pruned after 7 days. -->",
          "### 2026-11-12 09:30",
          WORKING_MEMORY_TEXT,
          "",
          "## MANUAL",
          "<!-- User content. Never auto-pruned. -->",
          "",
        ].join(eol),
        "utf-8",
      );

      const context = runHook(script, project, home);

      expect(context.replace(/\r\n/g, "\n")).toContain(PRIORITY_TEXT);
      expect(context).not.toMatch(/^#+$/m);
      expect(context).not.toContain("## Working Memory");
      expect(context).not.toContain(WORKING_MEMORY_TEXT);
    },
  );

  it.each(HOOK_SCRIPTS)(
    "%s hook injects a saved note with ## headings whole",
    (_label, script) => {
      addWorkingMemoryEntry(project, WORKING_MEMORY_TEXT);
      setPriorityContext(project, "## Rules\n- never\n\n## MANUAL\n- always");

      const context = runHook(script, project, home).replace(/\t/g, " ");

      expect(context).toContain("## Rules\n- never\n\n## MANUAL\n- always");
      expect(context).not.toContain(WORKING_MEMORY_TEXT);
    },
  );

  it.each(HOOK_SCRIPTS)("%s hook skips empty priority immediately followed by another heading", (_label, script) => {
    writeFileSync(
      join(project, ".omc", "notepad.md"),
      `## Priority Context\n## Working Memory\n### 2026-11-12 09:30\n${WORKING_MEMORY_TEXT}\n`,
      "utf-8",
    );

    const context = runHook(script, project, home);

    expect(context).not.toContain("[NOTEPAD - Priority Context]");
    expect(context).not.toContain("<notepad-priority>");
    expect(context).not.toContain(WORKING_MEMORY_TEXT);
  });
});
