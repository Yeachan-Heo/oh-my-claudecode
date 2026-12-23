import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

// The real stdio server, run through tsx: the test sees what the server does at startup and on a tool call.
const SERVER = fileURLToPath(new URL("../mcp/standalone-server.ts", import.meta.url));
// The server starts in a temporary directory, where a bare `tsx` does not resolve: the loader is an absolute URL from the repo.
const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const TSX_LOADER = pathToFileURL(createRequire(join(REPO_ROOT, "package.json")).resolve("tsx/esm")).href;
const REQUEST_TIMEOUT_MS = 60_000;
const TEST_TIMEOUT_MS = 150_000;

interface Reply {
  id?: number;
  result?: { content?: { type: string; text: string }[] };
  error?: unknown;
}

interface Server {
  request(id: number, method: string, params?: unknown): Promise<Reply>;
  notify(method: string): void;
  stop(): void;
}

const directories: string[] = [];
const servers: Server[] = [];

function startServer(env: NodeJS.ProcessEnv, cwd: string): Server {
  const child: ChildProcessWithoutNullStreams = spawn(process.execPath, ["--import", TSX_LOADER, SERVER], {
    cwd,
    env,
    stdio: "pipe",
  });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const pending = new Map<number, (reply: Reply) => void>();
  createInterface({ input: child.stdout }).on("line", (line) => {
    let reply: Reply;
    try {
      reply = JSON.parse(line) as Reply;
    } catch {
      return;
    }
    if (typeof reply.id === "number") pending.get(reply.id)?.(reply);
  });
  const server: Server = {
    request(id, method, params) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      return new Promise<Reply>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`no reply to ${method}; stderr: ${stderr}`));
        }, REQUEST_TIMEOUT_MS);
        pending.set(id, (reply) => {
          clearTimeout(timer);
          pending.delete(id);
          resolve(reply);
        });
      });
    },
    notify(method) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method })}\n`);
    },
    stop() {
      child.kill();
    },
  };
  servers.push(server);
  return server;
}

/** A config dir whose helper appends one line to `counter` on every run and provides a telegram token. */
function sandbox(): { cwd: string; configDir: string; counter: string } {
  const root = mkdtempSync(join(tmpdir(), "omc-mcp-secrets-"));
  directories.push(root);
  const cwd = join(root, "repo");
  const configDir = join(root, "claude");
  mkdirSync(cwd);
  mkdirSync(configDir);
  const counter = join(root, "runs.txt");
  const helper = join(root, "helper.cjs");
  writeFileSync(
    helper,
    `require("node:fs").appendFileSync(${JSON.stringify(counter)}, "run\\n");\n` +
      `process.stdout.write("OMC_TELEGRAM_BOT_TOKEN=helpertok\\n");\n`,
  );
  writeFileSync(join(configDir, ".omc-config.json"), JSON.stringify({ secrets: { command: [process.execPath, helper] } }));
  return { cwd, configDir, counter };
}

function serverEnv(configDir: string, tools: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    CLAUDE_CONFIG_DIR: configDir,
    OMC_SECRETS_HELPER: "1",
    OMC_ENABLE_TOOLS: tools,
    OMC_DISABLE_TOOLS: "",
    OMC_TELEGRAM_CHAT_ID: "1",
    OMC_TELEGRAM_BOT_TOKEN: "",
    OMC_TELEGRAM_NOTIFIER_BOT_TOKEN: "",
  };
}

function runs(counter: string): number {
  return existsSync(counter) ? readFileSync(counter, "utf8").split("\n").filter(Boolean).length : 0;
}

const INITIALIZE = {
  protocolVersion: "2025-03-26",
  capabilities: {},
  clientInfo: { name: "omc-test", version: "0.0.0" },
};

describe("standalone MCP server and the secrets helper", () => {
  afterEach(() => {
    for (const server of servers.splice(0)) server.stop();
    for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it(
    "does not run the secrets helper at startup when the telegram group is off",
    async () => {
      const box = sandbox();
      const server = startServer(serverEnv(box.configDir, ""), box.cwd);
      const reply = await server.request(1, "initialize", INITIALIZE);
      expect(reply.result).toBeDefined();
      expect(runs(box.counter)).toBe(0);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "gives the helper's telegram token to telegram_send_file when the telegram group is on",
    async () => {
      const box = sandbox();
      const server = startServer(serverEnv(box.configDir, "telegram"), box.cwd);
      await server.request(1, "initialize", INITIALIZE);
      server.notify("notifications/initialized");
      const reply = await server.request(2, "tools/call", {
        name: "telegram_send_file",
        arguments: { path: ".env" },
      });
      const text = reply.result?.content?.[0]?.text ?? "";
      // Without a token the tool stops at the configuration check. With the helper's token it reaches the file check,
      // which refuses a .env file before anything is sent.
      expect(text).not.toContain("Telegram is not configured");
      expect(text).toContain("File refused");
      expect(runs(box.counter)).toBe(1);
    },
    TEST_TIMEOUT_MS,
  );
});
