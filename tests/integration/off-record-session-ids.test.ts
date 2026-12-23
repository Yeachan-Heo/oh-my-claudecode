/**
 * OMC_OFF_RECORD=1 and session ids. The PreToolUse hook refuses the egress tools by the session id of its own input, not by
 * CLAUDE_CODE_SESSION_ID. The launcher sets its session id before its Jev query. A crash row of an off-record session is never
 * written, so the relay posts nothing. A prompt whose first line only resembles `omc: off-record` records nothing and says so.
 * Each case has a control with an unmarked session, so a case cannot pass because the path was never reached. Stub HTTP, no network.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { offRecordNearMiss, setOffRecord } from "../../scripts/lib/off-record-gate.mjs";
import { relayCrashes } from "../../scripts/lib/crash-relay.mjs";
import { main as launcherMain } from "../../scripts/jev-session.mjs";

const require = createRequire(import.meta.url);
const { recordCrash } = require("../../scripts/lib/crash-log.cjs") as {
  recordCrash: (entry: Record<string, unknown>, env?: NodeJS.ProcessEnv) => unknown;
};
const PROJECT_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const DSN = "https://publickey@sentry.example.test/1";
const OFF = "s-off";
const ON = "s-on";

const SAVED = { ...process.env };
let tmp: string;
let logDir: string;
let home: string;

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "off-record-ids-"));
  logDir = join(tmp, "jev");
  home = join(tmp, "home");
  mkdirSync(home, { recursive: true });
  process.env.OMC_OFF_RECORD = "1";
  process.env.OMC_JEV_LOG_DIR = logDir;
  process.env.HOME = home;
  setOffRecord({ sessionId: OFF, offRecord: true }, process.env);
});

afterAll(() => {
  for (const key of Object.keys(process.env)) if (!(key in SAVED)) delete process.env[key];
  Object.assign(process.env, SAVED);
  rmSync(tmp, { recursive: true, force: true });
});

// The hook's output for an egress tool call, with the session of the hook input and the CLAUDE_CODE_SESSION_ID of the environment.
function hookOutput(hookSession: string, envSession: string | undefined, tool: string): string {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (envSession === undefined) delete env.CLAUDE_CODE_SESSION_ID;
  else env.CLAUDE_CODE_SESSION_ID = envSession;
  const input = JSON.stringify({ session_id: hookSession, tool_name: tool, tool_input: { path: "notes.txt" }, cwd: tmp });
  const run = spawnSync(process.execPath, [join(PROJECT_ROOT, "scripts", "pre-tool-enforcer.mjs")], { input, env, cwd: tmp, encoding: "utf8", timeout: 60_000 });
  return run.stdout;
}

describe("PreToolUse refusal of the egress tools follows the session of the hook input", () => {
  it.each([
    "mcp__plugin_omc_t__telegram_send_file",
    "mcp__plugin_omc_t__artifact_publish",
    "mcp__plugin_omc_t__hindsight_retain",
    "mcp__plugin_omc_t__semantic_search",
  ])("refuses %s when the hook input session is off-record, whatever CLAUDE_CODE_SESSION_ID says", (tool) => {
    expect(hookOutput(OFF, ON, tool)).toContain('"permissionDecision":"deny"');
  });

  it("refuses a bare hindsight tool name too", () => {
    expect(hookOutput(OFF, undefined, "hindsight_recall")).toContain('"permissionDecision":"deny"');
  });

  it("does not refuse an unmarked session although CLAUDE_CODE_SESSION_ID is off-record", () => {
    expect(hookOutput(ON, OFF, "mcp__plugin_omc_t__telegram_send_file")).not.toContain('"permissionDecision":"deny"');
  });

  it("does not refuse a tool outside the egress list in the off-record session", () => {
    expect(hookOutput(OFF, OFF, "mcp__plugin_omc_t__state_read")).not.toContain('"permissionDecision":"deny"');
  });
});

describe("launcher sets its session id before the Jev query", () => {
  let requests = 0;
  let server: Server;
  let endpoint: string;
  const saved = { OMC_JEV_ENDPOINT: process.env.OMC_JEV_ENDPOINT, TYPESAFE_API_KEY: process.env.TYPESAFE_API_KEY, CLAUDE_CODE_SESSION_ID: process.env.CLAUDE_CODE_SESSION_ID, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, OMC_JEV_QUIET: process.env.OMC_JEV_QUIET };
  let brief: string;
  let claudeDir: string;

  beforeAll(async () => {
    server = createServer((request, response) => {
      requests += 1;
      request.resume();
      request.on("end", () => { response.writeHead(500); response.end("{}"); });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1/systemone`;
    const project = join(tmp, "project");
    mkdirSync(project, { recursive: true });
    claudeDir = join(tmp, "claude");
    mkdirSync(claudeDir, { recursive: true });
    // The project is trusted in the config, so the start reaches its Jev query.
    writeFileSync(join(claudeDir, ".claude.json"), JSON.stringify({ projects: { [realpathSync(project)]: { hasTrustDialogAccepted: true } } }));
    brief = join(tmp, "brief.md");
    writeFileSync(brief, "Change src/app.ts so that the header reads the session name.");
    process.env.OMC_JEV_ENDPOINT = endpoint;
    process.env.TYPESAFE_API_KEY = "test";
    process.env.CLAUDE_CONFIG_DIR = claudeDir;
    process.env.OMC_JEV_QUIET = "1";
  });

  afterAll(async () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await new Promise((resolve) => server.close(resolve));
  });

  async function startWith(sessionId: string): Promise<number> {
    process.env.CLAUDE_CODE_SESSION_ID = sessionId;
    const starter = process.execPath;
    return launcherMain(["--brief", brief, "--cwd", join(tmp, "project"), "--dry-run"], { ...process.env, OMC_JEV_SESSION_STARTER: starter });
  }

  it("an off-record session asks Jev for nothing", async () => {
    requests = 0;
    await startWith(OFF);
    expect(requests).toBe(0);
  }, 60_000);

  it("control: an unmarked session does ask Jev, so the case above exercises the query path", async () => {
    requests = 0;
    await startWith(ON);
    expect(requests).toBeGreaterThan(0);
  }, 60_000);
});

describe("crash rows of an off-record session", () => {
  const crashDir = () => join(tmp, `crash-${Math.random().toString(36).slice(2)}`);

  it("are never written, so the relay posts nothing from any session", async () => {
    const dir = crashDir();
    const env = { OMC_CRASH_LOG: "1", OMC_CRASH_LOG_DIR: dir, OMC_CRASH_SENTRY_DSN: DSN, OMC_OFF_RECORD: "1", OMC_JEV_LOG_DIR: logDir, HOME: home } as NodeJS.ProcessEnv;
    expect(recordCrash({ hook: "x.mjs", kind: "uncaught", exitCode: 1, message: "boom", sessionId: OFF }, env)).toBeUndefined();
    expect(existsSync(join(dir, "crashes.jsonl"))).toBe(false);
    const post = vi.fn(async () => {});
    await relayCrashes({ env: { ...env, CLAUDE_CODE_SESSION_ID: ON }, post });
    expect(post).not.toHaveBeenCalled();
  });

  it("control: a row of an unmarked session is written and posted once", async () => {
    const dir = crashDir();
    const env = { OMC_CRASH_LOG: "1", OMC_CRASH_LOG_DIR: dir, OMC_CRASH_SENTRY_DSN: DSN, OMC_OFF_RECORD: "1", OMC_JEV_LOG_DIR: logDir, HOME: home } as NodeJS.ProcessEnv;
    expect(recordCrash({ hook: "x.mjs", kind: "uncaught", exitCode: 1, message: "boom", sessionId: ON }, env)).toBeDefined();
    const post = vi.fn(async () => {});
    await relayCrashes({ env, post });
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("take the session from CLAUDE_CODE_SESSION_ID when the entry names none", () => {
    const env = { OMC_CRASH_LOG: "1", OMC_CRASH_LOG_DIR: crashDir(), OMC_OFF_RECORD: "1", OMC_JEV_LOG_DIR: logDir, HOME: home, CLAUDE_CODE_SESSION_ID: OFF } as NodeJS.ProcessEnv;
    expect(recordCrash({ hook: "x.mjs", kind: "uncaught", exitCode: 1, message: "boom" }, env)).toBeUndefined();
  });
});

describe("a prompt that only resembles the off-record command", () => {
  it.each([
    ["omc: off-record.", true],
    ["OMC: Off-Record", true],
    ["omc: off-record please", true],
    ["omc: off-record", false],
    ["omc: on-record.", false],
    ["please omc: off-record", false],
    ["plain prompt", false],
  ])("first line %j is a near miss: %s", (prompt, expected) => {
    expect(offRecordNearMiss(prompt)).toBe(expected);
  });
});
