/**
 * OMC_OFF_RECORD=1: a session switched with `omc: off-record` sends nothing out. Covers the notify notification,
 * the Jev channel (recordJevShadow, model-routing in
 * pre-tool-enforcer) and the `omc: off-record` / `omc: on-record` switch of keyword-detector.
 * Session end, the OpenClaw wake and the HUD summary have their own unit tests. Without the variable the sends are
 * unchanged. Stub HTTP endpoint, no network.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { offRecordMarkedSync, offRecordMarkerPath, setOffRecord } from "../../scripts/lib/off-record-gate.mjs";
import { LETTA_AUTH_MESSAGE } from "../../scripts/lib/letta-client.mjs";
import { generateMusicTool } from "../../src/tools/media/music.js";

const PROJECT_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SESSION = "s1";
const OFF_RECORD_PROMPT = "omc: off-record\nuse ralph to fix this in src/app.ts";
const NOTIFY_URL = "https://example.test/webhook";
// Notifications sent by notify in this process (its webhook goes through the global fetch, replaced in beforeEach).
const notified: string[] = [];

interface Stub {
  server: Server;
  requests: string[];
  url: string;
}

function startStub(): Promise<Stub> {
  const requests: string[] = [];
  return new Promise((resolve, reject) => {
    const server = createServer((request: IncomingMessage, response: ServerResponse) => {
      let raw = "";
      request.setEncoding("utf8");
      request.on("data", (chunk: string) => { raw += chunk; });
      request.on("end", () => {
        requests.push(request.url ?? "");
        // A Jev request gets an answer for every question; a notification gets an empty 200.
        let answers: Record<string, unknown> = {};
        try {
          const body = JSON.parse(raw) as { questions?: Record<string, { type: string }> };
          if (body.questions) {
            answers = Object.fromEntries(Object.keys(body.questions).map((q) => [
              q,
              body.questions![q].type === "noul"
                ? { type: "noul", noul: 0, confidence: 0.99 }
                : { type: "choice", choice: "small", confidence: 0.99 },
            ]));
          }
        } catch {
          // Not JSON: a webhook body.
        }
        response.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
        response.end(JSON.stringify({ answers }));
      });
    });
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("Expected local TCP endpoint"));
        return;
      }
      resolve({ server, requests, url: `http://127.0.0.1:${address.port}` });
    });
  });
}

function runScript(script: string, input: Record<string, unknown> | undefined, env: NodeJS.ProcessEnv, cwd: string) {
  return new Promise<{ stdout: string; stderr: string; exitCode: number }>((resolve, reject) => {
    const child = spawn(process.execPath, [join(PROJECT_ROOT, "scripts", script)], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 20000);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("close", (code) => { clearTimeout(timer); resolve({ stdout, stderr, exitCode: code ?? 1 }); });
    child.stdin.on("error", reject);
    child.stdin.end(JSON.stringify(input ?? {}));
  });
}

describe("off-record egress", () => {
  let cwd: string;
  let home: string;
  let stub: Stub;
  let env: NodeJS.ProcessEnv;
  let savedEnv: NodeJS.ProcessEnv;

  beforeAll(async () => {
    stub = await startStub();
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => stub.server.close((error) => (error ? reject(error) : resolve())));
  });

  beforeEach(() => {
    savedEnv = { ...process.env };
    cwd = mkdtempSync(join(tmpdir(), "off-record-"));
    home = join(cwd, "home");
    mkdirSync(join(cwd, "claude"), { recursive: true });
    mkdirSync(home, { recursive: true });
    // Notifications: one generic webhook (https only, so the fetch of the process is replaced, see below).
    writeFileSync(join(cwd, "claude", ".omc-config.json"), JSON.stringify({
      notifications: { enabled: true, webhook: { enabled: true, url: NOTIFY_URL } },
    }));
    stub.requests.length = 0;
    notified.length = 0;
    vi.stubGlobal("fetch", async (url: string | URL) => {
      notified.push(String(url));
      return new Response("{}", { status: 200 });
    });
    env = {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: join(cwd, "config"),
      CLAUDE_CONFIG_DIR: join(cwd, "claude"),
      NODE_NO_WARNINGS: "1",
      OMC_DISABLE_MULTIREPO: "1",
      OMC_STATE_DIR: join(cwd, ".omc"),
      OMC_JEV_LOG_DIR: join(cwd, "jev-logs"),
      OMC_JEV_QUIET: "1",
      OMC_JEV_TIMEOUT_MS: "5000",
      TYPESAFE_API_KEY: "test-key-123",
      OMC_JEV_ENDPOINT: `${stub.url}/v1/systemone`,
      OMC_JEV: "model-routing:active",
      OMC_OFF_RECORD: "1",
      OMC_WEBHOOK: "1",
    };
    process.env = { ...env };
  });

  afterEach(() => {
    process.env = savedEnv;
    vi.unstubAllGlobals();
    vi.resetModules();
    rmSync(cwd, { recursive: true, force: true });
  });

  async function notifySession(sessionId: string) {
    vi.resetModules();
    const { notify } = await import(pathToFileURL(join(PROJECT_ROOT, "src", "notifications", "index.ts")).href);
    return notify("session-idle", { sessionId, projectPath: cwd, message: "idle" });
  }

  /** An Agent call of the session: with model-routing active, pre-tool-enforcer asks Jev before it lets the call go. */
  async function agentCall(sessionId: string) {
    const input = {
      tool_name: "Task",
      toolInput: { model: "haiku", description: "test task", prompt: "build something" },
      cwd,
      directory: cwd,
      session_id: sessionId,
    };
    const result = await runScript("pre-tool-enforcer.mjs", input, env, cwd);
    expect(result.exitCode, result.stderr).toBe(0);
  }

  it("notify sends nothing for an off-record session and sends once after on-record", async () => {
    setOffRecord({ sessionId: SESSION, offRecord: true }, env);
    expect(await notifySession(SESSION)).toBeNull();
    expect(notified).toHaveLength(0);

    setOffRecord({ sessionId: SESSION, offRecord: false }, env);
    expect(await notifySession(SESSION)).not.toBeNull();
    expect(notified).toEqual([NOTIFY_URL]);
  });

  it("a session that is not switched off still notifies (control)", async () => {
    expect(await notifySession(SESSION)).not.toBeNull();
    expect(notified).toEqual([NOTIFY_URL]);
  });

  it("the marker is kept when the switch is unset: notify sends as before", async () => {
    setOffRecord({ sessionId: SESSION, offRecord: true }, env);
    delete process.env.OMC_OFF_RECORD;
    delete env.OMC_OFF_RECORD;
    expect(await notifySession(SESSION)).not.toBeNull();
    expect(notified).toEqual([NOTIFY_URL]);
    expect(existsSync(offRecordMarkerPath(SESSION, env) as string)).toBe(true);
  });

  it("recordJevShadow in a process with the session set sends no Jev request and runs no resolver", async () => {
    setOffRecord({ sessionId: SESSION, offRecord: true }, env);
    const script = `
      const shadow = await import(${JSON.stringify(pathToFileURL(join(PROJECT_ROOT, "scripts", "lib", "jev-shadow.mjs")).href)});
      const { JEV_POINTS } = await import(${JSON.stringify(pathToFileURL(join(PROJECT_ROOT, "scripts", "lib", "jev-points.mjs")).href)});
      shadow.setJevSessionId(${JSON.stringify(SESSION)});
      const result = shadow.recordJevShadow({
        point: "model-routing",
        state: { tool_name: "Task", subagent_type: "", task: "build something" },
        questions: JEV_POINTS["model-routing"].variants.script.questionSets[0],
        heuristic: undefined,
        waitForAnswer: true,
      });
      console.log(JSON.stringify({ result: result ?? null }));
    `;
    const child = await runInlineScript(script, env, cwd);
    expect(child.exitCode, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout.trim().split("\n").pop() ?? "{}")).toEqual({ result: null });
    expect(stub.requests).toHaveLength(0);
    expect(existsSync(join(cwd, "jev-logs", "shadow.jsonl"))).toBe(false);
  });

  it("an off-record session sends no model-routing request after the prompt that switched it off", async () => {
    const off = await runScript("keyword-detector.mjs", { prompt: OFF_RECORD_PROMPT, cwd, session_id: SESSION }, env, cwd);
    expect(off.exitCode, off.stderr).toBe(0);
    expect(existsSync(offRecordMarkerPath(SESSION, env) as string)).toBe(true);
    expect(offRecordMarkedSync(SESSION, env)).toBe(true);
    await agentCall(SESSION);
    expect(stub.requests).toHaveLength(0);
  });

  it("keyword-detector: 'omc: off-record' with OMC_OFF_RECORD unset says that nothing was recorded, and writes no marker", async () => {
    const unset = { ...env };
    delete unset.OMC_OFF_RECORD;
    const off = await runScript("keyword-detector.mjs", { prompt: "omc: off-record", cwd, session_id: SESSION }, unset, cwd);
    expect(off.exitCode, off.stderr).toBe(0);
    expect(off.stdout).toContain("off-record did not start");
    expect(off.stdout).toContain("OMC_OFF_RECORD=1");
    expect(existsSync(offRecordMarkerPath(SESSION, env) as string)).toBe(false);

    // Control: with the switch on the same command records the session and says nothing about a failure.
    const on = await runScript("keyword-detector.mjs", { prompt: "omc: off-record", cwd, session_id: SESSION }, env, cwd);
    expect(on.exitCode, on.stderr).toBe(0);
    expect(on.stdout).not.toContain("off-record did not start");
    expect(offRecordMarkedSync(SESSION, env)).toBe(true);
  });

  it("control: a session that is not switched off sends the model-routing request", async () => {
    await agentCall("s2");
    expect(stub.requests).toEqual(["/v1/systemone"]);
  });

  it("omc: on-record removes the marker, and the next model-routing call and notify send again", async () => {
    await runScript("keyword-detector.mjs", { prompt: OFF_RECORD_PROMPT, cwd, session_id: SESSION }, env, cwd);
    await agentCall(SESSION);
    expect(stub.requests).toHaveLength(0);
    const on = await runScript("keyword-detector.mjs", { prompt: "omc: on-record\nuse ralph to fix this in src/app.ts", cwd, session_id: SESSION }, env, cwd);
    expect(on.exitCode, on.stderr).toBe(0);
    expect(existsSync(offRecordMarkerPath(SESSION, env) as string)).toBe(false);
    expect(offRecordMarkedSync(SESSION, env)).toBe(false);
    await agentCall(SESSION);
    expect(stub.requests).toEqual(["/v1/systemone"]);
    expect(await notifySession(SESSION)).not.toBeNull();
    expect(notified).toEqual([NOTIFY_URL]);
  });

  it.each(["gitlab_write", "generate_music"])("the PreToolUse hook refuses %s in an off-record session and lets it pass in an on-record one", async (tool) => {
    const input = { tool_name: `mcp__plugin_oh-my-claudecode_t__${tool}`, tool_input: {}, cwd, session_id: SESSION };
    setOffRecord({ sessionId: SESSION, offRecord: true }, env);
    const off = await runScript("pre-tool-enforcer.mjs", input, env, cwd);
    expect(off.exitCode, off.stderr).toBe(0);
    const refused = JSON.parse(off.stdout.trim());
    expect(refused.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(refused.hookSpecificOutput.permissionDecisionReason).toContain(tool);

    const on = await runScript("pre-tool-enforcer.mjs", { ...input, session_id: "s2" }, env, cwd);
    expect(on.exitCode, on.stderr).toBe(0);
    expect(on.stdout).not.toContain('"permissionDecision":"deny"');
  });

  it("generate_music refuses an off-record session before any request, and an on-record one reaches the Letta settings", async () => {
    setOffRecord({ sessionId: SESSION, offRecord: true }, env);
    vi.stubEnv("LETTA_BASE_URL", "");
    vi.stubEnv("LETTA_API_KEY", "");
    try {
      vi.stubEnv("CLAUDE_CODE_SESSION_ID", SESSION);
      const off = await generateMusicTool.handler({ prompt: "a song", output_path: "song.mp3" });
      expect(off.isError).toBe(true);
      expect(off.content[0]?.text).toBe("generate_music is refused: this session is off-record.");

      vi.stubEnv("CLAUDE_CODE_SESSION_ID", "s2");
      const on = await generateMusicTool.handler({ prompt: "a song", output_path: "song.mp3" });
      expect(on.isError).toBe(true);
      expect(on.content[0]?.text).toBe(LETTA_AUTH_MESSAGE);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(notified).toHaveLength(0);
  });
});

/** Runs `script` as a node -e program with the given environment. */
function runInlineScript(script: string, env: NodeJS.ProcessEnv, cwd: string) {
  return new Promise<{ stdout: string; stderr: string; exitCode: number }>((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 20000);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("close", (code) => { clearTimeout(timer); resolve({ stdout, stderr, exitCode: code ?? 1 }); });
  });
}
