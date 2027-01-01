/**
 * Headless mode for a channel route: each event runs `claude --print` once. The first event of a route starts a session
 * with a random uuid and records it together with the directory it ran in; later events in that directory resume it.
 * Nobody answers a permission prompt in this mode, so prompts are refused. The run gets only the tools it is given:
 * no MCP servers and no user-level settings are loaded. File attachments are off, so an `@path` in a prompt is text.
 */

import { execFile } from "child_process";
import { randomUUID } from "crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { quoteForCmd } from "../cli/tmux-utils.js";
import { atomicWriteJsonSync } from "../lib/atomic-write.js";
import { killProcessTree } from "../platform/process-utils.js";

export const DEFAULT_ALLOWED_TOOLS: readonly string[] = ["Read", "Grep", "Glob"];

/** A tool as `--tools` names it: a plain name, with no pattern and no list separator. */
export const TOOL_NAME = /^[A-Za-z][A-Za-z0-9_]*$/;

/** Built-in tools that read files. They get one rule over the run directory, never a bare name. */
const FILE_READ_TOOLS: ReadonlySet<string> = new Set(["Read", "Grep", "Glob"]);
const RUN_DIRECTORY_READS = "Read(./**)";

/** The `--allowedTools` value: reads only inside the run directory, every other tool by its name. */
function permissionRules(tools: readonly string[]): string {
  return [...new Set(tools.map((tool) => (FILE_READ_TOOLS.has(tool) ? RUN_DIRECTORY_READS : tool)))].join(",");
}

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
  /** Directory the run starts in. A session is resumed only from the directory it was started in. */
  cwd: string;
  /** JSON map of route key to the session the route resumes */
  sessionsFile: string;
  /** The Claude Code command: `claude` in production, a stub in tests */
  claudeCommand: string;
  /**
   * Tools the run may use without asking, by name. Read, Grep and Glob read only inside `cwd`. An empty list gives the run
   * no tools, no MCP servers, no skills or commands and no user, project or local settings. Widened only by configuration.
   */
  allowedTools?: readonly string[];
  /**
   * Text appended to the system prompt of the run, for example the channel memory. Omitted when empty. On Windows the text
   * always goes in a file, which is removed after the run.
   */
  appendSystemPrompt?: string;
  /** Added to the environment of the run, over the inherited one. */
  env?: Record<string, string>;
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
 * If the record of a failed session cannot be removed, the promise rejects with both errors. A finished run whose session
 * cannot be recorded still gives its answer, with a warning.
 *
 * Throws before any run for an unreadable sessions file or a tool entry that is not a plain tool name: a pattern such as
 * Bash(git log:*) is refused, because `--tools` takes names only.
 */
export function runHeadlessTurn(options: HeadlessRunOptions): Promise<HeadlessRunResult> {
  const tools = options.allowedTools ?? DEFAULT_ALLOWED_TOOLS;
  for (const tool of tools) {
    if (!TOOL_NAME.test(tool)) throw new Error(`headless runner: invalid tool name ${JSON.stringify(tool)}`);
  }

  const cwd = resolve(options.cwd);
  const sessions = readSessions(options.sessionsFile);
  const known = sessions[options.routeKey];
  const resumed = known?.cwd === cwd ? known : undefined;
  const sessionId = resumed?.sessionId ?? randomUUID();
  const sessionArgs = resumed ? ["--resume", sessionId] : ["--session-id", sessionId];

  // An empty list means no tools: `--tools ""` disables the built-in tools. That flag does not reach MCP tools, so
  // `--disallowedTools` refuses those too. `--disable-slash-commands` keeps a prompt that starts with `/` from running a
  // skill or a command, and `--setting-sources ""` loads no settings file, so no hook and no instruction file reaches the run.
  const toolArgs =
    tools.length === 0
      ? ["--tools", "", "--disallowedTools", "mcp__*", "--disable-slash-commands"]
      : ["--tools", tools.join(","), "--allowedTools", permissionRules(tools)];
  // Windows: cmd.exe carries the arguments as one line and expands %NAME% in them, so an appended text always goes to a file
  // that the run reads with --append-system-prompt-file.
  const windows = process.platform === "win32";
  const appendInFile = windows && Boolean(options.appendSystemPrompt);
  return new Promise((resolveRun, rejectRun) => {
    if (options.signal?.aborted) {
      resolveRun({ ok: false, aborted: true });
      return;
    }
    // mkdtemp makes the directory 0700, so only this user can read the file. The directory is removed after the run ends,
    // on every outcome: the callback below runs only once the process has exited.
    const promptDir = appendInFile ? mkdtempSync(join(tmpdir(), "omc-headless-prompt-")) : undefined;
    const removePromptDir = (): void => {
      if (promptDir !== undefined) rmSync(promptDir, { recursive: true, force: true });
    };
    try {
      let systemArgs: string[] = [];
      if (promptDir !== undefined) {
        const promptFile = join(promptDir, "append-system-prompt.txt");
        writeFileSync(promptFile, options.appendSystemPrompt ?? "", { mode: 0o600 });
        systemArgs = ["--append-system-prompt-file", promptFile];
      } else if (options.appendSystemPrompt) {
        systemArgs = ["--append-system-prompt", options.appendSystemPrompt];
      }
      const args = [
        "--print",
        ...toolArgs,
        "--permission-mode",
        "dontAsk",
        "--permission-prompts",
        "none",
        "--strict-mcp-config",
        "--setting-sources",
        tools.length === 0 ? "" : "project",
        ...sessionArgs,
        ...systemArgs,
      ];
      // POSIX: the prompt is the last argument, after `--`, so a prompt that starts with a dash is text, never a flag. Windows: cmd.exe
      // starts claude (an npm install is a claude.cmd shim that only cmd.exe runs) with every argument quoted; the prompt goes over stdin.
      const invocation = windows
        ? {
            command: process.env.COMSPEC || "cmd.exe",
            args: ["/d", "/s", "/c", [options.claudeCommand, ...args].map(quoteForCmd).join(" ")],
            windowsVerbatimArguments: true,
          }
        : { command: options.claudeCommand, args: [...args, "--", options.prompt], windowsVerbatimArguments: false };
      // Windows: execFile's timeout, signal and maxBuffer would end only cmd.exe, and claude runs under it. There a limit, an output
      // over the buffer and an abort end the whole tree, once, through killProcessTree; the callback below runs after the tree has exited.
      let timedOut = false;
      let overflowed = false;
      let treeEnded = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const child = execFile(
        invocation.command,
        invocation.args,
        {
          cwd,
          ...(windows ? {} : { timeout: CLAUDE_TIMEOUT_MS, signal: options.signal }),
          maxBuffer: windows ? Number.POSITIVE_INFINITY : CLAUDE_MAX_BUFFER,
          windowsVerbatimArguments: invocation.windowsVerbatimArguments,
          // Without this an `@path` in the prompt would be attached as a file, whatever the tools allow.
          env: { ...process.env, ...options.env, CLAUDE_CODE_DISABLE_ATTACHMENTS: "1" },
        },
        (error, stdout, stderr) => {
          clearTimeout(timer);
          options.signal?.removeEventListener("abort", endTree);
          removePromptDir();
          if (!error && !overflowed) {
            if (resumed === undefined) {
              sessions[options.routeKey] = { sessionId, cwd };
              // An exception thrown in this callback would not reject the promise: it would end the whole channel process.
              try {
                writeSessions(options.sessionsFile, sessions);
              } catch (writeError) {
                // The answer is kept: a rejection would drop it and pay for the run again. The next event starts a new session.
                console.warn(`headless run finished; the session of ${options.routeKey} could not be recorded: ${messageOf(writeError)}`);
              }
            }
            resolveRun({ ok: true, exitCode: 0, stdout: stdout.trim() });
            return;
          }
          if (options.signal?.aborted) {
            resolveRun({ ok: false, aborted: true });
            return;
          }
          const detail = timedOut
            ? `claude run timed out after ${CLAUDE_TIMEOUT_MS} ms`
            : overflowed
              ? `claude run printed more than ${CLAUDE_MAX_BUFFER} bytes`
              : `${stderr || stdout || error?.message}`.trim().slice(0, ERROR_DETAIL_LIMIT);
          if (resumed !== undefined) {
            delete sessions[options.routeKey];
            try {
              writeSessions(options.sessionsFile, sessions);
            } catch (cleanupError) {
              rejectRun(new Error(`headless run failed: ${detail}; the session record of ${options.routeKey} could not be removed: ${messageOf(cleanupError)}`));
              return;
            }
          }
          resolveRun({
            ok: false,
            aborted: false,
            exitCode: !timedOut && !overflowed && typeof error?.code === "number" ? error.code : null,
            error: detail,
          });
        },
      );
      const endTree = (): void => {
        if (treeEnded || child.pid === undefined) return;
        treeEnded = true;
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", endTree);
        void killProcessTree(child.pid, "SIGKILL").then((ended) => {
          // taskkill failed: end the shell alone, as the only remaining way to stop the run. Its children may still hold the
          // output pipes, so both are destroyed first: the callback above runs only once the streams have closed.
          if (!ended) {
            child.stdout?.destroy();
            child.stderr?.destroy();
            child.kill();
          }
        });
      };
      if (windows) {
        timer = setTimeout(() => {
          timedOut = true;
          endTree();
        }, CLAUDE_TIMEOUT_MS);
        options.signal?.addEventListener("abort", endTree, { once: true });
        // The output is counted per stream, as execFile's maxBuffer counts it: over the limit the tree ends, once.
        for (const stream of [child.stdout, child.stderr]) {
          let bytes = 0;
          stream?.on("data", (chunk: string | Buffer) => {
            bytes += Buffer.byteLength(chunk);
            if (bytes > CLAUDE_MAX_BUFFER) {
              overflowed = true;
              endTree();
            }
          });
        }
        // A run that exits before it reads its stdin gives EPIPE here; its exit status reaches the callback above.
        child.stdin?.on("error", () => undefined);
        child.stdin?.end(options.prompt);
      }
    } catch (error) {
      removePromptDir();
      rejectRun(error);
    }
  });
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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
