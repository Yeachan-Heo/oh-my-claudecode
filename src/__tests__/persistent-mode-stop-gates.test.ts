// Stop gates of the plugin hook (scripts/persistent-mode.mjs) and of its standalone copy (templates/hooks/persistent-mode.mjs):
// autoresearch phases complete and canceled behind OMC_STOP_GATE_INACTIVE_FALLTHROUGH, the lower-priority fallthrough to an
// active team, the deactivated scheduled wakeup, and the stop-reason fields behind OMC_TODO_STOP_REASON_FIELDS, and the finalize and research gates switched on together.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnSync, type SpawnSyncReturns } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { copyHookLibDir } from "./helpers/hook-lib.js";
import { provisionStandaloneStateLockBridge } from "../installer/index.js";
// @ts-expect-error the gate module has no type declarations
import { requireFinalize } from "../../scripts/lib/end-gates.mjs";
// @ts-expect-error the hook helper module has no type declarations
import { resolveOmcStateRoot } from "../../scripts/lib/state-root.mjs";

const WORKTREE = process.cwd();
const FUTURE = () => new Date(Date.now() + 10 * 60 * 1000).toISOString();

let TMP = "";
let HOME_DIR = "";
let PROJECT = "";
let STATE_DIR = "";
let STATE_ROOT = "";
let TEMPLATE_HOOK = "";

// The plugin hook runs from the repository; the template runs from an installed-layout copy with lib/ beside it.
const HOOKS: Array<[string, () => string]> = [
  ["plugin hook", () => path.join(WORKTREE, "scripts", "persistent-mode.mjs")],
  ["standalone template", () => TEMPLATE_HOOK],
];

beforeAll(async () => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), "omc-stop-gates-"));
  HOME_DIR = path.join(TMP, "home");
  PROJECT = path.join(TMP, "project");
  STATE_DIR = path.join(TMP, "state");
  const hooksDir = path.join(TMP, "hooks");
  for (const dir of [path.join(HOME_DIR, ".claude"), PROJECT, STATE_DIR, hooksDir]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(HOME_DIR, ".claude", ".claude.json"), JSON.stringify({ projects: {} }));
  copyHookLibDir(path.join(hooksDir, "lib"));
  provisionStandaloneStateLockBridge(WORKTREE, path.join(hooksDir, "lib", "state-lock.mjs"));
  TEMPLATE_HOOK = path.join(hooksDir, "persistent-mode.mjs");
  fs.copyFileSync(path.join(WORKTREE, "templates", "hooks", "persistent-mode.mjs"), TEMPLATE_HOOK);
  process.env.OMC_STATE_DIR = STATE_DIR;
  try {
    STATE_ROOT = await resolveOmcStateRoot(PROJECT);
  } finally {
    delete process.env.OMC_STATE_DIR;
  }
});

afterAll(() => {
  if (TMP) fs.rmSync(TMP, { recursive: true, force: true });
});

function hookEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "",
    HOME: HOME_DIR,
    USERPROFILE: HOME_DIR,
    CLAUDE_CONFIG_DIR: path.join(HOME_DIR, ".claude"),
    TMPDIR: TMP,
    TEMP: TMP,
    TMP: TMP,
    OMC_STATE_DIR: STATE_DIR,
    OMC_JEV_LOG_DIR: path.join(TMP, "logs"),
    OMC_JEV_QUIET: "1",
    ...extra,
  };
}

function newSession(name: string): string {
  return `gates-${name}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function writeState(sid: string, fileName: string, state: Record<string, unknown>): void {
  const dir = path.join(STATE_ROOT, "state", "sessions", sid);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, fileName), JSON.stringify({ session_id: sid, project_path: PROJECT, ...state }));
}

function writeAutoresearch(sid: string, phase: string): void {
  const now = new Date().toISOString();
  writeState(sid, "autoresearch-state.json", {
    active: true,
    mission_slug: "gates",
    current_phase: phase,
    started_at: now,
    updated_at: now,
  });
}

function writeExpiredAutoresearch(sid: string): void {
  const now = Date.now();
  writeState(sid, "autoresearch-state.json", {
    active: true,
    mission_slug: "gates",
    current_phase: "executing",
    started_at: new Date(now - 2 * 60 * 1000).toISOString(),
    deadline_at: new Date(now - 60 * 1000).toISOString(),
    updated_at: new Date(now).toISOString(),
  });
}

function writeActiveTeam(sid: string): void {
  const now = new Date().toISOString();
  writeState(sid, "team-state.json", { active: true, current_phase: "team-exec", started_at: now, updated_at: now });
}

function writeTranscript(sid: string): string {
  const file = path.join(TMP, `${sid}.jsonl`);
  const row = JSON.stringify({ type: "assistant", timestamp: new Date().toISOString(), message: { content: [{ type: "text", text: "End of turn without tool calls." }] } });
  fs.writeFileSync(file, row + "\n");
  return file;
}

function runStopProcess(hook: string, sid: string, input: Record<string, unknown> = {}, env: Record<string, string> = {}): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, [hook], {
    cwd: PROJECT,
    input: JSON.stringify({
      hook_event_name: "Stop",
      cwd: PROJECT,
      session_id: sid,
      stop_hook_active: false,
      last_assistant_message: "",
      transcript_path: writeTranscript(sid),
      ...input,
    }),
    env: hookEnv(env),
    encoding: "utf8",
    timeout: 120000,
  });
}

function runStop(hook: string, sid: string, input: Record<string, unknown> = {}, env: Record<string, string> = {}): Record<string, unknown> {
  const result = runStopProcess(hook, sid, input, env);
  expect(result.status).toBe(0);
  return JSON.parse(result.stdout || "{}") as Record<string, unknown>;
}

describe.each(HOOKS)("Stop gates of the %s", (_label, hookOf) => {
  it("blocks a mission in phase complete while OMC_STOP_GATE_INACTIVE_FALLTHROUGH is unset, as on dev", () => {
    const sid = newSession("complete-unset");
    writeAutoresearch(sid, "complete");

    const out = runStop(hookOf(), sid);

    expect(out.decision).toBe("block");
    expect(String(out.reason)).toContain("AUTORESEARCH");
  });

  it("releases a mission in phase complete with OMC_STOP_GATE_INACTIVE_FALLTHROUGH=1", () => {
    const sid = newSession("complete-fallthrough");
    writeAutoresearch(sid, "complete");

    const out = runStop(hookOf(), sid, {}, { OMC_STOP_GATE_INACTIVE_FALLTHROUGH: "1" });

    expect(out.decision).toBeUndefined();
    expect(out.continue).toBe(true);
  });

  it("lets an active team block ahead of an inactive autoresearch run with OMC_STOP_GATE_INACTIVE_FALLTHROUGH=1", () => {
    const sid = newSession("team-fallthrough");
    writeAutoresearch(sid, "canceled");
    const now = new Date().toISOString();
    writeState(sid, "team-state.json", { active: true, current_phase: "team-exec", started_at: now, updated_at: now });

    const out = runStop(hookOf(), sid, {}, { OMC_STOP_GATE_INACTIVE_FALLTHROUGH: "1" });

    expect(out.decision).toBe("block");
    expect(String(out.reason)).toContain("Team mode active");
  });

  it("does not treat a deactivated wakeup with a future due time as pending work", () => {
    const sid = newSession("wakeup-off");
    writeAutoresearch(sid, "executing");
    writeState(sid, "scheduled-wakeup-state.json", { active: false, pending: false, due_at: FUTURE() });

    const out = runStop(hookOf(), sid);

    expect(out.decision).toBe("block");
    expect(String(out.reason)).toContain("AUTORESEARCH");
  });

  it("still releases for an armed wakeup with a future due time", () => {
    const sid = newSession("wakeup-on");
    writeAutoresearch(sid, "executing");
    writeState(sid, "scheduled-wakeup-state.json", { active: true, pending: true, due_at: FUTURE() });

    const out = runStop(hookOf(), sid);

    expect(out.decision).toBeUndefined();
    expect(out.continue).toBe(true);
  });

  it("matches the hyphenated user-cancel stop reason only with OMC_TODO_STOP_REASON_FIELDS=1", () => {
    const unset = newSession("hyphen-unset");
    writeAutoresearch(unset, "executing");
    expect(runStop(hookOf(), unset, { stop_reason: "user-cancel" }).decision).toBe("block");

    const set = newSession("hyphen-set");
    writeAutoresearch(set, "executing");
    const out = runStop(hookOf(), set, { stop_reason: "user-cancel" }, { OMC_TODO_STOP_REASON_FIELDS: "1" });
    expect(out.decision).toBeUndefined();
    expect(out.continue).toBe(true);
  });

  it("reads the generic reason field for user abort only with OMC_TODO_STOP_REASON_FIELDS=1", () => {
    const unset = newSession("reason-unset");
    writeAutoresearch(unset, "executing");
    expect(runStop(hookOf(), unset, { reason: "user_cancel" }).decision).toBe("block");

    const set = newSession("reason-set");
    writeAutoresearch(set, "executing");
    const out = runStop(hookOf(), set, { reason: "user_cancel" }, { OMC_TODO_STOP_REASON_FIELDS: "1" });
    expect(out.decision).toBeUndefined();
    expect(out.continue).toBe(true);
  });

  it("normalises the rate-limit stop reason only with OMC_TODO_STOP_REASON_FIELDS=1", () => {
    const unset = newSession("rate-unset");
    writeAutoresearch(unset, "executing");
    expect(runStop(hookOf(), unset, { stop_reason: "rate-limit" }).decision).toBe("block");

    const set = newSession("rate-set");
    writeAutoresearch(set, "executing");
    const out = runStop(hookOf(), set, { stop_reason: "rate-limit" }, { OMC_TODO_STOP_REASON_FIELDS: "1" });
    expect(out.decision).toBeUndefined();
    expect(out.continue).toBe(true);
  });

  it.each([401, 403, 429])("releases a numeric stop_reason %i as text with the switch unset", (status) => {
    const sid = newSession(`numeric-unset-${status}`);
    writeAutoresearch(sid, "executing");

    const result = runStopProcess(hookOf(), sid, { stop_reason: status });

    expect(result.stderr).not.toContain("[persistent-mode] Error");
    const out = JSON.parse(result.stdout || "{}");
    expect(out.decision).toBeUndefined();
    expect(out.continue).toBe(true);
  });

  it("releases a 401 stop_reason and does not read the stopReason behind it, with the switch unset", () => {
    const sid = newSession("numeric-first-field");
    writeAutoresearch(sid, "executing");

    const out = runStop(hookOf(), sid, { stop_reason: 401, stopReason: "cancel" });

    expect(out.decision).toBeUndefined();
    expect(out.continue).toBe(true);
  });

  it("blocks a stop whose first populated stop reason is not an abort, with the switch unset", () => {
    const sid = newSession("first-field-not-abort");
    writeAutoresearch(sid, "executing");

    const out = runStop(hookOf(), sid, { stop_reason: "end_turn", stopReason: "cancel" });

    expect(out.decision).toBe("block");
  });

  it("releases an abort in stopReason behind an empty stop_reason with the switch unset", () => {
    const sid = newSession("empty-stop-reason-abort");
    writeAutoresearch(sid, "executing");

    const out = runStop(hookOf(), sid, { stop_reason: "", stopReason: "abort" });

    expect(out.decision).toBeUndefined();
    expect(out.continue).toBe(true);
  });

  it("matches a numeric stop_reason as text with OMC_TODO_STOP_REASON_FIELDS=1 and releases the auth stop", () => {
    const sid = newSession("numeric-strict");
    writeAutoresearch(sid, "executing");

    const result = runStopProcess(hookOf(), sid, { stop_reason: 401 }, { OMC_TODO_STOP_REASON_FIELDS: "1" });

    expect(result.stderr).not.toContain("[persistent-mode] Error");
    const out = JSON.parse(result.stdout || "{}");
    expect(out.decision).toBeUndefined();
    expect(out.continue).toBe(true);
  });

  it("reads the generic reason field next to a populated stop_reason with OMC_TODO_STOP_REASON_FIELDS=1", () => {
    const sid = newSession("reason-hidden");
    writeAutoresearch(sid, "executing");

    const out = runStop(hookOf(), sid, { stop_reason: "end_turn", reason: "user_cancel" }, { OMC_TODO_STOP_REASON_FIELDS: "1" });

    expect(out.decision).toBeUndefined();
    expect(out.continue).toBe(true);
  });

  it("releases an expired mission ahead of an active team with the switch unset, as on dev", () => {
    const sid = newSession("expired-unset");
    writeExpiredAutoresearch(sid);
    writeActiveTeam(sid);

    const out = runStop(hookOf(), sid);

    expect(out.decision).toBeUndefined();
    expect(out.continue).toBe(true);
  });

  it("lets an active team block after an expired mission with OMC_STOP_GATE_INACTIVE_FALLTHROUGH=1", () => {
    const sid = newSession("expired-fallthrough");
    writeExpiredAutoresearch(sid);
    writeActiveTeam(sid);

    const out = runStop(hookOf(), sid, {}, { OMC_STOP_GATE_INACTIVE_FALLTHROUGH: "1" });

    expect(out.decision).toBe("block");
    expect(String(out.reason)).toContain("Team mode active");
  });
});

describe.each(HOOKS)("Finalize gate of the %s", (_label, hookOf) => {
  const CLAIM = "The parser is implemented.";
  let REPO = "";
  let REPO_ROOT = "";

  beforeAll(async () => {
    REPO = path.join(TMP, "finalize-repo");
    fs.mkdirSync(path.join(REPO, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(REPO, ".claude", "omc.jsonc"), JSON.stringify({ finalize: { commands: [{ name: "unit", run: "true", lane: "unit" }] } }));
    fs.writeFileSync(path.join(REPO, "a.txt"), "a\n");
    const git = (args: string[]) => spawnSync("git", ["-C", REPO, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" });
    git(["init", "-q", "-b", "main"]);
    git(["add", "."]);
    git(["commit", "-q", "-m", "start"]);
    process.env.OMC_STATE_DIR = STATE_DIR;
    try {
      REPO_ROOT = await resolveOmcStateRoot(REPO);
    } finally {
      delete process.env.OMC_STATE_DIR;
    }
  });

  const claimStop = (sid: string, env: Record<string, string>, extra: Record<string, unknown> = {}) =>
    runStop(hookOf(), sid, { cwd: REPO, last_assistant_message: CLAIM, ...extra }, env);

  it("blocks a completion claim in an armed session while the receipts for HEAD are missing", () => {
    const sid = newSession("fin-block");
    requireFinalize(REPO_ROOT, sid);

    const out = claimStop(sid, { OMC_FINALIZE: "1" });

    expect(out.decision).toBe("block");
    expect(String(out.reason)).toContain("unit");
  });

  it("releases with a message after three blocks for one HEAD", () => {
    const sid = newSession("fin-limit");
    requireFinalize(REPO_ROOT, sid);
    for (let i = 0; i < 3; i++) expect(claimStop(sid, { OMC_FINALIZE: "1" }).decision).toBe("block");

    const out = claimStop(sid, { OMC_FINALIZE: "1" });

    expect(out.decision).toBeUndefined();
    expect(out.continue).toBe(true);
    expect(String(out.systemMessage)).toContain("3 blocks");
  });

  it("changes nothing with OMC_FINALIZE off, even in an armed session", () => {
    const sid = newSession("fin-off");
    requireFinalize(REPO_ROOT, sid);

    const out = claimStop(sid, {});

    expect(out.decision).toBeUndefined();
    expect(out.continue).toBe(true);
    expect(String(out.systemMessage ?? "")).not.toContain("finalize");
  });

  it("never blocks a re-entrant stop: it releases with a message", () => {
    const sid = newSession("fin-reentry");
    requireFinalize(REPO_ROOT, sid);

    const out = claimStop(sid, { OMC_FINALIZE: "1" }, { stop_hook_active: true });

    expect(out.decision).toBeUndefined();
    expect(String(out.systemMessage)).toContain("released");
  });
});

describe.each(HOOKS)("Finalize and research gates together in the %s", (_label, hookOf) => {
  const CLAIM = "The parser is implemented.";
  const RUN_ID = "run-both-gates";
  let REPO = "";
  let REPO_ROOT = "";

  beforeAll(async () => {
    REPO = path.join(TMP, "both-gates-repo");
    fs.mkdirSync(path.join(REPO, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(REPO, ".claude", "omc.jsonc"), JSON.stringify({ finalize: { commands: [{ name: "unit", run: "true", lane: "unit" }] } }));
    fs.writeFileSync(path.join(REPO, "a.txt"), "a\n");
    const git = (args: string[]) => spawnSync("git", ["-C", REPO, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" });
    git(["init", "-q", "-b", "main"]);
    git(["add", "."]);
    git(["commit", "-q", "-m", "start"]);
    process.env.OMC_STATE_DIR = STATE_DIR;
    try {
      REPO_ROOT = await resolveOmcStateRoot(REPO);
    } finally {
      delete process.env.OMC_STATE_DIR;
    }
    // The hook looks for the run under the same state root it computes for REPO (its cwd), which is REPO_ROOT.
    const runDir = path.join(REPO_ROOT, "research", "runs", RUN_ID);
    fs.mkdirSync(runDir, { recursive: true });
    const now = new Date().toISOString();
    fs.writeFileSync(path.join(runDir, "run.json"), JSON.stringify({ researchSessionID: RUN_ID, title: "Gate", goal: "Gate", dataPath: null, status: "active", createdAt: now, updatedAt: now }));
    fs.writeFileSync(path.join(runDir, "notebook.ipynb"), JSON.stringify({ nbformat: 4, nbformat_minor: 5, metadata: {}, cells: [] }));
  });

  // The hook reads the marker from REPO_ROOT, the state root it computes for REPO under OMC_STATE_DIR.
  function openResearchRun(sid: string): void {
    const dir = path.join(REPO_ROOT, "state", "sessions", sid);
    fs.mkdirSync(dir, { recursive: true });
    const now = new Date().toISOString();
    fs.writeFileSync(path.join(dir, "research-gate-state.json"), JSON.stringify({ _meta: { sessionId: sid }, runs: [{ researchSessionID: RUN_ID, updatedAt: now, blocks: 0, progressAtLastBlock: 0 }] }));
  }

  const claimStop = (sid: string, env: Record<string, string> = { OMC_FINALIZE: "1", OMC_RESEARCH_GATE: "1" }) =>
    runStop(hookOf(), sid, { cwd: REPO, last_assistant_message: CLAIM }, env);

  it("blocks on the missing finalize receipts first, while an open research run waits behind it", () => {
    // Sanity: with the finalize gate unarmed, the same open run is named in the reason, so the run id absent from the reason below means the finalize block came first.
    const watcher = newSession("both-research-sees-run");
    openResearchRun(watcher);
    const seen = claimStop(watcher, { OMC_RESEARCH_GATE: "1" });
    expect(seen.decision).toBe("block");
    expect(String(seen.reason)).toContain(RUN_ID);

    const sid = newSession("both-finalize-first");
    requireFinalize(REPO_ROOT, sid);
    openResearchRun(sid);

    const out = claimStop(sid);

    expect(out.decision).toBe("block");
    expect(String(out.reason)).toContain("unit");
    expect(String(out.reason)).not.toContain(RUN_ID);
  });

  it("blocks on the open research run when the finalize gate has nothing to check", () => {
    const sid = newSession("both-research-only");
    openResearchRun(sid);

    const out = claimStop(sid);

    expect(out.decision).toBe("block");
    expect(String(out.reason)).toContain(RUN_ID);
  });

  it("releases when the finalize gate is unarmed and no research run is open", () => {
    const sid = newSession("both-released");

    const out = claimStop(sid);

    expect(out.decision).toBeUndefined();
    expect(out.continue).toBe(true);
  });
});
