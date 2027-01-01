import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { resolveOmcStateRoot } from "../../scripts/lib/state-root.mjs";
import { checkPersistentModes } from "../hooks/persistent-mode/index.js";
import { provisionStandaloneStateLockBridge } from "../installer/index.js";
import { copyHookLibDir } from "./helpers/hook-lib.js";

const WORKTREE = process.cwd();
const TEST_TIMEOUT_MS = 60_000;
const BUDGET_GUARD = path.join(WORKTREE, "scripts", "budget-guard.mjs");
const TEMPLATE_ROOT = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "omc-budget-order-template-")));

// The installer puts the Stop hook template in hooks/ beside hooks/lib (the helpers copied from scripts/lib) and pins the
// state-lock helper. The template imports ./lib, so it runs from that layout, as in hook-templates.test.ts.
function provisionTemplate(): string {
  const hooksDir = path.join(TEMPLATE_ROOT, "hooks");
  fs.mkdirSync(hooksDir, { recursive: true });
  copyHookLibDir(path.join(hooksDir, "lib"));
  fs.copyFileSync(path.join(WORKTREE, "templates", "hooks", "persistent-mode.mjs"), path.join(hooksDir, "persistent-mode.mjs"));
  provisionStandaloneStateLockBridge(WORKTREE, path.join(hooksDir, "lib", "state-lock.mjs"));
  return path.join(hooksDir, "persistent-mode.mjs");
}

// The script and the template of the Stop hook are held to the same behavior.
const PERSISTENT_MODE_HOOKS = {
  script: path.join(WORKTREE, "scripts", "persistent-mode.mjs"),
  template: provisionTemplate(),
} as const;

let TMP = "";
let HOME_DIR = "";
let PROJECT = "";
let STATE_DIR = "";

beforeAll(() => {
  TMP = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "omc-budget-order-")));
  HOME_DIR = path.join(TMP, "home");
  PROJECT = path.join(TMP, "project");
  STATE_DIR = path.join(TMP, "state");
  for (const dir of [path.join(HOME_DIR, ".claude"), path.join(TMP, "omc-home"), PROJECT, STATE_DIR]) fs.mkdirSync(dir, { recursive: true });
});

afterAll(() => {
  if (TMP) fs.rmSync(TMP, { recursive: true, force: true });
  fs.rmSync(TEMPLATE_ROOT, { recursive: true, force: true });
});

// A run limit of 1000 tokens in hard mode. The transcript spends more than that, so the run is at its limit.
function hookEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "",
    HOME: HOME_DIR,
    USERPROFILE: HOME_DIR,
    OMC_HOME: path.join(TMP, "omc-home"),
    CLAUDE_CONFIG_DIR: path.join(HOME_DIR, ".claude"),
    TMPDIR: TMP,
    TEMP: TMP,
    TMP: TMP,
    OMC_STATE_DIR: STATE_DIR,
    OMC_JEV_LOG_DIR: path.join(TMP, "logs"),
    OMC_JEV_QUIET: "1",
    OMC_BUDGET_ENFORCE: "hard",
    OMC_RUN_BUDGET_TOKENS: "1000",
  };
}

async function stateRoot(): Promise<string> {
  process.env.OMC_STATE_DIR = STATE_DIR;
  try {
    return await resolveOmcStateRoot(PROJECT);
  } finally {
    delete process.env.OMC_STATE_DIR;
  }
}

// A live ralph run of the session, started at `startedAt` (now by default).
async function writeLiveRun(sid: string, startedAt: Date = new Date()): Promise<void> {
  const dir = path.join(await stateRoot(), "state", "sessions", sid);
  fs.mkdirSync(dir, { recursive: true });
  const now = new Date().toISOString();
  fs.writeFileSync(
    path.join(dir, "ralph-state.json"),
    JSON.stringify({ active: true, session_id: sid, project_path: PROJECT, prompt: "write the report", iteration: 1, max_iterations: 100, started_at: startedAt.toISOString(), updated_at: now }),
  );
}

// A paused autopilot run that leads a live ralph loop of the session. The run was paused `pausedAgoMs` ago. The ledger names
// `ralphParent` as the parent of the loop, whose slot started 30 s before the pause.
async function writePausedAutopilotChain(sid: string, ralphParent: string | null, pausedAgoMs = 0): Promise<void> {
  const dir = path.join(await stateRoot(), "state", "sessions", sid);
  fs.mkdirSync(dir, { recursive: true });
  const pausedMs = Date.now() - pausedAgoMs;
  const iso = new Date(pausedMs).toISOString();
  fs.writeFileSync(
    path.join(dir, "autopilot-state.json"),
    JSON.stringify({ active: true, session_id: sid, project_path: PROJECT, prompt: "build the parser", phase: "execution", iteration: 1, max_iterations: 10, started_at: iso, last_checked_at: iso, paused_at: iso }),
  );
  const slot = (skillName: string, startedBeforePauseMs: number, parentSkill: string | null) => ({
    skill_name: skillName,
    started_at: new Date(pausedMs - startedBeforePauseMs).toISOString(),
    completed_at: null,
    parent_skill: parentSkill,
    session_id: sid,
    mode_state_path: `${skillName}-state.json`,
    initialized_mode: skillName,
    initialized_state_path: path.join(dir, "..", "..", "skill-active-state.json"),
    initialized_session_state_path: path.join(dir, "skill-active-state.json"),
  });
  fs.writeFileSync(
    path.join(dir, "skill-active-state.json"),
    JSON.stringify({ version: 2, active_skills: { autopilot: slot("autopilot", 60_000, null), ralph: slot("ralph", 30_000, ralphParent) } }),
  );
}

// A transcript with one assistant row that spent `inputTokens`. With `contextWindow` the row also carries the window,
// so the Stop hook reads the context fill as inputTokens / contextWindow.
function writeTranscript(name: string, inputTokens: number, contextWindow?: number): string {
  const file = path.join(TMP, `${name}.jsonl`);
  const row: Record<string, unknown> = {
    type: "assistant",
    timestamp: new Date().toISOString(),
    message: { id: `${name}-msg`, model: "m-x", usage: { input_tokens: inputTokens, output_tokens: 0 } },
  };
  if (contextWindow !== undefined) row.context_window = contextWindow;
  fs.writeFileSync(file, `${JSON.stringify(row)}\n`);
  return file;
}

// `extra` adds fields to the Stop payload, such as a user abort or a stop reason.
function stopPayload(sid: string, transcript: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ hook_event_name: "Stop", cwd: PROJECT, session_id: sid, transcript_path: transcript, stop_hook_active: false, last_assistant_message: "", ...extra });
}

function runStop(sid: string, transcript: string, hook: string = PERSISTENT_MODE_HOOKS.script, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const r = spawnSync(process.execPath, [hook], {
    input: stopPayload(sid, transcript, extra),
    env: hookEnv(),
    encoding: "utf8",
    timeout: 120000,
  });
  expect(r.status, r.stderr).toBe(0);
  return JSON.parse(r.stdout) as Record<string, unknown>;
}

function runBudgetGuard(sid: string, transcript: string, extra: Record<string, unknown> = {}) {
  return spawnSync(process.execPath, [BUDGET_GUARD], {
    input: stopPayload(sid, transcript, extra),
    env: hookEnv(),
    encoding: "utf8",
    timeout: 120000,
  });
}

describe("persistent-mode run budget after the context-limit checks", () => {
  it("does not block an exhausted run when the context is full", async () => {
    const sid = "budget-order-full";
    await writeLiveRun(sid);
    const out = runStop(sid, writeTranscript("full", 190000, 200000));

    expect(out.continue).toBe(true);
    expect(out.decision).toBeUndefined();
  }, TEST_TIMEOUT_MS);

  it("gives one reminder at a normal context and releases the next Stop", async () => {
    const sid = "budget-order-normal";
    await writeLiveRun(sid);
    const transcript = writeTranscript("normal", 1200, 200000);

    const first = runStop(sid, transcript);
    expect(first.decision).toBe("block");
    expect(String(first.reason)).toMatch(/^Run budget reached \(\d+%\) in ralph\./);

    const second = runStop(sid, transcript);
    expect(second.continue).toBe(true);
    expect(second.decision).toBeUndefined();
  }, TEST_TIMEOUT_MS);

  it("keeps the reminder for the first normal-context Stop after a full-context Stop", async () => {
    const sid = "budget-order-after-full";
    await writeLiveRun(sid);
    runStop(sid, writeTranscript("after-full-high", 190000, 200000));

    const out = runStop(sid, writeTranscript("after-full-low", 1200, 200000));
    expect(out.decision).toBe("block");
    expect(String(out.reason)).toMatch(/^Run budget reached/);
  }, TEST_TIMEOUT_MS);
});

describe("budget-guard run budget at a full context", () => {
  it("releases an exhausted run at a full context and keeps the reminder for a later Stop", async () => {
    const sid = "budget-guard-full";
    await writeLiveRun(sid);
    const full = runBudgetGuard(sid, writeTranscript("guard-full", 190000, 200000));
    expect(full.status).toBe(0);
    expect(full.stderr).toBe("");

    const normal = runBudgetGuard(sid, writeTranscript("guard-normal", 1200, 200000));
    expect(normal.status).toBe(2);
    expect(String(normal.stderr)).toMatch(/^Run budget exhausted/);
  }, TEST_TIMEOUT_MS);
});

// Stops that are never blocked at an exhausted run: the user aborted the turn, or the login failed. The next regular Stop is held.
const RELEASED_STOPS: Array<[string, string, Record<string, unknown>]> = [
  ["user abort", "user-abort", { user_requested: true }],
  ["authentication error", "auth-error", { stop_reason: "authentication_error" }],
];

describe("budget-guard run budget after a user abort or an authentication error", () => {
  it.each(RELEASED_STOPS)("releases a %s at an exhausted run, and the next regular Stop is blocked", async (_name, sid, extra) => {
    await writeLiveRun(sid);
    const transcript = writeTranscript(`guard-released-${sid}`, 1200, 200000);

    const stopped = runBudgetGuard(sid, transcript, extra);
    expect(stopped.status).toBe(0);
    expect(stopped.stderr).toBe("");

    const regular = runBudgetGuard(sid, transcript);
    expect(regular.status).toBe(2);
    expect(String(regular.stderr)).toMatch(/^Run budget exhausted/);
  }, TEST_TIMEOUT_MS);
});

describe("persistent-mode run budget after a user abort or an authentication error", () => {
  it.each(RELEASED_STOPS)("releases a %s at an exhausted run, and the next regular Stop is held", async (_name, sid, extra) => {
    await writeLiveRun(sid);
    const transcript = writeTranscript(`persistent-released-${sid}`, 1200, 200000);

    const stopped = runStop(sid, transcript, PERSISTENT_MODE_HOOKS.script, extra);
    expect(stopped.continue).toBe(true);
    expect(stopped.decision).toBeUndefined();

    const regular = runStop(sid, transcript);
    expect(regular.decision).toBe("block");
    expect(String(regular.reason)).toMatch(/^Run budget reached \(\d+%\) in ralph\./);
  }, TEST_TIMEOUT_MS);
});

describe.each(Object.entries(PERSISTENT_MODE_HOOKS))("persistent-mode (%s) at a full context", (name, hook) => {
  it("releases an active Ralph loop when the context is full", async () => {
    const sid = `full-ralph-${name}`;
    await writeLiveRun(sid);
    const out = runStop(sid, writeTranscript(`full-ralph-${name}`, 190000, 200000), hook);

    expect(out.continue).toBe(true);
    expect(out.decision).toBeUndefined();
  }, TEST_TIMEOUT_MS);
});

describe.each(Object.entries(PERSISTENT_MODE_HOOKS))("persistent-mode (%s) with a paused autopilot", (name, hook) => {
  it("releases a Ralph loop that started before the autopilot paused, so the loop does not resume the paused run", async () => {
    const sid = `paused-ralph-${name}`;
    await writePausedAutopilotChain(sid, null, 60_000);
    await writeLiveRun(sid, new Date(Date.now() - 120_000));
    const out = runStop(sid, writeTranscript(`paused-ralph-${name}`, 10), hook);

    expect(out.continue).toBe(true);
    expect(out.decision).toBeUndefined();
  }, TEST_TIMEOUT_MS);

  it("keeps blocking a Ralph loop restarted after the autopilot paused, though its ledger slot predates the pause", async () => {
    const sid = `paused-ralph-restarted-${name}`;
    await writePausedAutopilotChain(sid, null, 60_000);
    await writeLiveRun(sid);
    const out = runStop(sid, writeTranscript(`paused-ralph-restarted-${name}`, 10), hook);

    expect(out.decision).toBe("block");
    expect(String(out.reason)).toMatch(/^\[RALPH LOOP - ITERATION 2\/100\]/);
  }, TEST_TIMEOUT_MS);

  it("keeps blocking a Ralph loop whose ledger names another parent", async () => {
    const sid = `paused-other-parent-${name}`;
    await writePausedAutopilotChain(sid, "ultragoal");
    await writeLiveRun(sid);
    const out = runStop(sid, writeTranscript(`paused-other-parent-${name}`, 10), hook);

    expect(out.decision).toBe("block");
    expect(String(out.reason)).toMatch(/^\[RALPH LOOP - ITERATION 2\/100\]/);
  }, TEST_TIMEOUT_MS);
});

describe.each(Object.entries(PERSISTENT_MODE_HOOKS))("persistent-mode (%s) at the context threshold", (name, hook) => {
  it("blocks an active Ralph loop at 94% and releases it at 95%", async () => {
    const at94 = `threshold-94-${name}`;
    await writeLiveRun(at94);
    const blocked = runStop(at94, writeTranscript(at94, 94, 100), hook);
    expect(blocked.decision).toBe("block");
    expect(String(blocked.reason)).toMatch(/^\[RALPH LOOP/);

    const at95 = `threshold-95-${name}`;
    await writeLiveRun(at95);
    const released = runStop(at95, writeTranscript(at95, 95, 100), hook);
    expect(released.continue).toBe(true);
    expect(released.decision).toBeUndefined();
  }, TEST_TIMEOUT_MS);
});

describe("estimateContextPercent has one definition in scripts", () => {
  it("is defined only in scripts/lib/context-usage.mjs", () => {
    const dirs = [path.join(WORKTREE, "scripts"), path.join(WORKTREE, "scripts", "lib")];
    const definitions = dirs.flatMap((dir) =>
      fs.readdirSync(dir)
        .filter((name) => name.endsWith(".mjs"))
        .filter((name) => fs.readFileSync(path.join(dir, name), "utf8").includes("function estimateContextPercent("))
        .map((name) => path.join(dir, name)),
    );
    expect(definitions.map((file) => path.relative(WORKTREE, file))).toEqual([path.join("scripts", "lib", "context-usage.mjs")]);
  });
});

describe("Ralph loop under a paused autopilot in checkPersistentModes", () => {
  const TS_HOME_KEYS = ["HOME", "USERPROFILE", "OMC_HOME"] as const;
  const savedEnv: Record<string, string | undefined> = {};

  beforeAll(() => {
    for (const key of TS_HOME_KEYS) savedEnv[key] = process.env[key];
    process.env.HOME = HOME_DIR;
    process.env.USERPROFILE = HOME_DIR;
    process.env.OMC_HOME = path.join(TMP, "omc-home");
  });

  afterAll(() => {
    for (const key of TS_HOME_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });

  /** A git project for one Stop hook run, with its real path so the state directory resolves the same way. */
  function makeProject(): string {
    const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(TMP, "ts-project-")));
    execFileSync("git", ["init"], { cwd: dir, stdio: "pipe" });
    return dir;
  }

  /** Initializes an autopilot run in the session and pauses it `pausedAgoMs` ago. */
  async function writePausedAutopilot(dir: string, sessionId: string, pausedAgoMs = 0): Promise<void> {
    const { initAutopilot, readAutopilotState, writeAutopilotState } = await import("../hooks/autopilot/state.js");
    expect(initAutopilot(dir, "Build the parser", sessionId)).not.toBeNull();
    const state = readAutopilotState(dir, sessionId)!;
    expect(writeAutopilotState(dir, { ...state, paused_at: new Date(Date.now() - pausedAgoMs).toISOString() }, sessionId)).toBe(true);
  }

  /** Writes an active Ralph loop in the session, started at `startedAt` (now by default). */
  function writeActiveRalph(dir: string, sessionId: string, startedAt: Date = new Date()): void {
    const now = new Date().toISOString();
    const stateDir = path.join(dir, ".omc", "state", "sessions", sessionId);
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(
      path.join(stateDir, "ralph-state.json"),
      JSON.stringify({
        active: true,
        iteration: 1,
        max_iterations: 10,
        started_at: startedAt.toISOString(),
        last_checked_at: now,
        prompt: "Build the parser",
        session_id: sessionId,
        project_path: dir,
      }, null, 2),
    );
  }

  /** The workflow ledger of the session: the autopilot run, and the Ralph loop under it with the given parent. */
  function writeLedger(dir: string, sessionId: string, ralphParent: string | null): void {
    const slot = (skillName: string, startedAgoMs: number, parentSkill: string | null) => ({
      skill_name: skillName,
      started_at: new Date(Date.now() - startedAgoMs).toISOString(),
      completed_at: null,
      parent_skill: parentSkill,
      session_id: sessionId,
      mode_state_path: `${skillName}-state.json`,
      initialized_mode: skillName,
      initialized_state_path: path.join(dir, ".omc", "state", "skill-active-state.json"),
      initialized_session_state_path: path.join(dir, ".omc", "state", "sessions", sessionId, "skill-active-state.json"),
    });
    const payload = JSON.stringify({
      version: 2,
      active_skills: {
        autopilot: slot("autopilot", 60_000, null),
        ralph: slot("ralph", 30_000, ralphParent),
      },
    }, null, 2);
    const sessionDir = path.join(dir, ".omc", "state", "sessions", sessionId);
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(path.join(dir, ".omc", "state", "skill-active-state.json"), payload);
    fs.writeFileSync(path.join(sessionDir, "skill-active-state.json"), payload);
  }

  it("releases a Ralph loop that started before the autopilot paused", async () => {
    const dir = makeProject();
    const sessionId = "session-paused-ralph-before-pause";
    await writePausedAutopilot(dir, sessionId);
    writeLedger(dir, sessionId, null);
    writeActiveRalph(dir, sessionId, new Date(Date.now() - 120_000));

    const result = await checkPersistentModes(sessionId, dir);

    expect(result.shouldBlock).toBe(false);
  });

  it("keeps blocking a Ralph loop restarted after the autopilot paused, though its ledger slot predates the pause", async () => {
    const dir = makeProject();
    const sessionId = "session-paused-ralph-restarted";
    await writePausedAutopilot(dir, sessionId, 10_000);
    writeLedger(dir, sessionId, null);
    writeActiveRalph(dir, sessionId);

    const result = await checkPersistentModes(sessionId, dir);

    expect(result.shouldBlock).toBe(true);
  });

  it("keeps blocking a Ralph loop whose ledger names another parent while the autopilot is paused", async () => {
    const dir = makeProject();
    const sessionId = "session-paused-ralph-other-parent";
    await writePausedAutopilot(dir, sessionId);
    writeLedger(dir, sessionId, "ultragoal");
    writeActiveRalph(dir, sessionId);

    const result = await checkPersistentModes(sessionId, dir);

    expect(result.shouldBlock).toBe(true);
  });
});
