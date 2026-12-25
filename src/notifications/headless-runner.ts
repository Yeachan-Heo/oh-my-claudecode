/**
 * Headless mode for a channel route: each event runs `claude --print` once, in one session per route. The first event
 * of a route starts its session with a uuid derived from the route key; later events resume it. Nobody answers a
 * permission prompt in this mode, so prompts are refused, and the run may use only the read-only tools unless the
 * configuration widens the list.
 */

import { execFile } from "child_process";
import { createHash } from "crypto";
import { existsSync, readFileSync } from "fs";
import { atomicWriteJsonSync } from "../lib/atomic-write.js";

export const DEFAULT_ALLOWED_TOOLS: readonly string[] = ["Read", "Grep", "Glob"];

/**
 * Provider credentials, endpoints and model names a `claude` run needs when it is not logged in with OAuth. They are kept out of the
 * daemon environment (see takeProviderAuthEnv) and given to the runs only.
 */
export const PROVIDER_AUTH_ENV: readonly string[] = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_BEDROCK_BASE_URL",
  "ANTHROPIC_CUSTOM_HEADERS",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_FOUNDRY_API_KEY",
  "ANTHROPIC_FOUNDRY_RESOURCE",
  "ANTHROPIC_MODEL",
  "ANTHROPIC_VERTEX_BASE_URL",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_USE_VERTEX",
  "ANTHROPIC_VERTEX_PROJECT_ID",
  "CLOUD_ML_REGION",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_BEARER_TOKEN_BEDROCK",
  "AWS_PROFILE",
  "AWS_REGION",
  "AWS_DEFAULT_REGION",
];

const CLAUDE_TIMEOUT_MS = 300_000;
const CLAUDE_MAX_BUFFER = 1024 * 1024;
const ERROR_DETAIL_LIMIT = 600;

export interface HeadlessRunOptions {
  /** Key of the route, for example `owner/repo#issue:12`. One session per key. */
  routeKey: string;
  prompt: string;
  cwd: string;
  /** JSON map of route key to session id for the routes whose session was started */
  sessionsFile: string;
  /** The Claude Code command: `claude` in production, a stub in tests */
  claudeCommand: string;
  /** Tools the run may use without asking. An empty list gives the run no tools, no MCP servers, no skills or commands and no user settings. Widened only by configuration. */
  allowedTools?: readonly string[];
  /** Text appended to the system prompt of the run, for example the channel memory. Omitted when empty. */
  appendSystemPrompt?: string;
  /** Added to the environment of the run, over the inherited one. */
  env?: Record<string, string>;
}

export type HeadlessRunResult =
  | { ok: true; exitCode: 0; stdout: string }
  | { ok: false; exitCode: number | null; error: string };

const ROUTE_NAMESPACE = "omc-channel-route";

/** A uuid derived from the route key, so the same route always names the same session. */
export function routeSessionId(routeKey: string): string {
  const bytes = Buffer.from(createHash("sha256").update(`${ROUTE_NAMESPACE}\0${routeKey}`).digest().subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Runs one event of a route. The session is recorded before the run, so a run that stops midway leaves the next
 * event resuming it. A first run that fails leaves no record, because that session never started.
 *
 * Throws before any run for an unreadable sessions file or a tool name that is empty or contains a comma.
 */
export function runHeadlessTurn(options: HeadlessRunOptions): Promise<HeadlessRunResult> {
  const tools = options.allowedTools ?? DEFAULT_ALLOWED_TOOLS;
  for (const tool of tools) {
    if (tool.length === 0 || tool.includes(",")) throw new Error(`headless runner: invalid tool name ${JSON.stringify(tool)}`);
  }

  const sessions = readSessions(options.sessionsFile);
  const known = sessions[options.routeKey];
  const sessionId = known ?? routeSessionId(options.routeKey);
  const sessionArgs = known === undefined ? ["--session-id", sessionId] : ["--resume", sessionId];
  if (known === undefined) {
    sessions[options.routeKey] = sessionId;
    writeSessions(options.sessionsFile, sessions);
  }

  // An empty list means no tools: `--tools ""` disables the built-in tools, which `--allowedTools` cannot express. The
  // flag does not reach MCP tools: `--strict-mcp-config` starts no server from the settings, and `--disallowedTools`
  // refuses the MCP tools of any server that is still loaded. `--disable-slash-commands` keeps a prompt that starts with
  // `/` from running a skill or a command, and `--setting-sources ""` loads no settings file of the user, the project or
  // the local level, so no hook and no instruction file of those levels reaches the run.
  const toolArgs =
    tools.length === 0
      ? [
          "--tools",
          "",
          "--strict-mcp-config",
          "--disallowedTools",
          "mcp__*",
          "--disable-slash-commands",
          "--setting-sources",
          "",
        ]
      : ["--allowedTools", tools.join(",")];
  const systemArgs = options.appendSystemPrompt ? ["--append-system-prompt", options.appendSystemPrompt] : [];
  // "--" ends the options: a prompt that starts with a dash is text, never a flag of the run.
  const args = [
    "--print",
    "--permission-prompts",
    "none",
    ...toolArgs,
    ...sessionArgs,
    ...systemArgs,
    "--",
    options.prompt,
  ];
  return new Promise((resolve) => {
    execFile(
      options.claudeCommand,
      args,
      { cwd: options.cwd, env: { ...process.env, ...options.env }, timeout: CLAUDE_TIMEOUT_MS, maxBuffer: CLAUDE_MAX_BUFFER },
      (error, stdout, stderr) => {
        let forgetError: unknown;
        if (error && known === undefined) {
          try {
            forgetSession(options.sessionsFile, options.routeKey, sessionId);
          } catch (caught) {
            forgetError = caught;
          }
        }
        if (!error) {
          resolve({ ok: true, exitCode: 0, stdout: stdout.trim() });
          return;
        }
        const detail = `${stderr || stdout || error.message}`.trim();
        const withForget = forgetError === undefined ? detail : `${detail}\n${String(forgetError)}`;
        resolve({
          ok: false,
          exitCode: typeof error.code === "number" ? error.code : null,
          error: withForget.slice(0, ERROR_DETAIL_LIMIT),
        });
      },
    );
  });
}

/** A missing file holds no sessions. A file that cannot be parsed is an error: no session is started on its basis. */
function readSessions(path: string): Record<string, string> {
  // No prototype: a route key such as "constructor" must read as missing, not as an inherited property.
  const sessions: Record<string, string> = Object.create(null);
  if (!existsSync(path)) return sessions;
  const parsed: unknown = JSON.parse(readFileSync(path, "utf-8"));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`headless runner: ${path} is not an object`);
  }
  for (const [routeKey, sessionId] of Object.entries(parsed)) {
    if (typeof sessionId !== "string") throw new Error(`headless runner: ${path} has no session id for ${JSON.stringify(routeKey)}`);
    sessions[routeKey] = sessionId;
  }
  return sessions;
}

function writeSessions(path: string, sessions: Record<string, string>): void {
  atomicWriteJsonSync(path, sessions);
}

/**
 * Drops the record of a session that never started. The file is read again first, so records that other runs wrote
 * since this run started are kept.
 */
function forgetSession(path: string, routeKey: string, sessionId: string): void {
  const sessions = readSessions(path);
  if (sessions[routeKey] !== sessionId) return;
  delete sessions[routeKey];
  writeSessions(path, sessions);
}

/**
 * Moves the provider credentials out of `env` and returns them. The daemon calls it once at start, so its other child
 * processes do not inherit them; the persona runs get them through HeadlessRunOptions.env.
 */
export function takeProviderAuthEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const taken: Record<string, string> = {};
  for (const key of PROVIDER_AUTH_ENV) {
    const value = env[key];
    if (value === undefined) continue;
    taken[key] = value;
    delete env[key];
  }
  return taken;
}
