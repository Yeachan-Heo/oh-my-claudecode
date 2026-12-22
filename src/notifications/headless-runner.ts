/**
 * Headless mode for a channel route: each event runs `claude --print` once. The first event of a route starts a session
 * with a random uuid and records it together with the directory it ran in; later events in that directory resume it.
 * Nobody answers a permission prompt in this mode, so prompts are refused. The run gets only the tools it is given:
 * no MCP servers and no user-level settings are loaded.
 */

import { execFile } from "child_process";
import { randomUUID } from "crypto";
import { existsSync, readFileSync } from "fs";
import { resolve } from "path";
import { atomicWriteJsonSync } from "../lib/atomic-write.js";

export const DEFAULT_ALLOWED_TOOLS: readonly string[] = ["Read", "Grep", "Glob"];

const CLAUDE_TIMEOUT_MS = 300_000;
const CLAUDE_MAX_BUFFER = 1024 * 1024;
const ERROR_DETAIL_LIMIT = 600;

export interface HeadlessRunOptions {
  /** Key of the route, for example `owner/repo#issue:12`. One session per key. */
  routeKey: string;
  prompt: string;
  /** Directory the run starts in. A session is resumed only from the directory it was started in. */
  cwd: string;
  /** JSON map of route key to the session the route resumes */
  sessionsFile: string;
  /** The Claude Code command: `claude` in production, a stub in tests */
  claudeCommand: string;
  /** Tools the run may use without asking. Widened only by configuration. */
  allowedTools?: readonly string[];
  /** Aborting kills the run. An aborted run records no session and forgets none. */
  signal?: AbortSignal;
}

export type HeadlessRunResult =
  | { ok: true; exitCode: 0; stdout: string }
  | { ok: false; aborted: true }
  | { ok: false; aborted: false; exitCode: number | null; error: string };

/** The session a route resumes, and the directory it was started in. */
interface SessionRecord {
  sessionId: string;
  cwd: string;
}

/**
 * Runs one event of a route. A new session gets a random uuid and is recorded once its run succeeds, so a failed
 * first run leaves no record and the next event starts over with a new uuid. A resumed session whose run fails is
 * forgotten too: the next event starts a new session instead of retrying one that may no longer exist.
 *
 * Throws before any run for an unreadable sessions file or a tool name that is empty or contains a comma.
 */
export function runHeadlessTurn(options: HeadlessRunOptions): Promise<HeadlessRunResult> {
  const tools = options.allowedTools ?? DEFAULT_ALLOWED_TOOLS;
  for (const tool of tools) {
    if (tool.length === 0 || tool.includes(",")) throw new Error(`headless runner: invalid tool name ${JSON.stringify(tool)}`);
  }

  const cwd = resolve(options.cwd);
  const sessions = readSessions(options.sessionsFile);
  const known = sessions[options.routeKey];
  const resumed = known?.cwd === cwd ? known : undefined;
  const sessionId = resumed?.sessionId ?? randomUUID();
  const sessionArgs = resumed ? ["--resume", sessionId] : ["--session-id", sessionId];

  const toolList = tools.join(",");
  const args = [
    "--print",
    "--tools",
    toolList,
    "--allowedTools",
    toolList,
    "--permission-mode",
    "dontAsk",
    "--permission-prompts",
    "none",
    "--strict-mcp-config",
    "--setting-sources",
    "project",
    ...sessionArgs,
    options.prompt,
  ];
  return new Promise((resolveRun) => {
    if (options.signal?.aborted) {
      resolveRun({ ok: false, aborted: true });
      return;
    }
    execFile(
      options.claudeCommand,
      args,
      { cwd, timeout: CLAUDE_TIMEOUT_MS, maxBuffer: CLAUDE_MAX_BUFFER, signal: options.signal },
      (error, stdout, stderr) => {
        if (!error) {
          if (resumed === undefined) {
            sessions[options.routeKey] = { sessionId, cwd };
            writeSessions(options.sessionsFile, sessions);
          }
          resolveRun({ ok: true, exitCode: 0, stdout: stdout.trim() });
          return;
        }
        if (options.signal?.aborted) {
          resolveRun({ ok: false, aborted: true });
          return;
        }
        if (resumed !== undefined) {
          delete sessions[options.routeKey];
          writeSessions(options.sessionsFile, sessions);
        }
        const detail = `${stderr || stdout || error.message}`.trim().slice(0, ERROR_DETAIL_LIMIT);
        resolveRun({
          ok: false,
          aborted: false,
          exitCode: typeof error.code === "number" ? error.code : null,
          error: detail,
        });
      },
    );
  });
}

/** A missing file holds no sessions. A file that cannot be parsed is an error: no session is started on its basis. */
function readSessions(path: string): Record<string, SessionRecord> {
  // No prototype: a route key such as "constructor" must read as missing, not as an inherited property.
  const sessions: Record<string, SessionRecord> = Object.create(null);
  if (!existsSync(path)) return sessions;
  const parsed: unknown = JSON.parse(readFileSync(path, "utf-8"));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`headless runner: ${path} is not an object`);
  }
  for (const [routeKey, record] of Object.entries(parsed)) {
    const { sessionId, cwd } = (record ?? {}) as Partial<SessionRecord>;
    if (typeof sessionId !== "string" || typeof cwd !== "string") {
      throw new Error(`headless runner: ${path} has no session for ${JSON.stringify(routeKey)}`);
    }
    sessions[routeKey] = { sessionId, cwd };
  }
  return sessions;
}

function writeSessions(path: string, sessions: Record<string, SessionRecord>): void {
  atomicWriteJsonSync(path, sessions);
}
