/**
 * Parsing of mail for the email channel source: headers, the sender address, the filter for automatic mail, the
 * envelope list that himalaya prints, and the plain text of a message. Pure functions, no I/O.
 */

export interface EmailHeader {
  /** Lowercase header name. */
  name: string;
  /** Value with folded lines joined by one space. */
  value: string;
}

export interface EmailMessage {
  headers: EmailHeader[];
  /** Everything after the first blank line, as bytes: one char per byte, undecoded. */
  body: string;
}

export interface EmailEnvelope {
  id: number;
  /** Lowercase address of the sender, when the list shows one. */
  from: string | undefined;
  subject: string;
  hasAttachment: boolean;
  /** When the list shows the date the mail was sent, in ms. Undefined when the list has no readable date. */
  sentMs?: number;
}

const AUTOMATED_LOCAL_PARTS: ReadonlySet<string> = new Set(['noreply', 'no-reply', 'mailer-daemon', 'bounce']);

/** Parses a mail given as text. Its bytes are its UTF-8 encoding, so the result is the same as for the raw bytes. */
export function parseMessage(raw: string): EmailMessage {
  return parseBytes(Buffer.from(raw, 'utf8').toString('latin1'));
}

/** Parses a raw mail as himalaya prints it when read as latin1: one char per byte. Header values are UTF-8; the body stays bytes. */
export function parseRawMessage(bytes: string): EmailMessage {
  return parseBytes(bytes);
}

function parseBytes(bytes: string): EmailMessage {
  const separator = /\r?\n\r?\n/.exec(bytes);
  const head = separator ? bytes.slice(0, separator.index) : bytes;
  const body = separator ? bytes.slice(separator.index + separator[0].length) : '';
  const headers: EmailHeader[] = [];
  for (const bytesLine of head.split(/\r?\n/)) {
    // Decode each line before trimming: a UTF-8 character can end in byte 0xA0, which is a whitespace char in latin1.
    const line = utf8Of(bytesLine);
    const last = headers[headers.length - 1];
    if (/^[ \t]/.test(line) && last) {
      last.value = `${last.value} ${trimSpaces(line)}`;
      continue;
    }
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    headers.push({ name: line.slice(0, colon).trim().toLowerCase(), value: trimSpaces(line.slice(colon + 1)) });
  }
  return { headers, body };
}

/** A header line read from its bytes as UTF-8. */
function utf8Of(bytes: string): string {
  return Buffer.from(bytes, 'latin1').toString('utf8');
}

/** Removes the spaces and tabs at both ends of a header text. Other characters, such as a non-breaking space, stay. */
function trimSpaces(text: string): string {
  // Indexes, not a regex: an end-anchored pattern is retried from every position of a long run of spaces, which costs quadratic time.
  let start = 0;
  let end = text.length;
  while (start < end && (text[start] === ' ' || text[start] === '\t')) start++;
  while (end > start && (text[end - 1] === ' ' || text[end - 1] === '\t' || text[end - 1] === '\r')) end--;
  return text.slice(start, end);
}

export function headerValue(headers: readonly EmailHeader[], name: string): string | undefined {
  return headers.find((header) => header.name === name)?.value;
}

const ADDRESS = /^[^\s@<>"]+@[^\s@<>"]+$/;

/**
 * The one address that a header value names, lowercase. A display name, a comment or a quoted string never counts as the
 * address. A value with more than one mailbox, or one that does not read as a single mailbox, has no address.
 */
export function addressOf(value: string): string | undefined {
  const mailboxes = splitOutside(value, ',');
  if (mailboxes.length !== 1) return undefined;
  const address = mailboxAddress(mailboxes[0]);
  return address !== undefined && ADDRESS.test(address) ? address.toLowerCase() : undefined;
}

/** The sender: the address of the single From header. Two From headers, or two mailboxes in one, leave no sender. */
export function senderAddress(headers: readonly EmailHeader[]): string | undefined {
  const from = headers.filter((header) => header.name === 'from');
  return from.length === 1 ? addressOf(from[0].value) : undefined;
}

/** Why mail is dropped before it reaches the session, or undefined when it may pass. */
export function dropReason(headers: readonly EmailHeader[], ownAddress: string): string | undefined {
  const sender = senderAddress(headers);
  if (sender === undefined) return 'no sender address';
  if (sender === ownAddress.toLowerCase()) return 'sent by the agent itself';
  const local = sender.slice(0, sender.lastIndexOf('@'));
  if (AUTOMATED_LOCAL_PARTS.has(local)) return `automated sender ${local}`;
  if (headerValue(headers, 'list-unsubscribe') !== undefined) return 'list mail';
  if (headerValue(headers, 'precedence')?.toLowerCase() === 'bulk') return 'bulk mail';
  const autoSubmitted = headerValue(headers, 'auto-submitted')?.toLowerCase();
  if (autoSubmitted !== undefined && autoSubmitted !== 'no') return 'automatic mail';
  return undefined;
}

/** One page of `himalaya envelope list --json`: its envelopes, and the page token of the next page when there is one. */
export interface EnvelopeListPage {
  envelopes: EmailEnvelope[];
  nextPage: string | undefined;
}

/** Parses the output of `himalaya envelope list --json`. Ids are the digit strings of the backend, IMAP UIDs for this source. */
export function parseEnvelopeList(text: string): EnvelopeListPage {
  const raw: unknown = JSON.parse(text);
  const list = raw as { envelopes?: unknown; nextPage?: unknown } | null;
  if (typeof list !== 'object' || list === null || !Array.isArray(list.envelopes)) {
    throw new Error('himalaya envelope list did not print an envelopes array');
  }
  return {
    envelopes: list.envelopes.map(parseEnvelope),
    nextPage: typeof list.nextPage === 'string' ? list.nextPage : undefined,
  };
}

/** An entry of `errors` in a himalaya listing: one envelope the listing could not list. The id is the message id, when the backend gave one. */
export interface UnlistedEntry {
  id: number | undefined;
  code: string | undefined;
}

/** The `errors` of a himalaya listing: the entries it could not list. A listing without the array has none. */
export function parseItemErrors(text: string): UnlistedEntry[] {
  const list = JSON.parse(text) as { errors?: unknown } | null;
  if (typeof list !== 'object' || list === null || !Array.isArray(list.errors)) return [];
  return list.errors.map((item: unknown) => {
    const record = (typeof item === 'object' && item !== null ? item : {}) as Record<string, unknown>;
    const id = typeof record.id === 'string' && /^\d+$/.test(record.id) ? Number(record.id) : Number.NaN;
    return {
      id: Number.isSafeInteger(id) ? id : undefined,
      code: typeof record.code === 'string' ? record.code : undefined,
    };
  });
}

/** The date of a list entry as himalaya prints it (`2026-12-22 23:04+01:00`), in ms. Undefined when it is no date. */
function listDate(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined;
  // Date.parse reads a date without a zone as local time, so such a date is left to the Date header of the message.
  if (!/(?:z|[+-]\d{2}:?\d{2})$/i.test(value.trim())) return undefined;
  const text = /^\d{4}-\d{2}-\d{2} /.test(value) ? value.replace(' ', 'T') : value;
  const ms = Date.parse(text);
  return Number.isNaN(ms) ? undefined : ms;
}

function parseEnvelope(item: unknown): EmailEnvelope {
  if (typeof item !== 'object' || item === null) throw new Error('himalaya envelope list has a non-object entry');
  const record = item as Record<string, unknown>;
  const id = typeof record.id === 'string' && /^\d+$/.test(record.id) ? Number(record.id) : 0;
  if (!Number.isSafeInteger(id) || id < 1) throw new Error('himalaya envelope has no usable id');
  // `from` lists the senders as { name, email }; an envelope with one sender keeps that address.
  const senders = Array.isArray(record.from) ? (record.from as unknown[]) : [];
  const sole = senders.length === 1 ? (senders[0] as Record<string, unknown> | null) : null;
  return {
    id,
    from: typeof sole?.email === 'string' ? addressOf(sole.email) : undefined,
    subject: typeof record.subject === 'string' ? record.subject : '',
    hasAttachment: record.hasAttachment === true,
    sentMs: listDate(record.date),
  };
}

/** The text of a mail given as text. See bodyTextOf. */
export function bodyText(raw: string): string {
  return bodyTextOf(parseMessage(raw));
}

/**
 * The text of a parsed message: its text/plain part, or when there is none its text/html part with the tags removed.
 * Parts are decoded from their transfer encoding and charset. Attachments are not text.
 */
export function bodyTextOf(message: EmailMessage): string {
  const parts = textParts(message);
  return (parts.find((part) => part.type === 'plain') ?? parts[0])?.text.trim() ?? '';
}

/** Removes markup from HTML and decodes the common entities. Block tags become line breaks. */
export function stripHtml(html: string): string {
  return html
    .replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<br\s*\/?>|<\/(p|div|li|tr|h[1-6])\s*>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n\n')
    .trim();
}

interface TextPart {
  type: 'plain' | 'html';
  text: string;
}

function textParts(message: EmailMessage): TextPart[] {
  const contentType = headerValue(message.headers, 'content-type') ?? 'text/plain';
  const type = contentType.split(';')[0].trim().toLowerCase();
  if (type.startsWith('multipart/')) {
    const boundary = parameter(contentType, 'boundary');
    if (boundary === undefined) return [];
    return splitParts(message.body, boundary).flatMap((part) => textParts(parseBytes(part)));
  }
  const disposition = headerValue(message.headers, 'content-disposition')?.toLowerCase() ?? '';
  if (disposition.startsWith('attachment') || (type !== 'text/plain' && type !== 'text/html')) return [];
  const text = decodeBody(message, parameter(contentType, 'charset') ?? 'utf-8');
  return type === 'text/html' ? [{ type: 'html', text: stripHtml(text) }] : [{ type: 'plain', text }];
}

/** The parts between the boundary lines of a multipart body. Text after the closing boundary is dropped. */
function splitParts(body: string, boundary: string): string[] {
  const marker = `--${boundary}`;
  const parts: string[] = [];
  let current: string[] | undefined;
  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trimEnd();
    if (trimmed === marker || trimmed === `${marker}--`) {
      if (current) parts.push(current.join('\n'));
      current = trimmed === marker ? [] : undefined;
      continue;
    }
    current?.push(line);
  }
  return parts;
}

function decodeBody(message: EmailMessage, charset: string): string {
  const encoding = headerValue(message.headers, 'content-transfer-encoding')?.toLowerCase();
  let bytes: Buffer;
  if (encoding === 'base64') {
    bytes = Buffer.from(message.body.replace(/\s+/g, ''), 'base64');
  } else if (encoding === 'quoted-printable') {
    const decoded = message.body
      .replace(/=\r?\n/g, '')
      .replace(/=([0-9A-Fa-f]{2})/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
    bytes = Buffer.from(decoded, 'latin1');
  } else {
    // 7bit, 8bit and no encoding: the body is still bytes, so the charset decides its text.
    bytes = Buffer.from(message.body, 'latin1');
  }
  return decodeCharset(bytes, charset);
}

function decodeCharset(bytes: Buffer, charset: string): string {
  try {
    // Some Node versions read windows-1252 as Latin-1 unless the bytes go through a streaming decode.
    const decoder = new TextDecoder(charset);
    return decoder.decode(bytes, { stream: true }) + decoder.decode();
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

/** The subject of a reply: exactly one `Re:` in front of the subject, whatever the original already carries. */
export function replySubject(subject: string): string {
  const rest = subject.replace(/^(\s*re:\s*)+/i, '').trim();
  if (rest === '') return 'Re:';
  return /^[\x20-\x7e]*$/.test(rest) ? `Re: ${rest}` : `Re: =?UTF-8?B?${Buffer.from(rest, 'utf8').toString('base64')}?=`;
}

const MAX_MESSAGE_ID = 255;

/** A Message-ID in the form `<local@domain>`, without spaces or quotes, at most 255 characters. Anything else has no id. */
export function messageIdOf(value: string | undefined): string | undefined {
  if (value === undefined || value.length > MAX_MESSAGE_ID) return undefined;
  return /^<[^\s<>@"]+@[^\s<>@"]+>$/.test(value) ? value : undefined;
}

/** Decodes the RFC 2047 encoded words of a header value, `=?charset?B?...?=` and `=?charset?Q?...?=`. Other text stays. */
export function decodeHeaderWords(value: string): string {
  return value
    .replace(/\?=\s+(?==\?)/g, '?=')
    .replace(/=\?([^?\s]+)\?([bBqQ])\?([^?\s]*)\?=/g, (_word, charset: string, encoding: string, text: string) => {
      const bytes =
        encoding.toUpperCase() === 'B'
          ? Buffer.from(text, 'base64')
          : Buffer.from(
              text
                .replace(/_/g, ' ')
                .replace(/=([0-9A-Fa-f]{2})/g, (_hex, digits: string) => String.fromCharCode(Number.parseInt(digits, 16))),
              'latin1',
            );
      return decodeCharset(bytes, charset);
    });
}

export interface ReplyInput {
  from: string;
  to: string;
  subject: string;
  /** Message-ID of the mail being answered; absent when that mail had none. */
  inReplyTo: string | undefined;
  references: string;
  body: string;
}

/** The MIME message that `himalaya message send` reads from standard input. Header values come from the thread, never from the body. */
export function replyMessage(input: ReplyInput): string {
  // An MML directive is refused, not escaped: a reply never carries one, whatever the send command does with it.
  if (input.body.includes('<#')) throw new Error('reply body contains an MML directive (<#), which is refused');
  const headers = [`From: ${input.from}`, `To: ${input.to}`, `Subject: ${input.subject}`];
  if (input.inReplyTo !== undefined) headers.push(`In-Reply-To: ${input.inReplyTo}`);
  if (input.references !== '') headers.push(`References: ${input.references}`);
  headers.push('Content-Type: text/plain; charset=utf-8');
  return `${headers.join('\r\n')}\r\n\r\n${input.body.replace(/\r?\n/g, '\r\n')}\r\n`;
}

export interface AuthenticationCheck {
  ok: boolean;
  reason: string;
}

/**
 * Checks the sender with the topmost Authentication-Results header of the pinned authserv-id. The header passes when it
 * shows dmarc=pass, or spf=pass or dkim=pass for the domain of the From address. A header written by the sender does
 * not carry the pinned id, so it does not count.
 */
export function authenticationResult(
  headers: readonly EmailHeader[],
  authservId: string,
  sender: string,
): AuthenticationCheck {
  const pinned = authservId.toLowerCase();
  const header = headers.find((candidate) => candidate.name === 'authentication-results' && authservOf(candidate.value) === pinned);
  if (header === undefined) return { ok: false, reason: `no Authentication-Results header from ${authservId}` };
  const domain = domainOf(sender);
  for (const clause of splitOutside(header.value, ';').slice(1)) {
    const tokens = clause.trim().split(/\s+/);
    const [method, result] = (tokens[0] ?? '').toLowerCase().split('=');
    if (result !== 'pass') continue;
    if (method === 'dmarc' && property(tokens, 'header.from') === domain) {
      return { ok: true, reason: 'dmarc pass for the From domain' };
    }
    if (method === 'dkim' && property(tokens, 'header.d') === domain) return { ok: true, reason: 'dkim pass for the From domain' };
    if (method === 'spf' && domainOf(property(tokens, 'smtp.mailfrom') ?? '') === domain) {
      return { ok: true, reason: 'spf pass for the From domain' };
    }
  }
  return { ok: false, reason: `no pass for the From domain ${domain}` };
}

function authservOf(value: string): string {
  const [first = ''] = splitOutside(value, ';');
  return (first.trim().split(/\s+/)[0] ?? '').toLowerCase();
}

function property(tokens: readonly string[], key: string): string | undefined {
  const token = tokens.find((candidate) => candidate.toLowerCase().startsWith(`${key}=`));
  return token?.slice(key.length + 1).toLowerCase();
}

function domainOf(address: string): string {
  const clean = address.replace(/[<>]/g, '').toLowerCase();
  return clean.slice(clean.lastIndexOf('@') + 1);
}

/** The address of one mailbox: the text in angle brackets outside quoted strings, or the whole mailbox when there are none. */
function mailboxAddress(mailbox: string): string | undefined {
  const found: string[] = [];
  let quoted = false;
  let open = -1;
  for (let i = 0; i < mailbox.length; i++) {
    const char = mailbox[i];
    if (quoted && char === '\\') {
      i++;
    } else if (char === '"') {
      quoted = !quoted;
    } else if (!quoted && char === '<') {
      if (open !== -1) return undefined;
      open = i;
    } else if (!quoted && char === '>') {
      if (open === -1) return undefined;
      found.push(mailbox.slice(open + 1, i).trim());
      open = -1;
    }
  }
  if (open !== -1 || found.length > 1) return undefined;
  return found.length === 1 ? found[0] : mailbox.trim();
}

/**
 * Splits a header value at each `separator` outside quoted strings and comments. Comments are removed from the pieces;
 * quoted strings stay as they are, so a separator inside one does not split.
 */
function splitOutside(value: string, separator: string): string[] {
  const pieces: string[] = [];
  let current = '';
  let quoted = false;
  let depth = 0;
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (char === '\\' && i + 1 < value.length) {
      if (depth === 0) current += value.slice(i, i + 2);
      i++;
    } else if (quoted) {
      current += char;
      if (char === '"') quoted = false;
    } else if (depth > 0) {
      if (char === '(') depth++;
      else if (char === ')') depth--;
    } else if (char === '(') {
      depth = 1;
    } else if (char === '"') {
      quoted = true;
      current += char;
    } else if (char === separator) {
      pieces.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  pieces.push(current);
  return pieces;
}

/** The value of a parameter in a header value, such as boundary in `multipart/mixed; boundary="x"`. */
function parameter(value: string, name: string): string | undefined {
  const match = new RegExp(`${name}="?([^";\\s]+)"?`, 'i').exec(value);
  return match?.[1];
}
