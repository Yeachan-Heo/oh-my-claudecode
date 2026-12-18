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
    };
  });
}

/** The plain text of a message: the first text/plain part, decoded from its transfer encoding and charset. */
export function bodyText(raw: string): string {
  const parts = textParts(parseMessage(raw));
  return parts.find((part) => part.type === 'plain')?.text.trim() ?? '';
}

interface TextPart {
  type: 'plain';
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
  if (type !== 'text/plain' || disposition.startsWith('attachment')) return [];
  return [{ type: 'plain', text: decodeBody(message, parameter(contentType, 'charset') ?? 'utf-8') }];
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

/** The value of a parameter in a header value, such as boundary in `multipart/mixed; boundary="x"`. */
function parameter(value: string, name: string): string | undefined {
  const match = new RegExp(`${name}="?([^";\\s]+)"?`, 'i').exec(value);
  return match?.[1];
}
