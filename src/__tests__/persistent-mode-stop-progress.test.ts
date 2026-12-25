import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createHash } from "crypto";
import { spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { pathToFileURL } from "url";
import { resolveOmcStateRoot } from "../../scripts/lib/state-root.mjs";
import { coordinatorEventsPath } from "../../scripts/lib/coordinator-events.mjs";
import { recordSessionPlanId } from "../ultragoal/artifacts.js";

const WORKTREE = process.cwd();

let TMP = "";
let HOME_DIR = "";
let PROJECT = "";
let STATE_DIR = "";
let TRANSCRIPTS = "";

beforeAll(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), "omc-stop-progress-"));
  HOME_DIR = path.join(TMP, "home");
  PROJECT = path.join(TMP, "project");
  STATE_DIR = path.join(TMP, "state");
  TRANSCRIPTS = path.join(TMP, "transcripts");
  for (const dir of [HOME_DIR, path.join(HOME_DIR, ".claude"), PROJECT, STATE_DIR, TRANSCRIPTS]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(HOME_DIR, ".claude", ".claude.json"), JSON.stringify({ projects: {} }));
});

afterAll(() => {
  if (TMP) fs.rmSync(TMP, { recursive: true, force: true });
});

function hookEnv(scenario: Record<string, string> = {}): NodeJS.ProcessEnv {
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
    ...scenario,
  };
}

function runHook(scenario: Record<string, string>, sessionId: string, extraInput: Record<string, unknown> = {}) {
  return spawnSync(process.execPath, [path.join(WORKTREE, "scripts", "persistent-mode.mjs")], {
    input: JSON.stringify({ hook_event_name: "Stop", cwd: PROJECT, session_id: sessionId, stop_hook_active: false, last_assistant_message: "", ...extraInput }),
    env: hookEnv(scenario),
    encoding: "utf8",
    timeout: 120000,
  });
}

async function stateRoot(): Promise<string> {
  process.env.OMC_STATE_DIR = STATE_DIR;
  try { return await resolveOmcStateRoot(PROJECT); } finally { delete process.env.OMC_STATE_DIR; }
}

async function writeState(sid: string, extra: Record<string, unknown> = {}): Promise<string> {
  const root = await stateRoot();
  const dir = path.join(root, "state", "sessions", sid);
  fs.mkdirSync(dir, { recursive: true });
  const now = new Date().toISOString();
  const state: Record<string, unknown> = { active: true, session_id: sid, project_path: PROJECT, claude_goal_objective: "test objective for the stop progress release", started_at: now, updated_at: now, current_phase: "executing", ...extra };
  fs.writeFileSync(path.join(dir, "ultragoal-state.json"), JSON.stringify(state));
  return root;
}

// Records the plan the way `omc ultragoal` does in a Claude Code Bash command: the host sets CLAUDE_CODE_SESSION_ID there and
// OMC_SESSION_ID is not set (recordSessionPlanId, in the ultragoal state of the session).
async function recordPlanId(sid: string, planId: string): Promise<void> {
  process.env.OMC_STATE_DIR = STATE_DIR;
  process.env.CLAUDE_CODE_SESSION_ID = sid;
  try { recordSessionPlanId(PROJECT, planId); } finally { delete process.env.OMC_STATE_DIR; delete process.env.CLAUDE_CODE_SESSION_ID; }
}

async function writeToolError(sid: string, toolError: Record<string, unknown>): Promise<void> {
  const root = await stateRoot();
  const dir = path.join(root, "state", "sessions", sid);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "last-tool-error-state.json"), JSON.stringify(toolError));
}

// Records a failed call with the real PostToolUse failure hook, so the state is the one the hook writes.
function recordToolErrorByHook(sid: string, input: Record<string, unknown>): void {
  const r = spawnSync(process.execPath, [path.join(WORKTREE, "scripts", "post-tool-use-failure.mjs")], {
    cwd: PROJECT,
    input: JSON.stringify({ hook_event_name: "PostToolUseFailure", cwd: PROJECT, session_id: sid, transcript_path: "", ...input }),
    env: hookEnv(),
    encoding: "utf8",
    timeout: 120000,
  });
  if (r.status !== 0) throw new Error(`post-tool-use-failure.mjs exited ${r.status}: ${r.stderr}`);
}

function readState(root: string, sid: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(root, "state", "sessions", sid, "ultragoal-state.json"), "utf8"));
}

function writeTranscript(sid: string): string {
  const file = path.join(TRANSCRIPTS, sid + ".jsonl");
  const row = JSON.stringify({ type: "assistant", timestamp: new Date().toISOString(), message: { content: [{ type: "text", text: "End of turn without tool calls." }] } });
  fs.writeFileSync(file, row + "\n");
  return file;
}

const json = (r: ReturnType<typeof runHook>): Record<string, unknown> => JSON.parse(r.stdout ?? "{}");

describe("persistent-mode Stop progress release", () => {
  it("passes through in silence without an active mode even with the switch on", () => {
    const r = runHook({ OMC_JEV_STOP_PROGRESS: "1" }, "silence", { transcript_path: writeTranscript("silence") });
    expect(r.status).toBe(0);
    const o = json(r);
    expect(o.continue).toBe(true);
    expect(String(o.systemMessage ?? "")).not.toContain("ULTRAGOAL");
  });

  it("announces the re-entrant release at stop_hook_active with the switch on", () => {
    const r = runHook({ OMC_JEV_STOP_PROGRESS: "1" }, "sha-on", { stop_hook_active: true });
    expect(r.status).toBe(0);
    const o = json(r);
    expect(o.continue).toBe(true);
    expect(String(o.systemMessage ?? "")).toMatch(/stop_hook_active/);
  });

  it("keeps the silent stop_hook_active pass byte-identical without the switch", () => {
    for (const scenario of [{}, { OMC_JEV_STOP_PROGRESS: "0" }] as Record<string, string>[]) {
      const r = runHook(scenario, "sha-off-" + (scenario.OMC_JEV_STOP_PROGRESS ?? "missing"), { stop_hook_active: true });
      expect(r.status).toBe(0);
      expect(r.stdout?.trim()).toBe(JSON.stringify({ continue: true, suppressOutput: true }));
    }
  });

  it("blocks six times, releases at the seventh block and keeps the series past the threshold", async () => {
    const sid = "series";
    const root = await writeState(sid);
    const scenario = { OMC_JEV_STOP_PROGRESS: "1" };
    for (let i = 1; i <= 6; i++) {
      const r = runHook(scenario, sid, { transcript_path: writeTranscript(sid) });
      expect(r.status).toBe(0);
      const o = json(r);
      expect(o.decision).toBe("block");
      expect(String(o.reason ?? "")).toMatch(/\[ULTRAGOAL #\d+\/50\]/);
      expect(String(o.reason ?? "")).toContain("BLOCKED: <reason, at least 20 characters>");
    }
    const after6 = readState(root, sid);
    expect(after6.reinforcement_count).toBe(6);
    const progress6 = after6.stopProgress as Record<string, unknown>;
    expect(progress6.blocks).toBe(6);
    expect(progress6.totalBlocks).toBe(6);
    const r7 = runHook(scenario, sid, { transcript_path: writeTranscript(sid) });
    expect(r7.status).toBe(0);
    const o7 = json(r7);
    expect(o7.decision).toBeUndefined();
    expect(o7.continue).toBe(true);
    expect(String(o7.systemMessage ?? "")).toMatch(/after 7 Stop blocks without progress/);
    expect(String(o7.systemMessage ?? "")).toMatch(/threshold 7/);
    const after7 = readState(root, sid);
    expect(after7.reinforcement_count).toBe(6);
    expect((after7.stopProgress as Record<string, unknown>).blocks).toBe(7);
    const r8 = runHook(scenario, sid, { transcript_path: writeTranscript(sid) });
    expect(r8.status).toBe(0);
    const o8 = json(r8);
    expect(o8.decision).toBeUndefined();
    expect(String(o8.systemMessage ?? "")).toMatch(/after 8 Stop blocks without progress/);
    const after8 = readState(root, sid);
    expect(after8.reinforcement_count).toBe(6);
    expect((after8.stopProgress as Record<string, unknown>).blocks).toBe(8);
  });

  it("a broken progress state and a missing transcript do not trap the session", async () => {
    const sid = "broken-state";
    const root = await writeState(sid, { stopProgress: "corrupted-not-an-object" });
    const r = runHook({ OMC_JEV_STOP_PROGRESS: "1" }, sid, { transcript_path: path.join(TRANSCRIPTS, "no-such-file.jsonl") });
    expect(r.status).toBe(0);
    const o = json(r);
    expect(o.decision).toBe("block");
    expect(String(o.reason ?? "")).toMatch(/\[ULTRAGOAL #1\/50\]/);
    expect((readState(root, sid).stopProgress as Record<string, unknown>).blocks).toBe(1);
  });

  it("an acknowledged blocked exit releases Stop and keeps the counter unspent", async () => {
    const sid = "ack-on";
    await writeState(sid);
    const r = runHook({ OMC_JEV_STOP_PROGRESS: "1" }, sid, { transcript_path: writeTranscript(sid), last_assistant_message: "BLOCKED: no access to the production server and its API key" });
    expect(r.status).toBe(0);
    const o = json(r);
    expect(o.continue).toBe(true);
    expect(String(o.systemMessage ?? "")).toMatch(/acknowledged blocked exit/);
    const state = readState(await stateRoot(), sid);
    expect(state.reinforcement_count).toBeUndefined();
    expect(state.stopProgress).toBeUndefined();
  });

  it("ignores the acknowledged exit without the switch and blocks as before", async () => {
    const sid = "ack-off";
    await writeState(sid);
    const r = runHook({}, sid, { transcript_path: writeTranscript(sid), last_assistant_message: "BLOCKED: no access to the production server and its API key" });
    expect(r.status).toBe(0);
    const o = json(r);
    expect(o.decision).toBe("block");
    expect(String(o.reason ?? "")).toMatch(/\[ULTRAGOAL #1\/50\]/);
  });

  it("without the switch the loop blocks eight times with no persisted progress state", async () => {
    for (const scenario of [{}, { OMC_JEV_STOP_PROGRESS: "0" }] as Record<string, string>[]) {
      const sid = "off-series-" + (scenario.OMC_JEV_STOP_PROGRESS ?? "missing");
      await writeState(sid);
      const reason = "BLOCKED: no access to the private package registry of the company";
      const r = runHook(scenario, sid, { transcript_path: writeTranscript(sid), last_assistant_message: reason });
      expect(r.status).toBe(0);
      const o = json(r);
      expect(o.decision).toBe("block");
      expect(String(o.reason ?? "")).toMatch(/\[ULTRAGOAL #1\/50\]/);
      expect(String(o.reason ?? "")).not.toContain("BLOCKED");
      let last: Record<string, unknown> = {};
      for (let i = 2; i <= 8; i++) {
        const ri = runHook(scenario, sid, { transcript_path: writeTranscript(sid) });
        expect(ri.status).toBe(0);
        last = json(ri);
        expect(last.decision).toBe("block");
        expect(String(last.reason ?? "")).toMatch(new RegExp("\\[ULTRAGOAL #" + i + "\\/50\\]"));
      }
      const stateAfter = readState(await stateRoot(), sid);
      expect(stateAfter.reinforcement_count).toBe(8);
      expect("stopProgress" in stateAfter).toBe(false);
    }
  });

  it("hashes the work state over the session paths only and a session-path change resets the series", async () => {
    const sid = "git-hash";
    spawnSync("git", ["init", "-q", PROJECT]);
    const root = await writeState(sid);
    fs.writeFileSync(path.join(PROJECT, "session-file.md"), "x\n");
    const tr = path.join(TRANSCRIPTS, "git.jsonl");
    const useRow = JSON.stringify({ type: "assistant", timestamp: new Date().toISOString(), message: { content: [{ type: "tool_use", id: "tu-git", name: "Write", input: { file_path: path.join(PROJECT, "session-file.md"), content: "x" } }] } });
    const resultRow = JSON.stringify({ type: "user", timestamp: new Date().toISOString(), message: { content: [{ type: "tool_result", tool_use_id: "tu-git", content: "File created successfully" }] } });
    fs.writeFileSync(tr, useRow + "\n" + resultRow + "\n"); // a save counts once its result is in the transcript
    const scenario = { OMC_JEV_STOP_PROGRESS: "1" };
    const r1 = runHook(scenario, sid, { transcript_path: tr });
    expect(r1.status).toBe(0);
    const o1 = json(r1);
    expect(o1.decision).toBe("block");
    const parts1 = (readState(root, sid).stopProgress as Record<string, unknown>).parts as Record<string, unknown>;
    expect(String(parts1.git)).toContain("session-file.md");
    fs.writeFileSync(path.join(PROJECT, "other.md"), "z\n");
    for (let i = 2; i <= 7; i++) {
      const ri = (i === 4 || i === 5)
        ? runHook({ ...scenario, PATH: "/no-such-directory" }, sid, { transcript_path: writeTranscript(sid) })
        : runHook(scenario, sid, { transcript_path: writeTranscript(sid) });
      expect(ri.status).toBe(0);
      expect(json(ri).decision).toBe("block");
    }
    const r8 = runHook(scenario, sid, { transcript_path: writeTranscript(sid) });
    expect(r8.status).toBe(0);
    const o8 = json(r8);
    expect(o8.continue).toBe(true);
    expect(String(o8.systemMessage ?? "")).toMatch(/after 7 Stop blocks without progress/);
    spawnSync("git", ["add", "session-file.md"], { cwd: PROJECT });
    const r9 = runHook(scenario, sid, { transcript_path: writeTranscript(sid) });
    expect(r9.status).toBe(0);
    expect(json(r9).decision).toBe("block");
    expect((readState(await stateRoot(), sid).stopProgress as Record<string, unknown>).blocks).toBe(0);
  });

  it("re-entry with the switch on keeps the dev block when the named workflow advances and releases with the message otherwise", async () => {
    const sid = "reentry-workflow";
    spawnSync("git", ["init", "-q", PROJECT]);
    const root = await stateRoot();
    const transcript = path.join(HOME_DIR, ".claude", "projects", sid + ".jsonl");
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    fs.writeFileSync(transcript, "");
    const st = fs.lstatSync(transcript, { bigint: true });
    const descriptor = { descriptorVersion: 1, profileVersion: 1, stages: ["ralplan", "execution"], workflowName: "release-flow" };
    const now = new Date().toISOString();
    const stages = descriptor.stages.map((id, i) => ({ id, status: i === 0 ? "active" : "pending", iterations: 0, ...(i === 0 ? { startedAt: now } : {}) }));
    const boundary = { transcriptPath: transcript, transcriptRoot: path.dirname(transcript), transcriptBasename: sid + ".jsonl", sessionId: sid, byteOffset: 0, fileIdentity: { device: Number(st.dev), inode: Number(st.ino), size: 0, mtimeNs: st.mtimeNs.toString(), ctimeNs: st.ctimeNs.toString(), contentSha256: createHash("sha256").update("").digest("hex") } };
    const state = { active: true, mode: "autopilot", prompt: "ship the release", phase: "ralplan", directory: PROJECT, project_path: PROJECT, session_id: sid, workflowRunId: "11111111-1111-4111-8111-111111111111", started_at: now, updated_at: now, last_checked_at: now, workflow: { ...descriptor, profileHash: createHash("sha256").update(JSON.stringify(descriptor)).digest("hex") }, pipelineTracking: { stages, currentStageIndex: 0, trackingRevision: 0, activationBoundary: boundary, completionObservations: [] } };
    const dir = path.join(root, "state", "sessions", sid);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "autopilot-state.json"), JSON.stringify(state));
    const scenario = { OMC_JEV_STOP_PROGRESS: "1" };
    const released = json(runHook(scenario, sid, { transcript_path: transcript, stop_hook_active: true }));
    expect(released.continue).toBe(true);
    expect(String(released.systemMessage ?? "")).toMatch(/stop_hook_active/);
    fs.appendFileSync(transcript, JSON.stringify({ sessionId: sid, type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Signal: PIPELINE_RALPLAN_COMPLETE" }] } }) + "\n");
    const advanced = json(runHook(scenario, sid, { transcript_path: transcript, stop_hook_active: true }));
    expect(advanced.decision).toBe("block");
    expect(advanced.continue).toBeUndefined();
    expect(advanced.systemMessage).toBeUndefined();
  });
});

describe("persistent-mode Stop rows and the provider process", () => {
  const journalRows = (sid: string): Record<string, unknown>[] => {
    const file = path.join(TMP, "logs", "denials.jsonl");
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>).filter((row) => row.session_id === sid);
  };
  // The schema validator of the journal reader tool: the rows the hook writes have to pass it.
  const validateRow = async (): Promise<(row: Record<string, unknown>) => { ok: boolean; errors: string[] }> =>
    (await import(pathToFileURL(path.join(WORKTREE, "tools", "diagnostics", "denial_log_summary.mjs")).href)).validateRow;
  const SWITCH: Record<string, string> = { OMC_JEV_STOP_PROGRESS: "1" };
  const PROVIDER: Record<string, string> = { OMC_JEV_STOP_PROGRESS: "1", OMC_PROVIDER: "acme" };
  const pastThreshold = { stopProgress: { hash: "", blocks: 6, ts: 0, progress: {}, totalBlocks: 6, parts: { git: "", ledger: "" } } };

  it("writes a release row and an end row when the seventh block without progress releases the Stop", async () => {
    const sid = "rows-release";
    const root = await writeState(sid);
    let last: Record<string, unknown> = {};
    for (let i = 1; i <= 7; i++) last = json(runHook(SWITCH, sid, { transcript_path: writeTranscript(sid) }));
    expect(last.continue).toBe(true);
    expect(String(last.systemMessage ?? "")).toMatch(/Stop released after 7 Stop blocks without progress/);
    const rows = journalRows(sid);
    const release = rows.find((row) => row.kind === "release" && row.action === "stop-progress-release");
    const end = rows.find((row) => row.kind === "end" && row.action === "step-budget");
    expect(release).toMatchObject({ guard: "ultragoal-stop", reason_code: "timeout", n: 7, k: 7, maxSession: 50, result: "passed", agent_id: null });
    expect(end).toMatchObject({ guard: "ultragoal-stop", reason_code: "stop_release", sessionCount: 7, result: "passed" });
    expect(rows).toHaveLength(2);
    expect((readState(root, sid).stopProgress as Record<string, unknown>).blocks).toBe(7);
    for (const row of rows) expect((await validateRow())(row), JSON.stringify(row)).toEqual({ ok: true, errors: [] });
  });

  it("the release rows count the blocks without progress apart from the blocks of the series and carry the configured ceiling", async () => {
    const afterProgress = { stopProgress: { ...pastThreshold.stopProgress, totalBlocks: 20 }, max_reinforcements: 12 };
    await writeState("rows-counts", afterProgress);
    runHook(SWITCH, "rows-counts", { transcript_path: writeTranscript("rows-counts") });
    const rows = journalRows("rows-counts");
    expect(rows.find((row) => row.kind === "release")).toMatchObject({ action: "stop-progress-release", n: 7, k: 7, sessionCount: 21, maxSession: 12 });
    expect(rows.find((row) => row.kind === "end")).toMatchObject({ action: "step-budget", sessionCount: 21 });
    await writeState("rows-own-ceiling", { reinforcement_count: 12, max_reinforcements: 12 });
    runHook(SWITCH, "rows-own-ceiling", { transcript_path: writeTranscript("rows-own-ceiling") });
    expect(journalRows("rows-own-ceiling").find((row) => row.kind === "release")).toMatchObject({ action: "stop-step-limit", n: null, maxSession: 12 });
  });

  it("writes the release and end rows for an acknowledged blocked exit, for an ordinary and a provider process", async () => {
    for (const scenario of [SWITCH, PROVIDER]) {
      const sid = "rows-ack-" + (scenario.OMC_PROVIDER ?? "plain");
      await writeState(sid);
      const o = json(runHook(scenario, sid, { transcript_path: writeTranscript(sid), last_assistant_message: "BLOCKED: no access to the production server and its API key" }));
      expect(o.continue).toBe(true);
      expect(String(o.systemMessage ?? "")).toMatch(/acknowledged blocked exit/);
      const rows = journalRows(sid);
      expect(rows.find((row) => row.kind === "release")).toMatchObject({ action: "stop-acknowledged-exit", guard: "ultragoal-stop", reason_code: "stop_release" });
      expect(rows.find((row) => row.kind === "end")).toMatchObject({ action: "blocked-with-reason", guard: "ultragoal-stop" });
      expect(rows).toHaveLength(2);
      for (const row of rows) expect((await validateRow())(row), JSON.stringify(row)).toEqual({ ok: true, errors: [] });
    }
  });

  it("writes the step-limit rows when an ordinary block reaches the reinforcement ceiling", async () => {
    const sid = "rows-ceiling";
    await writeState(sid, { reinforcement_count: 50 });
    const o = json(runHook(SWITCH, sid, { transcript_path: writeTranscript(sid) }));
    expect(o.continue).toBe(true);
    expect(String(o.systemMessage ?? "")).toMatch(/limit of 50 ultragoal reinforcements is exhausted \(block 51\)/);
    const rows = journalRows(sid);
    expect(rows.find((row) => row.kind === "release")).toMatchObject({ action: "stop-step-limit", reason_code: "timeout", maxSession: 50 });
    expect(rows.find((row) => row.kind === "end")).toMatchObject({ action: "step-budget" });
    for (const row of rows) expect((await validateRow())(row), JSON.stringify(row)).toEqual({ ok: true, errors: [] });
  });

  it("a provider process gets the blocked text at the seventh block instead of a release, and the series is saved past the threshold", async () => {
    const sid = "provider-series";
    const root = await writeState(sid);
    let last: Record<string, unknown> = {};
    for (let i = 1; i <= 7; i++) last = json(runHook(PROVIDER, sid, { transcript_path: writeTranscript(sid) }));
    expect(last.decision).toBe("block");
    expect(last.continue).toBeUndefined();
    expect(String(last.reason ?? "")).toMatch(/^\[ULTRAGOAL: BLOCKED\] 7 Stop blocks without progress/);
    expect(String(last.reason ?? "")).toContain("BLOCKED: <reason, at least 20 characters>");
    const state = readState(root, sid);
    expect((state.stopProgress as Record<string, unknown>).blocks).toBe(7);
    expect(state.reinforcement_count).toBe(7);
    expect(journalRows(sid).some((row) => row.action === "stop-progress-release")).toBe(false);
  });

  it("the series of a provider process ends at the reinforcement ceiling: the last block counts, the next one releases with the step-limit rows", async () => {
    const sid = "provider-ceiling";
    const root = await writeState(sid, { reinforcement_count: 49, ...pastThreshold });
    const blocked = json(runHook(PROVIDER, sid, { transcript_path: writeTranscript(sid) }));
    expect(blocked.decision).toBe("block");
    expect(String(blocked.reason ?? "")).toMatch(/^\[ULTRAGOAL: BLOCKED\] 7 Stop blocks without progress/);
    expect(readState(root, sid).reinforcement_count).toBe(50);
    const released = json(runHook(PROVIDER, sid, { transcript_path: writeTranscript(sid) }));
    expect(released.continue).toBe(true);
    expect(released.decision).toBeUndefined();
    expect(String(released.systemMessage ?? "")).toMatch(/limit of 50 ultragoal reinforcements is exhausted \(block 51\)/);
    const rows = journalRows(sid);
    expect(rows.find((row) => row.kind === "release")).toMatchObject({ action: "stop-step-limit", reason_code: "timeout", sessionCount: 8 });
    expect(rows.find((row) => row.kind === "end")).toMatchObject({ action: "step-budget" });
    expect(readState(root, sid).reinforcement_count).toBe(50);
  });

  it("the same past-threshold state releases an ordinary process with the progress release rows (the marker is the only difference)", async () => {
    const sid = "plain-past-threshold";
    await writeState(sid, { reinforcement_count: 49, ...pastThreshold });
    const o = json(runHook(SWITCH, sid, { transcript_path: writeTranscript(sid) }));
    expect(o.continue).toBe(true);
    expect(String(o.systemMessage ?? "")).toMatch(/Stop released after 7 Stop blocks without progress/);
    expect(journalRows(sid).find((row) => row.kind === "release")).toMatchObject({ action: "stop-progress-release", n: 7 });
  });

  it("without OMC_JEV_STOP_PROGRESS the provider marker changes nothing: the plain upstream block, no progress state, no rows", async () => {
    const sid = "rows-off";
    const root = await writeState(sid);
    for (let i = 1; i <= 8; i++) {
      const o = json(runHook({ OMC_PROVIDER: "acme" }, sid, { transcript_path: writeTranscript(sid), last_assistant_message: "BLOCKED: no access to the production server and its API key" }));
      expect(o.decision).toBe("block");
      expect(String(o.reason ?? "")).toMatch(new RegExp("^\\[ULTRAGOAL #" + i + "\\/50\\]"));
    }
    const state = readState(root, sid);
    expect(state.reinforcement_count).toBe(8);
    expect("stopProgress" in state).toBe(false);
    expect(journalRows(sid)).toEqual([]);
  });
});

const journalRows = (sid: string): Record<string, unknown>[] => {
  const file = path.join(TMP, "logs", "denials.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>).filter((row) => row.session_id === sid);
};

describe("persistent-mode Stop background wait and context output", () => {
  const WAIT: Record<string, string> = { OMC_JEV_STOP_PROGRESS: "1", OMC_JEV_STOP_BACKGROUND_WAIT: "1" };
  const CONTEXT: Record<string, string> = { OMC_JEV_STOP_CONTEXT_OUTPUT: "1" };

  it("releases a Stop that waits on background tasks without spending the block counter, and writes the release row", async () => {
    const sid = "wait-tasks";
    const root = await writeState(sid);
    const o = json(runHook(WAIT, sid, { transcript_path: writeTranscript(sid), background_tasks: [{ id: "bg-1" }] }));
    expect(o.continue).toBe(true);
    expect(o.decision).toBeUndefined();
    expect(String(o.systemMessage ?? "")).toMatch(/waits on its own background work/);
    const state = readState(root, sid);
    expect(state.reinforcement_count).toBeUndefined();
    expect(state.stopProgress).toBeUndefined();
    const rows = journalRows(sid);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "release", guard: "ultragoal-stop", action: "stop-background-wait", reason_code: "stop_release", result: "passed" });
    const { validateRow } = await import(pathToFileURL(path.join(WORKTREE, "tools", "diagnostics", "denial_log_summary.mjs")).href);
    expect(validateRow(rows[0])).toEqual({ ok: true, errors: [] });
  });

  it("reads session_crons as an array, an object or a count, and treats an empty wait as no wait", async () => {
    const waiting: Record<string, unknown>[] = [{ session_crons: [{ id: "c1" }] }, { session_crons: { c1: {} } }, { session_crons: 2 }, { background_tasks: { t1: {} } }];
    for (const [i, extra] of waiting.entries()) {
      const sid = "wait-shape-" + i;
      await writeState(sid);
      const o = json(runHook(WAIT, sid, { transcript_path: writeTranscript(sid), ...extra }));
      expect(o.continue, JSON.stringify(extra)).toBe(true);
      expect(o.decision).toBeUndefined();
    }
    for (const [i, extra] of ([{ background_tasks: [], session_crons: 0 }, {}] as Record<string, unknown>[]).entries()) {
      const sid = "wait-empty-" + i;
      await writeState(sid);
      const o = json(runHook(WAIT, sid, { transcript_path: writeTranscript(sid), ...extra }));
      expect(o.decision, JSON.stringify(extra)).toBe("block");
      expect(String(o.reason ?? "")).toMatch(/\[ULTRAGOAL #1\/50\]/);
    }
  });

  it("blocks as before while the wait switch is off or the progress switch is off", async () => {
    for (const [i, scenario] of ([{ OMC_JEV_STOP_PROGRESS: "1" }, { OMC_JEV_STOP_PROGRESS: "1", OMC_JEV_STOP_BACKGROUND_WAIT: "0" }, { OMC_JEV_STOP_BACKGROUND_WAIT: "1" }] as Record<string, string>[]).entries()) {
      const sid = "wait-off-" + i;
      const root = await writeState(sid);
      const o = json(runHook(scenario, sid, { transcript_path: writeTranscript(sid), background_tasks: [{ id: "bg-1" }] }));
      expect(o.decision, JSON.stringify(scenario)).toBe("block");
      expect(String(o.reason ?? "")).toMatch(/\[ULTRAGOAL #1\/50\]/);
      expect(readState(root, sid).reinforcement_count).toBe(1);
      expect(journalRows(sid)).toEqual([]);
    }
  });

  // The coordinator key makes the Stop hook write turn_completed; OMC_HOME keeps the event log in this test's temp directory.
  const coordinated = (key: string): Record<string, string> => ({ OMC_COORDINATOR_SESSION_KEY: key, OMC_HOME: path.join(TMP, "omc-home") });
  function turnCompletedRows(key: string): Array<Record<string, unknown>> {
    process.env.OMC_HOME = path.join(TMP, "omc-home");
    let file: string;
    try { file = coordinatorEventsPath(key); } finally { delete process.env.OMC_HOME; }
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>).filter((row) => row.type === "turn_completed");
  }

  it("a Stop released for the session's own background work writes no turn_completed: the turn stays open", async () => {
    const sid = "wait-coord-bg";
    const key = "stop-turn-bg";
    await writeState(sid);
    const o = json(runHook({ ...WAIT, ...coordinated(key) }, sid, { transcript_path: writeTranscript(sid), background_tasks: [{ id: "bg-1" }] }));
    expect(o.continue).toBe(true);
    expect(String(o.systemMessage ?? "")).toMatch(/waits on its own background work/);
    expect(turnCompletedRows(key)).toEqual([]);
  });

  it("an ordinary soft release (acknowledged blocked exit) writes exactly one turn_completed", async () => {
    const sid = "ack-coord";
    const key = "stop-turn-ack";
    await writeState(sid);
    const o = json(runHook({ OMC_JEV_STOP_PROGRESS: "1", ...coordinated(key) }, sid, { transcript_path: writeTranscript(sid), last_assistant_message: "BLOCKED: no access to the production server and its API key" }));
    expect(o.continue).toBe(true);
    expect(String(o.systemMessage ?? "")).toMatch(/acknowledged blocked exit/);
    expect(turnCompletedRows(key)).toEqual([expect.objectContaining({ session_id: sid })]);
  });

  it("emits the continuation as hookSpecificOutput.additionalContext with the context switch on", async () => {
    const sid = "context-on";
    await writeState(sid);
    const o = json(runHook(CONTEXT, sid, { transcript_path: writeTranscript(sid) }));
    expect(o.decision).toBe("block");
    expect(o.reason).toBeUndefined();
    const specific = o.hookSpecificOutput as Record<string, unknown>;
    expect(specific.hookEventName).toBe("Stop");
    expect(String(specific.additionalContext ?? "")).toMatch(/^\[ULTRAGOAL #1\/50\]/);
  });

  it("keeps the reason field with the context switch unset or set to anything but 1", async () => {
    for (const [i, scenario] of ([{}, { OMC_JEV_STOP_CONTEXT_OUTPUT: "0" }] as Record<string, string>[]).entries()) {
      const sid = "context-off-" + i;
      await writeState(sid);
      const o = json(runHook(scenario, sid, { transcript_path: writeTranscript(sid) }));
      expect(o.decision).toBe("block");
      expect(String(o.reason ?? "")).toMatch(/^\[ULTRAGOAL #1\/50\]/);
      expect(o.hookSpecificOutput).toBeUndefined();
    }
  });

  it("carries the blocked text of a provider process on additionalContext with the context switch on", async () => {
    const sid = "context-blocked";
    await writeState(sid);
    const scenario = { OMC_JEV_STOP_PROGRESS: "1", OMC_JEV_STOP_CONTEXT_OUTPUT: "1", OMC_PROVIDER: "acme" };
    let o: Record<string, unknown> = {};
    for (let i = 1; i <= 7; i++) o = json(runHook(scenario, sid, { transcript_path: writeTranscript(sid) }));
    expect(o.decision).toBe("block");
    expect(o.reason).toBeUndefined();
    expect(String((o.hookSpecificOutput as Record<string, unknown>).additionalContext ?? "")).toMatch(/^\[ULTRAGOAL: BLOCKED\] 7 Stop blocks without progress/);
  });
});

describe("persistent-mode Stop finalize gate on the ultragoal release paths", () => {
  it("a completion claim on the reinforcement-ceiling release is checked by the finalize gate and blocks", async () => {
    const sid = "finalize-ceiling-release";
    fs.mkdirSync(path.join(PROJECT, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(PROJECT, ".claude", "omc.jsonc"), JSON.stringify({ finalize: { commands: [{ name: "unit", run: "true", lane: "unit" }] } }));
    await writeState(sid, { reinforcement_count: 1, max_reinforcements: 1 });
    const r = runHook({ OMC_FINALIZE: "1" }, sid, { last_assistant_message: "all done" });
    expect(r.status).toBe(0);
    const out = json(r);
    expect(out.decision).toBe("block");
    expect(String(out.reason)).toMatch(/\[OMC FINALIZE\]/);
  });

  it("a finalize block on the step-limit release is the Stop's block, with no Stop released text", async () => {
    const sid = "finalize-step-limit-block";
    fs.mkdirSync(path.join(PROJECT, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(PROJECT, ".claude", "omc.jsonc"), JSON.stringify({ finalize: { commands: [{ name: "unit", run: "true", lane: "unit" }] } }));
    await writeState(sid, { reinforcement_count: 1, max_reinforcements: 1 });
    const out = json(runHook({ OMC_FINALIZE: "1", OMC_JEV_STOP_PROGRESS: "1" }, sid, { last_assistant_message: "all done" }));
    expect(out.decision).toBe("block");
    expect(String(out.reason)).toMatch(/\[OMC FINALIZE\]/);
    expect(String(out.reason)).not.toMatch(/Stop released/);
    const gate = JSON.parse(fs.readFileSync(path.join(await stateRoot(), "state", "sessions", sid, "finalize-gate.json"), "utf8"));
    expect(gate.blocks).toBe(1);
  });
});

describe("persistent-mode Stop finalize gate in a session without ultragoal", () => {
  it("blocks a completion claim of an armed session and counts the block in finalize-gate.json", async () => {
    const sid = "finalize-plain-count";
    fs.mkdirSync(path.join(PROJECT, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(PROJECT, ".claude", "omc.jsonc"), JSON.stringify({ finalize: { commands: [{ name: "unit", run: "true", lane: "unit" }] } }));
    const dir = path.join(await stateRoot(), "state", "sessions", sid);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "finalize-required.json"), "{}\n");
    const out = json(runHook({ OMC_FINALIZE: "1" }, sid, { last_assistant_message: "all done" }));
    expect(out.decision).toBe("block");
    expect(String(out.reason)).toMatch(/\[OMC FINALIZE\]/);
    expect(JSON.parse(fs.readFileSync(path.join(dir, "finalize-gate.json"), "utf8")).blocks).toBe(1);
  });
});

describe("persistent-mode Stop progress with ultragoal steering", () => {
  it("releases Stop at the seventh block when only annotate_ledger rows are added between the blocks", async () => {
    const sid = "steer-annotate-only";
    const ledger = path.join(await stateRoot(), "ultragoal", "ledger.jsonl");
    await writeState(sid);
    fs.mkdirSync(path.dirname(ledger), { recursive: true });
    fs.writeFileSync(ledger, JSON.stringify({ ts: new Date().toISOString(), event: "plan_created", message: "1 goal(s) created" }) + "\n");
    for (let i = 1; i <= 7; i++) {
      const o = json(runHook({ OMC_JEV_STOP_PROGRESS: "1" }, sid, { transcript_path: writeTranscript(sid) }));
      if (i < 7) {
        expect(o.decision).toBe("block");
      } else {
        expect(o.decision).toBeUndefined();
        expect(String(o.systemMessage ?? "")).toMatch(/after 7 Stop blocks without progress/);
      }
      fs.appendFileSync(ledger, JSON.stringify({ ts: new Date().toISOString(), event: "steering_accepted", steeringKind: "annotate_ledger", message: "retry logged" }) + "\n");
    }
  });
});

describe("persistent-mode Stop with a blocker classification", () => {
  const SWITCH: Record<string, string> = { OMC_JEV_STOP_PROGRESS: "1" };
  // The plans written here must not leak into the other Stop tests of this file.
  afterEach(async () => {
    fs.rmSync(path.join(await stateRoot(), "ultragoal"), { recursive: true, force: true });
  });
  // A plan with one goal in progress and the given ledger rows, in the legacy layout or under plans/<planId>.
  async function writePlanWithLedger(rows: Array<Record<string, unknown>>, planId?: string): Promise<void> {
    const root = await stateRoot();
    const dir = planId ? path.join(root, "ultragoal", "plans", planId) : path.join(root, "ultragoal");
    fs.mkdirSync(dir, { recursive: true });
    const now = new Date().toISOString();
    fs.writeFileSync(path.join(dir, "goals.json"), JSON.stringify({
      version: 1, createdAt: now, updatedAt: now, briefPath: "brief.md", goalsPath: "goals.json", ledgerPath: "ledger.jsonl",
      activeGoalId: "G001-first",
      goals: [{ id: "G001-first", title: "First", objective: "Complete first milestone.", status: "in_progress", attempt: 1, createdAt: now, updatedAt: now }],
    }));
    fs.writeFileSync(path.join(dir, "ledger.jsonl"), rows.map((row) => JSON.stringify({ ts: now, ...row })).join("\n") + "\n");
  }
  const started = { event: "goal_started", goalId: "G001-first", status: "in_progress" };
  const humanBlocked = { event: "blocker_classified", goalId: "G001-first", classification: "human_blocked", evidence: "the deploy key for staging is missing" };

  it("releases Stop as an acknowledged exit when the last state change is a human_blocked classification", async () => {
    const sid = "classified-human";
    await writeState(sid);
    await writePlanWithLedger([started, humanBlocked]);
    const o = json(runHook(SWITCH, sid, { transcript_path: writeTranscript(sid) }));
    expect(o.decision).toBeUndefined();
    expect(o.continue).toBe(true);
    expect(journalRows(sid).some((row) => row.action === "stop-acknowledged-exit")).toBe(true);
    expect((readState(await stateRoot(), sid).stopProgress as Record<string, unknown> | undefined)).toBeUndefined();
  });

  it("keeps blocking when the classification is resolvable", async () => {
    const sid = "classified-resolvable";
    await writeState(sid);
    await writePlanWithLedger([started, { ...humanBlocked, classification: "resolvable" }]);
    const o = json(runHook(SWITCH, sid, { transcript_path: writeTranscript(sid) }));
    expect(o.decision).toBe("block");
  });

  it("keeps blocking after a human_blocked classification that a goal_resumed row has made stale", async () => {
    const sid = "classified-stale";
    await writeState(sid);
    await writePlanWithLedger([started, humanBlocked, { event: "goal_resumed", goalId: "G001-first" }]);
    const o = json(runHook(SWITCH, sid, { transcript_path: writeTranscript(sid) }));
    expect(o.decision).toBe("block");
  });

  it("reads the classification of the only plan under plans/ when the state names no plan", async () => {
    const sid = "classified-single-plan";
    await writeState(sid);
    await writePlanWithLedger([started, humanBlocked], "p1");
    const o = json(runHook(SWITCH, sid, { transcript_path: writeTranscript(sid) }));
    expect(o.decision).toBeUndefined();
    expect(o.continue).toBe(true);
    expect(journalRows(sid).some((row) => row.action === "stop-acknowledged-exit")).toBe(true);
  });

  it("reads the plan named by plan_id that the CLI recorded in the state when several plans exist", async () => {
    const sid = "classified-plan-id";
    await writeState(sid);
    await writePlanWithLedger([started, humanBlocked], "p1");
    await writePlanWithLedger([started], "p2");
    await recordPlanId(sid, "p1");
    expect(readState(await stateRoot(), sid).plan_id).toBe("p1");
    const o = json(runHook(SWITCH, sid, { transcript_path: writeTranscript(sid) }));
    expect(o.decision).toBeUndefined();
    expect(o.continue).toBe(true);
  });

  it("blocks as before without the switch even with a human_blocked classification", async () => {
    const sid = "classified-switch-off";
    await writeState(sid);
    await writePlanWithLedger([started, humanBlocked]);
    const o = json(runHook({}, sid, { transcript_path: writeTranscript(sid) }));
    expect(o.decision).toBe("block");
    expect(journalRows(sid)).toEqual([]);
  });

  // A finished plan under plans/ (resolved: true) is the only plan. Without the switch and without plan_id the Stop judgement
  // reads the legacy goals.json, which is absent here, so the block stays as before.
  async function writeFinishedPlan(planIds: string[]): Promise<void> {
    const root = await stateRoot();
    fs.rmSync(path.join(root, "ultragoal", "plans"), { recursive: true, force: true });
    for (const planId of planIds) {
      const dir = path.join(root, "ultragoal", "plans", planId);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "goals.json"), JSON.stringify({ resolved: true, goals: [{ id: "G001-first", status: "complete" }] }));
    }
  }

  it("keeps blocking without the switch when one finished plan is under plans/ and the state names no plan", async () => {
    const sid = "single-finished-switch-off";
    await writeState(sid);
    await writeFinishedPlan(["p1"]);
    const o = json(runHook({}, sid, { transcript_path: writeTranscript(sid) }));
    expect(o.decision).toBe("block");
  });

  it("ends the Stop block with the switch when one finished plan is under plans/ and the state names no plan", async () => {
    const sid = "single-finished-switch-on";
    await writeState(sid);
    await writeFinishedPlan(["p1"]);
    const o = json(runHook(SWITCH, sid, { transcript_path: writeTranscript(sid) }));
    expect(o.decision).toBeUndefined();
    expect(o.continue).toBe(true);
  });

  it("ends the Stop block without the switch when the state names a finished plan under plans/", async () => {
    const sid = "plan-id-switch-off";
    await writeState(sid);
    await writeFinishedPlan(["p1", "p2"]);
    await recordPlanId(sid, "p1");
    expect(readState(await stateRoot(), sid).plan_id).toBe("p1");
    const o = json(runHook({}, sid, { transcript_path: writeTranscript(sid) }));
    expect(o.decision).toBeUndefined();
    expect(o.continue).toBe(true);
  });

  it("blocks with the switch when several finished plans exist and the state names no plan", async () => {
    const sid = "several-finished-no-plan-id";
    await writeState(sid);
    await writeFinishedPlan(["p1", "p2"]);
    const o = json(runHook(SWITCH, sid, { transcript_path: writeTranscript(sid) }));
    expect(o.decision).toBe("block");
  });

  describe("with a final review round refused at the blocker ceiling", () => {
    const refused = { event: "final_review_failed", goalId: "G001-first", status: "in_progress", capped: true, evidence: "two blockers remain after the fourth review" };

    it("blocks without the progress switch even when the last review round was refused at the ceiling", async () => {
      const sid = "capped-review-switch-off";
      await writeState(sid);
      await writePlanWithLedger([started, refused]);
      const o = json(runHook({}, sid, { transcript_path: writeTranscript(sid) }));
      expect(o.decision).toBe("block");
    });

    it("releases Stop with the progress switch when the last review round was refused at the ceiling", async () => {
      const sid = "capped-review";
      await writeState(sid);
      await writePlanWithLedger([started, refused]);
      const o = json(runHook(SWITCH, sid, { transcript_path: writeTranscript(sid) }));
      expect(o.decision).toBeUndefined();
      expect(o.continue).toBe(true);
      expect(String(o.systemMessage ?? "")).toMatch(/blocker ceiling/);
    });

    it("keeps the release after the goal is checkpointed as failed, the command the refusal names", async () => {
      const sid = "capped-review-failed";
      await writeState(sid);
      await writePlanWithLedger([started, refused, { event: "goal_failed", goalId: "G001-first", status: "failed" }]);
      const o = json(runHook(SWITCH, sid, { transcript_path: writeTranscript(sid) }));
      expect(o.decision).toBeUndefined();
      expect(o.continue).toBe(true);
    });

    it("blocks again once a later row resumes the goal", async () => {
      const sid = "capped-review-resumed";
      await writeState(sid);
      await writePlanWithLedger([started, refused, { event: "goal_started", goalId: "G001-first", status: "in_progress" }]);
      const o = json(runHook(SWITCH, sid, { transcript_path: writeTranscript(sid) }));
      expect(o.decision).toBe("block");
    });

    it("blocks when the last review round was not refused at the ceiling", async () => {
      const sid = "capped-review-not-capped";
      await writeState(sid);
      await writePlanWithLedger([started, { event: "final_review_failed", goalId: "G001-first", status: "review_blocked", evidence: "one blocker" }]);
      const o = json(runHook(SWITCH, sid, { transcript_path: writeTranscript(sid) }));
      expect(o.decision).toBe("block");
    });
  });
});

describe("persistent-mode Stop progress with tool errors", () => {
  it("includes tool error retry guidance in the reason when a tool error is recorded", async () => {
    const sid = "tool-error-guidance";
    const root = await writeState(sid, { max_reinforcements: 50 });
    recordToolErrorByHook(sid, { tool_name: "test-tool", tool_input: { step: 1 }, error: "Connection failed" });
    // Run the hook with OMC_JEV_STOP_PROGRESS and check that it returns a block decision
    // with tool error guidance in the reason
    const r = runHook({ OMC_JEV_STOP_PROGRESS: "1" }, sid, { transcript_path: writeTranscript(sid) });
    expect(r.status).toBe(0);
    const o = json(r);
    // The hook returns a decision with reason (not continue)
    expect(o.decision).toBe("block");
    // The reason should include the tool error retry guidance
    expect(String(o.reason ?? "")).toMatch(/\[TOOL ERROR - RETRY REQUIRED\]/);
    expect(String(o.reason ?? "")).toMatch(/test-tool/);
    expect(String(o.reason ?? "")).toMatch(/Tool execution failed/);
  });

  it("reads a failure series for 30 minutes and a plain tool error for 60 seconds", async () => {
    const sid = "tool-error-series-window";
    await writeState(sid, { max_reinforcements: 50 });
    const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
    const guidance = async (toolError: Record<string, unknown>) => {
      await writeToolError(sid, { tool_name: "test-tool", error: "Connection failed", ...toolError });
      return String(json(runHook({ OMC_JEV_STOP_PROGRESS: "1" }, sid, { transcript_path: writeTranscript(sid) })).reason ?? "");
    };
    // A series 5 minutes old, past the 60-second limit of a plain error: still guides the agent.
    expect(await guidance({ timestamp: ago(5 * 60_000), retry_count: 3, version: 2 })).toMatch(/\[TOOL ERROR - RETRY REQUIRED\]/);
    // A series 31 minutes old: outside the window, no guidance.
    expect(await guidance({ timestamp: ago(31 * 60_000), retry_count: 3, version: 2 })).not.toMatch(/TOOL ERROR/);
    // A plain error 61 seconds old: outside its window, no guidance.
    expect(await guidance({ timestamp: ago(61_000), retry_count: 1 })).not.toMatch(/TOOL ERROR/);
  });
});

describe("persistent-mode cadence hint (OMC_CADENCE_HINT=1)", () => {
  const CADENCE: Record<string, string> = { OMC_CADENCE_HINT: "1" };
  const READ = { tool: "Read", input: { file_path: "/p/notes.md" } };
  const GREP = { tool: "Grep", input: { pattern: "todo" } };

  async function writeRalphState(sid: string): Promise<void> {
    const root = await stateRoot();
    const dir = path.join(root, "state", "sessions", sid);
    fs.mkdirSync(dir, { recursive: true });
    const now = new Date().toISOString();
    fs.writeFileSync(path.join(dir, "ralph-state.json"), JSON.stringify({ active: true, session_id: sid, project_path: PROJECT, prompt: "write the report", iteration: 1, max_iterations: 100, started_at: now, updated_at: now }));
  }

  // The transcript of one continuation: its calls, each with a result row stamped now.
  function writeCallsTranscript(sid: string, calls: Array<{ tool: string; input: Record<string, unknown> }>): string {
    const rows = calls.flatMap((call, i) => {
      const id = `${sid}-call-${Date.now()}-${i}`;
      return [
        JSON.stringify({ type: "assistant", timestamp: new Date().toISOString(), message: { content: [{ type: "tool_use", id, name: call.tool, input: call.input }] } }),
        JSON.stringify({ type: "user", timestamp: new Date().toISOString(), message: { content: [{ type: "tool_result", tool_use_id: id, is_error: false, content: "ok" }] } }),
      ];
    });
    const file = path.join(TRANSCRIPTS, sid + ".jsonl");
    fs.writeFileSync(file, rows.join("\n") + "\n");
    return file;
  }

  const cadenceLine = (reason: string): string => reason.split("\n").find((line) => line.startsWith("[CADENCE]")) ?? "";

  it("appends the delivery cadence line to the third thin ralph continuation", async () => {
    const sid = "cadence-thin";
    await writeRalphState(sid);
    const reasons: string[] = [];
    for (let i = 0; i < 3; i++) {
      const r = runHook(CADENCE, sid, { transcript_path: writeCallsTranscript(sid, [READ, GREP]) });
      expect(r.status).toBe(0);
      const o = json(r);
      expect(o.decision).toBe("block");
      reasons.push(String(o.reason ?? ""));
    }
    expect(reasons[0]).not.toContain("[CADENCE]");
    expect(reasons[1]).not.toContain("[CADENCE]");
    const line = cadenceLine(reasons[2]);
    expect(line).toMatch(/^\[CADENCE\] 2 continuations without a saved file, test run or checkpoint\. /);
    expect(line).toContain("(level=delivery)");
    expect(Buffer.byteLength(line, "utf8")).toBeLessThanOrEqual(230);
  });

  it("resets the thin count when a continuation saves a new file", async () => {
    const sid = "cadence-saved";
    await writeRalphState(sid);
    const saved = { tool: "Edit", input: { file_path: "/p/cadence-saved.md" } };
    const events = [[READ], [READ], [saved], [READ], [READ]];
    const reasons: string[] = [];
    for (const calls of events) {
      reasons.push(String(json(runHook(CADENCE, sid, { transcript_path: writeCallsTranscript(sid, calls) })).reason ?? ""));
    }
    expect(reasons.slice(0, 4).map((reason) => reason.includes("[CADENCE]"))).toEqual([false, false, false, false]);
    expect(cadenceLine(reasons[4])).toMatch(/^\[CADENCE\] 2 continuations/);
  });

  it("writes no cadence state and no line without the switch", async () => {
    const sid = "cadence-off";
    await writeRalphState(sid);
    let last = "";
    for (let i = 0; i < 3; i++) {
      last = String(json(runHook({}, sid, { transcript_path: writeCallsTranscript(sid, [READ]) })).reason ?? "");
    }
    expect(last).not.toContain("[CADENCE]");
    const state = JSON.parse(fs.readFileSync(path.join(await stateRoot(), "state", "sessions", sid, "ralph-state.json"), "utf8"));
    expect("cadence" in state).toBe(false);
  });

  it("adds the line to the ultragoal stop progress window with both switches on", async () => {
    const sid = "cadence-ultragoal";
    await writeState(sid);
    const scenario = { OMC_JEV_STOP_PROGRESS: "1", OMC_CADENCE_HINT: "1" };
    let last = "";
    for (let i = 0; i < 3; i++) {
      last = String(json(runHook(scenario, sid, { transcript_path: writeCallsTranscript(sid, [READ]) })).reason ?? "");
    }
    expect(cadenceLine(last)).toMatch(/^\[CADENCE\] 2 continuations/);
  });

  it("adds nothing to the ultragoal stop with the cadence switch alone (the window also needs OMC_JEV_STOP_PROGRESS=1)", async () => {
    const sid = "cadence-ultragoal-alone";
    await writeState(sid);
    let last = "";
    for (let i = 0; i < 3; i++) {
      last = String(json(runHook(CADENCE, sid, { transcript_path: writeCallsTranscript(sid, [READ]) })).reason ?? "");
    }
    expect(last).not.toContain("[CADENCE]");
  });

  it("holds the cadence line while a tracked subagent runs and says so with a wait note", async () => {
    const sid = "cadence-subagent";
    await writeRalphState(sid);
    const root = await stateRoot();
    const now = new Date().toISOString();
    fs.writeFileSync(path.join(root, "state", "sessions", sid, "subagent-tracking-state.json"), JSON.stringify({ agents: [{ agent_id: "a1", agent_type: "executor", status: "running", started_at: now }] }));
    const o = json(runHook(CADENCE, sid, { transcript_path: writeCallsTranscript(sid, [READ]) }));
    expect(o.continue).toBe(true);
    expect(String(o.systemMessage ?? "")).toContain("[WAIT]");
    expect(JSON.stringify(o)).not.toContain("[CADENCE]");
    const plain = json(runHook({}, sid, { transcript_path: writeCallsTranscript(sid, [READ]) }));
    expect(plain.systemMessage).toBeUndefined();
  });
});
