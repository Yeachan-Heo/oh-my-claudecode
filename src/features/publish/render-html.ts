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
 * Escapes a user text for one line and ends it with a zero-width entity, never with a line break. The text is trimmed
 * first. The strict scan reads a bare value up to a space or a line break, so the closing tag must not follow a value on
 * the same line: `<p>tokens: ****</p>` would have the value `****</p>`. A line break after `bot` would also let the Bot and
 * Bearer rules, which match `\s+`, take the closing tag as their value, and the final check would refuse the page.
 */
function escapedLine(text: string): string {
  return `${escapeHtml(text.trimEnd())}&#8203;`;
}


/**
 * Masks every text the page prints (title, roles, messages) on the raw text, with the strict key-shape rules, before
 * anything is escaped for HTML. Escaping first would hide quotes and separators from the scan (`API_KEY=&quot;x&quot;`).
 * The artifact core scans the finished page again and refuses a folder that still holds a credential. `masks` counts
 * the texts that changed.
 */
export function redactSession(session: PublishSession): { session: PublishSession; masks: number } {
  let masks = 0;
  const mask = (text: string): string => {
    // The Jev masks run first, so a secret of any shape is hidden before the key-shape pass. The `***` they leave may be
    // read as a key-shape value and turned into `****`; either way the final check of the artifact core finds no change.
    const masked = redactTokens(maskSecrets(text, { keepGitHashes: true }), { keyShapes: true });
    if (masked !== text) masks++;
    return masked;
  };
  const redacted: PublishSession = {
    id: session.id,
    title: mask(session.title),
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
