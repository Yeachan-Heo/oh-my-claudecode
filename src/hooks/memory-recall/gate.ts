/**
 * What the recall hook may look at: the mode and gate switches, whether a prompt is the user's own words,
 * whether it asks about the past, and the text that may leave the process as a query.
 */

import { userWords } from '../memory-capture/transcript.js';
import { loadSecretLiterals } from '../../../scripts/lib/secret-literals.mjs';
import { maskHighConfidenceSecrets, maskPrivateKeys } from '../../../scripts/lib/jev-mask.mjs';

/** off: the hook does nothing. shadow: the same path, recorded instead of injected. on: injected. */
export type RecallMode = 'off' | 'shadow' | 'on';

/** escalate: search only for past questions. always: search for every user prompt. */
export type RecallGate = 'escalate' | 'always';

/** OMC_MEMORY_RECALL. Any other value is off. */
export function recallMode(env: NodeJS.ProcessEnv = process.env): RecallMode {
  const value = String(env.OMC_MEMORY_RECALL ?? '').trim().toLowerCase();
  if (value === 'on' || value === 'shadow') return value;
  return 'off';
}

/** OMC_MEMORY_RECALL_GATE. Any other value is escalate. */
export function recallGate(env: NodeJS.ProcessEnv = process.env): RecallGate {
  return String(env.OMC_MEMORY_RECALL_GATE ?? '').trim().toLowerCase() === 'always' ? 'always' : 'escalate';
}

// Wording of a question about the past, in Polish and English. A letter on either side of a word breaks the match.
const PAST_QUESTION = /(?<!\p{L})(ostatnio|wcześniej|pamiętasz|jak ustaliliśmy|dlaczego wybraliśmy|last time|we decided|remember)(?!\p{L})/iu;

/** Whether the prompt asks about something that was settled before. */
export function isPastQuestion(prompt: string): boolean {
  return PAST_QUESTION.test(prompt);
}

// `omc: no-recall <prompt>` on the first line: this prompt gets no recall, in any letter case. It takes effect only with
// OMC_OFF_RECORD=1, the switch of the record commands (the same rule as isNoRecallPrompt in scripts/lib/off-record-gate.mjs).
const NO_RECALL_LINE = /^omc: no-recall(?=\s|$)/i;

export function isNoRecallTurn(prompt: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env.OMC_OFF_RECORD ?? '').trim() === '1' && NO_RECALL_LINE.test(prompt.trimStart());
}

// Prompts that the host sends on its own: a background report, a scheduled task, a message from another session.
const SYSTEM_PREFIXES = ['<task-notification', '<scheduled-task', '<cross-session-message', 'Another Claude session sent a message:'];
const MIN_PROMPT_CHARS = 12;

/**
 * The user's words of a prompt, with host blocks cut, or null when the prompt is not words the user typed: a slash
 * command, too short, or a host-generated message. The host rule is the one memory capture applies to the transcript
 * (userWords): host blocks and notices are not the user's words.
 */
export function userPromptWords(prompt: string): string | null {
  const text = prompt.trim();
  if (text.startsWith('/')) return null;
  if ([...text].length < MIN_PROMPT_CHARS) return null;
  if (SYSTEM_PREFIXES.some(prefix => text.startsWith(prefix))) return null;
  return userWords(JSON.stringify({ type: 'user', message: { content: text } }));
}

/**
 * Whether the prompt is words the user typed: not a slash command, long enough, and not a host-generated message.
 */
export function isUserPrompt(prompt: string): boolean {
  return userPromptWords(prompt) !== null;
}

const QUERY_CHARS = 512;
/** Only the start of a prompt is scanned, so the regexes below stay fast on very long input. */
const SCAN_CHARS = 4096;
const FENCED_CODE = /```[\s\S]*?```/g;
// A quoted secret value handles backslash escapes and ends at its closing quote or at the end of the scanned text; an
// unquoted one runs to whitespace. Both assignment and option patterns share it, so they cannot drift.
const QUOTED_SECRET_VALUE = String.raw`"(?:[^"\\]|\\[\s\S]?)*(?:"|$)|'(?:[^'\\]|\\[\s\S]?)*(?:'|$)`;
const SECRET_VALUE = `(?:${QUOTED_SECRET_VALUE}|\\S+)`;
// `name=value`, `name: value` and `"name": "value"` where the name says it holds a secret. The name part is short and bounded.
const SECRET_ASSIGNMENT = new RegExp(`[A-Za-z0-9_.-]{0,64}(?:key|token|secret|passw(?:or)?d|pwd)["']?\\s*[=:]\\s*${SECRET_VALUE}`, 'gi');
// `--password x`, `--password "a b"`, `--token=x` as a command-line option.
const SECRET_OPTION = new RegExp(`(--?(?:passw(?:or)?d|pwd|token|secret|api-?key))(?:\\s*=\\s*|\\s+)(${SECRET_VALUE})`, 'gi');
// The password of a URL: `scheme://user:password@host`, or at the end of the scanned text when the `@` is past the cut.
const URL_PASSWORD = /(:\/\/[^\s:/@]+:)([^\s@/]+)(?=@)/g;
const URL_PASSWORD_CUT = /(:\/\/[^\s:/@]+:)([^\s@/]+)(?=@|$)/g;
const BEARER = /Bearer\s+[A-Za-z0-9._~+/=-]+/gi;
const BASIC_AUTH = /Basic\s+[A-Za-z0-9+/]+=*/g;
// A JWT, or the start of one cut by the end of the scanned text.
const JWT = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g;
const JWT_CUT = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|\beyJ[A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]*)*$/g;
const AWS_KEY = /\bAKIA[0-9A-Z]{16}\b/g;
const AWS_KEY_CUT = /\bAKIA[0-9A-Z]{16}\b|\bAKIA[0-9A-Z]*$/g;
const LONG_TOKEN = /[A-Za-z0-9_-]{32,}/g;
const TOKEN_CHAR = /[A-Za-z0-9_-]/;
const LONG_TOKEN_MIN = 32;

interface SecretRange {
  start: number;
  end: number;
  /** True when a stored secret literal contributed to the range, so the stored-secret mask is used. */
  literal: boolean;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function storedSecretMatches(text: string, literals: readonly string[]): Array<[number, number]> {
  const sorted = literals.filter(literal => literal.length > 0).sort((a, b) => b.length - a.length);
  if (sorted.length === 0) return [];
  const pattern = new RegExp(sorted.map(escapeRegExp).join('|'), 'g');
  return [...text.matchAll(pattern)].map(match => {
    const start = match.index ?? 0;
    return [start, start + match[0].length];
  });
}

function addMatches(
  pattern: RegExp,
  text: string,
  ranges: SecretRange[],
  rangeOf: (match: RegExpExecArray) => [number, number],
): void {
  pattern.lastIndex = 0;
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
    if (match[0].length === 0) {
      pattern.lastIndex += 1;
      continue;
    }
    const [start, end] = rangeOf(match);
    if (end > start) ranges.push({ start, end, literal: false });
  }
  pattern.lastIndex = 0;
}

function patternRanges(text: string, cut = false): SecretRange[] {
  const ranges: SecretRange[] = [];
  addMatches(SECRET_ASSIGNMENT, text, ranges, match => [match.index, match.index + match[0].length]);
  addMatches(SECRET_OPTION, text, ranges, match => {
    const end = match.index + match[0].length;
    return [end - match[2].length, end];
  });
  addMatches(cut ? URL_PASSWORD_CUT : URL_PASSWORD, text, ranges, match => [match.index + match[1].length, match.index + match[0].length]);
  addMatches(BEARER, text, ranges, match => [match.index, match.index + match[0].length]);
  addMatches(BASIC_AUTH, text, ranges, match => [match.index, match.index + match[0].length]);
  addMatches(cut ? JWT_CUT : JWT, text, ranges, match => [match.index, match.index + match[0].length]);
  addMatches(cut ? AWS_KEY_CUT : AWS_KEY, text, ranges, match => [match.index, match.index + match[0].length]);
  addMatches(LONG_TOKEN, text, ranges, match => [match.index, match.index + match[0].length]);
  return ranges;
}

/**
 * A stored secret literal that starts inside the scanned text and continues past the scan cut is not matched whole by
 * the literal pattern. Redact the visible prefix when the full prompt shows the rest of the literal after the cut.
 */
function cutLiteralRanges(unfenced: string, head: string, prompt: string, literals: readonly string[]): Array<[number, number]> {
  if (prompt.length <= head.length) return [];
  const continuation = prompt.slice(head.length);
  const ranges: Array<[number, number]> = [];
  for (const literal of literals) {
    const maxVisible = Math.min(literal.length - 1, unfenced.length);
    for (let visible = maxVisible; visible >= 1; visible -= 1) {
      const prefix = literal.slice(0, visible);
      if (!unfenced.endsWith(prefix) || !head.endsWith(prefix)) continue;
      if (!continuation.startsWith(literal.slice(visible))) continue;
      ranges.push([unfenced.length - visible, unfenced.length]);
      break;
    }
  }
  return ranges;
}

/** A long token cut by the scan window: continue it through the cut and redact the visible part when the whole is long. */
function cutTokenRange(unfenced: string, head: string, prompt: string): [number, number] | null {
  if (prompt.length <= head.length) return null;
  const tail = /[A-Za-z0-9_-]+$/.exec(unfenced)?.[0];
  if (!tail || tail.length >= LONG_TOKEN_MIN || !head.endsWith(tail)) return null;
  let end = head.length;
  while (end < prompt.length && TOKEN_CHAR.test(prompt[end])) end += 1;
  if (tail.length + end - head.length < LONG_TOKEN_MIN) return null;
  return [unfenced.length - tail.length, unfenced.length];
}

function redactRanges(text: string, ranges: SecretRange[]): string {
  if (ranges.length === 0) return text;
  const merged: SecretRange[] = [];
  for (const range of [...ranges].sort((a, b) => a.start - b.start || a.end - b.end)) {
    const last = merged[merged.length - 1];
    if (last && range.start <= last.end) {
      last.end = Math.max(last.end, range.end);
      last.literal = last.literal || range.literal;
    } else {
      merged.push({ ...range });
    }
  }
  let out = '';
  let at = 0;
  for (const range of merged) {
    out += text.slice(at, range.start);
    out += range.literal ? '[REDACTED]' : '[redacted]';
    at = range.end;
  }
  return out + text.slice(at);
}

// The labels redactRanges writes. A credential rule reads a label as a value, so it must not run across one.
const REDACTED_LABEL = /(\[redacted\]|\[REDACTED\])/;

/**
 * The high-confidence profile on text that already has its labels. A private key block is masked as a whole first, so a
 * label inside it does not end the block early. Then the text between the labels is masked piece by piece, so no rule
 * rewrites a label.
 */
function maskAfterRedaction(text: string): string {
  return maskPrivateKeys(text)
    .split(REDACTED_LABEL)
    .map((piece, i) => (i % 2 === 1 ? piece : maskHighConfidenceSecrets(piece)))
    .join('');
}

/** The text with every secret replaced by `[redacted]`. Used for queries and for captured candidates. */
export function redactSecrets(text: string): string {
  return redactRanges(text, patternRanges(text));
}

/**
 * The query sent to search and to the judge: no code blocks, no secrets, at most 512 code points.
 * Stored secret literals and the redaction patterns are masked first, which writes the labels; the high-confidence profile
 * (credential flags, URL passwords, cookies, private keys) then masks the rest without rewriting a label. Both run before
 * truncation.
 */
export function sanitizeQuery(prompt: string): string {
  const chars = Array.from(prompt);
  const cut = chars.length > SCAN_CHARS;
  const head = chars.slice(0, SCAN_CHARS).join('');
  // A fence that opens inside the scan window but closes beyond it has no closing marker in `head`: drop its remainder too.
  const unfenced = head.replace(FENCED_CODE, ' ').replace(/```[\s\S]*$/, ' ');
  const secrets = loadSecretLiterals();
  if (secrets.notice) return '';
  const ranges = patternRanges(unfenced, cut);
  for (const [start, end] of storedSecretMatches(unfenced, secrets.literals)) ranges.push({ start, end, literal: true });
  for (const [start, end] of cutLiteralRanges(unfenced, head, prompt, secrets.literals)) ranges.push({ start, end, literal: true });
  const cutToken = cutTokenRange(unfenced, head, prompt);
  if (cutToken) ranges.push({ start: cutToken[0], end: cutToken[1], literal: false });
  const text = maskAfterRedaction(redactRanges(unfenced, ranges)).replace(/\s+/g, ' ').trim();
  return Array.from(text).slice(0, QUERY_CHARS).join('');
}
