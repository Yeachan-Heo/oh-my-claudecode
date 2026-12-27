/**
 * Session-id resolution for multi-repo workspaces (Wave A).
 *
 * Two callers consume this:
 *  - CLI commands (autopilot, ralph, ultragoal, etc.) running in a
 *    shell where the only signal is the `OMC_SESSION_ID` env var.
 *  - Hooks (session-start, post-tool-use-failure, etc.) running with a
 *    `data.session_id` payload from Claude Code.
 *
 * Precedence is INTENTIONALLY asymmetric:
 *  - In CLI contexts the env var is authoritative — the user controls it
 *    explicitly per-shell, and a stale payload from a previous run must not
 *    override the active terminal's intent.
 *  - In hook contexts the payload is authoritative — Claude Code is the
 *    source of truth for the current session, and the env var may belong to
 *    a different shell.
 *
 * Skill docs (Wave C) must document this asymmetry verbatim.
 */

export type SessionIdContext = 'cli' | 'hook';

export interface ResolveSessionIdInput {
  context: SessionIdContext;
  hookPayload?: { session_id?: string } | null;
}

function readEnv(): string | undefined {
  const value = process.env.OMC_SESSION_ID;
  return value && value.trim() ? value.trim() : undefined;
}

function readPayload(payload: ResolveSessionIdInput['hookPayload']): string | undefined {
  if (!payload || typeof payload !== 'object') return undefined;
  const value = payload.session_id;
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/**
 * Resolve the active session id given the caller's context. Returns undefined
 * when neither source supplies a value (back-compat legacy mode — caller
 * should fall back to global state path).
 */
export function resolveSessionId(input: ResolveSessionIdInput): string | undefined {
  const env = readEnv();
  const payload = readPayload(input.hookPayload);
  if (input.context === 'cli') {
    return env ?? payload;
  }
  // hook
  return payload ?? env;
}

// The session variables Claude Code sets in a Bash command, in the order src/hud/stdin.ts reads them. The three names carry
// the same value; CLAUDE_CODE_SESSION_ID is the one the host sets in Bash commands.
const HOST_BASH_SESSION_ENV_VARS = ['CLAUDE_SESSION_ID', 'CLAUDECODE_SESSION_ID', 'CLAUDE_CODE_SESSION_ID'] as const;
const SESSION_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/;

/**
 * The session of the Claude Code host that runs this CLI command, for a command without OMC_SESSION_ID. A value that fails
 * the session id pattern is skipped. Only the ultragoal plan record and the team leader's session owner (resolveLeaderClaudeSessionId in src/team/runtime-v2.ts) use it:
 * resolveSessionId keeps its CLI precedence.
 */
export function resolveHostBashSessionId(): string | undefined {
  for (const name of HOST_BASH_SESSION_ENV_VARS) {
    const value = process.env[name]?.trim();
    if (value && SESSION_ID_PATTERN.test(value)) return value;
  }
  return undefined;
}
