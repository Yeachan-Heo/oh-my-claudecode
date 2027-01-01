import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { resolveOmcStateRoot } from "../../scripts/lib/state-root.mjs";

const WORKTREE = process.cwd();
const TEST_TIMEOUT_MS = 60_000;

let TMP = "";
let HOME_DIR = "";
let PROJECT = "";
let STATE_DIR = "";

beforeAll(() => {
  TMP = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "omc-budget-order-")));
  HOME_DIR = path.join(TMP, "home");
  PROJECT = path.join(TMP, "project");
  STATE_DIR = path.join(TMP, "state");
  for (const dir of [path.join(HOME_DIR, ".claude"), PROJECT, STATE_DIR]) fs.mkdirSync(dir, { recursive: true });
});

afterAll(() => {
  if (TMP) fs.rmSync(TMP, { recursive: true, force: true });
});

// A run limit of 1000 tokens in hard mode. The transcript spends more than that, so the run is at its limit.
function hookEnv(): NodeJS.ProcessEnv {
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

// A live ralph run of the session, started now.
async function writeLiveRun(sid: string): Promise<void> {
  const dir = path.join(await stateRoot(), "state", "sessions", sid);
  fs.mkdirSync(dir, { recursive: true });
  const now = new Date().toISOString();
  fs.writeFileSync(
    path.join(dir, "ralph-state.json"),
    JSON.stringify({ active: true, session_id: sid, project_path: PROJECT, prompt: "write the report", iteration: 1, max_iterations: 100, started_at: now, updated_at: now }),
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

function runStop(sid: string, transcript: string): Record<string, unknown> {
  const r = spawnSync(process.execPath, [path.join(WORKTREE, "scripts", "persistent-mode.mjs")], {
    input: JSON.stringify({ hook_event_name: "Stop", cwd: PROJECT, session_id: sid, transcript_path: transcript, stop_hook_active: false, last_assistant_message: "" }),
    env: hookEnv(),
    encoding: "utf8",
    timeout: 120000,
  });
  expect(r.status).toBe(0);
  return JSON.parse(r.stdout) as Record<string, unknown>;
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
