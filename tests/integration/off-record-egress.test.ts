/**
 * OMC_OFF_RECORD=1: a session switched with `omc: off-record` sends nothing out. Covers the notify notification,
 * the Jev channel (recordJevShadow, keyword-detector, the compaction module) and the `omc: on-record` switch back.
 * Session end, the OpenClaw wake and the HUD summary have their own unit tests. Without the variable the sends are
 * unchanged. Stub HTTP endpoint, no network.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { offRecordMarkedSync, offRecordMarkerPath, setOffRecord } from "../../scripts/lib/off-record-gate.mjs";
import { register } from "../../hooks/jev-compaction.mjs";

const PROJECT_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SESSION = "s1";
const TASK_SIZE_PROMPT = "omc: off-record\nuse ralph to fix this in src/app.ts";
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
      OMC_JEV: "task-size:active",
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
        point: "task-size",
        state: { prompt: "use ralph to fix this in src/app.ts", source: "user-prompt-submit" },
        questions: JEV_POINTS["task-size"].variants.script.questionSets[0],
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

  it("keyword-detector: the off-record prompt sends no Jev request in the same call, and the marker is written", async () => {
    const off = await runScript("keyword-detector.mjs", { prompt: TASK_SIZE_PROMPT, cwd, session_id: SESSION }, env, cwd);
    expect(off.exitCode, off.stderr).toBe(0);
    expect(stub.requests).toHaveLength(0);
    expect(existsSync(offRecordMarkerPath(SESSION, env) as string)).toBe(true);
    expect(offRecordMarkedSync(SESSION, env)).toBe(true);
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

  it("keyword-detector control: the same prompt without the switch line sends the Jev request", async () => {
    const plain = await runScript("keyword-detector.mjs", { prompt: "use ralph to fix this in src/app.ts", cwd, session_id: "s2" }, env, cwd);
    expect(plain.exitCode, plain.stderr).toBe(0);
    expect(stub.requests.length).toBeGreaterThan(0);
  });

  it("omc: on-record removes the marker, and the next notify sends one request", async () => {
    await runScript("keyword-detector.mjs", { prompt: TASK_SIZE_PROMPT, cwd, session_id: SESSION }, env, cwd);
    expect(stub.requests).toHaveLength(0);
    const on = await runScript("keyword-detector.mjs", { prompt: "omc: on-record\nuse ralph to fix this in src/app.ts", cwd, session_id: SESSION }, env, cwd);
    expect(on.exitCode, on.stderr).toBe(0);
    expect(existsSync(offRecordMarkerPath(SESSION, env) as string)).toBe(false);
    expect(offRecordMarkedSync(SESSION, env)).toBe(false);
    expect(await notifySession(SESSION)).not.toBeNull();
    expect(notified).toEqual([NOTIFY_URL]);
  });
});

describe("off-record egress: the compaction module", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "off-record-mod-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  // The host of the module through register(on): real files under dir, every request of Jev counted.
  function hostOf(env: Record<string, string>) {
    const fetches: string[] = [];
    const compacts: string[] = [];
    const usageReads: string[] = [];
    const writes: string[] = [];
    // Twelve tool calls, each with a long result (about 144 000 characters in all): the results are the candidates of
    // the compaction, and the threshold asks only when they are worth more than OWN_MIN_GAIN of the window (tooSmall).
    const rows = Array.from({ length: 12 }, (_, i) => [
      { role: "assistant", text: `reading file ${i}`, toolUses: [{ tool_use_id: `t${i}`, tool: "Bash", input: { command: `cat file${i}.txt` } }], toolResults: [] },
      { role: "user", text: `next ${i}`, toolUses: [], toolResults: [{ tool_use_id: `t${i}`, text: `output ${i} ${"words ".repeat(2000)}` }] },
      // An owner message with a long block of text and no tool result: the verdicts of Jev on blocks of text are asked about these.
      ...(i % 3 === 0 ? [{ role: "user", text: `Owner note ${i}: ${"notes ".repeat(300)}`, toolUses: [], toolResults: [] }] : []),
    ]).flat();
    const api = rows.map((m) => ({
      role: m.role,
      content: m.role === "assistant"
        ? [{ type: "text", text: m.text }, ...m.toolUses.map((u) => ({ type: "tool_use", id: u.tool_use_id, name: u.tool, input: u.input }))]
        : [...m.toolResults.map((r) => ({ type: "tool_result", tool_use_id: r.tool_use_id, content: r.text })), { type: "text", text: m.text }],
    }));
    const $ = {
      env: { get: async (name: string) => env[name] },
      settings: { read: async () => undefined },
      fs: {
        read: async (path: string) => readFileSync(path, "utf8"),
        exists: async (path: string) => existsSync(path),
        stat: async (path: string) => {
          const s = statSync(path);
          return { kind: s.isDirectory() ? "dir" : "file", size: s.size, mtimeMs: s.mtimeMs, isLink: false };
        },
        write: async (path: string, text: string) => {
          writes.push(path);
          mkdirSync(dirname(path), { recursive: true });
          writeFileSync(path, text);
        },
        list: async (path: string) => (existsSync(path) ? readdirSync(path) : []),
      },
      http: {
        fetch: async (url: string) => {
          fetches.push(url);
          return { ok: true, status: 200, headers: {}, text: JSON.stringify({ answers: {} }) };
        },
      },
      clock: { after: (ms: number, fn: () => void) => { const t = setTimeout(fn, ms); return { cancel: () => clearTimeout(t) }; }, sleep: async () => { throw new Error("sleep"); } },
      session: {
        id: async () => SESSION,
        usage: async () => { usageReads.push("usage"); return { context: { tokens: 190000, window: 200000 } }; },
        messages: async (options?: { as?: string }) => (options?.as === "api" ? api : rows),
        compact: async () => { compacts.push("compact"); return {}; },
      },
      ui: { log: () => {}, toast: () => {} },
    };
    return { $, fetches, compacts, usageReads, writes, rows };
  }

  // The threshold handler of the main loop, on two turns over the threshold. The first turn reads the configuration;
  // the second finds it cached, so the background pass of the block verdicts runs too. That pass is not awaited by
  // the turn, so the test waits for it to settle before it reads the host.
  async function thresholdOf(env: Record<string, string>) {
    const host = hostOf(env);
    const handlers: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
    register((event: string, hook: (...args: unknown[]) => Promise<unknown>) => { handlers[event] = hook; });
    await handlers["turn.complete"](host.$, Object.freeze({}), async () => ({}));
    await handlers["turn.complete"](host.$, Object.freeze({}), async () => ({}));
    await new Promise((resolve) => setTimeout(resolve, 100));
    return { fetches: host.fetches, compacts: host.compacts, usageReads: host.usageReads, writes: host.writes };
  }

  async function compactWith(env: Record<string, string>) {
    const host = hostOf(env);
    const handlers: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
    register((event: string, hook: (...args: unknown[]) => Promise<unknown>) => { handlers[event] = hook; });
    const next = async () => ({ messages: [{ role: "user", text: "SUMMARY", toolUses: [] }] });
    const out = await handlers["session.compact"](host.$, Object.freeze({ trigger: "manual", messages: host.rows }), next);
    return { out, fetches: host.fetches, next };
  }

  it("a session with the marker sends no request and the event passes through unchanged", async () => {
    const jevLogs = join(dir, "jev-logs");
    mkdirSync(join(jevLogs, "off-record"), { recursive: true });
    writeFileSync(join(jevLogs, "off-record", SESSION), "");
    const env = { OMC_JEV: "compaction:active", OMC_JEV_COMPACT_BLOCKS: "active", TYPESAFE_API_KEY: "test-key", HOME: dir, OMC_JEV_LOG_DIR: jevLogs, OMC_OFF_RECORD: "1" };
    const { out, fetches, next } = await compactWith(env);
    expect(fetches).toHaveLength(0);
    expect(out).toEqual(await next());
  });

  it("the threshold of the main loop (turn.complete) sends no request and asks for no compaction with the marker", async () => {
    const jevLogs = join(dir, "jev-logs");
    mkdirSync(join(jevLogs, "off-record"), { recursive: true });
    writeFileSync(join(jevLogs, "off-record", SESSION), "");
    const env = { OMC_JEV: "compaction:active", OMC_JEV_COMPACT_BLOCKS: "active", OMC_JEV_COMPACT_AT_PERCENT: "80", TYPESAFE_API_KEY: "test-key", HOME: dir, OMC_JEV_LOG_DIR: jevLogs, OMC_OFF_RECORD: "1" };
    const { fetches, compacts, usageReads } = await thresholdOf(env);
    expect(usageReads).toHaveLength(0);
    expect(fetches).toHaveLength(0);
    expect(compacts).toHaveLength(0);
  });

  it("with OMC_JEV_CHECKPOINT=active the marked session writes no checkpoint and asks for no compaction", async () => {
    const jevLogs = join(dir, "jev-logs");
    mkdirSync(join(jevLogs, "off-record"), { recursive: true });
    writeFileSync(join(jevLogs, "off-record", SESSION), "");
    const env = { OMC_JEV: "compaction:active", OMC_JEV_COMPACT_BLOCKS: "active", OMC_JEV_COMPACT_AT_PERCENT: "80", OMC_JEV_CHECKPOINT: "active", TYPESAFE_API_KEY: "test-key", HOME: dir, OMC_JEV_LOG_DIR: jevLogs, OMC_OFF_RECORD: "1" };
    const { fetches, compacts, usageReads, writes } = await thresholdOf(env);
    expect(usageReads).toHaveLength(0);
    expect(writes.filter((path) => path.includes("checkpoint-jev-"))).toHaveLength(0);
    expect(fetches).toHaveLength(0);
    expect(compacts).toHaveLength(0);
  });

  it("control: the same threshold without the marker reads usage, asks for a compaction and sends its requests", async () => {
    const jevLogs = join(dir, "jev-logs");
    const env = { OMC_JEV: "compaction:active", OMC_JEV_COMPACT_BLOCKS: "active", OMC_JEV_COMPACT_AT_PERCENT: "80", TYPESAFE_API_KEY: "test-key", HOME: dir, OMC_JEV_LOG_DIR: jevLogs, OMC_OFF_RECORD: "1" };
    const { usageReads, compacts, fetches } = await thresholdOf(env);
    expect(usageReads.length).toBeGreaterThan(0);
    expect(compacts.length).toBeGreaterThan(0);
    expect(fetches.length).toBeGreaterThan(0);
  });

  it("control: with OMC_JEV_CHECKPOINT=active and no marker the threshold writes its checkpoint before the compaction", async () => {
    const jevLogs = join(dir, "jev-logs");
    const env = { OMC_JEV: "compaction:active", OMC_JEV_COMPACT_BLOCKS: "active", OMC_JEV_COMPACT_AT_PERCENT: "80", OMC_JEV_CHECKPOINT: "active", TYPESAFE_API_KEY: "test-key", HOME: dir, OMC_JEV_LOG_DIR: jevLogs, OMC_OFF_RECORD: "1" };
    const { writes, compacts, fetches } = await thresholdOf(env);
    expect(writes.filter((path) => path.includes("checkpoint-jev-")).length).toBeGreaterThan(0);
    expect(compacts.length).toBeGreaterThan(0);
    expect(fetches.length).toBeGreaterThan(0);
  });

  it("control: the same session without the marker is compacted through Jev", async () => {
    const jevLogs = join(dir, "jev-logs");
    const env = { OMC_JEV: "compaction:active", OMC_JEV_COMPACT_BLOCKS: "active", TYPESAFE_API_KEY: "test-key", HOME: dir, OMC_JEV_LOG_DIR: jevLogs, OMC_OFF_RECORD: "1" };
    const { fetches } = await compactWith(env);
    expect(fetches.length).toBeGreaterThan(0);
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
