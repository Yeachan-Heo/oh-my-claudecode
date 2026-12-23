/**
 * Renders one session as a static page for `omc publish`: one `index.html` and one `_headers` file. The page has no
 * script and no external resource, and the headers keep it out of search engines and away from referrers. The
 * `_headers` idea comes from claude-code-router packages/electron/bundled-plugins/claude-ship/README.md (MIT);
 * the page layout is written for OMC.
 */

import { maskSecrets, SPLIT_BREAK } from '../../../scripts/lib/jev-mask.mjs';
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
/**
 * A comma goes between the word Bearer and a password label that follows it (`Bearer password:` becomes `Bearer, password:`), so the
 * Bearer rule of the Jev masks (a Bearer word followed by whitespace) does not take the label for the token. Nothing is removed: the label
 * and its value stay for the rules that follow.
 */
const BEARER_LABEL = /\bBearer(?=[ \t]+(?:password|passwd|passphrase)["']?[ \t]*[:=])/gi;
/**
 * A secret label before a quoted value, after `:` or `=`, or a secret flag before one (`--password "..."`). The value is masked
 * up to its closing quote, which may be on a later line.
 */
const SECRET_LABEL_QUOTE =
  /(?:(?:key|token|secret|password|passwd|passphrase|pwd|pass|credentials?)["']?[ \t]*[:=]|--(?:password|passwd|passphrase|token|secret|pwd|pass)[ \t]+)[ \t]*(?<quote>["'])/gi;
/**
 * A YAML block scalar header: an optional quote, the list dashes before the key, the key (`--` may open it), `:` or `=` (not the `=` of
 * an arrow `=>`), an optional tag and anchor, the `|` or `>` indicator with its indentation and chomping indicators, an optional comment and
 * trailing white space. `before` is the text up to the indicator, which the caller masks; `lead` is the column of the key. The key is checked
 * for a secret word by the caller. Each part is read once, so the cost is linear.
 */
const BLOCK_HEADER =
  /^(?<before>(?<lead>[ \t]*(?:-[ \t]+)*)"?(?<key>'[^'\r\n]*'|(?:--)?[^\s:=#"'\-](?:[^:=#\r\n]*[^\s:=#\r\n])?)[ \t]*(?::|=(?!>))[ \t]*(?:(?:!\S*|&\S+)[ \t]+)*)[|>](?:[1-9][+-]?|[+-][1-9]?)?(?:[ \t]+#[^\r\n]*)?[ \t]*$/;
/** A secret word anywhere in a key name: `SECRET_KEY_BASE`, `secrets`, `API key`, `DB_PASSWORD`. */
const SECRET_KEY_WORD = /key|token|secret|password|passwd|passphrase|pwd|pass|credential/i;
/**
 * The prefix of a line of a quoted, diffed or numbered text: one or more `>` quote marks, `+`, a `-` (a diff mark or the dash of a grep line
 * number; `--` opens a key and is not a prefix), or a line number: `12: ` and `12-` from grep, or the padded number of `cat -n` and the tab or
 * arrow after it. It is removed before the indentation of a block is read.
 */
const BLOCK_LINE_PREFIX = /^(?:>+[ \t]?|\+|-(?!-)|[ \t]*\d+(?:\t|\u2192)|\d+(?:[:|][ \t]?|[ \t]|-)?)?/;
/** The most characters of a quoted value that are masked. A value that does not close within the limit is masked to the end of the text. */
const QUOTED_SECRET_LIMIT = 2000;
/**
 * What may stand after a closing quote: a closing bracket, a comma, a semicolon, a plus or a white space, or a run of asterisks that ends
 * the line or the text. The Jev masks run before this scan and replace what stands after a quote with `***` (`input("API key: ")` becomes
 * `input("API key: "***`), so the asterisks stand where the bracket was. The regex is sticky: the caller sets lastIndex to the end of the quote.
 */
const AFTER_CLOSING_QUOTE = /[)\]},;+\s]|\*+(?=[\r\n]|$)/y;

/** The most passes of the assigned-value and token rules over one text: a pass can expose a value that the next one masks. */
const MASK_PASSES = 8;

/** A letter on each side of an apostrophe, as in `Here's` or `don't`: such an apostrophe is not a quote. */
const isLetter = (char: string | undefined): boolean => char !== undefined && /\p{L}/u.test(char);
/** A string prefix on its own before a quote, as in `b'abc'` or `Rb"..."`: the quote after it opens a string literal. */
const STRING_PREFIX_BEFORE = /(?<![\p{L}\p{N}_])(?:rb|br|fr|rf|[bfru])$/iu;
/** Whether the quote at `at` is an apostrophe: a letter on each side of it, and no string prefix in front of it. */
const isApostrophe = (text: string, at: number): boolean =>
  isLetter(text[at - 1]) && isLetter(text[at + 1]) && !STRING_PREFIX_BEFORE.test(text.slice(Math.max(0, at - 3), at));

/**
 * Masks each quoted value after a secret label or flag, up to its closing quote, or to the end of the text when the quote does not
 * close within QUOTED_SECRET_LIMIT. Overlapping values become one span, so a label inside a masked value cannot end the mask early.
 */
function maskQuotedSecrets(text: string): string {
  const spans: Array<[number, number]> = [];
  // The quotes before `read` on its line, by kind, not escaped (an odd number of backslashes stands before them) and not apostrophes
  // between letters (a quote after a string prefix is one). The matches do not overlap, so the text is read once, forwards.
  let doubles = 0;
  let singles = 0;
  let slashes = 0;
  let read = 0;
  for (const match of text.matchAll(SECRET_LABEL_QUOTE)) {
    const start = (match.index ?? 0) + match[0].length;
    const quote = match.groups?.quote ?? '"';
    for (; read < start - 1; read++) {
      const char = text[read];
      const escaped = slashes % 2 === 1;
      if (char === '\n') {
        doubles = 0;
        singles = 0;
      } else if (char === '"' && !escaped) {
        doubles++;
      } else if (char === "'" && !escaped && !isApostrophe(text, read)) {
        singles++;
      }
      slashes = char === '\\' ? slashes + 1 : 0;
    }
    // A quote opens a value when an even number of its kind stands before it on its line. An odd number makes it a closing quote, as in
    // `input("API key: ")`, when a character or a run of asterisks that may follow a closing quote stands after it, or the text ends; otherwise it still opens.
    AFTER_CLOSING_QUOTE.lastIndex = start;
    const closes = (quote === "'" ? singles : doubles) % 2 !== 0 && (start === text.length || AFTER_CLOSING_QUOTE.test(text));
    // A flag value opens whatever stands before it on its line: a quote in the prose of the same line does not change that.
    if (!match[0].startsWith('--') && closes) continue;
    let end = start;
    while (end < text.length && text[end] !== quote) {
      if (end - start >= QUOTED_SECRET_LIMIT) {
        end = text.length;
        break;
      }
      end += text[end] === '\\' ? 2 : 1;
    }
    spans.push([start, Math.min(end, text.length)]);
  }
  spans.sort((a, b) => a[0] - b[0]);
  let out = '';
  let copied = 0;
  for (const [start, end] of spans) {
    if (start < copied) {
      copied = Math.max(copied, end);
      continue;
    }
    out += `${text.slice(copied, start)}****`;
    copied = end;
  }
  return out + text.slice(copied);
}

/**
 * The opening quote of a JSON string: a `"` after `:`, `,` or `[` and any white space. Each white space run follows one mark, so a scan
 * for these quotes reads each character once.
 */
const JSON_STRING_OPEN = /[:,[]\s*"/g;

/**
 * The most JSON string openers of a line that are tried for a header, counted from the right. Each try runs BLOCK_HEADER on the rest of the
 * line, so this caps the work per line at a constant number of passes over it.
 */
const JSON_OPEN_TRIES = 32;

/**
 * The header of a block in a line, after its prefix: at the start of the line, or after a JSON string that opens in the line, as in
 * `{"text": "token: >-`. The openers are tried from the right and the first one that reads as a header wins, whatever its key: a quoted
 * text after the real header that reads as a header with another key (`{"a":"token: >- # see, "a: |`) takes its place, and the secret
 * header to its left is then not seen. `start` is where the header begins in `rest`; `groups` are its named groups.
 */
function findBlockHeader(rest: string): { start: number; groups: Record<string, string | undefined> } | undefined {
  const match = BLOCK_HEADER.exec(rest);
  if (match?.groups) return { start: 0, groups: match.groups };
  const starts: number[] = [];
  for (const open of rest.matchAll(JSON_STRING_OPEN)) starts.push((open.index ?? 0) + open[0].length);
  for (const start of starts.slice(-JSON_OPEN_TRIES).reverse()) {
    const inner = BLOCK_HEADER.exec(rest.slice(start));
    if (inner?.groups) return { start, groups: inner.groups };
  }
  return undefined;
}

/** A piece or a whole text line as the block rules read it: its prefix, the text after it, its indentation, the measured indentation and whether it is blank. */
interface BlockShape {
  readonly prefix: string;
  readonly rest: string;
  readonly indent: number;
  readonly measured: number;
  readonly blank: boolean;
}

function blockShape(text: string): BlockShape {
  const prefix = BLOCK_LINE_PREFIX.exec(text)?.[0] ?? '';
  const rest = text.slice(prefix.length);
  const indent = rest.length - rest.trimStart().length;
  // The leading white space of the whole text counts too: the padding of a numbered line is no part of the content.
  return { prefix, rest, indent, measured: Math.max(text.length - text.trimStart().length, indent), blank: rest.trim() === '' };
}

/** The index of the last piece of the text line that starts at `from`: its serialized breaks are followed up to the next real LF. */
function lineEnd(parts: readonly string[], from: number): number {
  let end = from;
  while (end + 2 < parts.length && !(parts[end + 1] ?? '').includes('\n')) end += 2;
  return end;
}

/**
 * Masks every line of a YAML block scalar under a secret key: the header's indicators, then each following line indented deeper than the
 * key, blank lines included while the block lasts. The block ends at the first non-blank line at or left of the key's column; that line
 * and the text after it are left as they are. A masked line keeps its prefix and indentation, and the header's indicator becomes `****` only
 * once a content line is masked; otherwise the header stays for the other masks. Runs before them, so they read no block indicator that was
 * masked.
 *
 * The rule, where a serialized break (`\n`, `\r` or U+2028 written as text) is read as a break of the text:
 * - A text line that starts outside a written block is read whole, up to its next real LF; a lone CR or U+2028 stays in it. The whole line is
 *   masked when its indentation, measured over the whole line, is deeper than the key's column, so an indented line followed by a serialized
 *   break is masked whole. A blank whole line keeps the block.
 * - A line that ends the block, or that is read outside any block, is read again from its start: a header is looked for in the whole line
 *   first, so a serialized `\n` in its comment (`token: | # C:\new`) does not hide it; then in its first piece alone.
 * - Any other piece is read alone: its own indentation decides, and a header in it is found. A content piece masks the rest of its line.
 * - Where two readings disagree, the line is masked. Each piece is joined at most once, so the cost is linear.
 */
function maskBlockScalars(text: string): string {
  const parts = text.split(SPLIT_BREAK); // a piece, its break, the next piece, ...
  const out: string[] = []; // the pieces and breaks in order; a masked piece is written in its place
  let column = -1; // the key's column while a block lasts, -1 outside one
  let written = false; // the header's break is a serialized `\n`, not a real one: the pieces after it are read alone
  let header = -1; // index in `out` of the header, replaced by `head` and `****` once a content line is masked
  let head = '';
  let index = 0;
  let lineStart = true; // the piece at index starts a text line
  while (index < parts.length) {
    const piece = parts[index] ?? '';
    const pieceShape = blockShape(piece);
    // A text line that starts here is read whole, unless a written header leaves its pieces to be read alone.
    const whole = lineStart && !written;
    const lineEndAt = whole ? lineEnd(parts, index) : index;
    const line = lineEndAt === index ? piece : parts.slice(index, lineEndAt + 1).join('');
    const lineShape = lineEndAt === index ? pieceShape : blockShape(line);
    let end = index; // the last piece this step reads
    let masked = piece; // the text written in place of parts[index..end]
    let masks = false; // this step masks a block line
    let reads = false; // this step looks for a header
    if (column >= 0 && whole) {
      if (lineShape.blank) {
        // a blank line keeps the block
        end = lineEndAt;
        masked = line;
      } else if (lineShape.measured > column) {
        end = lineEndAt;
        masked = `${line.slice(0, lineShape.prefix.length + lineShape.indent)}****`;
        masks = true;
      } else if (!pieceShape.blank) {
        reads = true; // the line ends the block; a blank first piece keeps it, and the pieces after it are read alone
      }
    } else if (column >= 0 && !written) {
      if (pieceShape.measured > column && !pieceShape.blank) {
        end = lineEnd(parts, index);
        masked = `${piece.slice(0, pieceShape.prefix.length + pieceShape.indent)}****`;
        masks = true;
      } else if (!pieceShape.blank) {
        reads = true;
      }
    } else if (column >= 0) {
      if (pieceShape.measured > column && !pieceShape.blank) {
        masked = `${piece.slice(0, pieceShape.prefix.length + pieceShape.indent)}****`;
        masks = true;
      } else if (!pieceShape.blank) {
        reads = true;
      }
    } else {
      reads = true;
    }
    if (masks && header >= 0) {
      out[header] = `${head}****`;
      header = -1;
    }
    if (reads) {
      column = -1;
      written = false;
      const candidates: Array<[BlockShape, boolean]> = whole
        ? [
            [lineShape, true],
            [pieceShape, false],
          ]
        : [[pieceShape, false]];
      for (const [shape, isLine] of candidates) {
        const found = findBlockHeader(shape.rest);
        if (!found || !SECRET_KEY_WORD.test(found.groups.key ?? '')) continue;
        column = (found.groups.lead ?? '').length;
        written = !isLine && (parts[index + 1] ?? '').startsWith('\\');
        header = out.length;
        head = shape.prefix + shape.rest.slice(0, found.start) + (found.groups.before ?? '');
        end = isLine ? lineEndAt : index;
        masked = isLine ? line : piece;
        break;
      }
    }
    out.push(masked);
    const brk = parts[end + 1];
    if (brk !== undefined) out.push(brk);
    lineStart = brk !== undefined && brk.includes('\n');
    index = end + 2;
  }
  return out.join('');
}

/**
 * Masks what the key-shape rules leave open: a quoted value after a secret label or flag, then the rest of a line after a password
 * label with an unquoted value. Ordinary code can be masked too; the page is never refused for it.
 */
function maskAssignedSecrets(text: string): string {
  return maskQuotedSecrets(text).replace(PASSWORD_LINE, (_match, label: string, separator: string) => `${label}${separator}****`);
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
    // The comma after Bearer (BEARER_LABEL) comes first, so the Jev Bearer rule does not read a password label as a token. The Jev masks run
    // next: they read the field names and key headers (`{"Key":"DB_PASSWORD","Value":"x"}`), which a label rule would mask before they are
    // read. Then the assigned-value rules and the token rules run again until the text stops changing: each can expose a value that the other
    // one masks.
    let masked: string = maskSecrets(maskBlockScalars(text).replace(BEARER_LABEL, '$&,'), { keepGitHashes: true });
    for (let pass = 0; pass < MASK_PASSES; pass++) {
      const next: string = redactTokens(maskAssignedSecrets(masked), { keyShapes: true });
      if (next === masked) break;
      masked = next;
    }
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
    .map((message) => `<article><h2>${escapedLine(message.role)}</h2><p>${escapedLine(message.text)}</p></article>`)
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
