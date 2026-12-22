/* global Buffer */
/**
 * Replanning hints from explicit human feedback.
 *
 * The record follows replan_hint_v0 in loopx (Apache-2.0, docs/product/foundations/reward-style-replanning.md):
 * a prefer or avoid hint with a summary, a strength, source refs, an expiry and hard_gate false. A hint is advisory:
 * it never grants permission or overrides a gate, claim, or scope.
 *
 * Every function takes omcRoot, the state root as getOmcRoot (src/lib/worktree-paths.ts) or resolveOmcStateRoot
 * (scripts/lib/state-root.mjs) returns it. Derived hints are computed from the human_reward rows of the decisions file of
 * the plan being handled, on every read, so the reward stays the source of truth. Manual hints and the ids of retired
 * hints live in <omcRoot>/state/replan-hints.json.
 */

import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from './atomic-write.mjs';
import { ultragoalPlanDir } from './ultragoal-plan.mjs';

const DAY_MS = 86_400_000;
const SUMMARY_MAX = 200;
const DEFAULT_EXPIRES_AFTER_DAYS = 30;
const MAX_EXPIRES_AFTER_DAYS = 365;
const DEFAULT_PREFER_MIN = 4;
const DEFAULT_AVOID_MAX = 2;
const DEFAULT_STRENGTH = 'medium';
const REWARD_MIN = 1;
const REWARD_MAX = 5;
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

export function replanHintsStorePath(omcRoot) {
  return join(omcRoot, 'state', 'replan-hints.json');
}

/**
 * The decisions file the hints read: ultragoalPlanDir picks the plan directory (the one the Stop and /goal hooks use). With a
 * plan id it is ultragoal/plans/<planId>; without one, the legacy ultragoal/ when its goals.json exists, else the only plan
 * under plans/, else the legacy ultragoal/. The rows are written to the same file by ultragoalDecisionsPath in
 * src/ultragoal/artifacts.ts, for the plan id that resolveActivePlanId picks.
 */
export function replanDecisionsPath(omcRoot, planId) {
  return join(ultragoalPlanDir(omcRoot, planId), 'decisions.jsonl');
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

/** Throws when the store is damaged: writers must not overwrite it, and readers report it (see replanHintsContext callers). */
function readStore(omcRoot) {
  const raw = readOptionalFile(replanHintsStorePath(omcRoot));
  if (raw.trim() === '') return { hints: [], retired: [] };
  const data = JSON.parse(raw);
  return {
    hints: Array.isArray(data.hints) ? data.hints : [],
    retired: Array.isArray(data.retired) ? data.retired : [],
  };
}

function writeStore(omcRoot, store) {
  atomicWriteFileSync(replanHintsStorePath(omcRoot), `${JSON.stringify({ version: 1, ...store }, null, 2)}\n`);
}

function readDecisionRows(omcRoot, planId) {
  const rows = [];
  for (const line of readOptionalFile(replanDecisionsPath(omcRoot, planId)).split('\n')) {
    if (line.trim() === '') continue;
    try {
      rows.push(JSON.parse(line));
    } catch {
      // An unreadable decisions line is not a hint.
    }
  }
  return rows;
}

/** One hint per human_reward row whose reward is on the 1 to 5 scale and outside the band between the thresholds. */
export function deriveReplanHints(rows, thresholds) {
  const hints = [];
  for (const row of rows) {
    if (row?.decision_kind !== 'human_reward' || typeof row.preview_id !== 'string' || typeof row.ts !== 'string') continue;
    const reward = Number(row.reward);
    // A value outside the scale gives no hint: its direction is unknown.
    if (!(reward >= REWARD_MIN && reward <= REWARD_MAX)) continue;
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
export function addReplanHint(omcRoot, input, now = new Date()) {
  if (!HINT_KINDS.has(input.hint_kind)) throw invalid('hint_kind must be prefer or avoid.');
  const hint = {
    id: `hint-${randomBytes(6).toString('hex')}`,
    hint_kind: input.hint_kind,
    strength: checkStrength(input.strength ?? DEFAULT_STRENGTH),
    summary: checkSummary(input.summary),
    source_refs: checkSourceRefs(input.source_refs),
    created_at: now.toISOString(),
    expires_after_days: checkExpiresAfterDays(input.expires_after_days),
    hard_gate: false,
  };
  const store = readStore(omcRoot);
  store.hints.push(hint);
  writeStore(omcRoot, store);
  return hint;
}

function allHints(omcRoot, thresholds, planId) {
  const store = readStore(omcRoot);
  return {
    store,
    hints: [...deriveReplanHints(readDecisionRows(omcRoot, planId), thresholds), ...store.hints],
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

/** The hints that apply now: not retired, not expired, strongest and newest first. planId picks the decisions of that plan. */
export function listReplanHints(omcRoot, { now = new Date(), thresholds, planId }) {
  const { store, hints } = allHints(omcRoot, thresholds, planId);
  return hints
    .filter((hint) => !store.retired.includes(hint.id) && isActive(hint, now))
    .sort(byPriority);
}

/** Retires a manual hint (removed) or a derived hint (its id is kept in the retired list). */
export function retireReplanHint(omcRoot, id, { thresholds, planId }) {
  const { store, hints } = allHints(omcRoot, thresholds, planId);
  if (!hints.some((hint) => hint.id === id)) throw new ReplanHintError('unknown_hint', `Unknown hint id: ${id}`);
  const manualCount = store.hints.length;
  store.hints = store.hints.filter((hint) => hint.id !== id);
  if (store.hints.length === manualCount && !store.retired.includes(id)) store.retired.push(id);
  writeStore(omcRoot, store);
}

/** Changes a manual hint. Derived hints are read-only: retire them and add a manual hint instead. */
export function editReplanHint(omcRoot, id, patch, { thresholds, planId }) {
  const store = readStore(omcRoot);
  const hint = store.hints.find((candidate) => candidate.id === id);
  if (!hint) {
    if (deriveReplanHints(readDecisionRows(omcRoot, planId), thresholds).some((candidate) => candidate.id === id)) {
      throw new ReplanHintError('derived_hint', 'A derived hint is read-only: retire it and add a manual hint instead.');
    }
    throw new ReplanHintError('unknown_hint', `Unknown hint id: ${id}`);
  }
  if (patch.summary !== undefined) hint.summary = checkSummary(patch.summary);
  if (patch.strength !== undefined) hint.strength = checkStrength(patch.strength);
  if (patch.expires_after_days !== undefined) hint.expires_after_days = checkExpiresAfterDays(patch.expires_after_days);
  writeStore(omcRoot, store);
  return hint;
}

/**
 * The [REPLAN HINTS] block: at most three hints, at most 600 bytes. A hint that would exceed the byte limit is skipped,
 * and the hints after it are still tried. Returns an empty string when no hint fits.
 */
export function buildReplanHintsBlock(hints) {
  const lines = [BLOCK_HEADER];
  let count = 0;
  for (const hint of hints) {
    if (count === BLOCK_HINT_LIMIT) break;
    const line = `- ${hint.hint_kind} (${hint.strength}): ${hint.summary} [${hint.source_refs[0]}]`;
    if (Buffer.byteLength([...lines, line].join('\n'), 'utf8') > BLOCK_MAX_BYTES) continue;
    lines.push(line);
    count += 1;
  }
  return lines.length === 1 ? '' : lines.join('\n');
}

/** The block for the hints active in omcRoot now, or an empty string. Callers check the OMC_REPLAN_HINTS switch first. */
export function replanHintsContext(omcRoot, thresholds, { now = new Date(), planId } = {}) {
  return buildReplanHintsBlock(listReplanHints(omcRoot, { now, thresholds, planId }));
}
