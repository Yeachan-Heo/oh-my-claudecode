/**
 * The checkpoint and rewind tools (OMC_CHECKPOINT=1; off by default).
 *
 * `checkpoint {goal}` opens an exploration; `rewind {report}` closes it, and the exploration since the checkpoint is collapsed
 * into the report when the turn ends (hooks/jev-compaction.mjs asks the host for that compaction). While a checkpoint is open,
 * the Stop hook (scripts/persistent-mode.mjs) holds the turn and the UserPromptSubmit hook (scripts/skill-injector.mjs) reminds
 * the model of it; both read the copy of the state that checkpointFileIn names.
 *
 * Behaviour and messages follow oh-my-pi docs/tools/checkpoint.md (MIT).
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { resolveOmcStateRoot } from './state-root.mjs';

export const CHECKPOINT_TOOL = 'mcp__oh-my-claudecode__checkpoint';
export const REWIND_TOOL = 'mcp__oh-my-claudecode__rewind';
const SWITCH = 'OMC_CHECKPOINT';
export const STOP_BLOCK_LIMIT = 3;
const STOP_REASON = 'You are in an active checkpoint. You MUST call rewind with your investigation findings before yielding.';
const REMINDER = '[checkpoint] A checkpoint is active: finish the exploration, then call rewind with your findings.';

const safeName = (sessionId) => String(sessionId).replace(/[^A-Za-z0-9_-]/g, '_');
const storeKey = (sessionId) => `checkpoint-${safeName(sessionId)}`;

/** The copy of the state the hooks read: `<state dir>/checkpoint-<session>.json`. */
export function checkpointFilePath(stateDir, sessionId) {
  return join(stateDir, `checkpoint-${safeName(sessionId)}.json`);
}

/** The copy of the state of a session, in the state directory of the project. */
export async function checkpointFileIn(directory, sessionId) {
  return checkpointFilePath(join(await resolveOmcStateRoot(directory), 'state'), sessionId);
}

const text = (value) => ({ content: [{ type: 'text', text: value }] });
const fail = (value) => ({ content: [{ type: 'text', text: value }], isError: true });
const argOf = (e, name) => (typeof e?.[name] === 'string' ? e[name].trim() : '');
const switchOn = async ($) => (await $.env.get(SWITCH)) === '1';

async function saveState($, sessionId, state) {
  await $.store.set(storeKey(sessionId), state);
  await $.fs.write(await checkpointFileIn(await $.session.cwd(), sessionId), JSON.stringify(state));
}

export async function clearState($, sessionId) {
  await $.store.delete(storeKey(sessionId));
  try {
    await $.fs.remove(await checkpointFileIn(await $.session.cwd(), sessionId));
  } catch {
    // the copy is gone already
  }
}

/** Registers the two tools when the switch is on. Returns whether they are registered. */
export async function registerCheckpointTools($) {
  if (!(await switchOn($))) return false;
  await $.tool.register({
    name: CHECKPOINT_TOOL,
    description: 'Start a checkpoint: explore freely, then call rewind with the findings to collapse the exploration.',
    inputSchema: { type: 'object', properties: { goal: { type: 'string', description: 'What the exploration is for.' } }, required: ['goal'] },
  });
  await $.tool.register({
    name: REWIND_TOOL,
    description: 'Close the active checkpoint. The exploration since it is collapsed into this report when the turn ends.',
    inputSchema: { type: 'object', properties: { report: { type: 'string', description: 'The findings of the exploration.' } }, required: ['report'] },
  });
  return true;
}

/** tool.call of the checkpoint tool. Without the switch the call passes on. */
export async function checkpointCall($, e, next) {
  if (!(await switchOn($))) return next(e);
  const goal = argOf(e, 'goal');
  if (!goal) return fail('checkpoint needs a goal.');
  const sessionId = await $.session.id();
  if (await $.store.get(storeKey(sessionId))) return fail('Checkpoint already active.');
  await saveState($, sessionId, { goal, startedAt: new Date().toISOString() });
  return text(`Checkpoint: ${goal}\nFinish exploration and formulate findings.`);
}

/** tool.call of the rewind tool. Without the switch the call passes on. */
export async function rewindCall($, e, next) {
  if (!(await switchOn($))) return next(e);
  const report = argOf(e, 'report');
  if (!report) return fail('rewind needs a report.');
  const sessionId = await $.session.id();
  const state = await $.store.get(storeKey(sessionId));
  if (!state) return fail('No active checkpoint.');
  if (state.pendingRewind !== undefined) return fail('Rewind already accepted for this checkpoint.');
  await saveState($, sessionId, { ...state, pendingRewind: report });
  return text('Rewind accepted. The exploration since the checkpoint will be collapsed into this report when the turn ends.');
}

// The copy of the state of an open checkpoint: the state while no rewind is accepted for it; undefined otherwise or when the copy is unreadable.
function openState(path) {
  let state;
  try {
    state = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
  return state && typeof state === 'object' && state.pendingRewind === undefined ? state : undefined;
}

/**
 * The reason the Stop hook gives while a checkpoint is open: the turn is held up to STOP_BLOCK_LIMIT times per checkpoint, the count
 * being kept in the copy. Undefined when nothing holds the turn (no open checkpoint, or the count is used up, or the copy cannot be written).
 */
export function checkpointStopReason(path) {
  const state = openState(path);
  if (!state) return undefined;
  const blocks = Number.isInteger(state.blocks) ? state.blocks : 0;
  if (blocks >= STOP_BLOCK_LIMIT) return undefined;
  try {
    writeFileSync(path, JSON.stringify({ ...state, blocks: blocks + 1 }));
  } catch {
    return undefined;
  }
  return STOP_REASON;
}

/** The line the UserPromptSubmit hook adds while a checkpoint is open; empty otherwise. */
export function checkpointReminder(path) {
  return openState(path) ? REMINDER : '';
}

/**
 * The goal of the checkpoint that is still open in the rows: its result is no error, it does not carry a collapsed report, and no rewind
 * call follows it. Undefined when there is none.
 */
export function openCheckpoint(messages) {
  const checkpoint = lastCall(messages, CHECKPOINT_TOOL);
  if (!checkpoint) return undefined;
  const at = resultAt(messages, checkpoint.id, checkpoint.at, messages.length);
  if (at === -1) return undefined;
  const answer = resultOf(messages[at], checkpoint.id);
  if (answer.isError || (answer.text ?? '').includes(REPORT_PREFIX)) return undefined;
  if (lastCall(messages, REWIND_TOOL, checkpoint.at + 1)) return undefined;
  const goal = typeof checkpoint.input?.goal === 'string' ? checkpoint.input.goal.trim() : '';
  return goal ? { goal } : undefined;
}

/**
 * session.start: an open checkpoint of the conversation is restored from its rows, so `--resume` keeps it; a checkpoint that is no longer
 * open in the rows is cleared.
 */
export async function restoreCheckpoint($) {
  const messages = await $.session.messages();
  if (!Array.isArray(messages)) return;
  const sessionId = await $.session.id();
  const open = openCheckpoint(messages);
  if (open) await saveState($, sessionId, { goal: open.goal, startedAt: new Date().toISOString() });
  else if (await $.store.get(storeKey(sessionId))) await clearState($, sessionId);
}

/** Whether a rewind is accepted and waits for its collapse. */
export async function rewindDue($) {
  const state = await $.store.get(storeKey(await $.session.id()));
  return state?.pendingRewind !== undefined;
}

const callsOf = (m, tool) => (m.role === 'assistant' ? (m.toolUses ?? []).filter((u) => u.tool === tool) : []);
const resultOf = (m, id) => (m.role === 'user' ? (m.toolResults ?? []).find((r) => r.tool_use_id === id) : undefined);
const withResult = (m, id, change) => ({ ...m, toolResults: m.toolResults.map((r) => (r.tool_use_id === id ? { ...r, text: change(r.text ?? '') } : r)) });
// The text a collapsed checkpoint result carries: the report of its rewind.
const REPORT_PREFIX = 'Checkpoint report (';

// The last call of a tool from index `from` on: { at, id, input }, or undefined.
function lastCall(messages, tool, from = 0) {
  let found;
  for (let i = from; i < messages.length; i++) {
    const use = callsOf(messages[i], tool).at(-1);
    if (use) found = { at: i, id: use.tool_use_id, input: use.input };
  }
  return found;
}

// The index of the row that answers a call between `from` and `to` (exclusive), or -1.
function resultAt(messages, id, from, to) {
  for (let i = from + 1; i < to; i++) if (resultOf(messages[i], id)) return i;
  return -1;
}

/**
 * The rows after a rewind's collapse. The rows from the result of the checkpoint call up to the result of the rewind call go; the
 * checkpoint pair stays, and its result carries the report. Without that result (the anchor is lost) the report goes to the rewind
 * result, marked, and no row goes.
 */
export function collapseRewind(messages, { goal, report }) {
  const checkpoint = lastCall(messages, CHECKPOINT_TOOL);
  const rewind = lastCall(messages, REWIND_TOOL, (checkpoint?.at ?? -1) + 1);
  if (!rewind) return messages;
  const rewindResult = resultAt(messages, rewind.id, rewind.at, messages.length);
  if (rewindResult === -1) return messages;
  const note = `${REPORT_PREFIX}${goal}): ${report}`;
  const checkpointResult = checkpoint ? resultAt(messages, checkpoint.id, checkpoint.at, rewind.at) : -1;
  if (checkpointResult === -1) {
    return messages.map((m, i) => (i === rewindResult ? withResult(m, rewind.id, (t) => `${t}\n\n${note} [anchor lost]`) : m));
  }
  const kept = messages.map((m, i) => (i === checkpointResult ? withResult(m, checkpoint.id, (t) => `${t}\n\n${note}`) : m));
  return [...kept.slice(0, checkpointResult + 1), ...kept.slice(rewindResult + 1)];
}

/**
 * The compaction of a plugin request while a rewind is accepted: the rows of e.messages with the exploration collapsed, and the
 * state cleared. Undefined when no rewind waits, so the compaction goes on as it would without the tools.
 */
export async function rewindCompact($, e) {
  if (!Array.isArray(e.messages)) return undefined;
  const sessionId = await $.session.id();
  const state = await $.store.get(storeKey(sessionId));
  if (state?.pendingRewind === undefined) return undefined;
  const messages = collapseRewind(e.messages, { goal: state.goal, report: state.pendingRewind });
  await clearState($, sessionId);
  return { messages };
}
