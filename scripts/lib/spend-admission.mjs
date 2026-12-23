/* global process, Buffer */

/**
 * Spend admission for new agent launches (opt-in). The switch is a ceiling: OMC_SPEND_CEILING_TOKENS
 * or OMC_SPEND_CEILING_USD. Without a ceiling nothing here reads the ledger or the transcripts.
 *
 * A launch is admitted when the spend measured over the window, plus the bounds of the launches
 * that still hold a slot, plus this launch's own bound, stays within the ceiling. A configured
 * number is not a bound by itself: a launch with no OMC_SPEND_LAUNCH_BOUND_TOKENS has no bound.
 * Soft mode admits it with a warning, hard mode refuses it. Hard mode also reserves the response
 * margin (OMC_SPEND_RESPONSE_MARGIN_TOKENS) on top of the bound, for the last answer of the agent.
 *
 * The spend of the window counts every transcript the ledger knows: the session's transcript, the subagent
 * transcripts under `<session>/subagents/` at any depth, and the transcripts of the other sessions recorded in the
 * usage folder. Each measurement reads them incrementally into the ledger, so a session that has ended still counts
 * the spend of its subagents.
 * Unmeasured spend is not zero: a transcript or a ledger row that cannot be read refuses the launch. A ceiling variable
 * that is set but is not a positive number refuses the launch in hard mode and warns in soft mode.
 * A USD ceiling has no token bound, so it never reserves tokens and cannot be enforced on a subagent; in hard mode
 * a USD ceiling refuses every launch (spend_usd_hard_unsupported), because nothing can stop a launch by dollars.
 *
 * In hard mode the only executable bound on a subagent is its own stop: budget-gate.mjs calls
 * subagentLaunchStop for each tool call of a subagent and stops it once its spend reached the bound.
 *
 * The admission rules follow the measured-spend notes of loopx (Apache-2.0); the code is written for
 * the OMC usage ledger in scripts/lib/usage-ledger.mjs.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, sep } from 'node:path';
import { costOf, loadPricing, millisOf, readUsageRows, scanTranscript, sessionKey, sumRows, sumSince, usageDir } from './usage-ledger.mjs';

const HOUR_MS = 60 * 60 * 1000;
const WINDOW_MS = { '24h': 24 * HOUR_MS, '7d': 7 * 24 * HOUR_MS };
const DEFAULT_MARGIN_TOKENS = 32000;
const REASON_LIMIT_BYTES = 300;
const SAFE_AGENT_ID = /^[A-Za-z0-9_-]{1,128}$/;
const SUBAGENT_TRANSCRIPT = /^agent-[A-Za-z0-9_-]{1,128}\.jsonl$/;
const SUBAGENT_FOLDER = 'subagents';
const CURSOR_SUFFIX = '.cursor.json';

const MESSAGES = {
  spend_ceiling_exceeded: (r, unit) => `${r.spent} spent and reserved, plus ${r.reserve} for this launch, is over ${r.ceiling} ${unit} in the window`,
  spend_ceiling_invalid: (r) => `${r.name} is not a positive number: set a whole number of tokens or a USD amount`,
  spend_launch_bound_unavailable: () => 'no launch bound: set OMC_SPEND_LAUNCH_BOUND_TOKENS',
  spend_launch_bound_exceeded: (r) => `this agent spent ${r.spent} tokens, its bound is ${r.bound}`,
  spend_measurement_unreadable: (r) => (r.name ? `the usage ledger or the transcript cannot be read: ${r.name}` : 'the usage ledger or the transcript cannot be read'),
  spend_measurement_incomplete: () => 'workers of this CLI are not measured by the usage ledger',
  spend_price_unknown: (r) => `${r.model ? `model ${r.model} has no price` : 'a model has no price'}: set OMC_PRICING_FILE with a price for every model`,
  spend_usd_hard_unsupported: () => 'a USD ceiling cannot be enforced in hard mode: use OMC_SPEND_CEILING_TOKENS',
  spend_pool_lock_busy: () => 'the agent pool is busy with another launch: retry this one',
};

function capBytes(text, limit) {
  let out = text;
  while (Buffer.byteLength(out, 'utf8') > limit) out = out.slice(0, -1);
  return out;
}

function positiveInteger(value) {
  const raw = String(value ?? '').trim();
  if (!/^[0-9]{1,15}$/.test(raw)) return null;
  const number = Number(raw);
  return number > 0 ? number : null;
}

function positiveNumber(value) {
  const raw = String(value ?? '').trim();
  if (!/^[0-9]+(\.[0-9]+)?$/.test(raw)) return null;
  const number = Number(raw);
  return number > 0 ? number : null;
}

/** `hard` or `soft`: any value other than hard is soft. */
export function spendMode(env = process.env) {
  return env?.OMC_SPEND_MODE === 'hard' ? 'hard' : 'soft';
}

/**
 * The spend policy from the environment, or null when no ceiling is set. Tokens win when both
 * ceilings are set. Unknown OMC_SPEND_WINDOW values use 24h; any mode other than hard is soft.
 */
export function spendPolicy(env = process.env) {
  const tokens = positiveInteger(env?.OMC_SPEND_CEILING_TOKENS);
  const usd = positiveNumber(env?.OMC_SPEND_CEILING_USD);
  if (tokens === null && usd === null) return null;
  const window = env?.OMC_SPEND_WINDOW === '7d' ? '7d' : '24h';
  const marginRaw = String(env?.OMC_SPEND_RESPONSE_MARGIN_TOKENS ?? '').trim();
  return {
    unit: tokens !== null ? 'tokens' : 'usd',
    ceiling: tokens !== null ? tokens : usd,
    window,
    windowMs: WINDOW_MS[window],
    mode: spendMode(env),
    bound: positiveInteger(env?.OMC_SPEND_LAUNCH_BOUND_TOKENS),
    margin: /^[0-9]{1,15}$/.test(marginRaw) ? Number(marginRaw) : DEFAULT_MARGIN_TOKENS,
  };
}

/**
 * The ceiling variables that are set (not empty) to a value that is not a positive number, by name. Empty when every set
 * ceiling is valid or none is set. A non-empty invalid value must not switch the ceiling off silently.
 */
export function invalidCeilingsOf(env = process.env) {
  const invalid = [];
  if (String(env?.OMC_SPEND_CEILING_TOKENS ?? '').trim() !== '' && positiveInteger(env.OMC_SPEND_CEILING_TOKENS) === null) {
    invalid.push('OMC_SPEND_CEILING_TOKENS');
  }
  if (String(env?.OMC_SPEND_CEILING_USD ?? '').trim() !== '' && positiveNumber(env.OMC_SPEND_CEILING_USD) === null) {
    invalid.push('OMC_SPEND_CEILING_USD');
  }
  return invalid;
}

function verdict(decision, code, { warning = false, reserve = 0, spent = 0, ceiling = 0, model = null, name = null } = {}) {
  return { decision, code, warning, reserve, spent, ceiling, model, name };
}

/**
 * The text of a refusal or warning: `[SPEND] <code> <detail>`, under 300 bytes. `result` carries the
 * numbers of spendReason; `unit` names the ceiling unit.
 */
export function spendReason(code, result = {}, unit = 'tokens') {
  const message = MESSAGES[code];
  const detail = message ? message(result, unit) : '';
  return capBytes(`[SPEND] ${code}${detail ? ` ${detail}` : ''}`, REASON_LIMIT_BYTES);
}

export function formatSpendReason(result, unit = 'tokens') {
  return spendReason(result.code, result, unit);
}

/**
 * The admission of one launch. `observed` is the spend measured over the window (a number), or
 * `{ error: code }` when it could not be measured. `reservations` are the bounds, in tokens, of the
 * launches that still hold a slot. The reservation is `bound`, plus the margin in hard mode.
 * Returns {decision: 'allow'|'deny', code, warning, reserve, spent, ceiling}; `warning` is true when a
 * soft-mode launch without a bound is admitted, and `code` then names that warning.
 * The reservations are not reduced by the spend their agents already show in `observed`: a running agent counts
 * twice (its spend, then its full bound). That is the conservative side, and it is kept on purpose.
 */
export function admit({ ceiling, unit, mode, observed, reservations = [], bound = null, margin = 0 }) {
  if (observed !== null && typeof observed === 'object') {
    return verdict('deny', observed.error, { model: observed.model ?? null, name: observed.name ?? null });
  }
  const launchBound = unit === 'tokens' ? bound : null;
  const reserved = unit === 'tokens' ? reservations.reduce((sum, value) => sum + value, 0) : 0;
  const spent = observed + reserved;
  if (unit === 'usd' && mode === 'hard') return verdict('deny', 'spend_usd_hard_unsupported', { spent, ceiling });
  if (launchBound === null) {
    if (mode === 'hard') return verdict('deny', 'spend_launch_bound_unavailable', { spent, ceiling });
    if (spent >= ceiling) return verdict('deny', 'spend_ceiling_exceeded', { spent, ceiling });
    return verdict('allow', 'spend_launch_bound_unavailable', { warning: true, spent, ceiling });
  }
  const reserve = launchBound + (mode === 'hard' ? margin : 0);
  if (spent + reserve > ceiling) return verdict('deny', 'spend_ceiling_exceeded', { spent, ceiling, reserve });
  return verdict('allow', null, { spent, ceiling, reserve });
}

/** Folder of the subagent transcripts of a session: `<session>/subagents/`, next to `<session>.jsonl`. */
function subagentFolder(transcriptPath) {
  return join(dirname(transcriptPath), basename(transcriptPath, '.jsonl'), SUBAGENT_FOLDER);
}

/**
 * The subagent transcripts under a folder, at any depth, as {agent, path}. `agent` is the file name without `.jsonl`
 * (`agent-<id>`): the key the usage ledger stores the subagent under (scanSessionUsage in usage-ledger.mjs). A name that
 * looks like an agent transcript is taken as one even when it is a directory: reading it then fails, and the caller refuses.
 * Throws when a folder cannot be read.
 */
function walkSubagents(folder) {
  if (!existsSync(folder)) return [];
  const found = [];
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    if (SUBAGENT_TRANSCRIPT.test(entry.name)) found.push({ agent: basename(entry.name, '.jsonl'), path });
    else if (entry.isDirectory()) found.push(...walkSubagents(path));
  }
  return found;
}

/** The main transcript a recorded transcript belongs to: a subagent transcript maps to its session transcript. */
function mainTranscriptOf(path) {
  if (typeof path !== 'string' || !path) return null;
  const marker = `${sep}${SUBAGENT_FOLDER}${sep}`;
  const at = path.indexOf(marker);
  return at === -1 ? path : `${path.slice(0, at)}.jsonl`;
}

/**
 * The session transcripts the ledger knows, as {key, path}, recovered from the cursor files of the usage folder. A path
 * appears once, under the first key that scanned it, so one transcript is never read into two keys.
 * A cursor file that cannot be parsed is skipped with a warning (see readCursorsOf).
 */
function ledgerTranscripts(stateRoot) {
  const dir = usageDir(stateRoot);
  if (!existsSync(dir)) return [];
  const byPath = new Map();
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith(CURSOR_SUFFIX)) continue;
    const key = name.slice(0, -CURSOR_SUFFIX.length);
    for (const cursor of Object.values(readCursorsOf(join(dir, name)))) {
      const path = mainTranscriptOf(cursor?.path);
      if (path !== null && !byPath.has(path)) byPath.set(path, key);
    }
  }
  return [...byPath].map(([path, key]) => ({ key, path }));
}

/**
 * The cursors of one usage file. A file that cannot be parsed counts as empty, with a warning on stderr that names it: its
 * rows are already in the ledger and repeats dedupe by message id, so one damaged cursor must not refuse every launch.
 */
function readCursorsOf(path) {
  try {
    const cursors = JSON.parse(readFileSync(path, 'utf8'));
    if (cursors !== null && typeof cursors === 'object') return cursors;
  } catch {
    // reported below
  }
  process.stderr.write(`[SPEND] unreadable cursor file ignored: ${path}\n`);
  return {};
}

/** The key a transcript is read under: the key that already scanned it, else the session's own key. */
function keyOfTranscript(stateRoot, sessionId, transcriptPath) {
  const known = ledgerTranscripts(stateRoot).find((entry) => entry.path === transcriptPath);
  return known ? known.key : sessionKey(sessionId, transcriptPath);
}

/** The error of a measurement that cannot read `path`: the path rides on the error and the refusal names it. */
function unreadableAt(path) {
  return Object.assign(new Error(`unreadable: ${path}`), { path });
}

/**
 * Reads every transcript the ledger knows into it: the session's own transcript (which must be readable), the
 * transcripts of the other sessions of the usage folder (a deleted one has nothing left to read, its rows stay), and the
 * subagent transcripts of each, at any depth. Throws on a transcript that exists and cannot be read.
 */
function scanLedger({ stateRoot, sessionId, transcriptPath }) {
  const entries = ledgerTranscripts(stateRoot).map((entry) => ({ ...entry, required: false }));
  if (transcriptPath) {
    const own = entries.find((entry) => entry.path === transcriptPath);
    if (own) own.required = true;
    else entries.push({ key: sessionKey(sessionId, transcriptPath), path: transcriptPath, required: true });
  }
  for (const { key, path, required } of entries) {
    if (required || existsSync(path)) scanOrUnreadable({ stateRoot, key, transcriptPath: path });
    for (const { agent, path: file } of walkSubagents(subagentFolder(path))) {
      scanOrUnreadable({ stateRoot, key, transcriptPath: file, agent });
    }
  }
}

/**
 * Scans one transcript into the ledger. It is unreadable at its own path when scanTranscript returns null or throws
 * (a ledger file it cannot write throws), so the refusal names the transcript that was not measured, not the ledger.
 */
function scanOrUnreadable({ stateRoot, key, transcriptPath, agent }) {
  let scanned = null;
  try {
    scanned = scanTranscript({ stateRoot, key, transcriptPath, agent });
  } catch {
    scanned = null;
  }
  if (scanned === null) throw unreadableAt(transcriptPath);
}

/**
 * The spend of the window measured now, after the transcripts the ledger knows (see scanLedger) were read into it.
 * Returns {observed} (tokens, or USD for a USD ceiling) or {error: code} (with `model` for a model without a price).
 * A transcript that cannot be read, a ledger file that cannot be read, or a model without a price is an error. A ledger line
 * that is not JSON is skipped.
 * Only the caller decides whether to call this: with no policy nothing is read here.
 */
export function measureSpend({ stateRoot, policy, sessionId = null, transcriptPath = null, env = process.env, nowMs = Date.now() }) {
  let rows;
  try {
    scanLedger({ stateRoot, sessionId, transcriptPath });
    rows = readUsageRows(stateRoot);
  } catch (error) {
    // The path that cannot be read rides on the error (a Node file error carries it too); the refusal names it.
    return { error: 'spend_measurement_unreadable', name: error?.path };
  }
  const since = nowMs - policy.windowMs;
  if (policy.unit === 'tokens') return { observed: sumSince(rows, since, Number.POSITIVE_INFINITY) };
  let prices = null;
  try {
    prices = env?.OMC_PRICING_FILE ? loadPricing(env.OMC_PRICING_FILE) : null;
  } catch {
    prices = null;
  }
  if (prices === null) return { error: 'spend_price_unknown' };
  let usd = 0;
  for (const row of rows) {
    const ms = millisOf(row.ts);
    if (ms === null || ms < since) continue;
    // A record without any usage (Claude Code writes an API error as a `<synthetic>` assistant message with zero tokens) spends nothing.
    if (sumRows([row]).total === 0) continue;
    const cost = costOf(row, prices);
    if (cost === null) return { error: 'spend_price_unknown', model: String(row.model ?? '') };
    usd += cost;
  }
  return { observed: usd };
}

/** Transcript of one subagent: `<session>/subagents/agent-<id>.jsonl` next to `<session>.jsonl`. */
export function subagentTranscriptPath(transcriptPath, agentId) {
  return join(subagentFolder(transcriptPath), `agent-${agentId}.jsonl`);
}

/**
 * Hard mode, per tool call of a subagent: null while the agent is under its bound. Otherwise
 * {code, reason}: `spend_launch_bound_exceeded` when its own spend reached the bound, or
 * `spend_launch_bound_unavailable` when its transcript exists but cannot be read (or no transcript
 * path or agent id is given). A subagent transcript that is not written yet counts as zero.
 * Finds the transcript at any depth under the session's subagent folder, and reads it, incrementally, into the session's ledger.
 */
export function subagentLaunchStop({ stateRoot, sessionId = null, transcriptPath, agentId, bound }) {
  const unavailable = { code: 'spend_launch_bound_unavailable', reason: spendReason('spend_launch_bound_unavailable') };
  if (!transcriptPath || typeof agentId !== 'string' || !SAFE_AGENT_ID.test(agentId)) return unavailable;
  // The ledger keys a subagent by its transcript file name (agent-<id>), the key scanSessionUsage stores it under.
  const agent = `agent-${agentId}`;
  let rows;
  try {
    const key = keyOfTranscript(stateRoot, sessionId, transcriptPath);
    const file = walkSubagents(subagentFolder(transcriptPath)).find((entry) => entry.agent === agent);
    if (file && scanTranscript({ stateRoot, key, transcriptPath: file.path, agent }) === null) return unavailable;
    rows = readUsageRows(stateRoot, { key }).filter((row) => row.agent === agent);
  } catch {
    return unavailable;
  }
  const spent = sumRows(rows).total;
  if (spent < bound) return null;
  return { code: 'spend_launch_bound_exceeded', reason: spendReason('spend_launch_bound_exceeded', { spent, bound }) };
}
