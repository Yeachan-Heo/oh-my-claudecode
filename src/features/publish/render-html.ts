/**
 * Renders one session as a static page for `omc publish`: one `index.html` and one `_headers` file. The page has no
 * script and no external resource, and the headers keep it out of search engines and away from referrers. The
 * `_headers` idea comes from claude-code-router packages/electron/bundled-plugins/claude-ship/README.md (MIT);
 * the page layout is written for OMC.
 */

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

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Escapes a user text and ends it with a line break, so the closing tag never follows a value on the same line. The
 * strict scan reads a bare value up to a space or a line break: `<p>tokens: ****</p>` would have the value `****</p>`,
 * the scan would change the page, and the final check would refuse an ordinary session.
 */
function escapedLine(text: string): string {
  return `${escapeHtml(text)}\n`;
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
    const masked = redactTokens(text, { keyShapes: true });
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
