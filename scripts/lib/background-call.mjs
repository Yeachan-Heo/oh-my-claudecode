/* global process */
// The one rule of which calls the background limit counts (scripts/lib/background-limit.mjs). The hooks import this file on every call, so it
// has no imports of its own and reads nothing but its arguments.
//  - A Bash or PowerShell call counts with run_in_background true.
//  - An Agent or Task call with run_in_background true counts; with false it does not.
//  - An Agent or Task call with no run_in_background counts as a background call, because the host starts a subagent in the background by
//    default. It does not count when the host has background tasks switched off (CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1), or when the call
//    comes from inside a subagent (its payload names an agent_id): such a call runs in the foreground, so its slot would stay with no task.
// Not counted: Monitor and SendMessage calls, an Agent or Task call with run_in_background false, and a foreground command that reaches its
// timeout and is moved to the background (it was not started with run_in_background). An Agent call with a `name` (a teammate) follows the
// same rule as any Agent call without the field, so it counts. A call refused after it took its reservation sends no PostToolUseFailure.
// PermissionDenied frees that reservation (check-queue-release.mjs, run with the PermissionDenied argument, calls the release that a failed call
// runs at PostToolUseFailure). That hook is registered for Bash, Monitor, PowerShell, Agent and Task, so every call this file counts reaches it.
// A refusal that sends no PermissionDenied holds its reservation for up to 60 seconds. A permission question that waits longer than 60 seconds
// lets that reservation expire, and the record written at PostToolUse still counts the call.

const DISABLE_VARIABLE = 'CLAUDE_CODE_DISABLE_BACKGROUND_TASKS';

/** True when the host has background tasks switched off with CLAUDE_CODE_DISABLE_BACKGROUND_TASKS (1 or true). */
export function backgroundTasksDisabled(env = process.env) {
  return ['1', 'true'].includes(String(env?.[DISABLE_VARIABLE] ?? '').trim().toLowerCase());
}

/** Whether a call of the tool, with this input and this hook payload, is one the background limit counts. */
export function isBackgroundCall(toolName, toolInput, payload, env = process.env) {
  if (!toolInput || typeof toolInput !== 'object') return false;
  if (toolName === 'Bash' || toolName === 'PowerShell') return toolInput.run_in_background === true;
  if (toolName !== 'Agent' && toolName !== 'Task') return false;
  if (toolInput.run_in_background === true) return true;
  if (toolInput.run_in_background === false) return false;
  const insideSubagent = typeof payload?.agent_id === 'string' && payload.agent_id !== '';
  return !insideSubagent && !backgroundTasksDisabled(env);
}
