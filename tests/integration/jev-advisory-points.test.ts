/**
 * Shared JEV judgment mechanism, exercised on the model-routing point: shadow
 * versus active, the per-minute request cap, the circuit breaker, degraded
 * calls and the timeout fallback. Real hook script subprocesses against a
 * local stub of the Jev endpoint. Every variable is off by default.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { breakerSettings, reserveRequest } from "../../scripts/lib/jev-breaker.mjs";

const PROJECT_ROOT = fileURLToPath(new URL("../../", import.meta.url));

type RunResult = { stdout: string; stderr: string; exitCode: number };

// Keep the test's event loop free: the hook's synchronous Jev child has to be
// able to POST to the HTTP server that runs in this process.
function runScript(
  script: string,
  input: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
  cwd: string,
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(PROJECT_ROOT, "scripts", script)], {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 15000);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, exitCode: code ?? 1 });
    });
    child.stdin.on("error", reject);
    child.stdin.end(JSON.stringify(input));
  });
}

// Waits through vi.waitFor, which awaits an async callback.
const waitFor = (condition: () => unknown, options: { timeout?: number; interval?: number } = {}) =>
  vi.waitFor(condition, { timeout: 5000, interval: 50, ...options });

describe("jev model-routing: shared judgment mechanism", () => {
  let cwd: string;
  let env: NodeJS.ProcessEnv;
  let server: Server;
  let requests: Array<{ questions: string[]; state: Record<string, unknown> }>;
  let status: number;
  // The model the stub answers with for model-tier.
  let choice: string;
  // When set, the stub holds the model-tier reply until the test releases it.
  let holdModelTier: boolean;
  let heldReply: { response: ServerResponse; release: () => void } | undefined;
  // Shadow-mode runs leave a detached resolver that writes one log row when it is done.
  let shadowRuns: number;

  beforeEach(async () => {
    cwd = mkdtempSync(join(tmpdir(), "jev-advisory-"));
    requests = [];
    status = 200;
    choice = "opus";
    holdModelTier = false;
    heldReply = undefined;
    shadowRuns = 0;
    server = createServer((request, response) => {
      let raw = "";
      request.setEncoding("utf8");
      request.on("data", (chunk: string) => {
        raw += chunk;
      });
      request.on("end", () => {
        const body = JSON.parse(raw) as {
          state: Record<string, unknown>;
          questions: Record<string, unknown>;
        };
        const questions = Object.keys(body.questions);
        requests.push({ questions, state: body.state });
        const question = questions[0];
        const release = () => {
          if (response.destroyed || response.writableEnded) return;
          response.writeHead(status, { "Content-Type": "application/json", Connection: "close" });
          response.end(
            JSON.stringify({ answers: { [question]: { type: "choice", choice, confidence: 0.9 } } }),
          );
        };
        if (holdModelTier && question === "model-tier") heldReply = { response, release };
        else release();
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected local TCP endpoint");
    env = {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      HOME: cwd,
      USERPROFILE: cwd,
      XDG_CONFIG_HOME: join(cwd, "config"),
      CLAUDE_CONFIG_DIR: join(cwd, "claude"),
      NODE_NO_WARNINGS: "1",
      OMC_DISABLE_MULTIREPO: "1",
      OMC_HOME: join(cwd, "omc-home"),
      OMC_STATE_DIR: join(cwd, ".omc"),
      OMC_JEV_LOG_DIR: join(cwd, "jev-logs"),
      OMC_JEV_BREAKER_DIR: join(cwd, "jev-breaker"),
      OMC_JEV_QUIET: "1",
      OMC_JEV_TIMEOUT_MS: "3000",
      OMC_PRE_TOOL_ADVISORY_COOLDOWN_MS: "0",
      TYPESAFE_API_KEY: "test-key-123",
      OMC_JEV_ENDPOINT: `http://127.0.0.1:${address.port}/v1/systemone`,
    };
  });

  afterEach(async () => {
    heldReply?.release();
    const logPath = join(cwd, "jev-logs", "shadow.jsonl");
    for (let i = 0; i < 100 && shadowRuns > 0; i++) {
      const rows = existsSync(logPath)
        ? readFileSync(logPath, "utf8").split("\n").filter((line) => line.includes('"mode":"shadow"')).length
        : 0;
      if (rows >= shadowRuns) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    // A detached shadow resolver can still hold a file for a moment on Windows.
    rmSync(cwd, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  function taskInput() {
    return {
      toolName: "Task",
      toolInput: { model: "haiku", description: "test task", prompt: "build something" },
      directory: cwd,
      sessionId: "sess-model-routing",
      prompt: "",
    };
  }

  function shadowRows(): unknown[] {
    const path = join(cwd, "jev-logs", "shadow.jsonl");
    if (!existsSync(path)) return [];
    return readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  }

  function modelOf(stdout: string): unknown {
    return (JSON.parse(stdout) as { hookSpecificOutput?: { updatedInput?: { model?: unknown } } })
      .hookSpecificOutput?.updatedInput?.model;
  }

  async function run(extra: NodeJS.ProcessEnv): Promise<RunResult> {
    const result = await runScript("pre-tool-enforcer.mjs", taskInput(), { ...env, ...extra }, cwd);
    expect(result.exitCode, result.stderr).toBe(0);
    return result;
  }

  it("shadow mode returns while the stub holds the reply and records it later", async () => {
    const config = { ...env, OMC_JEV_APPLIED_LOG: "1", OMC_JEV_TIMEOUT_MS: "8000" };
    const off = await runScript("pre-tool-enforcer.mjs", taskInput(), { ...config, OMC_JEV: "off" }, cwd);
    expect(off.exitCode, off.stderr).toBe(0);
    expect(requests).toHaveLength(0);
    expect(shadowRows()).toEqual([]);
    expect(modelOf(off.stdout)).toBeUndefined();

    holdModelTier = true;
    const output = await runScript("pre-tool-enforcer.mjs", taskInput(), { ...config, OMC_JEV: "model-routing" }, cwd);
    expect(output.exitCode, output.stderr).toBe(0);
    expect(output.stdout).toBe(off.stdout);
    await waitFor(() => expect(heldReply?.response).toBeDefined());
    expect(heldReply?.response).toMatchObject({ headersSent: false, destroyed: false });
    expect(shadowRows()).toEqual([]);

    shadowRuns += 1;
    heldReply?.release();
    await waitFor(() => expect(shadowRows()).toMatchObject([{
      point: "model-routing",
      mode: "shadow",
      state: { tool_name: "Task", subagent_type: "", task: "build something" },
      answers: { "model-tier": { type: "choice", choice: "opus" } },
    }]));
    expect(requests.map((r) => r.questions[0])).toEqual(["model-tier"]);
    expect(existsSync(join(cwd, "jev-logs", "applied.jsonl"))).toBe(false);
  }, 30000);

  it("the active answer replaces the requested model and the shadow answer does not", async () => {
    const baseline = await run({});
    const active = await run({ OMC_JEV: "model-routing:active" });
    expect(modelOf(active.stdout)).toBe("opus");
    expect(modelOf(baseline.stdout)).toBeUndefined();

    const shadow = await run({ OMC_JEV: "model-routing" });
    expect(shadow.stdout).toBe(baseline.stdout);
    shadowRuns += 1;
    // The active run logs its own row first; the shadow run appends the second.
    await waitFor(() => expect(shadowRows()).toMatchObject([{ point: "model-routing", mode: "active" }, { point: "model-routing", mode: "shadow" }]));
  }, 30000);

  it("apply-on falls back to the requested model when the stub never replies", async () => {
    const baseline = await run({});
    holdModelTier = true;
    const output = await run({ OMC_JEV: "model-routing:active", OMC_JEV_TIMEOUT_MS: "2000" });
    expect(output.stdout).toBe(baseline.stdout);
    expect(requests).toHaveLength(1);
    expect(heldReply?.response.headersSent).toBe(false);
    await waitFor(() => expect(shadowRows()).toMatchObject([{ point: "model-routing", mode: "degraded", answers: null }]));
  }, 30000);

  it("a capped judgment records the skip and sends no HTTP request", async () => {
    const cap = { OMC_JEV_MAX_RPM: "1" };
    const settings = breakerSettings({ ...env, ...cap }, env.OMC_JEV_ENDPOINT ?? "", env.TYPESAFE_API_KEY);
    // Fill both minutes so the hook can cross a minute boundary during startup.
    const now = Date.now();
    expect(reserveRequest(settings, "model-routing", now).ok).toBe(true);
    expect(reserveRequest(settings, "model-routing", now + 60_000).ok).toBe(true);

    const baseline = await run({});
    const output = await run({ ...cap, OMC_JEV: "model-routing:active" });
    expect(output.stdout).toBe(baseline.stdout);
    await waitFor(() => expect(shadowRows()).toMatchObject([{
      point: "model-routing", mode: "cap", reason: "rpm", rpm: { count: 1, limit: 1 },
    }]));
    expect(requests).toHaveLength(0);
  }, 30000);

  it("a failed HTTP call opens the breaker and the next hook records the skip", async () => {
    const guarded = { OMC_JEV: "model-routing:active", OMC_JEV_BREAKER: "1" };
    const baseline = await run({});
    status = 503;
    // The call that opens the breaker also shows the one notice of the outage; the rest of the output is the baseline.
    const opened = JSON.parse((await run(guarded)).stdout) as Record<string, unknown>;
    expect(String(opened.systemMessage)).toContain("HTTP 503");
    const { systemMessage: _notice, ...withoutNotice } = opened;
    expect(withoutNotice).toEqual(JSON.parse(baseline.stdout));
    await waitFor(() => expect(shadowRows()).toMatchObject([{
      point: "model-routing", mode: "degraded", error: { status: 503 },
    }]));
    status = 200;
    expect((await run(guarded)).stdout).toBe(baseline.stdout);
    await waitFor(() => expect(shadowRows()).toMatchObject([
      { mode: "degraded" },
      { point: "model-routing", mode: "circuit-open", reason: "http-503" },
    ]));
    expect(requests).toHaveLength(1);
  }, 30000);

  it("an unreachable endpoint keeps the requested model in active mode", async () => {
    const baseline = await run({});
    const output = await run({ OMC_JEV: "model-routing:active", OMC_JEV_ENDPOINT: "http://127.0.0.1:9" });
    expect(output.stdout).toBe(baseline.stdout);
    await waitFor(() => expect(shadowRows()).toMatchObject([{ point: "model-routing", mode: "degraded" }]));
    expect(modelOf(output.stdout)).toBeUndefined();
  }, 30000);
});
