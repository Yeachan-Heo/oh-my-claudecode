/**
 * Questions from a subagent to its parent (OMC_SUBAGENT_QUESTIONS=1).
 *
 * A subagent cannot ask the user, so it ends its report with a first line `NEED: question | option | option`. The parent
 * gets one reminder to ask the user and to resume the agent with SendMessage. A question of a background agent waits in a
 * per-agent file until the next PostToolUse of the main conversation hands it over.
 */

import { Buffer } from 'node:buffer';
import { lstatSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from './atomic-write.mjs';

export const NEED_REMINDER_MAX_BYTES = 450;

export const NEED_START_HINT = 'You cannot ask the user. If you need a decision, start your final report with a first line `NEED: question | option | option`.';

const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

function isSafeId(id) {
  return typeof id === 'string' && ID_PATTERN.test(id);
}

function pendingDir(omcRoot, sessionId) {
  return join(omcRoot, 'state', 'sessions', sessionId, 'subagent-need');
}

function byteLength(text) {
  return Buffer.byteLength(text, 'utf8');
}

// The longest prefix of `text` whose UTF-8 form fits in `max` bytes; never cuts a character in half.
function cutBytes(text, max) {
  let out = '';
  let used = 0;
  for (const char of text) {
    const size = byteLength(char);
    if (used + size > max) break;
    out += char;
    used += size;
  }
  return out;
}

/**
 * The question of a report: the first non-empty line, when it has the form `NEED: question | option | option`.
 * Returns `{ question, options }`, or null for any other text.
 */
export function parseNeed(text) {
  if (typeof text !== 'string') return null;
  const first = text.split('\n').map((line) => line.trim()).find((line) => line !== '');
  const match = first === undefined ? null : /^NEED:(.*)$/.exec(first);
  if (!match) return null;
  const parts = match[1].split('|').map((part) => part.trim());
  if (parts[0] === '') return null;
  return { question: parts[0], options: parts.slice(1).filter((part) => part !== '') };
}

/**
 * The reminder for the parent, at most NEED_REMINDER_MAX_BYTES bytes. The options go first when the budget is short, then
 * the question is cut; the agent id and the way to answer always stay.
 */
export function needReminder({ agentId, question, options = [] }) {
  const head = `Subagent ${agentId} needs a decision: `;
  const tail = ` Ask the user with AskUserQuestion, then resume subagent ${agentId} with SendMessage and the answer.`;
  const choices = options.length > 0 ? ` Options: ${options.join(' | ')}.` : '';
  const full = `${head}${question}${choices}${tail}`;
  if (byteLength(full) <= NEED_REMINDER_MAX_BYTES) return full;
  const plain = `${head}${question}${tail}`;
  if (byteLength(plain) <= NEED_REMINDER_MAX_BYTES) return plain;
  const room = NEED_REMINDER_MAX_BYTES - byteLength(head) - byteLength(tail);
  return cutBytes(`${head}${cutBytes(question, Math.max(0, room))}${tail}`, NEED_REMINDER_MAX_BYTES);
}

/**
 * Stores the pending question of an agent, owner-only. One file per agent: a second question of the same agent replaces
 * the first. Returns false, writing nothing, when an id is unsafe or the write fails.
 */
export function recordSubagentNeed(omcRoot, sessionId, agentId, need) {
  if (!isSafeId(sessionId) || !isSafeId(agentId)) return false;
  try {
    const file = join(pendingDir(omcRoot, sessionId), `${agentId}.json`);
    atomicWriteFileSync(file, JSON.stringify({ question: need.question, options: need.options }));
    return true;
  } catch {
    return false;
  }
}

/**
 * Drops the pending question of one agent without handing it over, for a caller that reports that question itself.
 * Best-effort: a question that cannot be removed is handed over later.
 */
export function forgetSubagentNeed(omcRoot, sessionId, agentId) {
  if (!isSafeId(sessionId) || !isSafeId(agentId)) return;
  try {
    rmSync(join(pendingDir(omcRoot, sessionId), `${agentId}.json`), { force: true });
  } catch {
    // The next hand-over reports it.
  }
}

/**
 * The pending questions of a session, `[{ agentId, question, options }]`. Each file is removed as it is read, so a question
 * is handed over once; an unreadable file is removed and skipped.
 */
export function takeSubagentNeeds(omcRoot, sessionId) {
  if (!isSafeId(sessionId)) return [];
  const dir = pendingDir(omcRoot, sessionId);
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const needs = [];
  for (const name of names) {
    const agentId = name.endsWith('.json') ? name.slice(0, -'.json'.length) : '';
    if (!isSafeId(agentId)) continue;
    const file = join(dir, name);
    try {
      if (lstatSync(file).isFile()) {
        const parsed = JSON.parse(readFileSync(file, 'utf8'));
        if (typeof parsed?.question === 'string') {
          const options = Array.isArray(parsed.options) ? parsed.options.filter((option) => typeof option === 'string') : [];
          needs.push({ agentId, question: parsed.question, options });
        }
      }
    } catch {
      // An unreadable pending question is dropped with its file.
    }
    try {
      rmSync(file, { force: true });
    } catch {
      // Removal is best-effort; the next hand-over retries it.
    }
  }
  return needs;
}
