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
  /** Everything after the first blank line, undecoded. */
  body: string;
}

export interface EmailEnvelope {
  id: number;
  /** Lowercase address of the sender, when the list shows one. */
  from: string | undefined;
  subject: string;
  hasAttachment: boolean;
  /** UIDVALIDITY of the mailbox when the list shows it. Absent otherwise. */
  uidValidity?: number;
  /** When the list shows the date the mail was sent, in ms. Undefined when the list has no readable date. */
  sentMs?: number;
}

const AUTOMATED_LOCAL_PARTS: ReadonlySet<string> = new Set(['noreply', 'no-reply', 'mailer-daemon', 'bounce']);

export function parseMessage(raw: string): EmailMessage {
  const separator = /\r?\n\r?\n/.exec(raw);
  const head = separator ? raw.slice(0, separator.index) : raw;
  const body = separator ? raw.slice(separator.index + separator[0].length) : '';
  const headers: EmailHeader[] = [];
  for (const line of head.split(/\r?\n/)) {
    const last = headers[headers.length - 1];
    if (/^[ \t]/.test(line) && last) {
      last.value = `${last.value} ${line.trim()}`;
      continue;
    }
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    headers.push({ name: line.slice(0, colon).trim().toLowerCase(), value: line.slice(colon + 1).trim() });
  }
  return { headers, body };
}

export function headerValue(headers: readonly EmailHeader[], name: string): string | undefined {
  return headers.find((header) => header.name === name)?.value;
}

/** The Message-ID of a mail. An absent or blank header counts as no Message-ID. */
export function messageIdOf(headers: readonly EmailHeader[]): string | undefined {
  const value = headerValue(headers, 'message-id');
  return value === undefined || value.trim() === '' ? undefined : value;
}

/** The address in a header value: the one in angle brackets when there is one. Lowercase. */
export function addressOf(value: string): string | undefined {
  const found = /<([^<>\s]+@[^<>\s]+)>/.exec(value)?.[1] ?? /([^\s<>"',;]+@[^\s<>"',;]+)/.exec(value)?.[1];
  return found?.toLowerCase();
}

export function senderAddress(headers: readonly EmailHeader[]): string | undefined {
  const from = headerValue(headers, 'from');
  return from === undefined ? undefined : addressOf(from);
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

/** Parses the output of `himalaya envelope list --output json`. Ids may be numbers or digit strings. */
export function parseEnvelopeList(text: string): EmailEnvelope[] {
  const raw: unknown = JSON.parse(text);
  if (!Array.isArray(raw)) throw new Error('himalaya envelope list did not print a JSON array');
  return raw.map((item: unknown): EmailEnvelope => {
    if (typeof item !== 'object' || item === null) throw new Error('himalaya envelope list has a non-object entry');
    const record = item as Record<string, unknown>;
    const id =
      typeof record.id === 'number' ? record.id : typeof record.id === 'string' && /^\d+$/.test(record.id) ? Number(record.id) : 0;
    if (!Number.isSafeInteger(id) || id < 1) throw new Error('himalaya envelope has no usable id');
    const from = typeof record.from === 'string' ? record.from : (record.from as { addr?: unknown } | undefined)?.addr;
    return {
      id,
      from: typeof from === 'string' ? addressOf(from) : undefined,
      subject: typeof record.subject === 'string' ? record.subject : '',
      hasAttachment: record.has_attachment === true || record.hasAttachment === true,
      uidValidity: typeof record.uid_validity === 'number' ? record.uid_validity : undefined,
      sentMs: listDate(record.date),
    };
  });
}

/** The date of a list entry as himalaya prints it (`2026-12-22 23:04+01:00`), in ms. Undefined when it is no date. */
function listDate(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined;
  const text = /^\d{4}-\d{2}-\d{2} /.test(value) ? value.replace(' ', 'T') : value;
  const ms = Date.parse(text);
  return Number.isNaN(ms) ? undefined : ms;
}

/**
 * The text of a message: its text/plain part, or when there is none its text/html part with the tags removed.
 * Parts are decoded from their transfer encoding and charset. Attachments are not text.
 */
export function bodyText(raw: string): string {
  const parts = textParts(parseMessage(raw));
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
    return splitParts(message.body, boundary).flatMap((part) => textParts(parseMessage(part)));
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
    return message.body;
  }
  return decodeCharset(bytes, charset);
}

function decodeCharset(bytes: Buffer, charset: string): string {
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

/** The subject of a reply: exactly one `Re:` in front of the subject, whatever the original already carries. */
export function replySubject(subject: string): string {
  const rest = subject.replace(/^(\s*re:\s*)+/i, '').trim();
  return rest === '' ? 'Re:' : `Re: ${rest}`;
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

/** The MIME message that `himalaya template send` reads. Header values come from the thread, never from the body. */
export function replyMessage(input: ReplyInput): string {
  // himalaya compiles MML on 'template send': a directive in the body would attach a local file. Refused, not escaped.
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
  for (const clause of header.value.split(';').slice(1)) {
    const tokens = clause.trim().split(/\s+/);
    const [method, result] = (tokens[0] ?? '').toLowerCase().split('=');
    if (result !== 'pass') continue;
    if (method === 'dmarc') return { ok: true, reason: 'dmarc pass' };
    if (method === 'dkim' && property(tokens, 'header.d') === domain) return { ok: true, reason: 'dkim pass for the From domain' };
    if (method === 'spf' && domainOf(property(tokens, 'smtp.mailfrom') ?? '') === domain) {
      return { ok: true, reason: 'spf pass for the From domain' };
    }
  }
  return { ok: false, reason: `no pass for the From domain ${domain}` };
}

function authservOf(value: string): string {
  return (value.split(';')[0].trim().split(/\s+/)[0] ?? '').toLowerCase();
}

function property(tokens: readonly string[], key: string): string | undefined {
  const token = tokens.find((candidate) => candidate.toLowerCase().startsWith(`${key}=`));
  return token?.slice(key.length + 1).toLowerCase();
}

function domainOf(address: string): string {
  const clean = address.replace(/[<>]/g, '').toLowerCase();
  return clean.slice(clean.lastIndexOf('@') + 1);
}

/** The value of a parameter in a header value, such as boundary in `multipart/mixed; boundary="x"`. */
function parameter(value: string, name: string): string | undefined {
  const match = new RegExp(`${name}="?([^";\\s]+)"?`, 'i').exec(value);
  return match?.[1];
}
