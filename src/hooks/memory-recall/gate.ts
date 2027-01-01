/**
 * What the recall hook may look at: the mode and gate switches, whether a prompt is the user's own words,
 * whether it asks about the past, and the text that may leave the process as a query.
 */

import { userWords } from '../memory-capture/transcript.js';
import { loadSecretLiterals } from '../../../scripts/lib/secret-literals.mjs';
import { secretLiteralParts } from '../../../scripts/lib/secret-mask.mjs';
import { highConfidenceSecretParts } from '../../../scripts/lib/jev-mask.mjs';
import { memorySwitch } from '../../../scripts/lib/memory-switch.cjs';

/** off: the hook does nothing. shadow: the same path, recorded instead of injected. on: injected. */
export type RecallMode = 'off' | 'shadow' | 'on';

/**
 * escalate: search only for past questions, with the judge and the reranker. always: search for every user prompt, with
 * the judge and the reranker. local: search every user prompt on this machine only; no judge, reranker, vectors or
 * external service.
 */
export type RecallGate = 'escalate' | 'always' | 'local';

/** OMC_MEMORY_RECALL, or OMC_MEMORY=1 when it is unset. Any other value is off. */
export function recallMode(env: NodeJS.ProcessEnv = process.env): RecallMode {
  return memorySwitch('recall', env);
}

/**
 * OMC_MEMORY_RECALL_GATE: always, escalate or local. `auto`, a blank value and any other value mean the default: local with
 * OMC_MEMORY=1, escalate without it. With an external service that has autoRecall configured (`externalAutoRecall`), the default is escalate: the
 * administrator's configuration is the user's consent to send past questions there, and local would stop that search.
 */
export function recallGate(env: NodeJS.ProcessEnv = process.env, externalAutoRecall = false): RecallGate {
  const value = String(env.OMC_MEMORY_RECALL_GATE ?? '').trim().toLowerCase();
  if (value === 'always' || value === 'escalate' || value === 'local') return value;
  return memorySwitch('memory', env) && !externalAutoRecall ? 'local' : 'escalate';
}

// Wording of a question about the past, in Polish and English. A letter on either side of a word breaks the match.
const PAST_QUESTION = /(?<!\p{L})(ostatnio|wcześniej|pamiętasz|jak ustaliliśmy|dlaczego wybraliśmy|last time|we decided|remember)(?!\p{L})/iu;

/** Whether the prompt asks about something that was settled before. */
export function isPastQuestion(prompt: string): boolean {
  return PAST_QUESTION.test(prompt);
}

// `omc: no-recall <prompt>` on the first line: this prompt gets no recall, in any letter case. It takes effect when the
// off-record switch is on: OMC_OFF_RECORD=1, or OMC_MEMORY=1 with OMC_OFF_RECORD unset (the rule of offRecordSwitchOn in
// scripts/lib/off-record-gate.mjs, which is the same switch).
const NO_RECALL_LINE = /^omc: no-recall(?=\s|$)/i;

export function isNoRecallTurn(prompt: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return memorySwitch('offRecord', env) && NO_RECALL_LINE.test(prompt.trimStart());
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
const SCAN_CHARS = 4096;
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
// A JWT: `eyJ`, then dot-separated segments. The second alternative takes the whole run of token characters when there is
// no second dot, so the scan does not restart inside the run (linear, as the JWT rule of scripts/lib/jev-mask.mjs). Such a
// run is not a JWT and is kept as it is.
const JWT = /\beyJ(?:[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|[A-Za-z0-9_-]*)/g;
// The same at the end of a scanned text that was cut: the start of a JWT counts too.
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

/** Fenced code spans, including an unclosed fence to the end of the scanned text. */
function fencedRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let from = 0;
  while (from < text.length) {
    const open = text.indexOf('```', from);
    if (open === -1) break;
    const close = text.indexOf('```', open + 3);
    const end = close === -1 ? text.length : close + 3;
    ranges.push([open, end]);
    from = end;
  }
  return ranges;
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
  addMatches(cut ? JWT_CUT : JWT, text, ranges, match => [match.index, match.index + (cut || match[0].includes('.') ? match[0].length : 0)]);
  addMatches(cut ? AWS_KEY_CUT : AWS_KEY, text, ranges, match => [match.index, match.index + match[0].length]);
  addMatches(LONG_TOKEN, text, ranges, match => [match.index, match.index + match[0].length]);
  return ranges;
}

/**
 * A stored secret literal that starts inside the scanned text and continues past the scan cut is not matched whole by
 * the literal pattern. Redact the visible prefix when the full prompt shows the rest of the literal after the cut.
 */
function cutLiteralRanges(head: string, prompt: string, literals: readonly string[]): Array<[number, number]> {
  if (prompt.length <= head.length) return [];
  const continuation = prompt.slice(head.length);
  const ranges: Array<[number, number]> = [];
  for (const literal of literals) {
    const maxVisible = Math.min(literal.length - 1, head.length);
    for (let visible = maxVisible; visible >= 1; visible -= 1) {
      const prefix = literal.slice(0, visible);
      if (!head.endsWith(prefix)) continue;
      if (!continuation.startsWith(literal.slice(visible))) continue;
      ranges.push([head.length - visible, head.length]);
      break;
    }
  }
  return ranges;
}

/** A long token cut by the scan window: continue it through the cut and redact the visible part when the whole is long. */
function cutTokenRange(head: string, prompt: string): [number, number] | null {
  if (prompt.length <= head.length) return null;
  const tail = /[A-Za-z0-9_-]+$/.exec(head)?.[0];
  if (!tail || tail.length >= LONG_TOKEN_MIN) return null;
  let end = head.length;
  while (end < prompt.length && TOKEN_CHAR.test(prompt[end])) end += 1;
  if (tail.length + end - head.length < LONG_TOKEN_MIN) return null;
  return [head.length - tail.length, head.length];
}

function mergeRanges(ranges: SecretRange[]): SecretRange[] {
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
  return merged;
}

function redactRanges(text: string, ranges: SecretRange[]): string {
  if (ranges.length === 0) return text;
  let out = '';
  let at = 0;
  for (const range of mergeRanges(ranges)) {
    out += text.slice(at, range.start);
    out += range.literal ? '[REDACTED]' : '[redacted]';
    at = range.end;
  }
  return out + text.slice(at);
}

/**
 * Drop fenced code and replace each secret range with its mask on the same text, so a span crossing a fence stays masked
 * as one span and a fence never exposes text around or inside a masked span. A secret range wholly inside a fence is
 * dropped with the fence rather than becoming query text.
 */
function dropFencesAndRedact(text: string, ranges: SecretRange[], fences: Array<[number, number]>): string {
  const kept: SecretRange[] = [];
  let fenceIndex = 0;
  for (const range of ranges) {
    while (fenceIndex < fences.length && fences[fenceIndex][1] <= range.start) fenceIndex += 1;
    const fence = fences[fenceIndex];
    const insideFence = fence !== undefined && fence[0] <= range.start && range.end <= fence[1];
    if (!insideFence) kept.push(range);
  }
  let out = '';
  let at = 0;
  let rangeIndex = 0;
  fenceIndex = 0;
  while (at < text.length) {
    while (rangeIndex < kept.length && kept[rangeIndex].end <= at) rangeIndex += 1;
    while (fenceIndex < fences.length && fences[fenceIndex][1] <= at) fenceIndex += 1;
    const range = kept[rangeIndex];
    if (range && range.start <= at) {
      out += range.literal ? '[REDACTED]' : '[redacted]';
      at = range.end;
      rangeIndex += 1;
      continue;
    }
    const fence = fences[fenceIndex];
    if (fence && fence[0] <= at) {
      out += ' ';
      at = fence[1];
      fenceIndex += 1;
      continue;
    }
    const next = Math.min(range?.start ?? text.length, fence?.[0] ?? text.length, text.length);
    if (next > at) {
      out += text.slice(at, next);
      at = next;
    } else {
      out += text[at];
      at += 1;
    }
  }
  return out;
}

/**
 * The scanned text with each fenced block replaced by one space. `map[i]` is the index in `text` of character `i` of the
 * result; for the space that replaces a block it is the block's start.
 */
function unfencedText(text: string, fences: Array<[number, number]>): { text: string; map: number[] } {
  let out = '';
  const map: number[] = [];
  let at = 0;
  for (const [open, end] of fences) {
    for (let i = at; i < open; i += 1) map.push(i);
    out += text.slice(at, open) + ' ';
    map.push(open);
    at = end;
  }
  for (let i = at; i < text.length; i += 1) map.push(i);
  return { text: out + text.slice(at), map };
}

/** The text with every secret replaced by `[redacted]`. Used for queries and for captured candidates. */
export function redactSecrets(text: string): string {
  return redactRanges(text, patternRanges(text));
}

/**
 * Memory text with stored secret literals and the high-confidence credential shapes masked, before any preview cut or write.
 * The query patterns are not used: they match ordinary words (a long slug, a git hash, `Basic setup`) and would hide them.
 */
export function maskMemoryText(text: string, literals: readonly string[]): string {
  const ranges: SecretRange[] = [];
  for (const [start, end] of secretLiteralParts(text, literals)) ranges.push({ start, end, literal: true });
  for (const [start, end] of highConfidenceSecretParts(text)) ranges.push({ start, end, literal: false });
  return redactRanges(text, ranges);
}

/**
 * The query sent to search and to the judge: no code blocks, no secrets, at most 512 code points.
 * Secret spans come from two passes over the scanned text, then are merged and each is replaced once. Pass one: the redaction
 * patterns and the high-confidence profile, keeping only spans that start outside every fence, so a match that starts inside
 * code never hides the text after it; stored literals and the cut token are added unchanged. Pass two: the same patterns on
 * the text with each fence replaced by one space, mapped back to the scanned text, so a name before a fence and a value after
 * it are found. A span that crosses a fence stays masked. Runs before truncation.
 */
export function sanitizeQuery(prompt: string): string {
  const chars = Array.from(prompt);
  const cut = chars.length > SCAN_CHARS;
  const head = chars.slice(0, SCAN_CHARS).join('');
  // A fence that opens inside the scan window but closes beyond it has no closing marker in `head`: drop its remainder too.
  const fences = fencedRanges(head);
  const secrets = loadSecretLiterals();
  if (secrets.notice) return '';
  // A span that starts inside a fence is code, so it is dropped here; a span that starts outside keeps its whole extent.
  const startsOutsideFence = (start: number) => !fences.some(([open, end]) => open <= start && start < end);
  const ranges = patternRanges(head, cut).filter(range => startsOutsideFence(range.start));
  for (const [start, end] of secretLiteralParts(head, secrets.literals)) ranges.push({ start, end, literal: true });
  for (const [start, end] of cutLiteralRanges(head, prompt, secrets.literals)) ranges.push({ start, end, literal: true });
  const cutToken = cutTokenRange(head, prompt);
  if (cutToken) ranges.push({ start: cutToken[0], end: cutToken[1], literal: false });
  for (const [start, end] of highConfidenceSecretParts(head)) {
    if (startsOutsideFence(start)) ranges.push({ start, end, literal: false });
  }
  // Pass two runs on the unfenced text; each span maps back to `head`, ending at the mapped last character plus one.
  const unfenced = unfencedText(head, fences);
  const unfencedSpans: Array<[number, number]> = [
    ...patternRanges(unfenced.text, cut).map(({ start, end }): [number, number] => [start, end]),
    ...highConfidenceSecretParts(unfenced.text).map(([start, end]): [number, number] => [start, end]),
  ];
  for (const [start, end] of unfencedSpans) {
    ranges.push({ start: unfenced.map[start], end: unfenced.map[end - 1] + 1, literal: false });
  }
  const text = dropFencesAndRedact(head, mergeRanges(ranges), fences).replace(/\s+/g, ' ').trim();
  return Array.from(text).slice(0, QUERY_CHARS).join('');
}
