/* global Buffer, process */
/**
 * Session usage ledger: turns Claude Code transcripts into per-message token
 * rows and gives the sums that the budget hooks and `omc budget` read.
 *
 * Layout (under the OMC state root):
 *   usage/<session>.jsonl          one row per assistant message snapshot
 *   usage/<session>.cursor.json    where each transcript was read up to
 *
 * A row is { ts, id, agent, model, input, output, cacheCreation, cacheRead }.
 * It carries token counts only: no message text and no prompts. Claude Code
 * can write the same message again with a newer usage snapshot; that adds
 * another row with the same id, and a reader keeps the last one.
 *
 * Reading is incremental. The cursor stores the byte offset reached, and the
 * inode, size and mtime of the transcript. A transcript whose cursor still
 * matches is not read at all; a replaced file (new inode) or a shrunk file is
 * read again from zero. No bounded tail window is involved.
 *
 * Attribution to an ultragoal goal uses goal windows from the ultragoal ledger:
 * goal_started or goal_resumed opens a window, goal_blocked, goal_completed and
 * goal_failed close it. Rolling per-goal token shares follow the idea of loopx
 * quota slots (Apache-2.0, docs/quota-allocation.md); the code is written for
 * OMC's transcripts and ledgers.
 */

import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { ANTHROPIC_PRICING } from './pricing-anthropic.mjs';

export const BUCKETS = ['input', 'output', 'cacheCreation', 'cacheRead'];
const PRICE_FIELDS = ['input', 'output', 'cacheWrite', 'cacheWrite5m', 'cacheRead'];

const SESSION_KEY = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const CHUNK_BYTES = 1024 * 1024;
const NEWLINE = 0x0a;
export const SUBAGENT_FOLDER = 'subagents';
const SUBAGENT_TRANSCRIPT = /^agent-[A-Za-z0-9_-]{1,128}\.jsonl$/;

export function usageDir(stateRoot) {
  return join(stateRoot, 'usage');
}

/**
 * Ledger key of a session: its session id when that is a safe file name,
 * otherwise a digest of the transcript path (a payload without a session id
 * still gets a ledger).
 */
export function sessionKey(sessionId, transcriptPath) {
  if (typeof sessionId === 'string' && SESSION_KEY.test(sessionId)) return sessionId;
  return `t-${createHash('sha256').update(String(transcriptPath ?? '')).digest('hex').slice(0, 16)}`;
}

function readJsonFile(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return fallback;
  }
}

function tokens(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function parseRecord(bytes) {
  const text = bytes.toString('utf8').trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Row of one assistant record that carries usage, else null. */
function rowOf(record, agent, offset) {
  if (!record || typeof record !== 'object' || record.type !== 'assistant') return null;
  const message = record.message && typeof record.message === 'object' ? record.message : null;
  const usage = message?.usage;
  if (!usage || typeof usage !== 'object') return null;
  let id = `line:${offset}`;
  if (typeof message.id === 'string' && message.id) id = message.id;
  else if (typeof record.requestId === 'string' && record.requestId) id = record.requestId;
  return {
    ts: typeof record.timestamp === 'string' ? record.timestamp : null,
    id,
    agent,
    model: typeof message.model === 'string' ? message.model : null,
    input: tokens(usage.input_tokens),
    output: tokens(usage.output_tokens),
    cacheCreation: tokens(usage.cache_creation_input_tokens),
    cacheRead: tokens(usage.cache_read_input_tokens),
    cacheCreation5m: tokens(usage.cache_creation?.ephemeral_5m_input_tokens),
  };
}

/**
 * Reads a transcript from `start` to `size`. Returns the last row per message
 * id and the offset reached. A trailing line without a newline is consumed
 * only when it already parses as JSON; otherwise the next scan reads it.
 */
function readFrom(path, start, size, agent) {
  const rows = new Map();
  const fd = openSync(path, 'r');
  try {
    const chunk = Buffer.allocUnsafe(CHUNK_BYTES);
    let offset = start;
    let carry = Buffer.alloc(0);
    let position = start;
    while (position < size) {
      const got = readSync(fd, chunk, 0, Math.min(CHUNK_BYTES, size - position), position);
      if (got === 0) break;
      position += got;
      const buffer = Buffer.concat([carry, chunk.subarray(0, got)]);
      const cut = buffer.lastIndexOf(NEWLINE);
      if (cut === -1) {
        carry = buffer;
        continue;
      }
      let lineStart = 0;
      for (let i = buffer.indexOf(NEWLINE); i !== -1 && i <= cut; i = buffer.indexOf(NEWLINE, i + 1)) {
        const row = rowOf(parseRecord(buffer.subarray(lineStart, i)), agent, offset + lineStart);
        if (row) rows.set(row.id, row);
        lineStart = i + 1;
      }
      offset += cut + 1;
      carry = Buffer.from(buffer.subarray(cut + 1));
    }
    if (carry.length > 0) {
      const record = parseRecord(carry);
      if (record !== null) {
        const row = rowOf(record, agent, offset);
        if (row) rows.set(row.id, row);
        offset += carry.length;
      }
    }
    return { rows: [...rows.values()], offset };
  } finally {
    closeSync(fd);
  }
}

function cursorPathOf(dir, key) {
  return join(dir, `${key}.cursor.json`);
}

function saveCursors(dir, key, cursors) {
  mkdirSync(dir, { recursive: true });
  const cursorPath = cursorPathOf(dir, key);
  const tmp = `${cursorPath}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(cursors), 'utf8');
  renameSync(tmp, cursorPath);
}

/** True when the ledger file ends inside a line (an interrupted append). Reads one byte. */
function endsMidLine(file) {
  let size;
  try {
    size = statSync(file).size;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
  if (size === 0) return false;
  const fd = openSync(file, 'r');
  try {
    const last = Buffer.alloc(1);
    readSync(fd, last, 0, 1, size - 1);
    return last[0] !== NEWLINE;
  } finally {
    closeSync(fd);
  }
}

/** Appends rows to a session ledger. A torn last line is closed first, so the new rows stay parseable. */
function appendRows(dir, key, rows) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${key}.jsonl`);
  const lead = endsMidLine(file) ? '\n' : '';
  appendFileSync(file, `${lead}${rows.map((row) => `${JSON.stringify(row)}\n`).join('')}`, 'utf8');
}

/**
 * Appends the rows of one transcript that were not read yet and moves its
 * cursor in `cursors` (cursorKey -> cursor). A transcript whose path, inode, size
 * and mtime match its cursor is not read. The rows reach the ledger before the
 * cursors are saved, so an interrupted scan only repeats rows, and the reader
 * drops repeats by message id.
 * @returns {{ appended: number, offset: number, changed: boolean } | null} null
 *   when the transcript is missing or unreadable. A failed write throws; the
 *   exported scans turn that into null and keep the cursors where they were.
 */
function scanInto({ dir, key, cursors, transcriptPath, agent, cursorKey = agent }) {
  let info;
  try {
    info = statSync(transcriptPath);
  } catch {
    return null;
  }
  const previous = cursors[cursorKey];
  const sameFile = Boolean(previous) && previous.path === transcriptPath && previous.inode === info.ino;
  if (sameFile && previous.size === info.size && previous.mtimeMs === info.mtimeMs) {
    return { appended: 0, offset: previous.offset, changed: false };
  }
  const reusable = sameFile
    && Number.isInteger(previous.offset)
    && previous.offset >= 0
    && previous.offset <= info.size;
  // A transcript that has not grown since the last scan has nothing new: no read, no cursor write.
  if (reusable && previous.offset === info.size) return { appended: 0, offset: previous.offset };
  let scanned;
  try {
    scanned = readFrom(transcriptPath, reusable ? previous.offset : 0, info.size, agent);
  } catch {
    return null;
  }
  if (scanned.rows.length > 0) appendRows(dir, key, scanned.rows);
  cursors[cursorKey] = { path: transcriptPath, inode: info.ino, size: info.size, mtimeMs: info.mtimeMs, offset: scanned.offset };
  return { appended: scanned.rows.length, offset: scanned.offset, changed: true };
}

/**
 * Appends the usage of one transcript that was not read yet.
 * @returns {{ appended: number, offset: number } | null} null when the
 *   transcript is missing or unreadable, or the ledger cannot be written; the
 *   caller degrades.
 */
export function scanTranscript({ stateRoot, key, transcriptPath, agent = 'main', cursorKey = agent }) {
  if (!transcriptPath) return null;
  const dir = usageDir(stateRoot);
  const cursors = readJsonFile(cursorPathOf(dir, key), {});
  try {
    const result = scanInto({ dir, key, cursors, transcriptPath, agent, cursorKey });
    if (result === null) return null;
    if (result.changed) saveCursors(dir, key, cursors);
    return { appended: result.appended, offset: result.offset };
  } catch {
    return null;
  }
}

/** Folder of the subagent transcripts of a session: `<session>/subagents/`, next to `<session>.jsonl`. */
export function subagentFolderOf(transcriptPath) {
  return join(dirname(transcriptPath), basename(transcriptPath, '.jsonl'), SUBAGENT_FOLDER);
}

/**
 * The subagent transcripts under a folder, at any depth, as {agent, path, cursor}. `agent` is the file name without
 * `.jsonl` (`agent-<id>`): the key the ledger rows carry. `cursor` is the path below the folder without `.jsonl`
 * (`workflows/w1/agent-<id>`): unique within the session, so two subagents with the same file name never share a cursor.
 * Symbolic links are neither followed nor listed: a link to another transcript would repeat its messages under a second name.
 * A name that looks like an agent transcript is listed even when it is a directory: reading it then fails, and the caller
 * refuses. Returns [] when the folder is missing; throws when a folder cannot be read. With `onUnreadable`, a subfolder
 * below `folder` that cannot be read is passed to it with its error and skipped, and the rest is listed.
 */
export function walkSubagents(folder, prefix = '', onUnreadable = null) {
  if (!existsSync(folder)) return [];
  const found = [];
  const entries = readdirSync(folder, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : Number(a.name > b.name)));
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const path = join(folder, entry.name);
    if (SUBAGENT_TRANSCRIPT.test(entry.name)) {
      const stem = entry.name.slice(0, -'.jsonl'.length);
      found.push({ agent: stem, path, cursor: `${prefix}${stem}` });
    } else if (entry.isDirectory()) {
      try {
        found.push(...walkSubagents(path, `${prefix}${entry.name}/`, onUnreadable));
      } catch (error) {
        if (onUnreadable === null) throw error;
        onUnreadable(path, error);
      }
    }
  }
  return found;
}

/** Names an unreadable subfolder of the subagents folder on stderr: its transcripts are not counted. */
function reportUnreadableSubfolder(folder, error) {
  process.stderr.write(`[SPEND] subagent folder ${basename(folder)} cannot be read (${error?.code ?? 'error'}): its transcripts are not counted\n`);
}

/**
 * Scans the main transcript and the subagent transcripts under its subagents folder, at any depth
 * (agent-*.jsonl in that folder or in any folder below it). Each subagent file has its own
 * cursor, keyed by its path below the subagents folder, and its rows carry its file name as `agent`.
 * The cursors are read once and saved once, and only when a file changed.
 * null when the main transcript is missing or unreadable, or the ledger cannot
 * be written; the caller degrades. An unreadable subfolder below the subagents
 * folder is named on stderr and skipped; the other transcripts are still scanned.
 * An unreadable subagents folder itself leaves its transcripts unscanned here;
 * the spend admission refuses on them.
 */
export function scanSessionUsage({ stateRoot, key, transcriptPath }) {
  if (!transcriptPath) return null;
  const dir = usageDir(stateRoot);
  const cursors = readJsonFile(cursorPathOf(dir, key), {});
  try {
    const main = scanInto({ dir, key, cursors, transcriptPath, agent: 'main' });
    if (main === null) return null;
    let changed = main.changed;
    let subagents = [];
    try {
      subagents = walkSubagents(subagentFolderOf(transcriptPath), '', reportUnreadableSubfolder);
    } catch {
      // Unreadable subagents folder: see the doc above.
    }
    for (const { agent, path, cursor } of subagents) {
      const scanned = scanInto({ dir, key, cursors, transcriptPath: path, agent, cursorKey: cursor });
      if (scanned !== null && scanned.changed) changed = true;
    }
    if (changed) saveCursors(dir, key, cursors);
    return main;
  } catch {
    return null;
  }
}

/**
 * Rows of the ledger: the last row per message id in each session file.
 * A line that is not JSON is skipped and named on stderr: a row glued to the tail of an interrupted append must not
 * block every later read. A last line without its newline may still be being written, so it is skipped silently.
 * @param {string} stateRoot
 * @param {{ key?: string }} [options] restrict to one session key
 */
export function readUsageRows(stateRoot, { key } = {}) {
  const dir = usageDir(stateRoot);
  if (!existsSync(dir)) return [];
  const rows = [];
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith('.jsonl')) continue;
    const session = name.slice(0, -'.jsonl'.length);
    if (key !== undefined && session !== key) continue;
    const perMessage = new Map();
    const text = readFileSync(join(dir, name), 'utf8');
    const lines = text.split('\n');
    for (const [index, line] of lines.entries()) {
      if (!line.trim()) continue;
      let row;
      try {
        row = JSON.parse(line);
      } catch {
        const unterminatedTail = index === lines.length - 1 && !text.endsWith('\n');
        if (!unterminatedTail) process.stderr.write(`[SPEND] usage ledger line ${index + 1} of ${name} is not JSON: skipped\n`);
        continue;
      }
      if (row && typeof row === 'object' && typeof row.id === 'string') perMessage.set(row.id, { ...row, session });
    }
    rows.push(...perMessage.values());
  }
  return rows;
}

export function sumRows(rows) {
  const totals = { input: 0, output: 0, cacheCreation: 0, cacheRead: 0, total: 0, messages: 0 };
  for (const row of rows) {
    for (const bucket of BUCKETS) totals[bucket] += tokens(row[bucket]);
    totals.messages += 1;
  }
  totals.total = totals.input + totals.output + totals.cacheCreation + totals.cacheRead;
  return totals;
}

/** Total tokens of the rows whose timestamp lies in [sinceMs, untilMs]. Rows without a timestamp do not count. */
export function sumSince(rows, sinceMs, untilMs) {
  let total = 0;
  for (const row of rows) {
    const ms = millisOf(row.ts);
    if (ms === null || ms < sinceMs || ms > untilMs) continue;
    total += tokens(row.input) + tokens(row.output) + tokens(row.cacheCreation) + tokens(row.cacheRead);
  }
  return total;
}

export function millisOf(ts) {
  if (typeof ts !== 'string') return null;
  const ms = Date.parse(ts);
  return Number.isFinite(ms) ? ms : null;
}

function ownPrice(prices, model) {
  if (!Object.hasOwn(prices, model)) return null;
  const price = prices[model];
  return price && typeof price === 'object' ? price : null;
}

/**
 * Price of a model: the exact id, else the id without its -YYYYMMDD snapshot suffix.
 * Null when the model has no price, or when there is no price table.
 */
export function priceOf(model, prices) {
  if (typeof model !== 'string' || prices == null) return null;
  // Same model under another spelling: drop a context tag ("[1m]") and a Vertex "@YYYYMMDD" suffix first.
  // Bedrock ids carry a region or vendor prefix and a "-v1:0" version; Vertex carries "@YYYYMMDD".
  const id = model
    .replace(/\[[^\]]*\]$/, '')
    .replace(/^(?:(?:us|eu|apac|global)\.)?anthropic\./, '')
    .replace(/-v\d+:\d+$/, '')
    .replace(/@\d{8}$/, '');
  return ownPrice(prices, id) ?? ownPrice(prices, id.replace(/-\d{8}$/, ''));
}

/**
 * Price table in force: the bundled Anthropic table, with the models of OMC_PRICING_FILE added or replaced when a file is
 * given. A model the file does not name keeps its bundled price. Throws on a malformed file, so a damaged file is never
 * priced as if it were absent: a caller that catches the error must refuse or warn.
 */
export function pricesFor(pricingFile) {
  if (!pricingFile) return ANTHROPIC_PRICING.models;
  return { ...ANTHROPIC_PRICING.models, ...loadPricing(pricingFile) };
}

/**
 * Cost of one row in USD. `prices` maps a model to { input, output, cacheWrite,
 * cacheRead } per million tokens; a price may carry `over` (same fields) for
 * prompts above `over.threshold` tokens. Null when the model has no price for a
 * bucket that carries tokens.
 */
export function costOf(row, prices) {
  const price = priceOf(row.model, prices);
  if (!price) return null;
  const prompt = tokens(row.input) + tokens(row.cacheCreation) + tokens(row.cacheRead);
  const rates = price.over && prompt > price.over.threshold ? price.over : price;
  // Cache writes split by TTL when the transcript carries it; the rest of the write is priced at the 1-hour rate.
  const write5m = Math.min(tokens(row.cacheCreation5m), tokens(row.cacheCreation));
  const buckets = [
    [tokens(row.input), rates.input],
    [tokens(row.output), rates.output],
    [tokens(row.cacheCreation) - write5m, rates.cacheWrite],
    [write5m, rates.cacheWrite5m ?? rates.cacheWrite],
    [tokens(row.cacheRead), rates.cacheRead],
  ];
  let usd = 0;
  for (const [amount, rate] of buckets) {
    if (amount === 0) continue;
    if (typeof rate !== 'number' || !(rate >= 0)) return null;
    usd += (amount * rate) / 1_000_000;
  }
  return usd;
}

/** Reads a pricing file (OMC_PRICING_FILE). Throws on a malformed file. */
export function loadPricing(file) {
  const parsed = JSON.parse(readFileSync(file, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('pricing file must be a JSON object keyed by model');
  for (const [model, price] of Object.entries(parsed)) {
    if (!price || typeof price !== 'object' || Array.isArray(price)) throw new Error(`pricing for ${model} must be an object`);
    for (const [field, value] of Object.entries(price)) {
      if (!PRICE_FIELDS.includes(field) || typeof value !== 'number' || !(value >= 0)) {
        throw new Error(`pricing for ${model}.${field} must be a non-negative number`);
      }
    }
  }
  return parsed;
}

/**
 * Goal windows from ultragoal ledger events, keyed by goal id. goal_started and
 * goal_resumed open a window; goal_blocked, goal_completed, goal_failed, goal_review_blocked and aggregate_completed close it.
 */
export function goalWindows(events) {
  const goals = new Map();
  for (const event of events) {
    if (!event || typeof event.goalId !== 'string') continue;
    const ms = millisOf(event.ts);
    if (ms === null) continue;
    let goal = goals.get(event.goalId);
    if (!goal) {
      goal = { id: event.goalId, windows: [], state: 'closed' };
      goals.set(event.goalId, goal);
    }
    const last = goal.windows.at(-1);
    const open = last !== undefined && last.endMs === null;
    if (event.event === 'goal_started' || event.event === 'goal_resumed') {
      if (!open) goal.windows.push({ startMs: ms, endMs: null });
      goal.state = 'running';
    } else if (['goal_blocked', 'goal_completed', 'goal_failed', 'goal_review_blocked', 'aggregate_completed'].includes(event.event)) {
      if (open) last.endMs = ms;
      goal.state = event.event === 'goal_blocked' ? 'blocked' : 'closed';
    }
  }
  return goals;
}

/** Id of the goal whose window contains ms, or null. An open window has no end. */
export function goalAt(goals, ms) {
  for (const goal of goals.values()) {
    for (const window of goal.windows) {
      if (ms >= window.startMs && (window.endMs === null || ms < window.endMs)) return goal.id;
    }
  }
  return null;
}

/** Milliseconds covered by a goal's windows; an open window counts up to nowMs. */
export function goalDurationMs(goal, nowMs) {
  let total = 0;
  for (const window of goal.windows) total += (window.endMs ?? nowMs) - window.startMs;
  return total;
}

/** Id of the goal whose last event opened a window (the running goal), or null. */
export function runningGoalOf(goals) {
  for (const goal of goals.values()) if (goal.state === 'running') return goal.id;
  return null;
}

/**
 * Ultragoal ledger events of the state root: the legacy ledger and each plan's
 * ledger. In a plan ledger the goal id is prefixed with the plan id, so the
 * goal ids of different plans do not merge.
 */
export function readGoalLedgers(stateRoot) {
  const base = join(stateRoot, 'ultragoal');
  const sources = [];
  if (existsSync(join(base, 'ledger.jsonl'))) sources.push({ prefix: '', file: join(base, 'ledger.jsonl') });
  const plans = join(base, 'plans');
  if (existsSync(plans)) {
    for (const planId of readdirSync(plans).sort()) {
      const file = join(plans, planId, 'ledger.jsonl');
      if (existsSync(file)) sources.push({ prefix: `${planId}/`, file });
    }
  }
  const events = [];
  for (const source of sources) {
    for (const line of readFileSync(source.file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (entry && typeof entry === 'object' && typeof entry.goalId === 'string') {
        events.push({ ...entry, goalId: `${source.prefix}${entry.goalId}` });
      }
    }
  }
  return events;
}

function newTarget(durationMs) {
  return { input: 0, output: 0, cacheCreation: 0, cacheRead: 0, total: 0, messages: 0, costUsd: 0, pricedMessages: 0, costPartial: false, durationMs };
}

function addRow(target, row, cost) {
  for (const bucket of BUCKETS) target[bucket] += tokens(row[bucket]);
  const rowTokens = tokens(row.input) + tokens(row.output) + tokens(row.cacheCreation) + tokens(row.cacheRead);
  target.total += rowTokens;
  target.messages += 1;
  if (cost === null) {
    target.costPartial = true;
  } else {
    target.costUsd += cost;
    if (rowTokens > 0) target.pricedMessages += 1;
  }
}

function finishTarget(target) {
  if (target.pricedMessages === 0) target.costUsd = null;
  delete target.pricedMessages;
  return target;
}

/**
 * Usage per goal and in total. A row goes to the goal whose window holds its
 * timestamp and always to the total. Cost: 0 for a row without tokens (such a
 * row needs no price); null for a row whose model has no price (costPartial is
 * then true); costUsd is null when no row of a target with tokens is priced.
 * @param {{ stateRoot: string, prices?: object|null, nowMs?: number, sinceMs?: number|null }} options
 */
export function usageSummary({ stateRoot, prices = null, nowMs = Date.now(), sinceMs = null }) {
  const windows = goalWindows(readGoalLedgers(stateRoot));
  const goals = {};
  for (const goal of windows.values()) goals[goal.id] = newTarget(goalDurationMs(goal, nowMs));
  const total = newTarget(0);
  let unattributed = 0;
  for (const row of readUsageRows(stateRoot)) {
    const ms = millisOf(row.ts);
    if (sinceMs !== null && (ms === null || ms < sinceMs)) continue;
    const goalId = ms === null ? null : goalAt(windows, ms);
    let cost = null;
    if (prices) cost = sumRows([row]).total === 0 ? 0 : costOf(row, prices);
    if (goalId === null) unattributed += 1;
    else addRow(goals[goalId], row, cost);
    addRow(total, row, cost);
  }
  for (const target of Object.values(goals)) finishTarget(target);
  finishTarget(total);
  total.durationMs = Object.values(goals).reduce((sum, goal) => sum + goal.durationMs, 0);
  return { goals, total, unattributed };
}
