/**
 * model-routing for calls without a model: real pre-tool-enforcer.mjs
 * subprocess against a mock Jev endpoint. By default Jev is asked only when
 * the call or the agent definition names haiku, sonnet or opus;
 * OMC_JEV_MODEL_ROUTING_ALL_AGENTS=1 also asks for calls with no model.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const PROJECT_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const API_KEY = "test-key-123";

const ANSWERS = {
  "model-tier": { type: "choice", choice: "sonnet", confidence: 0.9 },
  effort: { type: "score", score: 1, confidence: 0.7 },
};

// Keep the test's event loop free: the hook's synchronous Jev child must be
// able to POST to the HTTP server running in this process.
function runEnforcer(input: Record<string, unknown>, env: NodeJS.ProcessEnv, cwd: string) {
  return new Promise<{ stdout: string; stderr: string; exitCode: number }>((resolve, reject) => {
    const child = spawn(process.execPath, [join(PROJECT_ROOT, "scripts", "pre-tool-enforcer.mjs")], {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 10000);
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

// Waits through vi.waitFor, which awaits an async callback. Timeout and interval default to the values the copies used.
const waitFor = (condition: () => unknown, options: { timeout?: number; interval?: number } = {}) =>
  vi.waitFor(condition, { timeout: 5000, interval: 50, ...options });

describe("pre-tool-enforcer.mjs: Jev model-routing for every agent call", () => {
  let cwd: string;
  let env: NodeJS.ProcessEnv;
  let server: Server;
  let requests: unknown[];
  let status: number;

  beforeEach(async () => {
    cwd = mkdtempSync(join(tmpdir(), "jev-all-agents-"));
    requests = [];
    status = 200;
    server = createServer((request, response) => {
      let raw = "";
      request.setEncoding("utf8");
      request.on("data", (chunk: string) => {
        raw += chunk;
      });
      request.on("end", () => {
        requests.push(JSON.parse(raw));
        response.writeHead(status, { "Content-Type": "application/json", Connection: "close" });
        response.end(JSON.stringify({ answers: ANSWERS }));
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
      OMC_STATE_DIR: join(cwd, ".omc"),
      OMC_JEV_LOG_DIR: join(cwd, "jev-logs"),
      OMC_JEV_QUIET: "1",
      OMC_JEV_TIMEOUT_MS: "2000",
      OMC_PRE_TOOL_ADVISORY_COOLDOWN_MS: "0",
      TYPESAFE_API_KEY: API_KEY,
      OMC_JEV_ENDPOINT: `http://127.0.0.1:${address.port}/v1/systemone`,
      OMC_JEV: "model-routing:active",
    };
  });

  afterEach(async () => {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    rmSync(cwd, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  });

  function agentInput(extra: Record<string, unknown> = {}) {
    return {
      hook_event_name: "PreToolUse",
      tool_name: "Agent",
      tool_input: {
        description: "Trace the flaky auth test",
        prompt: "Find why src/auth/session.test.ts fails intermittently and fix it.",
        subagent_type: "general-purpose",
        ...extra,
      },
      cwd,
      session_id: "test-sess-all-agents",
    };
  }

  /** The tool input Claude Code would run: updatedInput when present, else the original. */
  async function routedInput(input: ReturnType<typeof agentInput>, extraEnv: NodeJS.ProcessEnv = {}, workDir = cwd) {
    const result = await runEnforcer(input, { ...env, ...extraEnv }, workDir);
    expect(result.exitCode, result.stderr).toBe(0);
    const output = JSON.parse(result.stdout);
    expect(output.continue).toBe(true);
    return (output.hookSpecificOutput?.updatedInput ?? input.tool_input) as Record<string, unknown>;
  }

  it("does not ask Jev about a call without a model by default", async () => {
    const routed = await routedInput(agentInput());
    expect(requests).toHaveLength(0);
    expect(routed).toEqual(agentInput().tool_input);
  }, 15000);

  it.each(["1", "true", " TRUE "])(
    "asks Jev about a call without a model when OMC_JEV_MODEL_ROUTING_ALL_AGENTS=%j, and applies the answers",
    async (value) => {
      const routed = await routedInput(agentInput(), { OMC_JEV_MODEL_ROUTING_ALL_AGENTS: value });
      expect(requests).toHaveLength(1);
      expect(routed).toEqual({ ...agentInput().tool_input, model: "sonnet", effort: "medium" });
    },
    15000,
  );

  it.each(["0", "", "no"])("stays off for OMC_JEV_MODEL_ROUTING_ALL_AGENTS=%j", async (value) => {
    await routedInput(agentInput(), { OMC_JEV_MODEL_ROUTING_ALL_AGENTS: value });
    expect(requests).toHaveLength(0);
  }, 15000);

  it("treats a model of inherit like no model", async () => {
    const routed = await routedInput(agentInput({ model: "inherit" }), { OMC_JEV_MODEL_ROUTING_ALL_AGENTS: "1" });
    expect(requests).toHaveLength(1);
    expect(routed.model).toBe("sonnet");
  }, 15000);

  it("leaves a call that names fable alone", async () => {
    const routed = await routedInput(agentInput({ model: "fable" }), { OMC_JEV_MODEL_ROUTING_ALL_AGENTS: "1" });
    expect(requests).toHaveLength(0);
    expect(routed).toEqual(agentInput({ model: "fable" }).tool_input);
  }, 15000);

  it("still asks about a call that names haiku, sonnet or opus, with or without the variable", async () => {
    await routedInput(agentInput({ model: "haiku" }));
    await routedInput(agentInput({ model: "opus" }), { OMC_JEV_MODEL_ROUTING_ALL_AGENTS: "1" });
    expect(requests).toHaveLength(2);
  }, 30000);

  function writeAgent(dir: string, name: string, frontmatter: string) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${name}.md`), `---\nname: ${name}\n${frontmatter}---\n\nYou are an agent.\n`, "utf8");
  }

  it.each([
    ["user", () => join(cwd, "claude", "agents")],
    ["project", () => join(cwd, ".claude", "agents")],
  ])("leaves a %s agent whose definition names fable alone", async (_where, dir) => {
    writeAgent(dir(), "my-agent", "model: fable\n");
    const routed = await routedInput(agentInput({ subagent_type: "my-agent" }), {
      OMC_JEV_MODEL_ROUTING_ALL_AGENTS: "1",
    });
    expect(requests).toHaveLength(0);
    expect(routed).toEqual(agentInput({ subagent_type: "my-agent" }).tool_input);
  }, 15000);

  it("leaves a call alone when its definition sits in a subdirectory of the agents directory and names fable", async () => {
    mkdirSync(join(cwd, ".claude", "agents", "team"), { recursive: true });
    writeFileSync(join(cwd, ".claude", "agents", "team", "nested.md"), "---\nname: nested-agent\nmodel: fable\n---\n\nYou are an agent.\n", "utf8");
    const input = agentInput({ subagent_type: "nested-agent" });
    expect(await routedInput(input, { OMC_JEV_MODEL_ROUTING_ALL_AGENTS: "1" })).toEqual(input.tool_input);
    expect(requests).toHaveLength(0);
  }, 15000);

  it("a project definition in a subdirectory that names fable wins over a user definition of the same name without a model", async () => {
    mkdirSync(join(cwd, ".claude", "agents", "team"), { recursive: true });
    writeFileSync(join(cwd, ".claude", "agents", "team", "nested.md"), "---\nname: nested-agent\nmodel: fable\n---\n\nYou are an agent.\n", "utf8");
    writeAgent(join(cwd, "claude", "agents"), "nested-agent", "");
    const input = agentInput({ subagent_type: "nested-agent" });
    expect(await routedInput(input, { OMC_JEV_MODEL_ROUTING_ALL_AGENTS: "1" })).toEqual(input.tool_input);
    expect(requests).toHaveLength(0);
  }, 15000);

  it("finds a definition in the repository root from a working directory below it", async () => {
    mkdirSync(join(cwd, ".git"));
    writeAgent(join(cwd, ".claude", "agents"), "root-agent", "model: fable\n");
    const work = join(cwd, "packages", "app");
    mkdirSync(work, { recursive: true });
    const input = { ...agentInput({ subagent_type: "root-agent" }), cwd: work };
    expect(await routedInput(input, { OMC_JEV_MODEL_ROUTING_ALL_AGENTS: "1" }, work)).toEqual(input.tool_input);
    expect(requests).toHaveLength(0);
  }, 15000);

  it.each([
    ["with frontmatter naming another agent", "---\nname: other-agent\n---\n\nYou are an agent.\n"],
    ["without frontmatter", "You are an agent.\n"],
  ])("a project file named like the call, %s, does not hide a user definition that names fable", async (_label, body) => {
    mkdirSync(join(cwd, ".claude", "agents", "docs"), { recursive: true });
    writeFileSync(join(cwd, ".claude", "agents", "docs", "nested-agent.md"), body, "utf8");
    writeAgent(join(cwd, "claude", "agents"), "nested-agent", "model: fable\n");
    const input = agentInput({ subagent_type: "nested-agent" });
    expect(await routedInput(input, { OMC_JEV_MODEL_ROUTING_ALL_AGENTS: "1" })).toEqual(input.tool_input);
    expect(requests).toHaveLength(0);
  }, 15000);

  it("asks about a call whose name no definition declares, while another definition in a subdirectory names fable", async () => {
    mkdirSync(join(cwd, ".claude", "agents", "team"), { recursive: true });
    writeFileSync(join(cwd, ".claude", "agents", "team", "other.md"), "---\nname: other-agent\nmodel: fable\n---\n\nYou are an agent.\n", "utf8");
    const input = agentInput({ subagent_type: "nested-agent" });
    expect(await routedInput(input, { OMC_JEV_MODEL_ROUTING_ALL_AGENTS: "1" })).toEqual({ ...input.tool_input, model: "sonnet", effort: "medium" });
    expect(requests).toHaveLength(1);
  }, 15000);

  it.each([
    ["an empty model: on the last line of the frontmatter", "model:\n"],
    ["an empty model: before description:", "model:\ndescription: Reviews the change.\n"],
  ])("asks Jev once about a project definition with %s, as with no model field", async (_label, frontmatter) => {
    writeAgent(join(cwd, ".claude", "agents"), "empty-model-agent", frontmatter);
    const input = agentInput({ subagent_type: "empty-model-agent" });
    expect(await routedInput(input, { OMC_JEV_MODEL_ROUTING_ALL_AGENTS: "1" })).toEqual({ ...input.tool_input, model: "sonnet", effort: "medium" });
    expect(requests).toHaveLength(1);
  }, 15000);

  it("asks about a user agent whose definition has no model or inherits", async () => {
    writeAgent(join(cwd, "claude", "agents"), "plain-agent", "");
    writeAgent(join(cwd, "claude", "agents"), "inheriting-agent", "model: inherit\n");
    for (const subagent_type of ["plain-agent", "inheriting-agent"]) {
      const routed = await routedInput(agentInput({ subagent_type }), { OMC_JEV_MODEL_ROUTING_ALL_AGENTS: "1" });
      expect(routed.model).toBe("sonnet");
    }
    expect(requests).toHaveLength(2);
  }, 30000);

  it("routes a provider-specific Claude model ID by its tier, with or without the variable", async () => {
    const model = "us.anthropic.claude-opus-4-6-v1:0";
    expect((await routedInput(agentInput({ model }))).model).toBe("sonnet");
    expect((await routedInput(agentInput({ model }), { OMC_JEV_MODEL_ROUTING_ALL_AGENTS: "1" })).model).toBe("sonnet");
    expect(requests).toHaveLength(2);
  }, 30000);

  describe("with forceInherit", () => {
    const forceInherit = { OMC_ROUTING_FORCE_INHERIT: "true", CLAUDE_CODE_USE_BEDROCK: "1" };

    it("sets the effort but not a tier alias the provider cannot resolve", async () => {
      const routed = await routedInput(agentInput(), { ...forceInherit, OMC_JEV_MODEL_ROUTING_ALL_AGENTS: "1" });
      expect(requests).toHaveLength(1);
      expect(routed).toEqual({ ...agentInput().tool_input, effort: "medium" });
    }, 15000);

    it("sets the tier alias when the provider resolves it", async () => {
      const routed = await routedInput(agentInput(), {
        ...forceInherit,
        OMC_JEV_MODEL_ROUTING_ALL_AGENTS: "1",
        ANTHROPIC_DEFAULT_SONNET_MODEL: "global.anthropic.claude-sonnet-4-6",
      });
      expect(routed).toEqual({ ...agentInput().tool_input, model: "sonnet", effort: "medium" });
    }, 15000);

    it("OMC_SUBAGENT_MODEL alone does not resolve the tier: the call keeps inheriting, the effort is set", async () => {
      const only = { ...forceInherit, OMC_JEV_MODEL_ROUTING_ALL_AGENTS: "1", OMC_SUBAGENT_MODEL: "global.anthropic.claude-sonnet-4-6" };
      expect(await routedInput(agentInput(), only)).toEqual({ ...agentInput().tool_input, effort: "medium" });
      // With the native mapping of the tier the alias is set, as before.
      const mapped = { ...only, CLAUDE_CODE_BEDROCK_SONNET_MODEL: "global.anthropic.claude-sonnet-4-6" };
      expect(await routedInput(agentInput(), mapped)).toEqual({ ...agentInput().tool_input, model: "sonnet", effort: "medium" });
      expect(requests).toHaveLength(2);
    }, 30000);

    it("a use marker model needs the native mapping too: OMC_SUBAGENT_MODEL alone does not set it", async () => {
      const marked = agentInput({ prompt: "use sonnet\nFind why src/auth/session.test.ts fails intermittently and fix it." });
      const only = { ...forceInherit, OMC_JEV_MODEL_ROUTING_MARKER: "1", OMC_SUBAGENT_MODEL: "global.anthropic.claude-sonnet-4-6" };
      expect((await routedInput(marked, only)).model).toBeUndefined();
      const mapped = { ...only, ANTHROPIC_DEFAULT_SONNET_MODEL: "global.anthropic.claude-sonnet-4-6" };
      expect((await routedInput(marked, mapped)).model).toBe("sonnet");
    }, 30000);
  });

  it.each([
    ["usable winner", { CLAUDE_CODE_BEDROCK_SONNET_MODEL: "global.anthropic.claude-sonnet-4-6", ANTHROPIC_DEFAULT_SONNET_MODEL: "other-proxy-model" }, true],
    ["unusable winner and a usable later default", { CLAUDE_CODE_BEDROCK_SONNET_MODEL: "other-proxy-model", ANTHROPIC_DEFAULT_SONNET_MODEL: "global.anthropic.claude-sonnet-4-6" }, false],
    ["a Vertex mapping under the Bedrock flag", { ANTHROPIC_DEFAULT_SONNET_MODEL: "vertex_ai/claude-sonnet-4-6" }, false],
    ["a Bedrock mapping under a padded Vertex session model", { ANTHROPIC_MODEL: " vertex_ai/claude-opus-4-6 ", CLAUDE_CODE_USE_BEDROCK: "", ANTHROPIC_DEFAULT_SONNET_MODEL: "global.anthropic.claude-sonnet-4-6" }, false],
    ["a Vertex mapping under both flags", { CLAUDE_CODE_USE_VERTEX: "1", ANTHROPIC_DEFAULT_SONNET_MODEL: "vertex_ai/claude-sonnet-4-6" }, true],
    ["blank winner and a usable later default", { CLAUDE_CODE_BEDROCK_SONNET_MODEL: " ", ANTHROPIC_DEFAULT_SONNET_MODEL: "global.anthropic.claude-sonnet-4-6" }, true],
  ])("the first native mapping decides for a call without a model and for a use marker: %s", async (_label, mapping, set) => {
    const base = { OMC_ROUTING_FORCE_INHERIT: "true", CLAUDE_CODE_USE_BEDROCK: "1", ...mapping };
    const bare = await routedInput(agentInput(), { ...base, OMC_JEV_MODEL_ROUTING_ALL_AGENTS: "1" });
    expect(bare.model).toBe(set ? "sonnet" : undefined);
    const marked = agentInput({ prompt: "use sonnet\nFind why src/auth/session.test.ts fails intermittently and fix it." });
    const routed = await routedInput(marked, { ...base, OMC_JEV_MODEL_ROUTING_MARKER: "1" });
    expect(routed.model).toBe(set ? "sonnet" : undefined);
  }, 30000);

  it("a project definition without a model hides a user definition of the same name that names fable: the call is unpinned and asked", async () => {
    writeAgent(join(cwd, ".claude", "agents"), "shadowed-agent", "");
    writeAgent(join(cwd, "claude", "agents"), "shadowed-agent", "model: fable\n");
    const input = agentInput({ subagent_type: "shadowed-agent" });
    expect(await routedInput(input, { OMC_JEV_MODEL_ROUTING_ALL_AGENTS: "1" })).toEqual({
      ...input.tool_input,
      model: "sonnet",
      effort: "medium",
    });
    expect(requests).toHaveLength(1);
  }, 15000);

  it("a degraded Jev call leaves a call without a model as it was", async () => {
    status = 500;
    const routed = await routedInput(agentInput(), { OMC_JEV_MODEL_ROUTING_ALL_AGENTS: "1" });
    expect(requests).toHaveLength(1);
    expect(routed).toEqual(agentInput().tool_input);
  }, 15000);

  it("shadow mode asks, keeps the input, and logs no heuristic for a call without a model", async () => {
    const input = agentInput();
    const routed = await routedInput(input, { OMC_JEV: "model-routing", OMC_JEV_MODEL_ROUTING_ALL_AGENTS: "1" });
    expect(routed).toEqual(input.tool_input);
    await waitFor(
      () => {
        const entries = readFileSync(join(cwd, "jev-logs", "shadow.jsonl"), "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        const entry = entries.find((line) => line.point === "model-routing" && line.mode === "shadow");
        expect(entry).toBeDefined();
        expect(entry.heuristic).toBeNull();
        expect(entry.jev.choice).toBe("sonnet");
      },
      { timeout: 5000, interval: 25 },
    );
  }, 15000);
});
