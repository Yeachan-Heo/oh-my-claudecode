/* global Buffer */
/**
 * Replanning hints from explicit human feedback.
 *
 * The record follows replan_hint_v0 in loopx (Apache-2.0, docs/product/foundations/reward-style-replanning.md):
 * a prefer or avoid hint with a summary, a strength, source refs, an expiry and hard_gate false. A hint only
 * reorders candidates; it never grants permission or overrides a gate, claim, or scope.
 *
 * Derived hints are computed from human_reward rows of .omc/ultragoal/decisions.jsonl on every read, so the
 * reward stays the source of truth. Manual hints and the ids of retired hints live in .omc/state/replan-hints.json.
 */

import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from './atomic-write.mjs';

const DAY_MS = 86_400_000;
const SUMMARY_MAX = 200;
const TOPIC_MAX = 80;
const DEFAULT_EXPIRES_AFTER_DAYS = 30;
const MAX_EXPIRES_AFTER_DAYS = 365;
const DEFAULT_PREFER_MIN = 4;
const DEFAULT_AVOID_MAX = 2;
const DEFAULT_STRENGTH = 'medium';
const HINT_KINDS = new Set(['prefer', 'avoid']);
const STRENGTH_WEIGHT = { low: 1, medium: 2, high: 3 };
const BLOCK_HINT_LIMIT = 3;
const BLOCK_MAX_BYTES = 600;
const BLOCK_HEADER = '[REPLAN HINTS] Advisory only: hints never override a gate, claim, or scope.';

export class ReplanHintError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ReplanHintError';
    this.code = code;
  }
}

export function replanHintsStorePath(cwd) {
  return join(cwd, '.omc', 'state', 'replan-hints.json');
}

export function replanDecisionsPath(cwd) {
  return join(cwd, '.omc', 'ultragoal', 'decisions.jsonl');
}

/** The reward scale thresholds: a human_reward at or above preferMin gives a prefer hint, at or below avoidMax an avoid hint. */
export function replanThresholdsFrom(preferMin, avoidMax) {
  return { preferMin: parseThreshold(preferMin, DEFAULT_PREFER_MIN), avoidMax: parseThreshold(avoidMax, DEFAULT_AVOID_MAX) };
}

function parseThreshold(raw, fallback) {
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? value : fallback;
}

function collapse(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

/** The file as text, or an empty string when it does not exist. */
function readOptionalFile(path) {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
}

function readStore(cwd) {
  const raw = readOptionalFile(replanHintsStorePath(cwd));
  if (raw.trim() === '') return { hints: [], retired: [] };
  const data = JSON.parse(raw);
  return {
    hints: Array.isArray(data.hints) ? data.hints : [],
    retired: Array.isArray(data.retired) ? data.retired : [],
  };
}

function writeStore(cwd, store) {
  atomicWriteFileSync(replanHintsStorePath(cwd), `${JSON.stringify({ version: 1, ...store }, null, 2)}\n`);
}

function readDecisionRows(cwd) {
  const rows = [];
  for (const line of readOptionalFile(replanDecisionsPath(cwd)).split('\n')) {
    if (line.trim() === '') continue;
    try {
      rows.push(JSON.parse(line));
    } catch {
      // An unreadable decisions line is not a hint.
    }
  }
  return rows;
}

/** One hint per human_reward row whose reward is outside the band between the thresholds. */
export function deriveReplanHints(rows, thresholds) {
  const hints = [];
  for (const row of rows) {
    if (row?.decision_kind !== 'human_reward' || typeof row.preview_id !== 'string' || typeof row.ts !== 'string') continue;
    const reward = Number(row.reward);
    let hintKind;
    if (reward >= thresholds.preferMin) hintKind = 'prefer';
    else if (reward <= thresholds.avoidMax) hintKind = 'avoid';
    else continue;
    const summary = collapse(row.reason_summary).slice(0, SUMMARY_MAX);
    if (summary === '') continue;
    const ref = `decision:${row.preview_id}`;
    hints.push({
      id: ref,
      hint_kind: hintKind,
      topic: null,
      strength: DEFAULT_STRENGTH,
      summary,
      source_refs: [ref],
      created_at: row.ts,
      expires_after_days: DEFAULT_EXPIRES_AFTER_DAYS,
      hard_gate: false,
    });
  }
  return hints;
}

function invalid(message) {
  return new ReplanHintError('invalid_input', message);
}

function checkSummary(value) {
  const summary = collapse(value);
  if (summary === '') throw invalid('Missing summary.');
  if (summary.length > SUMMARY_MAX) throw invalid(`summary is longer than ${SUMMARY_MAX} characters.`);
  return summary;
}

function checkStrength(value) {
  if (!Object.hasOwn(STRENGTH_WEIGHT, value)) throw invalid('strength must be low, medium or high.');
  return value;
}

function checkTopic(value) {
  if (value === undefined || value === null) return null;
  const topic = collapse(value);
  if (topic === '') return null;
  if (topic.length > TOPIC_MAX) throw invalid(`topic is longer than ${TOPIC_MAX} characters.`);
  return topic;
}

function checkExpiresAfterDays(value) {
  if (value === undefined) return DEFAULT_EXPIRES_AFTER_DAYS;
  const days = Number(value);
  if (!Number.isInteger(days) || days < 1 || days > MAX_EXPIRES_AFTER_DAYS) {
    throw invalid(`expires_after_days must be an integer from 1 to ${MAX_EXPIRES_AFTER_DAYS}.`);
  }
  return days;
}

function checkSourceRefs(value) {
  const refs = Array.isArray(value) ? value.map((ref) => collapse(ref)).filter((ref) => ref !== '') : [];
  if (refs.length === 0) throw invalid('source_refs is required: name the decision or run the hint comes from (--source-ref).');
  return refs;
}

/** Adds a manual hint. Refused without source_refs; the id is generated and hard_gate is always false. */
export function addReplanHint(cwd, input, now = new Date()) {
  if (!HINT_KINDS.has(input.hint_kind)) throw invalid('hint_kind must be prefer or avoid.');
  const hint = {
    id: `hint-${randomBytes(6).toString('hex')}`,
    hint_kind: input.hint_kind,
    topic: checkTopic(input.topic),
    strength: checkStrength(input.strength ?? DEFAULT_STRENGTH),
    summary: checkSummary(input.summary),
    source_refs: checkSourceRefs(input.source_refs),
    created_at: now.toISOString(),
    expires_after_days: checkExpiresAfterDays(input.expires_after_days),
    hard_gate: false,
  };
  const store = readStore(cwd);
  store.hints.push(hint);
  writeStore(cwd, store);
  return hint;
}

function allHints(cwd, thresholds) {
  const store = readStore(cwd);
  return {
    store,
    hints: [...deriveReplanHints(readDecisionRows(cwd), thresholds), ...store.hints],
  };
}

function isActive(hint, now) {
  return now.getTime() < Date.parse(hint.created_at) + hint.expires_after_days * DAY_MS;
}

function byPriority(a, b) {
  const byStrength = STRENGTH_WEIGHT[b.strength] - STRENGTH_WEIGHT[a.strength];
  if (byStrength !== 0) return byStrength;
  if (a.created_at === b.created_at) return 0;
  return a.created_at < b.created_at ? 1 : -1;
}

/** The hints that apply now: not retired, not expired, strongest and newest first. */
export function listReplanHints(cwd, { now = new Date(), thresholds }) {
  const { store, hints } = allHints(cwd, thresholds);
  return hints
    .filter((hint) => !store.retired.includes(hint.id) && isActive(hint, now))
    .sort(byPriority);
}

/** Retires a manual hint (removed) or a derived hint (its id is kept in the retired list). */
export function retireReplanHint(cwd, id, { thresholds }) {
  const { store, hints } = allHints(cwd, thresholds);
  if (!hints.some((hint) => hint.id === id)) throw new ReplanHintError('unknown_hint', `Unknown hint id: ${id}`);
  const manualCount = store.hints.length;
  store.hints = store.hints.filter((hint) => hint.id !== id);
  if (store.hints.length === manualCount && !store.retired.includes(id)) store.retired.push(id);
  writeStore(cwd, store);
}

/** Changes a manual hint. Derived hints are read-only: retire them and add a manual hint instead. */
export function editReplanHint(cwd, id, patch, { thresholds }) {
  const store = readStore(cwd);
  const hint = store.hints.find((candidate) => candidate.id === id);
  if (!hint) {
    if (deriveReplanHints(readDecisionRows(cwd), thresholds).some((candidate) => candidate.id === id)) {
      throw new ReplanHintError('derived_hint', 'A derived hint is read-only: retire it and add a manual hint instead.');
    }
    throw new ReplanHintError('unknown_hint', `Unknown hint id: ${id}`);
  }
  if (patch.summary !== undefined) hint.summary = checkSummary(patch.summary);
  if (patch.strength !== undefined) hint.strength = checkStrength(patch.strength);
  if (patch.topic !== undefined) hint.topic = checkTopic(patch.topic);
  if (patch.expires_after_days !== undefined) hint.expires_after_days = checkExpiresAfterDays(patch.expires_after_days);
  writeStore(cwd, store);
  return hint;
}

/**
 * The [REPLAN HINTS] block: at most three hints, at most 600 bytes. A hint that would exceed the byte limit is left out.
 * Returns an empty string when no hint fits.
 */
export function buildReplanHintsBlock(hints) {
  const lines = [BLOCK_HEADER];
  for (const hint of hints.slice(0, BLOCK_HINT_LIMIT)) {
    const line = `- ${hint.hint_kind} (${hint.strength}): ${hint.summary} [${hint.source_refs[0]}]`;
    if (Buffer.byteLength([...lines, line].join('\n'), 'utf8') > BLOCK_MAX_BYTES) break;
    lines.push(line);
  }
  return lines.length === 1 ? '' : lines.join('\n');
}

/** The block for the hints active in cwd now, or an empty string. Callers check the OMC_REPLAN_HINTS switch first. */
export function replanHintsContext(cwd, thresholds, now = new Date()) {
  return buildReplanHintsBlock(listReplanHints(cwd, { now, thresholds }));
}
