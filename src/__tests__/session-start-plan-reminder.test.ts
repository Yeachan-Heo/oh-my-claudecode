import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFile, execFileSync } from "child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { fileURLToPath } from "url";

const REPO_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..");
const POST_TOOL_VERIFIER = join(REPO_ROOT, "scripts", "post-tool-verifier.mjs");
const SESSION_START = join(REPO_ROOT, "scripts", "session-start.mjs");
const NODE = process.execPath;
const HOST_PID = "4242";
const POINTER_FILE = "plan-pointer.jsonl";
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const PLAN_BLOCK = /<session-restore kind="plan"[\s\S]*?<\/session-restore>/;

interface Fixture {
  root: string;
  project: string;
  home: string;
  plansDir: string;
  sharedDir: string;
  pointer: string;
}

function baseEnv(home: string, extra: Record<string, string>): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "",
    HOME: home,
    USERPROFILE: home,
    OMC_NOTIFY: "0",
    // Marks the hook as a background child, so it does not start detached cleanup that races the temp-dir removal.
    OMC_HOOK_BACKGROUND_CHILD: "1",
    OMC_SESSION_OWNER_PID: HOST_PID,
    ...extra,
  };
}

function runHook(
  script: string,
  payload: Record<string, unknown>,
  fx: Fixture,
  extraEnv: Record<string, string> = {},
): Record<string, any> {
  const stdout = execFileSync(NODE, [script], {
    input: JSON.stringify(payload),
    encoding: "utf-8",
    env: baseEnv(fx.home, extraEnv),
    timeout: 20000,
  });
  return stdout.trim() ? JSON.parse(stdout) : {};
}

function runHookAsync(
  script: string,
  payload: Record<string, unknown>,
  fx: Fixture,
  extraEnv: Record<string, string>,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      NODE,
      [script],
      { env: baseEnv(fx.home, extraEnv), timeout: 20000 },
      (error) => (error ? reject(error) : resolve()),
    );
    child.stdin?.end(JSON.stringify(payload));
  });
}

const ON = { OMC_PLAN_REMINDER: "1" };

// The PostToolUse side: ExitPlanMode names the plan file in its response.
function exitPlanMode(fx: Fixture, sessionId: string, toolResponse: Record<string, unknown>, toolInput: Record<string, unknown> = {}) {
  return runHook(
    POST_TOOL_VERIFIER,
    {
      hook_event_name: "PostToolUse",
      session_id: sessionId,
      cwd: fx.project,
      tool_name: "ExitPlanMode",
      tool_input: toolInput,
      tool_response: toolResponse,
    },
    fx,
    ON,
  );
}

function start(fx: Fixture, sessionId: string, source: string, extraEnv: Record<string, string> = ON) {
  return runHook(
    SESSION_START,
    { hook_event_name: "SessionStart", source, session_id: sessionId, cwd: fx.project },
    fx,
    extraEnv,
  );
}

function additionalContextOf(json: Record<string, any>): string {
  return json.hookSpecificOutput?.additionalContext ?? "";
}

function planBlockOf(json: Record<string, any>): string {
  return additionalContextOf(json).match(PLAN_BLOCK)?.[0] ?? "";
}

function writePlan(path: string, content: string, ageMs = 0) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content, "utf-8");
  const when = new Date(Date.now() - ageMs);
  utimesSync(path, when, when);
}

function pointerEntries(fx: Fixture): Array<Record<string, any>> {
  return readFileSync(fx.pointer, "utf-8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line));
}

describe("plan reminder (OMC_PLAN_REMINDER=1)", () => {
  let fx: Fixture;

  beforeEach(() => {
    const root = mkdtempSync(join(tmpdir(), "omc-plan-reminder-"));
    const project = join(root, "project");
    const home = join(root, "home");
    mkdirSync(join(project, ".git"), { recursive: true });
    mkdirSync(home, { recursive: true });
    fx = {
      root,
      project,
      home,
      plansDir: join(project, ".omc", "plans"),
      sharedDir: join(home, ".claude", "plans"),
      pointer: join(project, ".omc", "state", POINTER_FILE),
    };
  });

  afterEach(() => {
    rmSync(fx.root, { recursive: true, force: true });
  });

  it("startup reminds of the newest plan of the project, not an older one", () => {
    writePlan(join(fx.plansDir, "a.md"), "# Plan A\n\nBODY-A\n", 2 * HOUR_MS);
    writePlan(join(fx.plansDir, "b.md"), "# Plan B\n\nBODY-B\n", HOUR_MS);

    const json = start(fx, "s-startup", "startup");
    const block = planBlockOf(json);
    expect(block).toContain(join(fx.plansDir, "b.md"));
    expect(block).toContain("BODY-B");
    expect(additionalContextOf(json)).not.toContain(join(fx.plansDir, "a.md"));
  });

  it("reports the checkbox progress of the plan as x of y", () => {
    writePlan(
      join(fx.plansDir, "p.md"),
      "# Progress\n- [x] one\n- [x] two\n- [ ] three\n- [ ] four\n- [ ] five\n",
    );
    expect(planBlockOf(start(fx, "s-progress", "startup"))).toContain("2 of 5");
  });

  it("reminds of the active plan of the boulder state when it is not the newest file", () => {
    const planA = join(fx.plansDir, "a.md");
    writePlan(planA, "# Plan A\n\nBODY-A\n", 3 * HOUR_MS);
    writePlan(join(fx.plansDir, "b.md"), "# Plan B\n\nBODY-B\n", HOUR_MS);
    mkdirSync(join(fx.project, ".omc"), { recursive: true });
    writeFileSync(
      join(fx.project, ".omc", "boulder.json"),
      JSON.stringify({ active_plan: planA, plan_name: "a", session_ids: [], active: true }),
    );

    const block = planBlockOf(start(fx, "s-boulder", "startup"));
    expect(block).toContain(planA);
    expect(block).not.toContain(join(fx.plansDir, "b.md"));
  });

  it("gives the reminder once per session", () => {
    writePlan(join(fx.plansDir, "p.md"), "# Once\n\nBODY-ONCE\n");
    expect(planBlockOf(start(fx, "s-once", "startup"))).toContain("BODY-ONCE");
    expect(planBlockOf(start(fx, "s-once", "startup"))).toBe("");
  });

  it("does not remind of a plan that the same session wrote", () => {
    const plan = join(fx.plansDir, "own.md");
    writePlan(plan, "# Own\n\nBODY-OWN\n");
    exitPlanMode(fx, "s-writer", { filePath: plan });
    expect(planBlockOf(start(fx, "s-writer", "startup"))).toBe("");
  });

  it("does not remind of a file in the shared plans directory without a pointer", () => {
    writePlan(join(fx.sharedDir, "shared.md"), "# Shared\n\nBODY-SHARED\n");
    const json = start(fx, "s-shared-none", "startup");
    expect(planBlockOf(json)).toBe("");
    expect(additionalContextOf(json)).not.toContain("BODY-SHARED");
  });

  it("reminds of a shared plan that this project's pointer names", () => {
    const shared = join(fx.sharedDir, "shared.md");
    writePlan(shared, "# Shared\n\nBODY-SHARED\n");
    exitPlanMode(fx, "s-writer-shared", { filePath: shared });
    const block = planBlockOf(start(fx, "s-shared-ptr", "startup"));
    expect(block).toContain(shared);
  });

  it("does not remind of a shared plan that only another project's pointer names", () => {
    const shared = join(fx.sharedDir, "shared.md");
    writePlan(shared, "# Shared\n\nBODY-SHARED\n");
    const other = { ...fx, root: join(fx.root, "other"), project: join(fx.root, "other", "project") };
    mkdirSync(join(other.project, ".git"), { recursive: true });
    other.pointer = join(other.project, ".omc", "state", POINTER_FILE);
    exitPlanMode(other, "s-other", { filePath: shared });

    expect(planBlockOf(start(fx, "s-other-ptr", "startup"))).toBe("");
  });

  it("does not read a symlink in the plans directory whose target lies outside the plan directories", () => {
    const outside = join(fx.root, "outside", "secret.md");
    writePlan(outside, "# Secret\n\nSECRET-BODY\n");
    writePlan(join(fx.plansDir, "older.md"), "# Older\n\nOLD-BODY\n", 3 * HOUR_MS);
    symlinkSync(outside, join(fx.plansDir, "p.md"));

    const json = start(fx, "s-symlink-dir", "startup");
    expect(planBlockOf(json)).toContain("OLD-BODY");
    expect(additionalContextOf(json)).not.toContain("SECRET-BODY");
  });

  it("does not remind of a symlinked plan that the ExitPlanMode pointer names when its target lies outside", () => {
    const outside = join(fx.root, "outside", "secret.md");
    writePlan(outside, "# Secret\n\nSECRET-BODY\n");
    const link = join(fx.plansDir, "linked.md");
    mkdirSync(fx.plansDir, { recursive: true });
    symlinkSync(outside, link);
    exitPlanMode(fx, "s-writer-link", { filePath: link });

    const json = start(fx, "s-symlink-ptr", "startup");
    expect(planBlockOf(json)).toBe("");
    expect(additionalContextOf(json)).not.toContain("SECRET-BODY");
  });

  it("does not read a boulder plan reached through a symlinked parent directory that leads outside", () => {
    const outsideDir = join(fx.root, "outside");
    writePlan(join(outsideDir, "secret.md"), "# Secret\n\nSECRET-BODY\n");
    writePlan(join(fx.plansDir, "older.md"), "# Older\n\nOLD-BODY\n", 3 * HOUR_MS);
    symlinkSync(outsideDir, join(fx.plansDir, "d"));
    mkdirSync(join(fx.project, ".omc"), { recursive: true });
    writeFileSync(
      join(fx.project, ".omc", "boulder.json"),
      JSON.stringify({ active_plan: join(fx.plansDir, "d", "secret.md"), session_ids: [], active: true }),
    );

    const json = start(fx, "s-symlink-parent", "startup");
    expect(planBlockOf(json)).toContain("OLD-BODY");
    expect(additionalContextOf(json)).not.toContain("SECRET-BODY");
  });

  it("does not remind of a boulder plan that is a regular file outside the plan directories", () => {
    const outside = join(fx.root, "outside", "notes.md");
    writePlan(outside, "# Notes\n\nOUTSIDE-BODY\n");
    writePlan(join(fx.plansDir, "older.md"), "# Older\n\nOLD-BODY\n", 3 * HOUR_MS);
    mkdirSync(join(fx.project, ".omc"), { recursive: true });
    writeFileSync(
      join(fx.project, ".omc", "boulder.json"),
      JSON.stringify({ active_plan: outside, session_ids: [], active: true }),
    );

    const json = start(fx, "s-boulder-outside", "startup");
    expect(planBlockOf(json)).toContain("OLD-BODY");
    expect(additionalContextOf(json)).not.toContain("OUTSIDE-BODY");
  });

  it("does not remind of a regular file outside the plan directories that the ExitPlanMode pointer names", () => {
    const outside = join(fx.root, "outside", "notes.md");
    writePlan(outside, "# Notes\n\nOUTSIDE-BODY\n");
    exitPlanMode(fx, "s-writer-outside", { filePath: outside });

    const json = start(fx, "s-outside-ptr", "startup");
    expect(planBlockOf(json)).toBe("");
    expect(additionalContextOf(json)).not.toContain("OUTSIDE-BODY");
  });

  it("does not read plans from a plans directory that is a symlink to a directory outside the project", () => {
    const outsidePlans = join(fx.root, "outside", "plans");
    writePlan(join(outsidePlans, "secret.md"), "# Secret\n\nSECRET-BODY\n");
    mkdirSync(join(fx.project, ".omc"), { recursive: true });
    symlinkSync(outsidePlans, fx.plansDir);
    writeFileSync(
      join(fx.project, ".omc", "boulder.json"),
      JSON.stringify({ active_plan: join(fx.plansDir, "secret.md"), session_ids: [], active: true }),
    );

    const json = start(fx, "s-symlink-plansdir", "startup");
    expect(planBlockOf(json)).toBe("");
    expect(additionalContextOf(json)).not.toContain("SECRET-BODY");
  });

  it("reminds of a symlink in the plans directory that points to a plan inside it", () => {
    const real = join(fx.plansDir, "real.md");
    writePlan(real, "# Real\n\nBODY-REAL\n");
    const alias = join(fx.plansDir, "alias.md");
    symlinkSync(real, alias);
    mkdirSync(join(fx.project, ".omc"), { recursive: true });
    writeFileSync(
      join(fx.project, ".omc", "boulder.json"),
      JSON.stringify({ active_plan: alias, session_ids: [], active: true }),
    );

    const block = planBlockOf(start(fx, "s-symlink-inside", "startup"));
    expect(block).toContain(alias);
    expect(block).toContain("BODY-REAL");
  });

  it("skips a dangling symlink in the plans directory", () => {
    writePlan(join(fx.plansDir, "older.md"), "# Older\n\nOLD-BODY\n", 3 * HOUR_MS);
    symlinkSync(join(fx.root, "missing", "gone.md"), join(fx.plansDir, "gone.md"));

    const block = planBlockOf(start(fx, "s-dangling", "startup"));
    expect(block).toContain("OLD-BODY");
    expect(block).not.toContain("gone.md");
  });

  it("does not read a boulder plan that is a symlink to a file outside the plan directories", () => {
    const outside = join(fx.root, "outside", "secret.md");
    writePlan(outside, "# Secret\n\nSECRET-BODY\n");
    writePlan(join(fx.plansDir, "older.md"), "# Older\n\nOLD-BODY\n", 3 * HOUR_MS);
    symlinkSync(outside, join(fx.plansDir, "linked.md"));
    mkdirSync(join(fx.project, ".omc"), { recursive: true });
    writeFileSync(
      join(fx.project, ".omc", "boulder.json"),
      JSON.stringify({ active_plan: join(fx.plansDir, "linked.md"), session_ids: [], active: true }),
    );

    const json = start(fx, "s-boulder-link", "startup");
    expect(planBlockOf(json)).toContain("OLD-BODY");
    expect(additionalContextOf(json)).not.toContain("SECRET-BODY");
  });

  it("records the ExitPlanMode plan from tool_response.filePath, else from tool_input.planFilePath", () => {
    const first = join(fx.plansDir, "first.md");
    const second = join(fx.plansDir, "second.md");
    exitPlanMode(fx, "s-exit-1", { filePath: first });
    expect(pointerEntries(fx).at(-1)?.path).toBe(first);

    exitPlanMode(fx, "s-exit-2", {}, { planFilePath: second });
    const last = pointerEntries(fx).at(-1);
    expect(last?.path).toBe(second);
    expect(last?.session_id).toBe("s-exit-2");
    expect(typeof last?.recorded_at).toBe("string");
  });

  it("keeps every line when twenty hooks append a pointer at the same time", async () => {
    const plans = Array.from({ length: 20 }, (_, i) => join(fx.plansDir, `p${i}.md`));
    writePlan(plans[0], "# P\n");
    await Promise.all(
      plans.map((plan, i) => runHookAsync(
        POST_TOOL_VERIFIER,
        {
          hook_event_name: "PostToolUse",
          session_id: `s-par-${i}`,
          cwd: fx.project,
          tool_name: "ExitPlanMode",
          tool_input: {},
          tool_response: { filePath: plan },
        },
        fx,
        ON,
      )),
    );
    const entries = pointerEntries(fx);
    expect(entries).toHaveLength(20);
    expect(new Set(entries.map((entry) => entry.path))).toEqual(new Set(plans));
  });

  it("gives no reminder on compact or resume", () => {
    writePlan(join(fx.plansDir, "p.md"), "# Plan\n\nBODY-X\n");
    for (const source of ["compact", "resume"]) {
      expect(planBlockOf(start(fx, `s-${source}`, source))).toBe("");
    }
  });

  it("on clear gives only the pointer of a plan changed within 12 hours", () => {
    const plan = join(fx.plansDir, "recent.md");
    const body = "# Recent plan\n\n" + "BODY-CLEAR ".repeat(500);
    writePlan(plan, body, HOUR_MS);

    const json = start(fx, "s-clear-1", "clear");
    const block = planBlockOf(json);
    expect(block).toContain(plan);
    expect(block).toContain("Recent plan");
    expect(block).toMatch(/read it if the new task concerns it/i);
    expect(block).not.toContain("BODY-CLEAR");
    expect(block.length).toBeLessThanOrEqual(300);
  });

  it("on clear gives nothing for a plan changed more than 12 hours ago", () => {
    writePlan(join(fx.plansDir, "old.md"), "# Old plan\n\nBODY-OLD\n", 20 * HOUR_MS);
    expect(planBlockOf(start(fx, "s-clear-2", "clear"))).toBe("");
  });

  it("on startup gives the plan content in at most 1800 characters", () => {
    const plan = join(fx.plansDir, "long.md");
    writePlan(plan, `# Long plan\n\n${"Line of the plan body.\n".repeat(1400)}`);
    const block = planBlockOf(start(fx, "s-long", "startup"));
    expect(block).toContain(plan);
    expect(block.length).toBeLessThanOrEqual(1800);
  });

  it("on startup gives only the path and the age for a plan older than 14 days", () => {
    const plan = join(fx.plansDir, "stale.md");
    writePlan(plan, "# Stale plan\n\nBODY-STALE\n", 20 * DAY_MS);
    const block = planBlockOf(start(fx, "s-stale", "startup"));
    expect(block).toContain(plan);
    expect(block).not.toContain("BODY-STALE");
  });

  it("does not deliver or mark a reminder that does not fit the 200-character budget, and the next start does", () => {
    // A file name of 180 characters makes the path alone longer than the budget, so neither form fits.
    const plan = join(fx.plansDir, `${"p".repeat(180)}.md`);
    writePlan(plan, "# Long name\n\nBODY-BUDGET\n");

    const small = start(fx, "s-budget", "startup", { ...ON, OMC_SESSION_START_CONTEXT_BUDGET: "200" });
    expect(planBlockOf(small)).toBe("");
    expect(existsSync(join(fx.project, ".omc", "state", "sessions", "s-budget", "plan-reminded"))).toBe(false);

    expect(planBlockOf(start(fx, "s-budget-next", "startup"))).toContain("BODY-BUDGET");
  });

  it("with the switch off gives no reminder and writes no pointer", () => {
    const plan = join(fx.plansDir, "off.md");
    writePlan(plan, "# Off\n\nBODY-OFF\n");
    runHook(
      POST_TOOL_VERIFIER,
      {
        hook_event_name: "PostToolUse",
        session_id: "s-off-writer",
        cwd: fx.project,
        tool_name: "ExitPlanMode",
        tool_input: {},
        tool_response: { filePath: plan },
      },
      fx,
    );
    expect(existsSync(fx.pointer)).toBe(false);

    const json = start(fx, "s-off", "startup", {});
    expect(planBlockOf(json)).toBe("");
    expect(additionalContextOf(json)).not.toContain("BODY-OFF");
  });
});
