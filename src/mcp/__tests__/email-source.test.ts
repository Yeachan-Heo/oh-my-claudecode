import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Notification } from '@modelcontextprotocol/sdk/types.js';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { runChannelAction } from '../../notifications/channel-actions.js';
import type { HttpClient } from '../../notifications/channel-transports.js';
import { parseAllowedSenders } from '../channel-gate.js';
import { planChannelSources, startChannelSources, type ChannelRuntime } from '../channel-runtime.js';
import { createChannelServer } from '../channel-server.js';
import {
  authenticationResult,
  bodyText,
  dropReason,
  parseEnvelopeList,
  parseMessage,
  replyMessage,
  stripHtml,
} from '../sources/email-message.js';
import { readEmailConfig, registerEmailSource } from '../sources/email.js';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate: () => boolean, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the email source');
    await sleep(20);
  }
}

// A stand-in for the himalaya CLI: it prints fixture files, records every call and keeps the stdin of a send.
const FAKE_HIMALAYA = `#!/bin/sh
dir="$FAKE_HIMALAYA_DIR"
printf '%s\\n' "$*" >> "$dir/calls.log"
case "$1" in
  envelope) cat "$dir/envelopes.json" ;;
  message) cat "$dir/message-$3.eml" ;;
  attachment) mkdir -p "$5" && printf 'file' > "$5/report.txt" ;;
  template) cat > "$dir/last-template.eml" ;;
esac
`;

const ENV_KEYS = [
  'OMC_EMAIL_ADDRESS',
  'OMC_EMAIL_AUTHSERV_ID',
  'OMC_EMAIL_POLL_SECONDS',
  'OMC_EMAIL_SKIP_ATTACHMENTS',
  'OMC_EMAIL_TRUST_FROM',
  'FAKE_HIMALAYA_DIR',
] as const;

const unusedHttp: HttpClient = async () => {
  throw new Error('email replies make no HTTP call');
};

function mail(headers: string[], body: string): string {
  return `${headers.join('\n')}\n\n${body}\n`;
}

describe('email message helpers', () => {
  it('parses headers with folded values and lowercase names', () => {
    const message = parseMessage('Subject: a\n  b\nFROM: Alice <alice@example.com>\n\nbody line');
    expect(message.headers).toEqual([
      { name: 'subject', value: 'a b' },
      { name: 'from', value: 'Alice <alice@example.com>' },
    ]);
    expect(message.body).toBe('body line');
  });

  it('accepts a dmarc pass from the pinned authserv-id and refuses another id', () => {
    const headers = parseMessage(mail(['Authentication-Results: mx.example; dmarc=pass'], 'x')).headers;
    expect(authenticationResult(headers, 'mx.example', 'alice@example.com').ok).toBe(true);
    expect(authenticationResult(headers, 'mx.other', 'alice@example.com').ok).toBe(false);
  });

  it('reads only the topmost Authentication-Results header with the pinned id', () => {
    const headers = parseMessage(
      mail(['Authentication-Results: mx.example; dmarc=fail', 'Authentication-Results: mx.example; dmarc=pass'], 'x'),
    ).headers;
    expect(authenticationResult(headers, 'mx.example', 'alice@example.com').ok).toBe(false);
  });

  it('accepts spf or dkim only when the domain matches the From domain', () => {
    const spf = parseMessage(mail(['Authentication-Results: mx.example; spf=pass smtp.mailfrom=example.com'], 'x')).headers;
    expect(authenticationResult(spf, 'mx.example', 'alice@example.com').ok).toBe(true);
    const dkim = parseMessage(mail(['Authentication-Results: mx.example; dkim=pass header.d=other.org'], 'x')).headers;
    expect(authenticationResult(dkim, 'mx.example', 'alice@example.com').ok).toBe(false);
  });

  it('drops automatic, bulk, list and own mail', () => {
    const own = 'agent@example.org';
    const from = (addr: string, extra: string[] = []) => parseMessage(mail([`From: ${addr}`, ...extra], 'x')).headers;
    expect(dropReason(from('noreply@example.com'), own)).toBeDefined();
    expect(dropReason(from('mailer-daemon@example.com'), own)).toBeDefined();
    expect(dropReason(from('alice@example.com', ['List-Unsubscribe: <mailto:x@example.com>']), own)).toBeDefined();
    expect(dropReason(from('alice@example.com', ['Precedence: bulk']), own)).toBeDefined();
    expect(dropReason(from('alice@example.com', ['Auto-Submitted: auto-replied']), own)).toBeDefined();
    expect(dropReason(from(own), own)).toBeDefined();
    expect(dropReason(from('alice@example.com', ['Auto-Submitted: no']), own)).toBeUndefined();
  });

  it('extracts plain text, decodes quoted-printable and strips HTML when no plain part exists', () => {
    expect(bodyText(mail(['Content-Type: text/plain'], 'caf=C3=A9 ok'))).toBe('caf=C3=A9 ok');
    expect(
      bodyText(mail(['Content-Type: text/plain', 'Content-Transfer-Encoding: quoted-printable'], 'caf=C3=A9 ok')),
    ).toBe('café ok');
    expect(bodyText(mail(['Content-Type: text/html'], '<p>Hi <b>there</b></p><script>x()</script>'))).toBe('Hi there');
    expect(stripHtml('a&amp;b &lt;c&gt;')).toBe('a&b <c>');
  });

  it('prefers the plain part of a multipart message and skips attachments', () => {
    const raw = mail(
      ['Content-Type: multipart/alternative; boundary="b1"'],
      [
        '--b1',
        'Content-Type: text/html',
        '',
        '<p>html</p>',
        '--b1',
        'Content-Type: text/plain',
        '',
        'plain part',
        '--b1',
        'Content-Type: text/plain',
        'Content-Disposition: attachment; filename="a.txt"',
        '',
        'attached',
        '--b1--',
      ].join('\n'),
    );
    expect(bodyText(raw)).toBe('plain part');
  });

  it('parses the envelope list with string or numeric ids', () => {
    const envelopes = parseEnvelopeList(
      JSON.stringify([
        { id: '7', from: { name: 'Alice', addr: 'Alice@Example.com' }, subject: 'Re: x', has_attachment: true },
        { id: 8, from: 'bob@example.com', subject: 'hi' },
      ]),
    );
    expect(envelopes).toEqual([
      { id: 7, from: 'alice@example.com', subject: 'Re: x', hasAttachment: true },
      { id: 8, from: 'bob@example.com', subject: 'hi', hasAttachment: false },
    ]);
  });

  it('builds a reply with the thread headers and no header injected from the body', () => {
    const text = replyMessage({
      from: 'agent@example.org',
      to: 'alice@example.com',
      subject: 'Re: x',
      inReplyTo: '<msg2@example.com>',
      references: '<msg1@example.com> <msg2@example.com>',
      body: 'Thanks\nBcc: someone@example.com',
    });
    expect(text.split('\r\n\r\n')[0].split('\r\n')).toEqual([
      'From: agent@example.org',
      'To: alice@example.com',
      'Subject: Re: x',
      'In-Reply-To: <msg2@example.com>',
      'References: <msg1@example.com> <msg2@example.com>',
      'Content-Type: text/plain; charset=utf-8',
    ]);
  });

  it('reads the source switches with the documented defaults and refuses a missing mailbox', () => {
    expect(() => readEmailConfig({})).toThrow(/OMC_EMAIL_ADDRESS/);
    const config = readEmailConfig({ OMC_EMAIL_ADDRESS: 'agent@example.org' });
    expect(config).toEqual({
      address: 'agent@example.org',
      pollMs: 15_000,
      authservId: undefined,
      trustFrom: false,
      skipAttachments: false,
    });
    expect(() => readEmailConfig({ OMC_EMAIL_ADDRESS: 'agent@example.org', OMC_EMAIL_POLL_SECONDS: '0' })).toThrow(
      /OMC_EMAIL_POLL_SECONDS/,
    );
  });
});

describe('email source in the omc-channel runtime', () => {
  let root: string;
  let fake: string;
  let omcRoot: string;
  let savedPath: string | undefined;
  let savedEnv: Record<string, string | undefined>;
  let runtimes: ChannelRuntime[];

  beforeAll(() => {
    registerEmailSource();
  });

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-email-'));
    const bin = join(root, 'bin');
    fake = join(root, 'fake');
    omcRoot = join(root, 'omc');
    mkdirSync(bin);
    mkdirSync(fake);
    writeFileSync(join(bin, 'himalaya'), FAKE_HIMALAYA);
    chmodSync(join(bin, 'himalaya'), 0o755);
    writeFileSync(join(fake, 'envelopes.json'), '[]');
    savedPath = process.env.PATH;
    savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
    process.env.PATH = `${bin}:${savedPath ?? ''}`;
    process.env.FAKE_HIMALAYA_DIR = fake;
    process.env.OMC_EMAIL_ADDRESS = 'agent@example.org';
    process.env.OMC_EMAIL_AUTHSERV_ID = 'mx.example';
    process.env.OMC_EMAIL_POLL_SECONDS = '1';
    delete process.env.OMC_EMAIL_SKIP_ATTACHMENTS;
    delete process.env.OMC_EMAIL_TRUST_FROM;
    runtimes = [];
  });

  afterEach(() => {
    for (const runtime of runtimes) runtime.close();
    process.env.PATH = savedPath;
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    rmSync(root, { recursive: true, force: true });
  });

  function writeEnvelopes(envelopes: unknown[]): void {
    writeFileSync(join(fake, 'envelopes.json'), JSON.stringify(envelopes));
  }

  function writeMessage(id: number, headers: string[], body: string): void {
    writeFileSync(join(fake, `message-${id}.eml`), mail(headers, body));
  }

  function calls(): string[] {
    return existsSync(join(fake, 'calls.log')) ? readFileSync(join(fake, 'calls.log'), 'utf8').split('\n').filter(Boolean) : [];
  }

  function readState(): { lastId: number } {
    return JSON.parse(readFileSync(join(omcRoot, 'email', 'state.json'), 'utf8')) as { lastId: number };
  }

  async function startEmail(allowed: string) {
    const server = createChannelServer();
    const client = new Client({ name: 'email-test', version: '1.0.0' });
    const received: Notification[] = [];
    client.fallbackNotificationHandler = async (notification) => {
      received.push(notification);
    };
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const plan = planChannelSources(['email'], { omcRoot });
    const runtime = startChannelSources(server, plan, { allowedSenders: parseAllowedSenders(allowed) });
    runtimes.push(runtime);
    await waitFor(() => existsSync(join(omcRoot, 'email', 'state.json')));
    return { runtime, received };
  }

  it('starts at the newest envelope, then sends only mail that passes the checks and the sender gate', async () => {
    writeEnvelopes([{ id: 1, from: { addr: 'alice@example.com' }, subject: 'old', has_attachment: false }]);
    writeMessage(1, ['From: Alice <alice@example.com>', 'Authentication-Results: mx.example; dmarc=pass'], 'old body');
    const { runtime, received } = await startEmail('email:alice@example.com');

    writeMessage(2, ['From: Alice <alice@example.com>', 'Subject: Re: x', 'Message-ID: <msg2@example.com>', 'Authentication-Results: mx.example; dmarc=pass'], 'Hello from alice');
    writeMessage(3, ['From: Alice <alice@example.com>', 'Authentication-Results: mx.other; dmarc=pass'], 'other authserv');
    writeMessage(4, ['From: Alice <alice@example.com>', 'List-Unsubscribe: <mailto:x@example.com>', 'Authentication-Results: mx.example; dmarc=pass'], 'newsletter');
    writeMessage(5, ['From: Bob <bob@example.com>', 'Authentication-Results: mx.example; dmarc=pass'], 'from bob');
    writeEnvelopes([
      { id: 1, from: { addr: 'alice@example.com' }, subject: 'old', has_attachment: false },
      { id: 2, from: { addr: 'alice@example.com' }, subject: 'Re: x', has_attachment: false },
      { id: 3, from: { addr: 'alice@example.com' }, subject: 'x', has_attachment: false },
      { id: 4, from: { addr: 'alice@example.com' }, subject: 'x', has_attachment: false },
      { id: 5, from: { addr: 'bob@example.com' }, subject: 'x', has_attachment: false },
    ]);

    await waitFor(() => readState().lastId === 5);
    await waitFor(() => received.length === 1);
    expect(runtime.dropped()).toBe(1);
    const params = received[0].params as { content: string; meta: Record<string, unknown> };
    expect(params.content).toContain('Hello from alice');
    expect(params.meta.chat_id).toBe('<msg2@example.com>');
    expect(params.meta.event_id).toBe('email:email-2');
    expect(received).toHaveLength(1);
  });

  it('replies in the thread of an emitted message with one Re: and no other recipient', async () => {
    writeEnvelopes([{ id: 1, from: { addr: 'alice@example.com' }, subject: 'old', has_attachment: false }]);
    writeMessage(1, ['From: Alice <alice@example.com>', 'Authentication-Results: mx.example; dmarc=pass'], 'old');
    const { received } = await startEmail('email:alice@example.com');
    writeMessage(2, ['From: Alice <alice@example.com>', 'Subject: Re: x', 'Message-ID: <msg2@example.com>', 'Authentication-Results: mx.example; dmarc=pass'], 'Hello');
    writeEnvelopes([
      { id: 1, from: { addr: 'alice@example.com' }, subject: 'old', has_attachment: false },
      { id: 2, from: { addr: 'alice@example.com' }, subject: 'Re: x', has_attachment: false },
    ]);
    await waitFor(() => received.length === 1);

    const result = await runChannelAction(
      { action: 'send', channel: 'email', chat_id: '<msg2@example.com>', message: 'Thanks' },
      { config: null, http: unusedHttp },
    );
    expect(result).toBe('sent');
    const sent = readFileSync(join(fake, 'last-template.eml'), 'utf8');
    expect(sent).toContain('Subject: Re: x\r\n');
    expect(sent).toContain('To: alice@example.com\r\n');
    expect(sent).toContain('In-Reply-To: <msg2@example.com>\r\n');
    expect(sent).toContain('From: agent@example.org\r\n');
    expect(sent.endsWith('Thanks\r\n')).toBe(true);
    expect(calls().some((line) => line === 'template send')).toBe(true);
  });

  it('replies in the thread of a mail that is redelivered after a restart', async () => {
    writeEnvelopes([{ id: 1, from: { addr: 'alice@example.com' }, subject: 'old', has_attachment: false }]);
    writeMessage(1, ['From: Alice <alice@example.com>', 'Authentication-Results: mx.example; dmarc=pass'], 'old');
    const { runtime, received } = await startEmail('email:alice@example.com');
    writeMessage(2, ['From: Alice <alice@example.com>', 'Subject: x', 'Message-ID: <restart@example.com>', 'References: <first@example.com>', 'Authentication-Results: mx.example; dmarc=pass'], 'Hello');
    writeEnvelopes([
      { id: 1, from: { addr: 'alice@example.com' }, subject: 'old', has_attachment: false },
      { id: 2, from: { addr: 'alice@example.com' }, subject: 'x', has_attachment: false },
    ]);
    await waitFor(() => received.length === 1 && readState().lastId === 2);
    await runtime.close();

    // Fresh modules stand for the restarted process: no thread or chat is left in memory.
    vi.resetModules();
    const channel = await import('../channel-runtime.js');
    const actions = await import('../../notifications/channel-actions.js');
    (await import('../sources/email.js')).registerEmailSource();
    const server = (await import('../channel-server.js')).createChannelServer([]);
    const client = new Client({ name: 'email-test', version: '1.0.0' });
    const again: Notification[] = [];
    client.fallbackNotificationHandler = async (notification) => { again.push(notification); };
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    runtimes.push(channel.startChannelSources(server, channel.planChannelSources(['email'], { omcRoot }), {
      allowedSenders: parseAllowedSenders('email:alice@example.com'),
    }));
    await waitFor(() => again.length === 1);
    expect((again[0].params as { meta: unknown }).meta).toEqual({
      chat_id: '<restart@example.com>', email_id: 2, event_id: 'email:email-2', redelivery: '1',
    });

    await expect(actions.runChannelAction(
      { action: 'send', channel: 'email', chat_id: '<restart@example.com>', message: 'Thanks' },
      { config: null, http: unusedHttp },
    )).resolves.toBe('sent');
    const sent = readFileSync(join(fake, 'last-template.eml'), 'utf8');
    expect(sent).toContain('To: alice@example.com\r\n');
    expect(sent).toContain('Subject: Re: x\r\n');
    expect(sent).toContain('References: <first@example.com> <restart@example.com>\r\n');
  });

  it('refuses a reply to a chat that the source did not emit', async () => {
    writeEnvelopes([]);
    await startEmail('email:alice@example.com');
    await expect(
      runChannelAction(
        { action: 'send', channel: 'email', chat_id: '<nobody@example.com>', message: 'x' },
        { config: null, http: unusedHttp },
      ),
    ).rejects.toThrow(/was not emitted/);
  });

  it('saves attachments under the state directory unless OMC_EMAIL_SKIP_ATTACHMENTS=1', async () => {
    writeEnvelopes([{ id: 1, from: { addr: 'alice@example.com' }, subject: 'old', has_attachment: false }]);
    writeMessage(1, ['From: Alice <alice@example.com>'], 'old');
    const { received } = await startEmail('email:alice@example.com');
    writeMessage(2, ['From: Alice <alice@example.com>', 'Message-ID: <a2@example.com>', 'Authentication-Results: mx.example; dmarc=pass'], 'see file');
    writeEnvelopes([
      { id: 1, from: { addr: 'alice@example.com' }, subject: 'old', has_attachment: false },
      { id: 2, from: { addr: 'alice@example.com' }, subject: 'file', has_attachment: true },
    ]);
    await waitFor(() => received.length === 1);
    expect(calls()).toContain(`attachment download 2 --downloads-dir ${join(omcRoot, 'email', '2')}`);
    expect(readFileSync(join(omcRoot, 'email', '2', 'report.txt'), 'utf8')).toBe('file');
  });

  it('skips attachments when OMC_EMAIL_SKIP_ATTACHMENTS=1', async () => {
    process.env.OMC_EMAIL_SKIP_ATTACHMENTS = '1';
    writeEnvelopes([{ id: 1, from: { addr: 'alice@example.com' }, subject: 'old', has_attachment: false }]);
    writeMessage(1, ['From: Alice <alice@example.com>'], 'old');
    const { received } = await startEmail('email:alice@example.com');
    writeMessage(2, ['From: Alice <alice@example.com>', 'Message-ID: <a3@example.com>', 'Authentication-Results: mx.example; dmarc=pass'], 'see file');
    writeEnvelopes([
      { id: 1, from: { addr: 'alice@example.com' }, subject: 'old', has_attachment: false },
      { id: 2, from: { addr: 'alice@example.com' }, subject: 'file', has_attachment: true },
    ]);
    await waitFor(() => received.length === 1);
    expect(calls().some((line) => line.startsWith('attachment download'))).toBe(false);
  });

  it('lets only one session run the singleton source while its lease is held', () => {
    const alive = () => true;
    const first = planChannelSources(['email'], { omcRoot, owner: { pid: 101, now: () => 0, isAlive: alive } });
    const second = planChannelSources(['email'], { omcRoot, owner: { pid: 202, now: () => 0, isAlive: alive } });
    expect(first.started.map((source) => source.name)).toEqual(['email']);
    expect(second.started).toEqual([]);
    expect(second.heldElsewhere).toEqual(['email']);
  });
});
