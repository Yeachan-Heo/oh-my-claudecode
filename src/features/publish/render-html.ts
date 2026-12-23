/**
 * Renders one session as a static page for `omc publish`: one `index.html` and one `_headers` file. The page has no
 * script and no external resource, and the headers keep it out of search engines and away from referrers. The
 * `_headers` idea comes from claude-code-router packages/electron/bundled-plugins/claude-ship/README.md (MIT);
 * the page layout is written for OMC.
 */

import { maskSecrets } from '../../../scripts/lib/jev-mask.mjs';
import { redactTokens } from '../../notifications/redact.js';

export interface PublishMessage {
  readonly role: string;
  readonly text: string;
}

export interface PublishSession {
  readonly id: string;
  readonly title: string;
  readonly messages: readonly PublishMessage[];
}

const HEADERS = [
  '/*',
  "  Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'",
  '  X-Robots-Tag: noindex',
  '  Referrer-Policy: no-referrer',
  '',
].join('\n');

const STYLE = [
  'body { margin: 0; font-family: system-ui, sans-serif; background: #fafafa; color: #1a1a1a; }',
  'main { max-width: 760px; margin: 0 auto; padding: 32px 20px; }',
  'article { border-top: 1px solid #ddd; padding: 16px 0; }',
  'h2 { margin: 0 0 8px; font-size: 13px; text-transform: uppercase; color: #666; }',
  'p { margin: 0; white-space: pre-wrap; line-height: 1.5; }',
].join('\n');

/**
 * A backslash is escaped as well. The strict scan ends a bare value at the `&` of the next entity, so a backslash in front
 * of a quote (`API_KEY=\"x\"`) would be read as a value of its own and the final check would refuse the page.
 */
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/\\/g, '&#92;');
}

/**
 * Escapes a user text for one line and ends it with a zero-width entity. The text is trimmed first. The strict scan reads
 * a bare value up to a space or a line break, so the closing tag must not follow a value on the same line: `<p>tokens: ****</p>`
 * would have the value `****</p>`. The Bot and Bearer rules match `\s+` and then `\S+`, so after a word `bot` the entity would
 * join the closing tag to the value, and the final check would refuse the page. A masked value ends with `****`, which the
 * line break closes instead: a line break after `bot` would still let the rules take the closing tag as their value, but after
 * `****` it cannot.
 */
function escapedLine(text: string): string {
  const line = text.trimEnd();
  return escapeHtml(line) + (line.endsWith('*') ? '\n' : '&#8203;');
}

/** A password, passwd or passphrase with a value of no quotes: the rest of its line is masked, spaces included. */
const PASSWORD_LINE = /(password|passwd|passphrase)(["']?[ \t]*[:=][ \t]*)(?![ \t]*["'])[^\r\n]+/gi;
/** A secret label before a quoted value: the value is masked up to its closing quote, which may be on a later line. */
const SECRET_LABEL_QUOTE = /(key|token|secret|password|passwd|passphrase|pwd|pass|credentials?)["']?[ \t]*[:=][ \t]*(["'])/gi;
/** The most characters of a quoted value that are masked. A value that does not close within the limit is masked up to it. */
const QUOTED_SECRET_LIMIT = 2000;

/**
 * Masks what the key-shape rules leave open: the rest of a line after a password label with an unquoted value, and a quoted
 * value after a secret label up to its closing quote. Ordinary code can be masked too; the page is never refused for it.
 */
function maskAssignedSecrets(text: string): string {
  const unquoted = text.replace(PASSWORD_LINE, (_match, label: string, separator: string) => `${label}${separator}****`);
  let out = '';
  let copied = 0;
  for (const match of unquoted.matchAll(SECRET_LABEL_QUOTE)) {
    const start = (match.index ?? 0) + match[0].length;
    if (start < copied) continue; // inside a value that is already masked
    const quote = match[2] ?? '"';
    const stop = Math.min(unquoted.length, start + QUOTED_SECRET_LIMIT);
    let end = start;
    while (end < stop && unquoted[end] !== quote) end += unquoted[end] === '\\' ? 2 : 1;
    out += `${unquoted.slice(copied, start)}****`;
    copied = Math.min(end, stop);
  }
  return out + unquoted.slice(copied);
}

/**
 * Masks every text the page prints (roles and messages) on the raw text, with the strict key-shape rules, before
 * anything is escaped for HTML. Escaping first would hide quotes and separators from the scan (`API_KEY=&quot;x&quot;`).
 * The artifact core scans the finished page again and refuses a folder that still holds a credential. `masks` counts
 * the texts that changed.
 */
export function redactSession(session: PublishSession): { session: PublishSession; masks: number } {
  let masks = 0;
  const mask = (text: string): string => {
    // The Jev masks run first, so a secret of any shape is hidden before the key-shape pass. The `***` they leave may be
    // read as a key-shape value and turned into `****`; either way the final check of the artifact core finds no change.
    const masked = maskAssignedSecrets(redactTokens(maskSecrets(text, { keepGitHashes: true }), { keyShapes: true }));
    if (masked !== text) masks++;
    return masked;
  };
  const redacted: PublishSession = {
    id: session.id,
    // The title is `Session <id>` from session.ts, not user text. The id is a UUID, which the long-token rule of the Jev
    // masks would turn into `***`, so the title is kept as it is.
    title: session.title,
    messages: session.messages.map((message) => ({ role: mask(message.role), text: mask(message.text) })),
  };
  return { session: redacted, masks };
}

/** The files of the static site: the page and its headers, keyed by file name. */
export function renderSessionPage(session: PublishSession): Record<string, string> {
  const title = escapedLine(session.title);
  const messages = session.messages
    .map((message) => `<article class="${escapeHtml(message.role)}"><h2>${escapedLine(message.role)}</h2><p>${escapedLine(message.text)}</p></article>`)
    .join('\n');
  const html = [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="robots" content="noindex">',
    `<title>${title}</title>`,
    `<style>\n${STYLE}\n</style>`,
    '</head>',
    '<body>',
    '<main>',
    `<h1>${title}</h1>`,
    messages,
    '</main>',
    '</body>',
    '</html>',
    '',
  ].join('\n');
  return { 'index.html': html, _headers: HEADERS };
}
