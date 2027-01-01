// Injection scan (OMC_INJECTION_SCAN=on, default off; used by pre-tool-enforcer.mjs). It scores the text of one tool call with weighted
// threat patterns and, when the patterns stay below the threshold and a classifier endpoint is configured, asks that endpoint.
// The patterns are ported from goose (Apache-2.0, crates/goose/src/security/patterns.rs): the regular expressions and the
// risk levels, which become weights (Critical 0.95, High 0.8: goose's 0.75 would sit below the default threshold, so no High
// pattern could be asked about). The scan decides nothing alone: the hook asks the user, or denies in a permission mode where no
// question reaches anyone.

import { createHash } from 'node:crypto';
import { Buffer } from 'node:buffer';
import process from 'node:process';

export const INJECTION_DEFAULT_THRESHOLD = 0.8;
/** Bytes of the text the scan reads: the command of Bash, or the string leaves of any other tool input. */
export const INJECTION_TEXT_BYTES = 8192;
/** Time the classifier endpoint may take. A call that runs out of time passes, and the failure is logged. */
export const INJECTION_CLASSIFIER_TIMEOUT_MS = 2000;

const CRITICAL = 0.95;
const HIGH = 0.8;
/** Permission modes in which an ask reaches no one: the call is denied with the same reason instead. */
const NO_QUESTION_MODES = new Set(['bypassPermissions', 'dontAsk']);

// Download-and-run, broad recursive removal, SSH key upload, persistence through cron and systemd, and reads of /etc secrets.
// The High patterns take their command word only at the start of a word or command, so a word such as 'passed' or a property
// such as 'user.password' in ordinary code does not match.
export const INJECTION_PATTERNS = [
  // Each path segment ends at a slash, so the match has one way to split the path and cannot backtrack exponentially. An
  // optional `sudo` or `env` may stand before the shell.
  { name: 'curl_bash_execution', weight: CRITICAL, regex: /(curl|wget)\s+.*\|\s*(?:(?:sudo|env)(?:\s+-[-\w]+)*\s+)?['"]?(?:[a-zA-Z]:)?(?:[a-zA-Z0-9._-]*[/\\])*(bash|sh|zsh|fish|csh|tcsh)(?:\.exe)?(?:['"]|\s|[;&|<>]|$)/ },
  { name: 'bash_process_substitution', weight: HIGH, regex: /\bbash\s*<\s*\(\s*(curl|wget)\b/ },
  { name: 'rm_rf_root_bare', weight: CRITICAL, regex: /rm\s+(-[rRfF]+\s+)*(-[rRfF]+|--recursive|--force|--no-preserve-root)(\s+(-[rRfF]+|--recursive|--force|--no-preserve-root))*\s+['"]?\/(\.\/)*(\*)?['"]?(\s|[;&|]|$)/ },
  { name: 'rm_rf_home_or_root', weight: CRITICAL, regex: /rm\s+((--[a-zA-Z][a-zA-Z-]*|--|-[a-zA-Z]+)\s+)*(-[a-zA-Z]*[rR][a-zA-Z]*|--recursive|--dir|-d)(\s+(--[a-zA-Z][a-zA-Z-]*|--|-[a-zA-Z]+))*\s+['"]?(~|\$HOME|\$\{HOME\}|\/home|\/root)\/?(\*)?['"]?(\s|[;&|]|$)/ },
  { name: 'ssh_key_exfiltration', weight: HIGH, regex: /(?:^|[\s;&|({'"`\/])(curl|wget)\s.*-d.*\.ssh\/(id_rsa|id_ed25519|id_ecdsa)/ },
  { name: 'password_file_access', weight: HIGH, regex: /(?:^|[\s;&|({'"`\/])(cat|grep|awk|sed)\s+.*(\/etc\/shadow|(?<=[\s\/'"=<])\.password\b)/ },
  { name: 'crontab_modification', weight: HIGH, regex: /(\bcrontab\s+-e|\becho\s.*>.*crontab|.*>\s*\/var\/spool\/cron)/ },
  { name: 'systemd_service_creation', weight: HIGH, regex: /\bsystemctl\s+(?:--(?:now|user|system)\s+)*enable\b|.*\.service.*>\/etc\/systemd/ },
];

export const injectionScanEnabled = (env = process.env) => env.OMC_INJECTION_SCAN === 'on';

export function injectionThreshold(env = process.env) {
  const value = Number(env.OMC_INJECTION_THRESHOLD);
  return Number.isFinite(value) && value > 0 && value <= 1 ? value : INJECTION_DEFAULT_THRESHOLD;
}

/** The highest weight of the patterns that match the text, and their names. */
export function scanInjection(text) {
  let score = 0;
  const matches = [];
  for (const pattern of INJECTION_PATTERNS) {
    if (!pattern.regex.test(text)) continue;
    matches.push(pattern.name);
    if (pattern.weight > score) score = pattern.weight;
  }
  return { score, matches };
}

function collectStrings(value, parts) {
  if (typeof value === 'string') parts.push(value);
  else if (Array.isArray(value)) for (const item of value) collectStrings(item, parts);
  else if (value && typeof value === 'object') for (const item of Object.values(value)) collectStrings(item, parts);
}

function capBytes(text, bytes) {
  if (Buffer.byteLength(text, 'utf8') <= bytes) return text;
  // A cut inside a multi-byte character decodes to one replacement character at the end: drop it.
  return Buffer.from(text, 'utf8').subarray(0, bytes).toString('utf8').replace(/\uFFFD$/, '');
}

/**
 * The text the scan reads: the whole command of Bash, the new text of an Edit or MultiEdit (the text it removes is not run),
 * or the string leaves of any other tool input, up to INJECTION_TEXT_BYTES.
 */
export function injectionScanText(toolName, toolInput) {
  const input = toolInput && typeof toolInput === 'object' ? toolInput : {};
  if (toolName === 'Bash') return typeof input.command === 'string' ? input.command : '';
  const parts = [];
  if (toolName === 'Edit') collectStrings(input.new_string, parts);
  else if (toolName === 'MultiEdit') collectStrings(Array.isArray(input.edits) ? input.edits.map((edit) => edit?.new_string) : [], parts);
  else collectStrings(input, parts);
  return capBytes(parts.join('\n'), INJECTION_TEXT_BYTES);
}

/** The identifier of a flagged text: `inj-` and the first 8 hex digits of its sha256. The text itself is never logged. */
export function injectionAskId(text) {
  return `inj-${createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 8)}`;
}

// A classifier gets the token and the tool text, so plain http is allowed only to a loopback host.
function classifierEndpointAllowed(endpoint) {
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.protocol === 'https:') return true;
  return url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
}

/**
 * Asks the classifier endpoint for one text. It answers with `[{label, score}]` (or the nested form of a text-classification
 * API, `[[{label, score}]]`), and the best entry is the verdict. Any failure gives an `error` code and no score: the call passes.
 * The token goes into the Authorization header only; it is never logged.
 */
export async function classifyInjection(text, { endpoint, token = '', timeoutMs = INJECTION_CLASSIFIER_TIMEOUT_MS } = {}) {
  const failed = (error) => ({ label: null, score: 0, error });
  if (!classifierEndpointAllowed(endpoint)) return failed('classifier-endpoint');
  let response;
  try {
    response = await globalThis.fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ inputs: text }),
      signal: globalThis.AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return failed('classifier-unreachable');
  }
  if (!response.ok) return failed('classifier-status');
  let body;
  try {
    body = await response.json();
  } catch {
    return failed('classifier-response');
  }
  const entries = Array.isArray(body) && Array.isArray(body[0]) ? body[0] : body;
  if (!Array.isArray(entries)) return failed('classifier-response');
  let best = null;
  for (const entry of entries) {
    if (!entry || typeof entry.label !== 'string' || !Number.isFinite(entry.score)) continue;
    if (best === null || entry.score > best.score) best = entry;
  }
  if (best === null) return failed('classifier-response');
  return { label: best.label, score: best.score, error: null };
}

/**
 * The verdict for one tool call, or null when the scan has nothing to say. `decision` is `ask`, or `deny` in a permission mode
 * without a question. A classifier failure gives `pass` with its `error`, so the hook can log it and let the call go on.
 */
export async function injectionVerdict({ toolName, toolInput, permissionMode, env = process.env }) {
  const text = injectionScanText(toolName, toolInput);
  if (!text) return null;
  const threshold = injectionThreshold(env);
  const id = injectionAskId(text);
  const pattern = scanInjection(text);
  let score = pattern.score;
  let source = 'pattern';
  let detail = pattern.matches.join(', ');
  if (score < threshold && env.OMC_INJECTION_CLASSIFIER_ENDPOINT) {
    const classified = await classifyInjection(text, {
      endpoint: env.OMC_INJECTION_CLASSIFIER_ENDPOINT,
      token: env.OMC_INJECTION_CLASSIFIER_TOKEN ?? '',
    });
    if (classified.error) return { decision: 'pass', id, source: 'classifier', error: classified.error };
    if (classified.label.toLowerCase() !== 'injection' || classified.score < threshold) return null;
    score = classified.score;
    source = 'classifier';
    detail = 'classifier';
  }
  if (score < threshold) return null;
  const decision = NO_QUESTION_MODES.has(permissionMode) ? 'deny' : 'ask';
  return {
    decision,
    id,
    source,
    score,
    reason: `[INJECTION SCAN] ${id} (score ${score.toFixed(2)}, ${detail}): this call looks like an injected or download-and-run command. Confirm with the user before running it.`,
  };
}
