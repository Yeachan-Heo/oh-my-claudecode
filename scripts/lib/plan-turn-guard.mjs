/**
 * Plan-mode turn guard (opt-in, OMC_PLAN_TURN_GUARD=1).
 *
 * A turn of a plan-mode main thread should end with a question through AskUserQuestion or with a plan
 * through ExitPlanMode. The session keeps one state file, state/sessions/<session>/plan-turn.json, for the
 * latest prompt:
 *   { prompt_id, prompt_is_question, last_tool, blocks }
 * prompt_is_question is set by UserPromptSubmit (keyword-detector.mjs), last_tool by every main-thread
 * PreToolUse call in plan mode (pre-tool-enforcer.mjs), and blocks counts the Stop blocks of that prompt
 * (workflow-drift-guard.mjs). A new prompt replaces the file. Every function fails open: any error leaves
 * the hook as it is without the guard.
 */

import { atomicWriteFileSync } from './atomic-write.mjs';
import { readRegularFile } from './regular-file.mjs';
import { resolveSessionStatePathsForHook } from './state-root.mjs';

const STATE_NAME = 'plan-turn';
const STATE_FILE = 'plan-turn.json';
const SESSION_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/;
const MAX_BLOCKS_PER_PROMPT = 2;
const TURN_END_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode']);

export function planTurnGuardEnabled(env = process.env) {
  return env.OMC_PLAN_TURN_GUARD === '1';
}

async function statePathOf(data) {
  const sessionId = data.session_id ?? data.sessionId;
  if (typeof sessionId !== 'string' || !SESSION_ID_PATTERN.test(sessionId)) return '';
  const directory = data.cwd || data.directory || process.cwd();
  const { writePath } = await resolveSessionStatePathsForHook(directory, STATE_NAME, sessionId, { fileName: STATE_FILE });
  return writePath || '';
}

function parseState(text) {
  const state = JSON.parse(text);
  if (!state || typeof state !== 'object'
    || typeof state.prompt_id !== 'string'
    || typeof state.prompt_is_question !== 'boolean'
    || typeof state.last_tool !== 'string'
    || !Number.isInteger(state.blocks) || state.blocks < 0) {
    return null;
  }
  return state;
}

function writeState(path, state) {
  atomicWriteFileSync(path, JSON.stringify(state, null, 2));
}

/** UserPromptSubmit: the prompt replaces the state; the question flag is set from the prompt text. */
export async function recordPromptShape(data) {
  if (!planTurnGuardEnabled()) return;
  try {
    const promptId = data.prompt_id;
    if (typeof promptId !== 'string' || promptId === '') return;
    const path = await statePathOf(data);
    if (!path) return;
    const prompt = typeof data.prompt === 'string' ? data.prompt : '';
    writeState(path, { prompt_id: promptId, prompt_is_question: prompt.trim().endsWith('?'), last_tool: '', blocks: 0 });
  } catch {
    // Fail open: the guard never breaks the hook.
  }
}

/** PreToolUse in plan mode on the main thread: the call is the last tool of the turn when the prompt matches. */
export async function recordTurnTool(data) {
  if (!planTurnGuardEnabled() || data.permission_mode !== 'plan') return;
  if (data.agent_id || data.agentId) return;
  try {
    const toolName = data.tool_name ?? data.toolName;
    if (typeof toolName !== 'string' || toolName === '') return;
    const path = await statePathOf(data);
    if (!path) return;
    const state = parseState(readRegularFile(path));
    if (!state || state.prompt_id !== data.prompt_id) return;
    writeState(path, { ...state, last_tool: toolName });
  } catch {
    // Fail open: a missing or unreadable state leaves the turn unrecorded.
  }
}

/** The state of the prompt of a Stop input, or null when the guard is off or no state exists. */
export async function readPlanTurnState(input) {
  if (!planTurnGuardEnabled()) return null;
  try {
    const path = await statePathOf(input);
    if (!path) return null;
    return parseState(readRegularFile(path));
  } catch {
    return null;
  }
}

/** True when a plan-mode Stop must be blocked: the prompt is not a question, no turn-ending tool ran, and the prompt has blocks left. */
export function shouldBlockPlanTurn(input, state) {
  if (!state || input.permission_mode !== 'plan') return false;
  if (typeof input.prompt_id !== 'string' || state.prompt_id !== input.prompt_id) return false;
  if (state.prompt_is_question || TURN_END_TOOLS.has(state.last_tool)) return false;
  return state.blocks < MAX_BLOCKS_PER_PROMPT;
}

/** Counts a block before it is issued. Returns false when the count could not be saved, and then the Stop is not blocked. */
export async function recordPlanTurnBlock(input, state) {
  try {
    const path = await statePathOf(input);
    if (!path) return false;
    writeState(path, { ...state, blocks: state.blocks + 1 });
    return true;
  } catch {
    return false;
  }
}
