/**
 * What the recall hook may look at: the mode and gate switches, whether a prompt is the user's own words,
 * whether it asks about the past, and the text that may leave the process as a query.
 */

import { userWords } from '../memory-capture/transcript.js';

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
// `name=value`, `name: value` and `"name": "value"` where the name says it holds a secret. The name part is short and bounded.
// A quoted value runs to its closing quote, so commas, braces and spaces inside it are part of the secret. An unquoted
// value runs to whitespace.
const SECRET_ASSIGNMENT = /[A-Za-z0-9_.-]{0,64}(?:key|token|secret|passw(?:or)?d|pwd)["']?\s*[=:]\s*(?:"[^"]*"|'[^']*'|\S+)/gi;
// `--password x`, `--password "a b"`, `--token=x` as a command-line option. A quoted value runs to its closing quote.
const SECRET_OPTION = /(--?(?:passw(?:or)?d|pwd|token|secret|api-?key))(?:\s*=\s*|\s+)(?:"[^"]*"|'[^']*'|\S+)/gi;
// The password of a URL: `scheme://user:password@host`.
const URL_PASSWORD = /(:\/\/[^\s:/@]+:)[^\s@/]+(@)/g;
const BEARER = /Bearer\s+[A-Za-z0-9._~+/=-]+/gi;
const BASIC_AUTH = /Basic\s+[A-Za-z0-9+/]+=*/g;
const JWT = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g;
const AWS_KEY = /\bAKIA[0-9A-Z]{16}\b/g;
const LONG_TOKEN = /[A-Za-z0-9_-]{32,}/g;

/** The text with every secret replaced by `[redacted]`. Used for queries and for captured candidates. */
export function redactSecrets(text: string): string {
  return text
    .replace(SECRET_ASSIGNMENT, '[redacted]')
    .replace(SECRET_OPTION, '$1 [redacted]')
    .replace(URL_PASSWORD, '$1[redacted]$2')
    .replace(BEARER, '[redacted]')
    .replace(BASIC_AUTH, '[redacted]')
    .replace(JWT, '[redacted]')
    .replace(AWS_KEY, '[redacted]')
    .replace(LONG_TOKEN, '[redacted]');
}

/**
 * The query sent to search and to the judge: no code blocks, no secrets, at most 512 code points.
 * Secrets are replaced by `[redacted]` before anything else sees the text.
 */
export function sanitizeQuery(prompt: string): string {
  const head = Array.from(prompt).slice(0, SCAN_CHARS).join('');
  // A fence that opens inside the scan window but closes beyond it has no closing marker in `head`: drop its remainder too.
  const unfenced = head.replace(FENCED_CODE, ' ').replace(/```[\s\S]*$/, ' ');
  const text = redactSecrets(unfenced).replace(/\s+/g, ' ').trim();
  return Array.from(text).slice(0, QUERY_CHARS).join('');
}
