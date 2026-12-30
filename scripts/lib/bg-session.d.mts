/** Types of the background session helpers (scripts/lib/bg-session.mjs), used by the session coordinator. */

export interface TrustResult {
  verdict: 'trusted' | 'untrusted' | 'unknown';
  reason?: string;
  trustedAt?: string;
  configFile?: string;
}

/** Trust of a directory for a background session. Only `untrusted` refuses a start. */
export function checkTrust(dir: string, env?: NodeJS.ProcessEnv): TrustResult;

/** Start directory: the argument, then CLAUDE_PROJECT_DIR, then the working directory of CLAUDE_PID (Linux), then the process directory. */
export function resolveStartDir(options?: { cwdArg?: string; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform }): { dir: string; source: string };

/** A new settings file path under dir, unique per call. */
export function settingsPathFor(options: { dir: string; name: string }): string;

export interface WriteSettingsOptions {
  name?: string;
  role?: string;
  coordinator?: string;
  noAdvisor?: boolean;
  extraEnv?: Record<string, string>;
  hooks?: Record<string, unknown>;
  /** Written only when given: false keeps the hooks on even when the user's settings switch them off. */
  disableAllHooks?: boolean;
  model?: string;
  permissions?: Record<string, unknown>;
  /** The classifier environment of the session (`autoMode.environment`); written last, absent when not given. */
  autoMode?: { environment: string[] };
}

/** Writes a settings file (mode 0600, never overwrites) and returns its path. */
export function writeSettings(path: string, options: WriteSettingsOptions): string;

export function quote(argument: string): string;

export const BACKGROUND_ID_PATTERN: RegExp;

/** The short id of the `backgrounded · <id>` line, or null. */
export function parseBackgroundId(output: string): string | null;

export interface BackgroundCommandResult {
  status: number | null;
  error: Error | null;
  output: string;
  id: string | null;
}

/** Runs the starter with argv; stdout and stderr come back together in output. */
export function runBackgroundCommand(options: { starter: string; argv: string[]; cwd: string; env: NodeJS.ProcessEnv; timeout?: number; maxBuffer?: number }): BackgroundCommandResult;

export interface StartBackgroundOptions {
  starter: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  name: string;
  prompt: string;
  settingsFile?: string;
  permissionMode?: string;
  model?: string;
  effort?: string;
  /** true starts in a generated worktree; a string names it. */
  worktree?: string | true;
}

/** Starts a background session with `--bg --name`. */
export function startBackgroundSession(options: StartBackgroundOptions): BackgroundCommandResult;

export interface ResumeBackgroundOptions {
  starter: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  sessionId: string;
  prompt: string;
  settingsFile?: string;
}

/** Sends a new turn to a background session with `--bg --resume <full id>`. */
export function resumeBackgroundSession(options: ResumeBackgroundOptions): BackgroundCommandResult;
