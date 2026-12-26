/* global process */
/**
 * Budget of a tool result by the occupancy of the context window (the pressure stage of the PostToolUse hook, OMC_PRESSURE_OUTPUT=1).
 * The free share of the auto-compaction window, less the input tokens and the tokens this session already accepted, bounds
 * the characters a result may keep. A result is cut only when that budget is below the static limit.
 */

import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { compressSessionDir } from './tool-output-compress.mjs';
import { withStateFileLockSync } from './state-lock.mjs';

const PRESSURE_STATIC_CHARS_DEFAULT = 25000;
// One token of text costs 1.25 tokens of the window; a token is taken as 4 characters. Idea from qwen-code (Apache-2.0).
const TOKEN_RESERVE = 1.25;
const CHARS_PER_TOKEN = 4;
const POINTER_BELOW_CHARS = 400;
const MARKER = 'Tool output truncated by OMC pressure budget';

/** The characters below which a result is cut at all: OMC_PRESSURE_STATIC_CHARS, 25000 by default. */
export function pressureStaticChars(env = process.env) {
  const value = Number(env.OMC_PRESSURE_STATIC_CHARS);
  return Number.isInteger(value) && value > 0 ? value : PRESSURE_STATIC_CHARS_DEFAULT;
}

/** The percentage of the window that auto-compaction starts at (CLAUDE_AUTOCOMPACT_PCT_OVERRIDE), 100 when unset or invalid. */
export function autoCompactPercent(env = process.env) {
  const value = Number(env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE);
  return Number.isFinite(value) && value > 0 && value <= 100 ? value : 100;
}

/**
 * Characters a result may keep: the free tokens below the threshold, divided by the 1.25 reserve, times 4. Never negative.
 */
export function pressureBudgetChars({ totalInputTokens, windowTokens, autoCompactPct = 100, acceptedTokens = 0 }) {
  const threshold = (windowTokens * autoCompactPct) / 100;
  const freeTokens = Math.floor((threshold - totalInputTokens - acceptedTokens) / TOKEN_RESERVE);
  return Math.max(0, freeTokens * CHARS_PER_TOKEN);
}

/**
 * Fits a text into `budget` characters, the marker included. Below 400 characters the text is replaced by a pointer line that names
 * the stored original; the path is never cut, and a pointer that would be longer than the text keeps the text as it is. Otherwise
 * the head is kept and the marker names the kept and total counts.
 */
export function fitToBudget(text, budget, path) {
  if (text.length <= budget) return text;
  const pointer = `Tool output omitted by OMC pressure budget (${text.length} chars), full output: ${path}`;
  const pointerOrText = pointer.length < text.length ? pointer : text;
  if (budget < POINTER_BELOW_CHARS) return pointerOrText;
  const markerFor = (kept) => `\n${MARKER}: kept ${kept} of ${text.length} chars, full output: ${path}`;
  // A deep state path can make the marker alone longer than the budget: below zero kept, slice(0, kept) would keep
  // almost the whole text. Use the pointer fallback whenever even an empty prefix does not fit.
  if (markerFor(0).length > budget) return pointerOrText;
  let kept = budget;
  while (kept > 0 && kept + markerFor(kept).length > budget) kept--;
  return text.slice(0, kept) + markerFor(kept);
}

const pressureFile = (stateRoot, session) => join(compressSessionDir(stateRoot, session), 'pressure.json');

/**
 * Runs `callback` under the state lock of the session's accepted count, so parallel results of one session share the budget. When the
 * lock is not acquired the callback does not run and the result stays as it was.
 */
export function withPressureLock(stateRoot, session, callback) {
  mkdirSync(compressSessionDir(stateRoot, session), { recursive: true, mode: 0o700 });
  return withStateFileLockSync(pressureFile(stateRoot, session), callback);
}

/** The tokens this session has accepted so far. A new input token count of the HUD starts the count again. */
export function readAcceptedTokens(stateRoot, session, totalInputTokens) {
  try {
    const stored = JSON.parse(readFileSync(pressureFile(stateRoot, session), 'utf8'));
    if (stored?.totalInputTokens === totalInputTokens && Number.isFinite(stored.acceptedTokens)) return stored.acceptedTokens;
  } catch {
    // no count yet, or an unreadable one: the session starts from zero
  }
  return 0;
}

/** Writes the accepted count atomically (a temporary file, then a rename). */
export function recordAcceptedTokens(stateRoot, session, totalInputTokens, acceptedTokens) {
  mkdirSync(compressSessionDir(stateRoot, session), { recursive: true, mode: 0o700 });
  const path = pressureFile(stateRoot, session);
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify({ totalInputTokens, acceptedTokens }), { mode: 0o600 });
  renameSync(temp, path);
}

/** The tokens a result adds to the accepted count: its length after the cut, a quarter of it. */
export const acceptedTokensOf = (text) => Math.ceil(text.length / CHARS_PER_TOKEN);
