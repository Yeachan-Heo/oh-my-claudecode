/**
 * Hint for a WebFetch that was refused or walled: a 403 or 429 page, a bot
 * wall, or a fetch error that names one of those. The hint only points at the
 * blocked-page-recovery skill and the recover-page script; it fetches nothing.
 * Callers gate it on OMC_PAGE_RECOVERY=1.
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Absolute paths: Claude Code expands ${CLAUDE_PLUGIN_ROOT} only in skill, command and agent markdown, not in a hook's
// text, and the model's Bash shell has no such variable. This file sits in scripts/lib, so the plugin root is two up.
const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const RECOVER_SCRIPT = join(PLUGIN_ROOT, 'scripts', 'recover-page.mjs');
const RECOVERY_SKILL = join(PLUGIN_ROOT, 'skills', 'blocked-page-recovery', 'SKILL.md');

// Status words and wall markers count only in a short body; a long article can quote them.
const SHORT_BODY_BYTES = 3072;
const TITLE_SCAN_CHARS = 65536;
const TITLE_RE = /<title[^>]*>([\s\S]*?)<\/title>/i;
const BLOCK_WORDS_RE = /\b(403|429)\b|forbidden|too many requests/i;
const WALL_MARKERS_RE = /cf-chl|enable javascript and cookies to continue|captcha/i;
const WALL_TITLE_RE = /just a moment|attention required/i;
const ERROR_BLOCK_RE = /\b(403|429)\b|forbidden|too many requests|cloudflare|captcha|paywall/i;

/**
 * Whether a result text looks blocked. A numeric status code (WebFetch's `code`) decides the status words: a 403 or 429 is
 * blocked whatever the text says, and the words 403, 429 and forbidden are then not read from the text.
 */
function looksBlocked(text, status) {
  const title = TITLE_RE.exec(text.slice(0, TITLE_SCAN_CHARS))?.[1] ?? '';
  if (WALL_TITLE_RE.test(title)) return true;
  if (status === 403 || status === 429) return true;
  if (Buffer.byteLength(text) >= SHORT_BODY_BYTES) return false;
  const words = status === undefined ? BLOCK_WORDS_RE.test(text) : false;
  return words || WALL_MARKERS_RE.test(text) || WALL_TITLE_RE.test(text);
}

/** The result text and the status code of a tool response: a string, or an object with `result` and `code`. */
function responseParts(response) {
  if (typeof response === 'string') return { text: response, status: undefined };
  if (response === null || typeof response !== 'object') return { text: '', status: undefined };
  const text = typeof response.result === 'string' ? response.result : '';
  const status = Number.isInteger(response.code) ? response.code : undefined;
  return { text, status };
}

function targetHost(toolInput) {
  const raw = toolInput && typeof toolInput === 'object' ? toolInput.url : undefined;
  if (typeof raw !== 'string') return null;
  try {
    const { protocol, hostname } = new URL(raw);
    return protocol === 'http:' || protocol === 'https:' ? hostname : null;
  } catch {
    return null;
  }
}

function recoveryHint(host) {
  return (
    'Blocked page: the WebFetch of ' + host + ' was refused or walled. Archive copies may exist. ' +
    'Read ' + RECOVERY_SKILL + ', then run node "' + RECOVER_SCRIPT + '" <url> --json. ' +
    'Ask the user first: the page address goes to archive.org and archive.today (and Jina with JINA_API_KEY). ' +
    'Cite archived copies with their date.'
  );
}

/**
 * PostToolUse: the hint for a WebFetch whose response looks blocked, else null. `response` is the tool_response: the
 * result text and status code are judged, never the JSON envelope around them.
 */
export function blockedOutputHint(toolName, toolInput, response) {
  if (toolName !== 'WebFetch') return null;
  const { text, status } = responseParts(response);
  const host = targetHost(toolInput);
  return host && looksBlocked(text, status) ? recoveryHint(host) : null;
}

/** PostToolUseFailure: the hint for a WebFetch error that names a block, else null. */
export function blockedErrorHint(toolName, toolInput, error) {
  if (toolName !== 'WebFetch' || typeof error !== 'string' || !ERROR_BLOCK_RE.test(error)) return null;
  const host = targetHost(toolInput);
  return host ? recoveryHint(host) : null;
}
