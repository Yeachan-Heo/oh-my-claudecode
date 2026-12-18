/**
 * Call conditions (`when`) of content rules, OMC_CONTENT_RULES_WHEN=1. A rule's `when` block is a flow map of keys that must
 * all hold for the call the rule is matched on. This module checks the keys and evaluates them against the call: the tool,
 * the path (a glob, as path rules use), the command, the size and the line count of the text the rule reads, and the exit
 * code of a Bash result. Keys that read the transcript, the active goal or a judge are checked here too (see below).
 */

import { Buffer } from 'node:buffer';

/** Keys of a `when` block that are compared with a number: ">20000", "!=0", "3" (equal). */
const NUMBER_KEYS = new Set(['bytes', 'lines', 'exit_code']);
/** Keys whose value is a regular expression, case-insensitive like a condition. */
const PATTERN_KEYS = new Set(['command']);
/** Keys whose value is a plain string: the name of the tool, or a glob for the path. */
const STRING_KEYS = new Set(['tool', 'path']);
/** Every key a `when` block may hold in this module. */
const PLAIN_KEYS = new Set([...NUMBER_KEYS, ...PATTERN_KEYS, ...STRING_KEYS]);

const COMPARISON = /^(>=|<=|!=|==|>|<|=)?\s*(-?\d+(?:\.\d+)?)$/;

/** The exit code of a Bash result, from its `Exit code N` text, or undefined when the text has none. */
export function exitCodeOf(text) {
  const match = /Exit code (\d+)/.exec(text);
  return match ? Number(match[1]) : undefined;
}

/** The number of lines of a text: a final line break does not start another line. */
export function lineCountOf(text) {
  if (text === '') return 0;
  return text.replace(/\r?\n$/, '').split(/\r?\n/).length;
}

/** A comparison such as ">=3" as { op, number }, or null when the value is not one. A bare number compares for equality. */
export function parseComparison(value) {
  if (typeof value !== 'string') return null;
  const match = COMPARISON.exec(value.trim());
  if (!match) return null;
  return { op: match[1] ?? '=', number: Number(match[2]) };
}

function compareNumber(comparison, actual) {
  if (actual === undefined) return false;
  switch (comparison.op) {
    case '>': return actual > comparison.number;
    case '>=': return actual >= comparison.number;
    case '<': return actual < comparison.number;
    case '<=': return actual <= comparison.number;
    case '!=': return actual !== comparison.number;
    default: return actual === comparison.number;
  }
}

function patternOf(value) {
  try {
    return new RegExp(value, 'i');
  } catch {
    return null;
  }
}

function plainValueIsValid(key, value) {
  if (NUMBER_KEYS.has(key)) return parseComparison(value) !== null;
  if (PATTERN_KEYS.has(key)) return typeof value === 'string' && patternOf(value) !== null;
  return typeof value === 'string' && value.trim() !== '';
}

/**
 * Whether a rule's `when` block is usable: a block with only known keys, each with a value of its kind. A rule without a
 * `when` block is always usable. An unusable block skips the rule (reason `invalid-when`).
 */
export function whenIsValid(when) {
  if (when === undefined) return true;
  return Object.entries(when).every(([key, value]) => PLAIN_KEYS.has(key) && plainValueIsValid(key, value));
}

/**
 * Whether every key of a usable `when` block holds for the call. `call` holds: toolName, filePath (the path the call names),
 * command (the command of a Bash-like call), text (the text the rule reads: tool input or tool response), exitCode, and the
 * rules injector (`injector`, for the path glob) with the project root of the rule (`projectRoot`). A key the call cannot
 * give (no command, no exit code, no path) does not hold.
 */
export function whenHolds(when, call) {
  return Object.entries(when).every(([key, value]) => keyHolds(key, value, call));
}

function keyHolds(key, value, call) {
  const text = call.text ?? '';
  switch (key) {
    case 'tool':
      return String(call.toolName ?? '').toLowerCase() === value.trim().toLowerCase();
    case 'path':
      return call.filePath !== undefined && Boolean(call.injector?.matchingGlob(value, call.filePath, call.projectRoot ?? null));
    case 'command':
      return typeof call.command === 'string' && patternOf(value).test(call.command);
    case 'bytes':
      return compareNumber(parseComparison(value), Buffer.byteLength(text, 'utf8'));
    case 'lines':
      return compareNumber(parseComparison(value), lineCountOf(text));
    case 'exit_code':
      return compareNumber(parseComparison(value), call.exitCode);
    default:
      return false;
  }
}
