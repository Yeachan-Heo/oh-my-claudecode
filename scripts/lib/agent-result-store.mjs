/* global process, Buffer */
/**
 * Full final report of a subagent, saved when its SubagentStop is answered (opt-in: OMC_AGENT_RESULT=1, read by scripts/subagent-tracker.mjs).
 *
 * The file is <omcRoot>/state/sessions/<session>/agent-results/<agent_id>.json, read by the agent_result tool (src/tools/agent-result-tools.ts).
 * Its text is the report resolveSubagentReport gives: the handback report when the agent recorded one, else last_assistant_message. The text is
 * masked for secrets in chunks under a time budget; a chunk not checked in time is not kept, and the file says so (truncated). The file is written
 * atomically with owner-only permissions.
 */

import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { atomicWriteFileSync } from './atomic-write.mjs';
import { maskSecrets } from './jev-mask.mjs';

export const AGENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
// The session ids of the hooks, as a directory name: never "." or ".." or a name starting with a dot.
const SESSION_ID_PATTERN = /^(?!\.)[A-Za-z0-9._-]{1,200}$/;
/** The longest text kept; a longer report is cut to this and marked truncated. */
export const RESULT_TEXT_MAX = 200_000;
/** Characters masked per pass; a pass cuts after the last newline of its window when there is one. */
export const MASK_CHUNK_CHARS = 30_000;
/** Time for all the masking passes of one result (ms); the passes not started by then are not kept. */
export const MASK_BUDGET_MS = 1500;

/** A directory of one session (agent-results, agent-yields, ...), or undefined when the session id is not safe for a directory name. */
export function sessionDirPath(omcRoot, sessionId, dirName) {
  if (typeof sessionId !== 'string' || !SESSION_ID_PATTERN.test(sessionId)) return undefined;
  return join(omcRoot, 'state', 'sessions', sessionId, dirName);
}

/**
 * The file of an agent in a session under one directory of the session, or undefined when the session or the agent id is not safe for a
 * file name.
 */
export function agentSessionFile(omcRoot, sessionId, agentId, dirName) {
  if (typeof agentId !== 'string' || !AGENT_ID_PATTERN.test(agentId)) return undefined;
  const dir = sessionDirPath(omcRoot, sessionId, dirName);
  return dir === undefined ? undefined : join(dir, `${agentId}.json`);
}

/** The result file path of an agent in a session, or undefined when the session or the agent id is not safe for a file name. */
export function agentResultPath(omcRoot, sessionId, agentId) {
  return agentSessionFile(omcRoot, sessionId, agentId, 'agent-results');
}

/** The session of a hook call: the session_id of its payload, else OMC_SESSION_ID (the hook context of resolveSessionId). */
export function hookSessionId(data, env = process.env) {
  const payload = typeof data?.session_id === 'string' ? data.session_id.trim() : '';
  if (payload) return payload;
  const fromEnv = typeof env.OMC_SESSION_ID === 'string' ? env.OMC_SESSION_ID.trim() : '';
  return fromEnv || undefined;
}

/** The result file that the stop of this hook call writes, or undefined when it writes none. */
export function agentResultFile(omcRoot, data, env = process.env) {
  return agentResultPath(omcRoot, hookSessionId(data, env), data?.agent_id);
}

// The end of the masking pass that starts at `start`: MASK_CHUNK_CHARS further at most, cut after the last newline of that window when
// there is one past `start`, so a secret written on one line is less likely to be split between two passes.
function chunkEnd(text, start) {
  const hardEnd = Math.min(text.length, start + MASK_CHUNK_CHARS);
  if (hardEnd === text.length) return hardEnd;
  const newline = text.lastIndexOf('\n', hardEnd - 1);
  return newline > start ? newline + 1 : hardEnd;
}

// Masks the text pass by pass while the budget lasts. The passes not started in time are not in the result: `complete` is then false.
function maskWithinBudget(text, mask, budgetMs) {
  const started = performance.now();
  let masked = '';
  let start = 0;
  while (start < text.length) {
    if (performance.now() - started >= budgetMs) return { text: masked, complete: false };
    const end = chunkEnd(text, start);
    masked += mask(text.slice(start, end));
    start = end;
  }
  return { text: masked, complete: true };
}

// 0 when no result of this agent is saved yet; otherwise the generation the saved file holds (one when that cannot be read).
function previousGeneration(file) {
  try {
    if (!lstatSync(file).isFile()) return 0;
  } catch {
    return 0;
  }
  try {
    const generation = JSON.parse(readFileSync(file, 'utf8'))?.generation;
    if (Number.isInteger(generation) && generation > 0) return generation;
  } catch { /* unreadable: counted as one earlier result */ }
  return 1;
}

/**
 * Saves the full report of the agent that a SubagentStop names. `result` is the answer of the tracker: a block writes nothing, as the agent
 * is not done. `options.resolveReport(omcRoot, sessionId, agentId, data)` gives the report (resolveSubagentReport in the hook). `mask` and
 * `maskBudgetMs` default to maskSecrets and MASK_BUDGET_MS; `now` to the current time; `env` to process.env. Returns the file path, or undefined
 * when nothing was written. A write that fails throws.
 */
export function storeAgentResult(omcRoot, data, result, options) {
  if (result?.decision === 'block') return undefined;
  const env = options.env ?? process.env;
  const file = agentResultFile(omcRoot, data, env);
  if (!file) return undefined;
  const report = options.resolveReport(omcRoot, hookSessionId(data, env), data.agent_id, data);

  let text = String(report.text ?? '');
  let truncated = false;
  if (text.length > RESULT_TEXT_MAX) {
    text = text.slice(0, RESULT_TEXT_MAX);
    truncated = true;
  }
  const masked = maskWithinBudget(text, options.mask ?? maskSecrets, options.maskBudgetMs ?? MASK_BUDGET_MS);
  if (!masked.complete) truncated = true;
  const stored = masked.text;

  const record = {
    agent_id: data.agent_id,
    agent_type: typeof data.agent_type === 'string' ? data.agent_type : null,
    completed_at: new Date(options.now ?? Date.now()).toISOString(),
    generation: previousGeneration(file) + 1,
    source: report.source,
    bytes: Buffer.byteLength(stored, 'utf8'),
    sha256: createHash('sha256').update(stored, 'utf8').digest('hex'),
    text: stored,
    truncated,
    transcript_path: typeof data.agent_transcript_path === 'string' ? data.agent_transcript_path : null,
  };
  // The value the agent yielded through agent_yield (scripts/lib/agent-yield.mjs), already masked by its record; absent when it yielded none.
  if (options.structured !== undefined) record.structured = options.structured;
  atomicWriteFileSync(file, JSON.stringify(record, null, 2));
  return file;
}
