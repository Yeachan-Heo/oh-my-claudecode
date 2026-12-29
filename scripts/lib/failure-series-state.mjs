// The repeated-failure series of a failed tool call (PostToolUseFailure). Shared by the plugin hook
// (scripts/post-tool-use-failure.mjs) and the standalone template (templates/hooks/post-tool-use-failure.mjs).
// The caller holds the state lock, reads the session state (last-tool-error-state.json) and passes it in.
//
// The state (version 2) keeps the latest series at the top level and up to SERIES_KEEP - 1 other series in
// `series` (newest first); a series is keyed by errorSeriesKey (jev-failure-signature.mjs). Only hashes, the
// masked tool name and flags are stored: never the tool input or the raw error.
// OMC_JEV_FAILURE_SERIES=0 turns the series off (failureSeriesOn): the hooks then write the version 1 state.

import { Buffer } from 'node:buffer';
import { atomicWriteFileSync } from './atomic-write.mjs';
import { callKey, errorSeriesKey, finalThreshold, nudgeThreshold, SERIES_WINDOW_MS } from './jev-failure-signature.mjs';

// Do not persist tool input or raw errors: either can contain credentials.
export const GENERIC_ERROR_CLASS = 'Tool execution failed (details omitted for privacy).';

// Package gap of the one-attempt-per-model-response rule: two failures of one series within this
// window count as a single attempt when no package key (the model response id) is known.
const PACKAGE_GAP_MS = 2000;
// Byte limit of the series state file (progressive string-field cuts keep the file under it).
const STATE_LIMIT_BYTES = 4096;
// The state keeps the recent series: at most SERIES_KEEP series in all, under SERIES_LIST_LIMIT_BYTES
// for the `series` list, so alternating failures of two commands each reach the threshold.
const SERIES_KEEP = 5;
const SERIES_LIST_LIMIT_BYTES = 4096;

/** The series switch: on unless OMC_JEV_FAILURE_SERIES is 0. */
export function failureSeriesOn(env = process.env) {
  return String(env.OMC_JEV_FAILURE_SERIES ?? '').trim() !== '0';
}

// Repeated-failure series, keyed by (tool, error signature) instead of the bare tool name. A
// mutating command with a recognized target path keys the series by the path instead, so one file
// ground in a circle by different methods is one series. The package rule (one attempt per model
// response) is kept; the series window is SERIES_WINDOW_MS.
function countFailureSeries(existingState, seriesKey, currentTime, packageKey) {
  // The key already holds the tool name, and the stored `tool_name` may be cut by the state limit.
  const sameSeries = existingState
    && existingState.version === 2 // an old (pre-series) or broken state starts a fresh series
    && existingState.error_key === seriesKey
    && Number.isFinite(new Date(existingState.timestamp).getTime());
  if (!sameSeries || currentTime - new Date(existingState.timestamp).getTime() > SERIES_WINDOW_MS) {
    return { n: 1, newAttempt: true, newSeries: true };
  }
  const samePackage = packageKey
    ? (existingState.package_key === packageKey)
    : (currentTime - (existingState.package_ts || 0) < PACKAGE_GAP_MS);
  if (samePackage) return { n: existingState.retry_count || 1, newAttempt: false }; // one attempt per response: no counting
  return { n: (existingState.retry_count || 1) + 1, newAttempt: true };
}

// Steering texts of a series. The nudge fires once per series at the nudge threshold; at the
// final threshold the final state fires once per series.
function seriesNudgeText(toolName, n) {
  return `[OMC FAILURE SERIES] Tool "${toolName}" returned the same error signature ${n} times in this series. Do not repeat the same action: inspect the latest failure, name the cause, pick a materially different approach (a different tool or different input) and run the narrowest verifying step; if the same error returns after two failed methods, end the turn with a line \`BLOCKED: <reason, at least 20 characters>\`. Do not write a report about this notice: at most one short sentence and resume the task.`;
}

function seriesEndStateText(toolName, n) {
  return `[OMC FAILURE SERIES: FINAL] Tool "${toolName}" has failed ${n} times with the same signature: two different methods failed. Stop retrying the same approach: try a different command or check dependencies; if the remaining work cannot be performed, end the turn with a line \`BLOCKED: <reason, at least 20 characters>\`; further repeats of the same action change nothing.`;
}

// Cuts every string longer than `limit` in the latest call and in each series entry; the hash keys stay whole.
function cutStrings(state, limit) {
  const cut = (entry) => {
    const out = { ...entry };
    for (const k of Object.keys(out)) {
      if (typeof out[k] === 'string' && !k.endsWith('_key') && out[k].length > limit) out[k] = out[k].slice(0, limit);
    }
    return out;
  };
  const out = cut(state);
  if (Array.isArray(state.series)) out.series = state.series.map(cut);
  return out;
}

// Write the failure-series state (version 2) under a hard byte limit: when the JSON exceeds it,
// string fields are progressively cut until it fits. Fail-open like the base write.
function writeFailureSeriesState(statePath, toolName, retryCount, additional = {}) {
  let errorState = {
    version: 2,
    tool_name: toolName,
    error: GENERIC_ERROR_CLASS,
    timestamp: new Date().toISOString(),
    retry_count: retryCount,
    ...additional,
  };

  try {
    let text = JSON.stringify(errorState, null, 2);
    if (Buffer.byteLength(text) > STATE_LIMIT_BYTES) {
      let trimmed = errorState;
      for (const limit of [1200, 800, 400, 200, 100, 50, 20, 8]) {
        trimmed = cutStrings(trimmed, limit);
        text = JSON.stringify(trimmed, null, 2);
        if (Buffer.byteLength(text) <= STATE_LIMIT_BYTES) break;
      }
      // Last resort: the oldest other series go one at a time (`series` is newest first); the latest call stays.
      while (Buffer.byteLength(text) > STATE_LIMIT_BYTES && Array.isArray(trimmed.series) && trimmed.series.length > 0) {
        trimmed = { ...trimmed, series: trimmed.series.slice(0, -1) };
        text = JSON.stringify(trimmed, null, 2);
      }
      errorState = trimmed;
    }
    atomicWriteFileSync(statePath, text);
  } catch {}
}

// The stored series of an error key: the top level or an entry of `series`, or null.
function seriesOf(state, seriesKey) {
  const entries = [state, ...(Array.isArray(state?.series) ? state.series : [])];
  return entries.find((e) => e && e.error_key === seriesKey) ?? null;
}

// The `series` list written with this call: the other kept series by recency. The call's own series is the
// top level, so it is left out here; a stored entry with the same key is replaced by it.
function recentSeries(state, own) {
  const seen = new Set([own.error_key]);
  const others = [state, ...(Array.isArray(state?.series) ? state.series : [])]
    .filter((e) => e && typeof e === 'object' && typeof e.error_key === 'string')
    .sort((a, b) => (Date.parse(b.timestamp) || 0) - (Date.parse(a.timestamp) || 0));
  const list = [];
  for (const e of others) {
    if (seen.has(e.error_key)) continue;
    seen.add(e.error_key);
    const entry = { ...e };
    delete entry.series;
    list.push(entry);
  }
  let kept = list.slice(0, SERIES_KEEP - 1);
  while (kept.length > 0 && Buffer.byteLength(JSON.stringify(kept)) > SERIES_LIST_LIMIT_BYTES) kept = kept.slice(0, -1);
  return kept;
}

/**
 * Counts one failed call in its series and writes the series state. The caller holds the state lock and
 * passes the state it read under that lock. `packageKey` is the id of the model response, or null when unknown
 * (the time-gap fallback applies). Returns the series number, the steering text of this call (null = base
 * guidance), and `final`: the steering text is the final state of its series.
 */
export function recordFailureSeries(statePath, existingState, { toolName, toolInput, error, packageKey = null, now = Date.now() }) {
  const { hash: signatureHash, key: seriesKey, pathHash } = errorSeriesKey(toolName, toolInput, error);
  const prior = seriesOf(existingState, seriesKey); // this call's series among the recent ones
  const series = countFailureSeries(prior, seriesKey, now, packageKey);
  // A fresh series starts with fresh flags; flags are latched per series (each fires once).
  const previous = (series.newSeries || !prior)
    ? { nudge: false, end: false }
    : { nudge: prior.nudge_sent === 1, end: prior.end_sent === 1 };
  let steeringText = null;
  let flags = previous;
  if (series.newAttempt) { // a package member fires nothing (one attempt per model response)
    if (series.n >= finalThreshold() && !previous.end) { // final state fires once per series
      steeringText = seriesEndStateText(toolName, series.n);
      flags = { nudge: true, end: true };
    } else if (series.n >= nudgeThreshold() && !previous.nudge && !previous.end) { // nudge fires once per series
      steeringText = seriesNudgeText(toolName, series.n);
      flags = { nudge: true, end: false };
    }
  }

  const fields = {
    signature_hash: signatureHash,
    path_hash: pathHash,
    error_key: seriesKey,
    call_key: callKey(toolName, toolInput),
    package_key: packageKey || null,
    package_ts: now,
    nudge_sent: flags.nudge ? 1 : 0,
    end_sent: flags.end ? 1 : 0,
  };
  const own = { version: 2, tool_name: toolName, error: GENERIC_ERROR_CLASS, timestamp: new Date(now).toISOString(), retry_count: series.n, ...fields };
  const others = recentSeries(existingState, own);
  writeFailureSeriesState(statePath, toolName, series.n, others.length > 0 ? { ...fields, series: others } : fields); // no empty `series` list
  return { retryCount: series.n, steeringText, final: steeringText !== null && flags.end };
}
