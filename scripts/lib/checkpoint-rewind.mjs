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

import { join } from 'node:path';

import { resolveOmcStateRoot } from './state-root.mjs';

export const CHECKPOINT_TOOL = 'mcp__oh-my-claudecode__checkpoint';
export const REWIND_TOOL = 'mcp__oh-my-claudecode__rewind';
const SWITCH = 'OMC_CHECKPOINT';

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
