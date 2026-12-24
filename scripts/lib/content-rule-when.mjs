/**
 * Call conditions (`when`) of content rules, OMC_CONTENT_RULES_WHEN=1. A rule's `when` block is a flow map of keys that must
 * all hold for the call the rule is matched on, after the rule's text condition (if any) matched. This module checks the keys
 * and evaluates them against the call: the tool, the path (a glob, as path rules use), the command, the size and the line
 * count of the text the rule reads, the exit code of a Bash result, the intent (the start of the last user message), the goal
 * (the objective of the active ultragoal), and the recent calls (the last five tool calls of the transcript).
 */

import { Buffer } from 'node:buffer';

/** Characters of the last user message the `intent` key reads and the judges see: its start. */
export const INTENT_CHARS = 200;
/** Tool calls the `recent_calls` key reads: the last ones of the transcript. */
export const RECENT_CALLS = 5;

/** Keys of a `when` block that are compared with a number: ">20000", "!=0", "3" (equal). */
const NUMBER_KEYS = new Set(['bytes', 'lines', 'exit_code']);
/** Keys whose value is a regular expression, case-insensitive like a condition. */
const PATTERN_KEYS = new Set(['command', 'intent', 'goal']);
/** Keys whose value is a plain string: the name of the tool, or a glob for the path. */
const STRING_KEYS = new Set(['tool', 'path']);
/** Every key a `when` block may hold in this module. */
const PLAIN_KEYS = new Set([...NUMBER_KEYS, ...PATTERN_KEYS, ...STRING_KEYS, 'recent_calls']);

const COMPARISON = /^(>=|<=|!=|==|>|<|=)?\s*(-?\d+(?:\.\d+)?)$/;
/** Keys that read a judge's answer: `noul.<name>` and `score.<name>` compare a number, `class.<name>` a choice. */
const JUDGE_KEY = /^(noul|score|class)\.([A-Za-z0-9_-]+)$/;

/**
 * The exit code of a Bash result, from a line `Exit code N` (or `Error: Exit code N`, the host's form of a failure), or
 * undefined when the text has none. A result that succeeded carries no code, so `exit_code: "0"` never holds: only a
 * failure has a code to read.
 */
export function exitCodeOf(text) {
  const match = /^(?:Error: )?Exit code (\d+)\s*$/m.exec(text);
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

function recentCallsIsValid(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.keys(value).every((key) => key === 'count' || key === 'match')
    && parseComparison(value.count) !== null
    && (value.match === undefined || (typeof value.match === 'string' && patternOf(value.match) !== null));
}

function plainValueIsValid(key, value) {
  if (NUMBER_KEYS.has(key)) return parseComparison(value) !== null;
  if (PATTERN_KEYS.has(key)) return typeof value === 'string' && patternOf(value) !== null;
  if (key === 'recent_calls') return recentCallsIsValid(value);
  return typeof value === 'string' && value.trim() !== '';
}

function judgeValueIsValid(kind, spec, value) {
  if (!spec) return false;
  if (kind === 'class') return spec.type === 'choice' && typeof value === 'string' && value.trim() !== '';
  if (kind === 'noul') return spec.type === 'noul' && parseComparison(value) !== null;
  return spec.type === 'score' && parseComparison(value) !== null;
}

/**
 * Whether a rule's `when` block is usable: only known keys, each with a value of its kind, and each judge key naming a
 * classifier block of the rule with the matching type (`noul.<name>` a noul block, `score.<name>` a score block, `class.<name>`
 * a choice block). A rule without a `when` block is always usable. An unusable block skips the rule (reason `invalid-when`).
 */
export function whenIsValid(when, classifier = {}) {
  if (when === undefined) return true;
  return Object.entries(when).every(([key, value]) => {
    if (PLAIN_KEYS.has(key)) return plainValueIsValid(key, value);
    const judge = JUDGE_KEY.exec(key);
    return judge !== null && judgeValueIsValid(judge[1], Object.hasOwn(classifier, judge[2]) ? classifier[judge[2]] : undefined, value);
  });
}

/**
 * Whether every key of a usable `when` block holds for the call. `call` holds: toolName, filePath (the path the call names),
 * command (the command of a Bash-like call), text (the text the rule reads: tool input or tool response), exitCode, the rules
 * injector (`injector`, for the path glob) with the project root of the rule (`projectRoot`), and the context the rules read:
 * intent, goal (strings) and recentCalls (the targets of the recent tool calls, newest last). A key the call cannot give
 * (no command, no exit code, no path, no intent, no goal) does not hold.
 */
export function whenHolds(when, call) {
  return Object.entries(when).every(([key, value]) => JUDGE_KEY.test(key) || keyHolds(key, value, call));
}

/** The judge keys of a `when` block: { kind, name, value } for each `noul.<name>`, `score.<name>` or `class.<name>` key. */
export function judgeKeysOf(when) {
  if (when === undefined) return [];
  return Object.entries(when).flatMap(([key, value]) => {
    const judge = JUDGE_KEY.exec(key);
    return judge ? [{ kind: judge[1], name: judge[2], value }] : [];
  });
}

/**
 * Whether the judge keys of a `when` block hold for the facts of the judge (`{ noul, score, choice }` maps from the block name
 * to the answer, see content-rule-judge.mjs), or null when the judge gave no facts: then no judge key holds.
 */
export function judgeKeysHold(when, facts) {
  return judgeKeysOf(when).every(({ kind, name, value }) => {
    if (!facts) return false;
    if (kind === 'class') return facts.choice[name] === value.trim().toLowerCase();
    return compareNumber(parseComparison(value), kind === 'noul' ? facts.noul[name] : facts.score[name]);
  });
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
    case 'intent':
      return typeof call.intent === 'string' && call.intent !== '' && patternOf(value).test(call.intent.slice(0, INTENT_CHARS));
    case 'goal':
      return typeof call.goal === 'string' && call.goal !== '' && patternOf(value).test(call.goal);
    case 'recent_calls':
      // Undefined when the transcript could not be read: the count is then unknown, and the key does not hold.
      return Array.isArray(call.recentCalls) && recentCallsHold(value, call.recentCalls);
    default:
      return false;
  }
}

function recentCallsHold(value, targets) {
  const pattern = value.match === undefined ? null : patternOf(value.match);
  const count = targets.filter((target) => pattern === null || pattern.test(target)).length;
  return compareNumber(parseComparison(value.count), count);
}

/** The keys of a `when` block that need context beyond the call (the transcript or the active goal). */
export function contextKeysOf(when) {
  return when === undefined ? [] : Object.keys(when).filter((key) => key === 'intent' || key === 'goal' || key === 'recent_calls');
}

/**
 * The whole last user message of a transcript (the entries of transcript-reader.mjs), or '' when there is none. It is not cut here: a
 * cut before the secret masking could leave part of a stored value, so the cut to INTENT_CHARS happens after it.
 */
export function intentOf(entries) {
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (entry.kind === 'user' && typeof entry.text === 'string') return entry.text;
  }
  return '';
}

/** The targets (command, path or pattern) of the last RECENT_CALLS tool calls of a transcript, newest last. */
export function recentCallsOf(entries) {
  return entries.filter((entry) => entry.kind === 'tool_use').slice(-RECENT_CALLS).map((entry) => entry.target ?? '');
}
