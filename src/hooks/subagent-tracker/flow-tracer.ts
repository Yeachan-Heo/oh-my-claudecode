/**
 * Flow Tracer - Recording helpers for hook, keyword, skill, and mode events
 *
 * Extends the session replay infrastructure with orchestrator-level events
 * for the /trace feature. All functions are best-effort (never throw).
 */

import { appendReplayEvent } from './session-replay.js';

/**
 * Record a hook fire event.
 *
 * @deprecated No code in OMC calls this. Removed in the next major release; see docs/MIGRATION.md.
 */
export function recordHookFire(
  directory: string,
  sessionId: string,
  hookName: string,
  hookEvent: string
): void {
  appendReplayEvent(directory, sessionId, {
    agent: 'system',
    event: 'hook_fire',
    hook: hookName,
    hook_event: hookEvent,
  });
}

/**
 * Record a hook result event with timing and context info.
 *
 * @deprecated No code in OMC calls this. Removed in the next major release; see docs/MIGRATION.md.
 */
export function recordHookResult(
  directory: string,
  sessionId: string,
  hookName: string,
  hookEvent: string,
  durationMs: number,
  contextInjected: boolean,
  contextLength?: number
): void {
  appendReplayEvent(directory, sessionId, {
    agent: 'system',
    event: 'hook_result',
    hook: hookName,
    hook_event: hookEvent,
    duration_ms: durationMs,
    context_injected: contextInjected,
    context_length: contextLength,
  });
}

/**
 * Record a keyword detection event
 */
export function recordKeywordDetected(
  directory: string,
  sessionId: string,
  keyword: string
): void {
  appendReplayEvent(directory, sessionId, {
    agent: 'system',
    event: 'keyword_detected',
    keyword,
  });
}

/**
 * Record a skill activation event
 */
export function recordSkillActivated(
  directory: string,
  sessionId: string,
  skillName: string,
  source: string
): void {
  appendReplayEvent(directory, sessionId, {
    agent: 'system',
    event: 'skill_activated',
    skill_name: skillName,
    skill_source: source,
  });
}

/**
 * Record a skill invocation event (via Skill tool call)
 */
export function recordSkillInvoked(
  directory: string,
  sessionId: string,
  skillName: string
): void {
  appendReplayEvent(directory, sessionId, {
    agent: 'system',
    event: 'skill_invoked',
    skill_name: skillName,
  });
}

/**
 * Record a failed tool call (tool_error event). errorClass comes from scripts/lib/tool-error-class.mjs,
 * shellClass is the shell-checks subclass of a Bash or PowerShell error, when there is one.
 */
export function recordToolError(
  directory: string,
  sessionId: string,
  tool: string,
  errorClass: string,
  errorExcerpt: string,
  shellClass?: string
): void {
  appendReplayEvent(directory, sessionId, {
    agent: 'system',
    event: 'tool_error',
    tool,
    error_class: errorClass,
    error_excerpt: errorExcerpt,
    shell_class: shellClass,
  });
}

/**
 * Record a mode change event
 */
export function recordModeChange(
  directory: string,
  sessionId: string,
  fromMode: string,
  toMode: string
): void {
  appendReplayEvent(directory, sessionId, {
    agent: 'system',
    event: 'mode_change',
    mode_from: fromMode,
    mode_to: toMode,
  });
}
