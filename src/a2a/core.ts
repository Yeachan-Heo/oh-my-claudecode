/**
 * The production core of the A2A server: one isolated `claude -p` run per turn. The run reads only (Read, Grep, Glob), has no
 * MCP servers, and asks no question: it runs with dontAsk, so a tool it may not use is denied and listed in permission_denials.
 * A denial means the run needs an owner decision, so the task is input-required.
 *
 * The turns of one context of one peer share one claude session. The first turn creates it (--session-id) and a later turn
 * resumes it (--resume). The session is written to disk for that reason, so this run keeps session persistence on; the rest of
 * the isolation is the same as for the guard (claude-run.ts).
 */

import { createHash } from 'node:crypto';
import { ISOLATED_ARGS, runClaude } from './claude-run.js';
import type { A2aCore } from './server.js';

const CORE_TIMEOUT_MS = 300_000;

const CLAUDE_ARGS = [
  '-p',
  '--output-format',
  'json',
  '--tools',
  'Read,Grep,Glob',
  '--disallowedTools',
  'mcp__*',
  '--permission-mode',
  'dontAsk',
  '--max-turns',
  '5',
  ...ISOLATED_ARGS,
];

interface ClaudeJson {
  result?: unknown;
  is_error?: unknown;
  permission_denials?: unknown;
}

/** The claude session of one context of one peer: a UUID derived from both, so one peer cannot reach another peer's session. */
export function sessionIdFor(peer: string, contextId: string): string {
  const hex = createHash('sha256').update(`${peer}\n${contextId}`, 'utf8').digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** Runs `claude -p` for one turn with the message on stdin and returns its reply. A failed run throws. */
export function claudeCore(env: NodeJS.ProcessEnv = process.env): A2aCore {
  return async ({ text, contextId, peer, resume, cwd }) => {
    const session = sessionIdFor(peer, contextId);
    const sessionArgs = resume ? ['--resume', session] : ['--session-id', session];
    const { code, stdout } = await runClaude({
      args: [...CLAUDE_ARGS, ...sessionArgs],
      env,
      cwd,
      input: text,
      timeoutMs: CORE_TIMEOUT_MS,
    });
    if (code !== 0) throw new Error(`claude exited with ${code}`);
    let parsed: ClaudeJson;
    try {
      parsed = JSON.parse(stdout) as ClaudeJson;
    } catch {
      throw new Error('claude did not print JSON');
    }
    if (parsed.is_error === true || typeof parsed.result !== 'string') throw new Error('claude returned an error');
    const denials = Array.isArray(parsed.permission_denials) ? parsed.permission_denials.length : 0;
    return { text: parsed.result, inputRequired: denials > 0 };
  };
}
