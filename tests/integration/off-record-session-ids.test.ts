/**
 * OMC_OFF_RECORD=1 and session ids. The PreToolUse hook refuses the egress tools by the session id of its own input, not by
 * CLAUDE_CODE_SESSION_ID. The launcher sets its session id before its Jev query. A crash row whose session id is marked is never
 * written, so the relay posts nothing. A prompt whose first line only resembles `omc: off-record` records nothing and says so.
 * Each case has a control with an unmarked session, so a case cannot pass because the path was never reached. Stub HTTP, no network.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { offRecordNearMiss, setOffRecord } from "../../scripts/lib/off-record-gate.mjs";
import { relayCrashes } from "../../scripts/lib/crash-relay.mjs";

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
function hookOutput(
  hookSession: string,
  envSession: string | undefined,
  tool: string,
  extraEnv: NodeJS.ProcessEnv = {},
  toolInput: Record<string, unknown> = { path: "notes.txt" },
): string {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extraEnv };
  if (envSession === undefined) delete env.CLAUDE_CODE_SESSION_ID;
  else env.CLAUDE_CODE_SESSION_ID = envSession;
  const input = JSON.stringify({ session_id: hookSession, tool_name: tool, tool_input: toolInput, cwd: tmp });
  const run = spawnSync(process.execPath, [join(PROJECT_ROOT, "scripts", "pre-tool-enforcer.mjs")], { input, env, cwd: tmp, encoding: "utf8", timeout: 60_000 });
  return run.stdout;
}

describe("PreToolUse refusal of the egress tools follows the session of the hook input", () => {
  it.each([
    "mcp__plugin_omc_t__telegram_send_file",
    "mcp__plugin_omc_t__artifact_publish",
    "mcp__plugin_omc_t__hindsight_retain",
    "mcp__plugin_omc_t__semantic_search",
    "mcp__plugin_omc_t__external_memory_search",
    "mcp__plugin_omc_t__acp_run",
    "mcp__plugin_omc_t__effect_commit",
    "mcp__omc-channel__message_channel",
    "mcp__plugin_omc_t__room_send",
    "mcp__plugin_omc_t__ha_call_service",
    "mcp__plugin_omc_t__generate_image",
    "mcp__plugin_omc_t__voice_call",
    "mcp__plugin_omc_t__tts",
    "mcp__plugin_omc_t__x_read",
    "mcp__plugin_omc_t__video_generate",
    "mcp__plugin_omc_t__music_generate",
    "mcp__plugin_omc_t__remote_task",
  ])("refuses %s when the hook input session is off-record, whatever CLAUDE_CODE_SESSION_ID says", (tool) => {
    expect(hookOutput(OFF, ON, tool)).toContain('"permissionDecision":"deny"');
  });

  it.each([
    { action: "get_status", callId: "c1" },
    { action: "end_call", callId: "c1" },
  ])("lets the off-record session run voice_call %j, so a running call can be hung up", (input) => {
    const out = hookOutput(OFF, ON, "mcp__plugin_omc_t__voice_call", {}, input);
    expect(out).not.toContain('"permissionDecision":"deny"');
    expect(out).toContain('"continue":true');
  });

  it.each([
    { action: "initiate_call", to: "+15550000000", task: "ask" },
    { action: "steer_call", callId: "c1", text: "note" },
    { action: "continue_call", callId: "c1" },
    { action: "speak_to_user", callId: "c1", text: "line" },
    { action: "end_call", callId: "c1", text: "line" },
    { action: "end_call", callId: "c1", task: "ask" },
    { action: "end_call", callId: "c1", pane: "w1:p1" },
  ])("refuses the off-record session voice_call %j", (input) => {
    expect(hookOutput(OFF, ON, "mcp__plugin_omc_t__voice_call", {}, input)).toContain('"permissionDecision":"deny"');
  });

  it("refuses a bare hindsight tool name too", () => {
    expect(hookOutput(OFF, undefined, "hindsight_recall")).toContain('"permissionDecision":"deny"');
  });

  it("does not refuse an unmarked session although CLAUDE_CODE_SESSION_ID is off-record", () => {
    expect(hookOutput(ON, OFF, "mcp__plugin_omc_t__telegram_send_file")).not.toContain('"permissionDecision":"deny"');
  });

  it.each(["mcp__omc-channel__message_channel", "mcp__plugin_omc_t__room_send"])("does not refuse %s in an unmarked session", (tool) => {
    expect(hookOutput(ON, OFF, tool)).not.toContain('"permissionDecision":"deny"');
  });

  it("allows x_read in a session on record, although CLAUDE_CODE_SESSION_ID is off-record", () => {
    expect(hookOutput(ON, OFF, "mcp__plugin_omc_t__x_read")).not.toContain('"permissionDecision":"deny"');
  });

  it.each(["mcp__omc-channel__message_channel", "mcp__plugin_omc_t__room_send"])("does not refuse %s in an unmarked session", (tool) => {
    expect(hookOutput(ON, OFF, tool)).not.toContain('"permissionDecision":"deny"');
  });

  it("does not refuse a tool outside the egress list in the off-record session", () => {
    expect(hookOutput(OFF, OFF, "mcp__plugin_omc_t__state_read")).not.toContain('"permissionDecision":"deny"');
  });
});

const DENY = '"permissionDecision":"deny"';
const SKIP = { OMC_SKIP_HOOKS: "pre-tool-use" };
const TELEGRAM = "mcp__plugin_omc_t__telegram_send_file";

describe("the refusal runs before the skip guard, and only with OMC_OFF_RECORD=1", () => {
  it.each([TELEGRAM, "mcp__plugin_omc_t__acp_run", "mcp__plugin_omc_t__hindsight_recall"])("refuses %s in an off-record session when OMC_SKIP_HOOKS=pre-tool-use", (tool) => {
    expect(hookOutput(OFF, ON, tool, SKIP)).toContain(DENY);
  });

  it("control: an unmarked session is not refused when the hook is skipped, and the hook answers", () => {
    const out = hookOutput(ON, OFF, TELEGRAM, SKIP);
    expect(out).not.toContain(DENY);
    expect(out).toContain('"continue":true');
  });

  it("without OMC_OFF_RECORD=1 a skipped hook refuses nothing", () => {
    expect(hookOutput(OFF, ON, TELEGRAM, { ...SKIP, OMC_OFF_RECORD: "" })).not.toContain(DENY);
  });

  it("DISABLE_OMC=1 switches the hook off completely, so an off-record session is not refused", () => {
    expect(hookOutput(OFF, ON, TELEGRAM, { DISABLE_OMC: "1" })).not.toContain(DENY);
  });

  it("a dangling marker link refuses the call: an entry that cannot be inspected is not an absent marker", () => {
    mkdirSync(join(logDir, "off-record"), { recursive: true });
    symlinkSync(join(tmp, "no-such-marker-target"), join(logDir, "off-record", "s-dangling-hook"));
    expect(hookOutput("s-dangling-hook", ON, TELEGRAM)).toContain(DENY);
  });

  it("a marker that cannot be read refuses the call, and the hook answers", () => {
    const blocked = join(tmp, "not-a-dir");
    writeFileSync(blocked, "");
    const out = hookOutput(OFF, ON, TELEGRAM, { OMC_JEV_LOG_DIR: join(blocked, "jev") });
    expect(out).toContain(DENY);
    expect(out).toContain('"continue":true');
  });
});

describe("run.cjs passes the payload's session to the crash journal (worker path, as a process)", () => {
  // A copy of the plugin root whose trusted pre-tool-enforcer.mjs crashes: run.cjs then runs it as its worker, with the manifest of the copied hooks.json.
  let plugin: string;
  beforeAll(() => {
    plugin = join(tmp, "plugin");
    cpSync(join(PROJECT_ROOT, "hooks"), join(plugin, "hooks"), { recursive: true });
    cpSync(join(PROJECT_ROOT, "scripts"), join(plugin, "scripts"), { recursive: true });
    writeFileSync(join(plugin, "scripts", "pre-tool-enforcer.mjs"), 'throw new Error("boom");\n');
  });

  // Returns the crash journal of one run: the session in the payload, the session in the environment.
  function crashJournal(payloadSession: string, envSession: string): string {
    const dir = join(tmp, `crash-run-${Math.random().toString(36).slice(2)}`);
    const env = { ...process.env, CLAUDE_PLUGIN_ROOT: plugin, OMC_CRASH_LOG: "1", OMC_CRASH_LOG_DIR: dir, OMC_OFF_RECORD: "1", OMC_JEV_LOG_DIR: logDir, HOME: home, CLAUDE_CODE_SESSION_ID: envSession } as NodeJS.ProcessEnv;
    const input = JSON.stringify({ session_id: payloadSession, tool_name: "Bash", tool_input: {}, cwd: tmp });
    spawnSync(process.execPath, [join(plugin, "scripts", "run.cjs"), join(plugin, "scripts", "pre-tool-enforcer.mjs")], { input, env, cwd: tmp, encoding: "utf8", timeout: 60_000 });
    return join(dir, "crashes.jsonl");
  }

  it("writes no row for an off-record session named in the payload, though the environment names another session", () => {
    expect(existsSync(crashJournal(OFF, ON))).toBe(false);
  }, 60_000);

  it("control: writes a row for an unmarked session named in the payload, though the environment names an off-record one", () => {
    expect(existsSync(crashJournal(ON, OFF))).toBe(true);
  }, 60_000);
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

  // The launcher runs as its own process: its Jev query is synchronous, so inside this process the stub server could not answer it.
  async function startWith(sessionId: string): Promise<void> {
    const args = [join(PROJECT_ROOT, "scripts", "jev-session.mjs"), "--role", "worker", "--name", "off-record-ids", "--brief", brief, "--cwd", join(tmp, "project"), "--dry-run"];
    const env = { ...process.env, CLAUDE_CODE_SESSION_ID: sessionId, OMC_JEV_SESSION_STARTER: process.execPath };
    const code = await new Promise<number | null>((resolve, reject) => {
      const child = spawn(process.execPath, args, { env, stdio: "ignore" });
      child.on("error", reject);
      child.on("close", resolve);
    });
    expect(code).toBe(0);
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

  it("a dangling marker link counts as off-record: no row is written", () => {
    mkdirSync(join(logDir, "off-record"), { recursive: true });
    symlinkSync(join(tmp, "no-such-marker-target"), join(logDir, "off-record", "s-dangling-row"));
    const dir = crashDir();
    const env = { OMC_CRASH_LOG: "1", OMC_CRASH_LOG_DIR: dir, OMC_OFF_RECORD: "1", OMC_JEV_LOG_DIR: logDir, HOME: home } as NodeJS.ProcessEnv;
    expect(recordCrash({ hook: "x.mjs", kind: "uncaught", exitCode: 1, message: "boom", sessionId: "s-dangling-row" }, env)).toBeUndefined();
    expect(existsSync(join(dir, "crashes.jsonl"))).toBe(false);
  });

  it("take the session from CLAUDE_CODE_SESSION_ID when the entry names none", () => {
    const env = { OMC_CRASH_LOG: "1", OMC_CRASH_LOG_DIR: crashDir(), OMC_OFF_RECORD: "1", OMC_JEV_LOG_DIR: logDir, HOME: home, CLAUDE_CODE_SESSION_ID: OFF } as NodeJS.ProcessEnv;
    expect(recordCrash({ hook: "x.mjs", kind: "uncaught", exitCode: 1, message: "boom" }, env)).toBeUndefined();
  });
});

describe("a prompt that only resembles the off-record command", () => {
  it.each([
    ["omc: off-record.", true],
    ["OMC: Off-Record", false], // the command word is read in any letter case, so this one switches
    ["omc: off-record please", true],
    ["omc: off-record", false],
    ["omc: on-record.", false],
    ["please omc: off-record", false],
    ["plain prompt", false],
  ])("first line %j is a near miss: %s", (prompt, expected) => {
    expect(offRecordNearMiss(prompt)).toBe(expected);
  });
});

describe("keyword-detector answers a near miss as a process", () => {
  // The hook's stdout, with the session of the payload. The environment has the switch on and no other session.
  function detect(sessionId: string, prompt: string): string {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, OMC_JEV_LOG_DIR: logDir, OMC_OFF_RECORD: "1" };
    delete env.CLAUDE_CODE_SESSION_ID;
    delete env.DISABLE_OMC;
    delete env.OMC_SKIP_HOOKS;
    const input = JSON.stringify({ session_id: sessionId, prompt, cwd: tmp });
    return spawnSync(process.execPath, [join(PROJECT_ROOT, "scripts", "keyword-detector.mjs")], { input, env, cwd: tmp, encoding: "utf8", timeout: 60_000 }).stdout;
  }

  it("says that the switch did not start in an on-record session", () => {
    expect(detect(ON, "omc: off-record.")).toContain("did not start");
  }, 60_000);

  it("says that an already off-record session stays off-record", () => {
    const out = detect(OFF, "omc: off-record.");
    expect(out).toContain("stays so");
    expect(out).not.toContain("still sends as usual");
  }, 60_000);

  it("control: the exact command switches the session off-record and gets no near-miss notice", () => {
    const out = detect("s-cmd", "omc: off-record");
    expect(out).not.toContain("did not start");
    expect(existsSync(join(logDir, "off-record", "s-cmd"))).toBe(true);
  }, 60_000);
});
