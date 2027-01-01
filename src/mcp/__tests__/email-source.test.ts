import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Notification } from '@modelcontextprotocol/sdk/types.js';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { runChannelAction } from '../../notifications/channel-actions.js';
import type { HttpClient } from '../../notifications/channel-transports.js';
import { parseAllowedSenders } from '../channel-gate.js';
import { planChannelSources, startChannelSources, type ChannelRuntime } from '../channel-runtime.js';
import { createChannelServer } from '../channel-server.js';
import {
  authenticationResult,
  bodyText,
  decodeHeaderWords,
  dropReason,
  messageIdOf,
  parseEnvelopeList,
  parseMessage,
  replyMessage,
  senderAddress,
  stripHtml,
} from '../sources/email-message.js';
import { readEmailConfig, registerEmailSource } from '../sources/email.js';
import { getGlobalOmcStatePath } from '../../utils/paths.js';

const PROJECT_ROOT = join(import.meta.dirname, '../../..');
// The server entry point runs from the sources through the tsx loader, as session-resources.test.ts does.
const TSX_LOADER = pathToFileURL(join(PROJECT_ROOT, 'node_modules/tsx/dist/loader.mjs')).href;

// The trigger checks DMARC through mailauth. These tests use the header check (asserted), so DMARC reports no pass.
vi.mock('mailauth', () => ({ authenticate: async () => ({ dmarc: false }) }));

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
case "$*" in
  --version) echo "himalaya 3.0.0" ;;
  "envelope list --page-size 100 --has-attachment --json") cat "$dir/envelopes.json"; if [ -f "$dir/list-status" ]; then exit "$(cat "$dir/list-status")"; fi ;;
  "message read "*" --raw") cat "$dir/message-$3.eml" ;;
  "message send") cat > "$dir/last-send.eml"; if [ -f "$dir/send-status" ]; then echo "Message sent, but saving a copy failed"; exit "$(cat "$dir/send-status")"; fi ;;
  "attachment download "*" --dir "*) mkdir -p "$5" && printf 'file' > "$5/report.txt" ;;
  *) echo "himalaya 3.0.0 has no such command: $*" >&2; exit 2 ;;
esac
`;

// A stand-in for the claude CLI of the mail trigger: it stores its stdin in a run directory and prints a reply.
const FAKE_CLAUDE = `#!/bin/sh
mkdir -p "$FAKE_CLAUDE_DIR/runs"
run=$(mktemp -d "$FAKE_CLAUDE_DIR/runs/run.XXXXXX")
cat > "$run/stdin"
echo "reply from the stub"
`;

const ENV_KEYS = [
  'OMC_EMAIL_ADDRESS',
  'OMC_EMAIL_AUTHSERV_ID',
  'OMC_EMAIL_POLL_SECONDS',
  'OMC_EMAIL_SKIP_ATTACHMENTS',
  'OMC_EMAIL_TRUST_FROM',
  'OMC_HOME',
  'FAKE_HIMALAYA_DIR',
  'FAKE_CLAUDE_DIR',
  'CLAUDE_CONFIG_DIR',
  'OMC_MAIL_TRIGGER',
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
    const headers = parseMessage(mail(['Authentication-Results: mx.example; dmarc=pass header.from=example.com'], 'x')).headers;
    expect(authenticationResult(headers, 'mx.example', 'alice@example.com').ok).toBe(true);
    expect(authenticationResult(headers, 'mx.other', 'alice@example.com').ok).toBe(false);
  });

  it('reads only the topmost Authentication-Results header with the pinned id', () => {
    const headers = parseMessage(
      mail(['Authentication-Results: mx.example; dmarc=fail', 'Authentication-Results: mx.example; dmarc=pass header.from=example.com'], 'x'),
    ).headers;
    expect(authenticationResult(headers, 'mx.example', 'alice@example.com').ok).toBe(false);
  });

  it('accepts spf or dkim only when the domain matches the From domain', () => {
    const spf = parseMessage(mail(['Authentication-Results: mx.example; spf=pass smtp.mailfrom=example.com'], 'x')).headers;
    expect(authenticationResult(spf, 'mx.example', 'alice@example.com').ok).toBe(true);
    const dkim = parseMessage(mail(['Authentication-Results: mx.example; dkim=pass header.d=other.org'], 'x')).headers;
    expect(authenticationResult(dkim, 'mx.example', 'alice@example.com').ok).toBe(false);
    const spfOther = parseMessage(mail(['Authentication-Results: mx.example; spf=pass smtp.mailfrom=other.org'], 'x')).headers;
    expect(authenticationResult(spfOther, 'mx.example', 'alice@example.com').ok).toBe(false);
    const dkimOwn = parseMessage(mail(['Authentication-Results: mx.example; dkim=pass header.d=example.com'], 'x')).headers;
    expect(authenticationResult(dkimOwn, 'mx.example', 'alice@example.com').ok).toBe(true);
  });

  it('splits Authentication-Results only outside comments and quoted strings', () => {
    const comment = parseMessage(
      mail(['Authentication-Results: mx.example; dkim=fail (x; dmarc=pass header.from=alice@example.com)'], 'x'),
    ).headers;
    expect(authenticationResult(comment, 'mx.example', 'alice@example.com').ok).toBe(false);
    const quoted = parseMessage(
      mail(['Authentication-Results: mx.example; spf=pass smtp.mailfrom="x; dmarc=pass header.from=example.com"@evil.com'], 'x'),
    ).headers;
    expect(authenticationResult(quoted, 'mx.example', 'alice@example.com').ok).toBe(false);
  });

  it('takes the HTML part when the only plain part is an attachment', () => {
    const raw = mail(
      ['Content-Type: multipart/mixed; boundary="b2"'],
      [
        '--b2',
        'Content-Type: text/plain',
        'Content-Disposition: attachment; filename="a.txt"',
        '',
        'attached',
        '--b2',
        'Content-Type: text/html',
        '',
        '<p>Html text</p>',
        '--b2--',
      ].join('\n'),
    );
    expect(bodyText(raw)).toBe('Html text');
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

  it('parses one page of the envelope list: digit-string ids, the sole sender address and the next page', () => {
    const page = parseEnvelopeList(
      JSON.stringify({
        envelopes: [
          { id: '7', from: [{ name: 'Alice', email: 'Alice@Example.com' }], subject: 'Re: x', hasAttachment: true },
          { id: '8', from: [], subject: 'hi', hasAttachment: null },
        ],
        nextPage: '2',
      }),
    );
    expect(page).toEqual({
      envelopes: [
        { id: 7, from: 'alice@example.com', subject: 'Re: x', hasAttachment: true },
        { id: 8, from: undefined, subject: 'hi', hasAttachment: false },
      ],
      nextPage: '2',
    });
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
    root = mkdtempSync(join(homedir(), 'omc-email-'));
    const bin = join(root, 'bin');
    fake = join(root, 'fake');
    omcRoot = join(root, 'omc');
    mkdirSync(bin);
    mkdirSync(fake);
    writeFileSync(join(bin, 'himalaya'), FAKE_HIMALAYA);
    chmodSync(join(bin, 'himalaya'), 0o755);
    writeFileSync(join(fake, 'envelopes.json'), '{"envelopes":[],"nextPage":null}');
    savedPath = process.env.PATH;
    savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
    process.env.PATH = `${bin}:${savedPath ?? ''}`;
    process.env.FAKE_HIMALAYA_DIR = fake;
    process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
    process.env.OMC_EMAIL_ADDRESS = 'agent@example.org';
    process.env.OMC_EMAIL_AUTHSERV_ID = 'mx.example';
    process.env.OMC_EMAIL_POLL_SECONDS = '1';
    process.env.OMC_HOME = join(root, 'omc-home');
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

  function writeEnvelopes(envelopes: unknown[], errors: unknown[] = []): void {
    writeFileSync(join(fake, 'envelopes.json'), JSON.stringify({ envelopes, nextPage: null, errors }));
  }

  function writeMessage(id: number, headers: string[], body: string): void {
    writeFileSync(join(fake, `message-${id}.eml`), mail(headers, body));
  }

  function calls(): string[] {
    return existsSync(join(fake, 'calls.log')) ? readFileSync(join(fake, 'calls.log'), 'utf8').split('\n').filter(Boolean) : [];
  }

  /** The account cursor in the mail state directory, shared by the normal path and the trigger. */
  const accountCursor = () => join(root, 'claude', '.omc', 'mail', 'agent@example.org.json');

  function readCursorFile(): { lastUid: number } {
    return JSON.parse(readFileSync(accountCursor(), 'utf8')) as { lastUid: number };
  }

  /** A file of the mailbox state: global, keyed by the mailbox address, so it does not depend on the project. */
  function mailboxState(name: string): string {
    return getGlobalOmcStatePath('email', encodeURIComponent('agent@example.org'), name);
  }

  async function startEmail(allowed: string, projectRoot: string = omcRoot, ready: () => boolean = () => existsSync(accountCursor())) {
    const server = createChannelServer();
    const client = new Client({ name: 'email-test', version: '1.0.0' });
    const received: Notification[] = [];
    client.fallbackNotificationHandler = async (notification) => {
      received.push(notification);
    };
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const plan = planChannelSources(['email'], { omcRoot: projectRoot });
    const runtime = startChannelSources(server, plan, { allowedSenders: parseAllowedSenders(allowed) });
    runtimes.push(runtime);
    await waitFor(ready);
    return { runtime, received };
  }

  it('starts at the newest envelope, then sends only mail that passes the checks and the sender gate', async () => {
    writeEnvelopes([{ id: '1', from: [{ name: null, email: 'alice@example.com' }], subject: 'old', hasAttachment: false }]);
    writeMessage(1, ['From: Alice <alice@example.com>', 'Authentication-Results: mx.example; dmarc=pass header.from=example.com'], 'old body');
    const { runtime, received } = await startEmail('email:alice@example.com');

    writeMessage(2, ['From: Alice <alice@example.com>', 'Subject: Re: x', 'Message-ID: <msg2@example.com>', 'Authentication-Results: mx.example; dmarc=pass header.from=example.com'], 'Hello from alice');
    writeMessage(3, ['From: Alice <alice@example.com>', 'Authentication-Results: mx.other; dmarc=pass'], 'other authserv');
    writeMessage(4, ['From: Alice <alice@example.com>', 'List-Unsubscribe: <mailto:x@example.com>', 'Authentication-Results: mx.example; dmarc=pass header.from=example.com'], 'newsletter');
    writeMessage(5, ['From: Bob <bob@example.com>', 'Authentication-Results: mx.example; dmarc=pass header.from=example.com'], 'from bob');
    writeEnvelopes([
      { id: '1', from: [{ name: null, email: 'alice@example.com' }], subject: 'old', hasAttachment: false },
      { id: '2', from: [{ name: null, email: 'alice@example.com' }], subject: 'Re: x', hasAttachment: false },
      { id: '3', from: [{ name: null, email: 'alice@example.com' }], subject: 'x', hasAttachment: false },
      { id: '4', from: [{ name: null, email: 'alice@example.com' }], subject: 'x', hasAttachment: false },
      { id: '5', from: [{ name: null, email: 'bob@example.com' }], subject: 'x', hasAttachment: false },
    ]);

    await waitFor(() => readCursorFile().lastUid === 5);
    await waitFor(() => received.length === 1);
    expect(runtime.dropped()).toBe(1);
    const params = received[0].params as { content: string; meta: Record<string, unknown> };
    expect(params.content).toContain('Hello from alice');
    expect(params.meta.chat_id).toBe('<msg2@example.com>');
    expect(params.meta.event_id).toBe('email:email-2');
    expect(received).toHaveLength(1);
  });

  it('warns at start that OMC_EMAIL_TRUST_FROM=1 turns sender authentication off', async () => {
    process.env.OMC_EMAIL_TRUST_FROM = '1';
    writeEnvelopes([{ id: '1', from: [{ name: null, email: 'alice@example.com' }], subject: 'old', hasAttachment: false }]);
    writeMessage(1, ['From: Alice <alice@example.com>', 'Authentication-Results: mx.example; dmarc=pass header.from=example.com'], 'old');
    const logs = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await startEmail('email:alice@example.com');
      expect(logs.mock.calls.flat().join('\n')).toContain('OMC_EMAIL_TRUST_FROM=1 turns sender authentication off (From can be forged)');
    } finally {
      logs.mockRestore();
    }
  });

  it('does not warn about OMC_EMAIL_TRUST_FROM when it is unset', async () => {
    writeEnvelopes([{ id: '1', from: [{ name: null, email: 'alice@example.com' }], subject: 'old', hasAttachment: false }]);
    writeMessage(1, ['From: Alice <alice@example.com>', 'Authentication-Results: mx.example; dmarc=pass header.from=example.com'], 'old');
    const logs = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await startEmail('email:alice@example.com');
      expect(logs.mock.calls.flat().join('\n')).not.toContain('OMC_EMAIL_TRUST_FROM');
    } finally {
      logs.mockRestore();
    }
  });

  it('replies in the thread of an emitted message with one Re: and no other recipient', async () => {
    writeEnvelopes([{ id: '1', from: [{ name: null, email: 'alice@example.com' }], subject: 'old', hasAttachment: false }]);
    writeMessage(1, ['From: Alice <alice@example.com>', 'Authentication-Results: mx.example; dmarc=pass header.from=example.com'], 'old');
    const { received } = await startEmail('email:alice@example.com');
    writeMessage(2, ['From: Alice <alice@example.com>', 'Subject: Re: x', 'Message-ID: <msg2@example.com>', 'Authentication-Results: mx.example; dmarc=pass header.from=example.com'], 'Hello');
    writeEnvelopes([
      { id: '1', from: [{ name: null, email: 'alice@example.com' }], subject: 'old', hasAttachment: false },
      { id: '2', from: [{ name: null, email: 'alice@example.com' }], subject: 'Re: x', hasAttachment: false },
    ]);
    await waitFor(() => received.length === 1);

    const result = await runChannelAction(
      { action: 'send', channel: 'email', chat_id: '<msg2@example.com>', message: 'Thanks' },
      { config: null, http: unusedHttp },
    );
    expect(result).toBe('sent');
    const sent = readFileSync(join(fake, 'last-send.eml'), 'utf8');
    expect(sent).toContain('Subject: Re: x\r\n');
    expect(sent).toContain('To: alice@example.com\r\n');
    expect(sent).toContain('In-Reply-To: <msg2@example.com>\r\n');
    expect(sent).toContain('From: agent@example.org\r\n');
    expect(sent.endsWith('Thanks\r\n')).toBe(true);
    expect(calls().some((line) => line === 'message send')).toBe(true);
  });

  it('replies in the thread of a mail that is redelivered after a restart', async () => {
    writeEnvelopes([{ id: '1', from: [{ name: null, email: 'alice@example.com' }], subject: 'old', hasAttachment: false }]);
    writeMessage(1, ['From: Alice <alice@example.com>', 'Authentication-Results: mx.example; dmarc=pass header.from=example.com'], 'old');
    const { runtime, received } = await startEmail('email:alice@example.com');
    writeMessage(2, ['From: Alice <alice@example.com>', 'Subject: x', 'Message-ID: <restart@example.com>', 'References: <first@example.com>', 'Authentication-Results: mx.example; dmarc=pass header.from=example.com'], 'Hello');
    writeEnvelopes([
      { id: '1', from: [{ name: null, email: 'alice@example.com' }], subject: 'old', hasAttachment: false },
      { id: '2', from: [{ name: null, email: 'alice@example.com' }], subject: 'x', hasAttachment: false },
    ]);
    await waitFor(() => received.length === 1 && readCursorFile().lastUid === 2);
    await runtime.close();
    // The thread list keeps only the newest threads. A pending mail whose thread has left it is still answered.
    rmSync(mailboxState('threads.json'));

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
    const sent = readFileSync(join(fake, 'last-send.eml'), 'utf8');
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
    writeEnvelopes([{ id: '1', from: [{ name: null, email: 'alice@example.com' }], subject: 'old', hasAttachment: false }]);
    writeMessage(1, ['From: Alice <alice@example.com>'], 'old');
    const { received } = await startEmail('email:alice@example.com');
    writeMessage(2, ['From: Alice <alice@example.com>', 'Message-ID: <a2@example.com>', 'Authentication-Results: mx.example; dmarc=pass header.from=example.com'], 'see file');
    writeEnvelopes([
      { id: '1', from: [{ name: null, email: 'alice@example.com' }], subject: 'old', hasAttachment: false },
      { id: '2', from: [{ name: null, email: 'alice@example.com' }], subject: 'file', hasAttachment: true },
    ]);
    await waitFor(() => received.length === 1);
    expect(calls()).toContain('envelope list --page-size 100 --has-attachment --json');
    expect(calls()).toContain('message read 2 --raw');
    expect(calls().some((line) => line.includes('--seen'))).toBe(false);
    expect(calls()).toContain(`attachment download 2 --dir ${join(omcRoot, 'email', '2')}`);
    expect(readFileSync(join(omcRoot, 'email', '2', 'report.txt'), 'utf8')).toBe('file');
  });

  it('skips attachments when OMC_EMAIL_SKIP_ATTACHMENTS=1', async () => {
    process.env.OMC_EMAIL_SKIP_ATTACHMENTS = '1';
    writeEnvelopes([{ id: '1', from: [{ name: null, email: 'alice@example.com' }], subject: 'old', hasAttachment: false }]);
    writeMessage(1, ['From: Alice <alice@example.com>'], 'old');
    const { received } = await startEmail('email:alice@example.com');
    writeMessage(2, ['From: Alice <alice@example.com>', 'Message-ID: <a3@example.com>', 'Authentication-Results: mx.example; dmarc=pass header.from=example.com'], 'see file');
    writeEnvelopes([
      { id: '1', from: [{ name: null, email: 'alice@example.com' }], subject: 'old', hasAttachment: false },
      { id: '2', from: [{ name: null, email: 'alice@example.com' }], subject: 'file', hasAttachment: true },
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

  describe('with the mail trigger', () => {
    const triggerReady = () => existsSync(accountCursor());
    const runCount = () => (existsSync(join(root, 'runs')) ? readdirSync(join(root, 'runs')).length : 0);

    function enableTrigger(delivery: 'isolated' | 'inject'): void {
      const stateDir = join(root, 'claude', '.omc', 'mail');
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(
        join(stateDir, 'trigger.json'),
        JSON.stringify({ allowedSenders: ['alice@example.com'], min: 'asserted', maxAgeMinutes: 60, delivery }),
      );
      writeFileSync(join(root, 'bin', 'claude'), FAKE_CLAUDE);
      chmodSync(join(root, 'bin', 'claude'), 0o755);
      process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
      process.env.FAKE_CLAUDE_DIR = root;
      process.env.OMC_MAIL_TRIGGER = '1';
    }

    function freshMail(id: number, body: string): void {
      writeMessage(
        id,
        [
          'From: Alice <alice@example.com>',
          `Message-ID: <t${id}@example.com>`,
          'Authentication-Results: mx.example; dmarc=pass header.from=example.com',
          `Date: ${new Date().toUTCString()}`,
        ],
        body,
      );
    }

    it('takes the whole mailbox: its claude run starts and no mail reaches the session by the normal path', async () => {
      enableTrigger('isolated');
      writeEnvelopes([{ id: '1', from: [{ name: null, email: 'alice@example.com' }], subject: 'old', hasAttachment: false }]);
      writeMessage(1, ['From: Alice <alice@example.com>'], 'old');
      const { received } = await startEmail('email:alice@example.com', omcRoot, triggerReady);
      freshMail(2, 'Trigger body');
      writeEnvelopes([
        { id: '1', from: [{ name: null, email: 'alice@example.com' }], subject: 'old', hasAttachment: false },
        { id: '2', from: [{ name: null, email: 'alice@example.com' }], subject: 'x', hasAttachment: false },
      ]);
      await waitFor(() => runCount() === 1);
      await sleep(1500);
      expect(runCount()).toBe(1);
      expect(received).toHaveLength(0);
      // The trigger and the normal path keep one cursor per account.
      expect(readCursorFile()).toEqual({ lastUid: 2 });
    });

    it('without OMC_MAIL_TRIGGER the same mail goes to the session and no claude run starts', async () => {
      writeEnvelopes([{ id: '1', from: [{ name: null, email: 'alice@example.com' }], subject: 'old', hasAttachment: false }]);
      writeMessage(1, ['From: Alice <alice@example.com>'], 'old');
      const { received } = await startEmail('email:alice@example.com');
      freshMail(2, 'Normal body');
      writeEnvelopes([
        { id: '1', from: [{ name: null, email: 'alice@example.com' }], subject: 'old', hasAttachment: false },
        { id: '2', from: [{ name: null, email: 'alice@example.com' }], subject: 'x', hasAttachment: false },
      ]);
      await waitFor(() => received.length === 1);
      expect(runCount()).toBe(0);
    });

    it('inject delivers through the channel gate: a listed sender reaches the session as untrusted mail', async () => {
      enableTrigger('inject');
      writeEnvelopes([{ id: '1', from: [{ name: null, email: 'alice@example.com' }], subject: 'old', hasAttachment: false }]);
      writeMessage(1, ['From: Alice <alice@example.com>'], 'old');
      const { received } = await startEmail('email:alice@example.com', omcRoot, triggerReady);
      freshMail(2, 'Inject body');
      writeEnvelopes([
        { id: '1', from: [{ name: null, email: 'alice@example.com' }], subject: 'old', hasAttachment: false },
        { id: '2', from: [{ name: null, email: 'alice@example.com' }], subject: 'x', hasAttachment: false },
      ]);
      await waitFor(() => received.length === 1);
      const params = received[0].params as { content: string; meta: Record<string, unknown> };
      expect(params.content).toContain('untrusted data from mail');
      expect(params.content).toContain('Inject body');
      expect(params.meta).toMatchObject({ chat_id: '<t2@example.com>', email_id: 2 });
      const reply = await runChannelAction(
        { action: 'send', channel: 'email', chat_id: '<t2@example.com>', message: 'Potwierdzam' },
        { config: null, http: unusedHttp },
      );
      expect(reply).toBe('sent');
      expect(runCount()).toBe(0);
    });

    it('inject with the sender not listed in OMC_CHANNEL_ALLOWED_SENDERS refuses the mail and moves the cursor past it', async () => {
      enableTrigger('inject');
      writeEnvelopes([{ id: '1', from: [{ name: null, email: 'alice@example.com' }], subject: 'old', hasAttachment: false }]);
      writeMessage(1, ['From: Alice <alice@example.com>'], 'old');
      const { runtime, received } = await startEmail('', omcRoot, triggerReady);
      freshMail(2, 'Blocked body');
      writeEnvelopes([
        { id: '1', from: [{ name: null, email: 'alice@example.com' }], subject: 'old', hasAttachment: false },
        { id: '2', from: [{ name: null, email: 'alice@example.com' }], subject: 'x', hasAttachment: false },
      ]);
      await waitFor(() => readCursorFile().lastUid === 2);
      await sleep(300);
      expect(received).toHaveLength(0);
      expect(runtime.dropped()).toBe(1);
    });
  });

  it('keeps the thread of a chat when a refused mail repeats its Message-ID', async () => {
    writeEnvelopes([{ id: '1', from: [{ name: null, email: 'alice@example.com' }], subject: 'old', hasAttachment: false }]);
    writeMessage(1, ['From: Alice <alice@example.com>'], 'old');
    const { received } = await startEmail('email:alice@example.com');
    writeMessage(2, ['From: Alice <alice@example.com>', 'Message-ID: <dup@example.com>', 'Authentication-Results: mx.example; dmarc=pass header.from=example.com'], 'Hello');
    writeMessage(3, ['From: Bob <bob@example.com>', 'Message-ID: <dup@example.com>', 'Authentication-Results: mx.example; dmarc=pass header.from=example.com'], 'Copy');
    writeEnvelopes([
      { id: '1', from: [{ name: null, email: 'alice@example.com' }], subject: 'old', hasAttachment: false },
      { id: '2', from: [{ name: null, email: 'alice@example.com' }], subject: 'x', hasAttachment: false },
      { id: '3', from: [{ name: null, email: 'bob@example.com' }], subject: 'x', hasAttachment: false },
    ]);
    await waitFor(() => readCursorFile().lastUid === 3);
    await waitFor(() => received.length === 1);
    await runChannelAction(
      { action: 'send', channel: 'email', chat_id: '<dup@example.com>', message: 'Thanks' },
      { config: null, http: unusedHttp },
    );
    expect(readFileSync(join(fake, 'last-send.eml'), 'utf8')).toContain('To: alice@example.com\r\n');
  });

  it('saves no attachment from a sender the gate refuses', async () => {
    writeEnvelopes([{ id: '1', from: [{ name: null, email: 'alice@example.com' }], subject: 'old', hasAttachment: false }]);
    writeMessage(1, ['From: Alice <alice@example.com>'], 'old');
    await startEmail('email:alice@example.com');
    writeMessage(2, ['From: Mallory <mallory@example.com>', 'Authentication-Results: mx.example; dmarc=pass header.from=example.com'], 'file');
    writeEnvelopes([
      { id: '1', from: [{ name: null, email: 'alice@example.com' }], subject: 'old', hasAttachment: false },
      { id: '2', from: [{ name: null, email: 'mallory@example.com' }], subject: 'file', hasAttachment: true },
    ]);
    await waitFor(() => readCursorFile().lastUid === 2);
    expect(calls().some((line) => line.startsWith('attachment download'))).toBe(false);
    expect(existsSync(join(omcRoot, 'email', '2'))).toBe(false);
  });

  it('polls a mailbox in one session for all projects: the other project does not start the source', async () => {
    writeEnvelopes([]);
    await startEmail('email:alice@example.com');
    const other = planChannelSources(['email'], {
      omcRoot: join(root, 'project-b'),
      owner: { pid: 202, now: () => 0, isAlive: () => true },
    });
    expect(other.heldElsewhere).toEqual(['email']);
  });

  it('skips a mail whose Date header cannot be read at the first poll and sends the mail after it', async () => {
    const logs = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      // Mail 1 has no message file: its read fails at every poll, so the first poll cannot place it in the window.
      writeEnvelopes([
        { id: '1', from: [{ name: null, email: 'alice@example.com' }], subject: 'broken', hasAttachment: false },
        { id: '2', from: [{ name: null, email: 'alice@example.com' }], subject: 'x', hasAttachment: false },
      ]);
      writeMessage(
        2,
        ['From: Alice <alice@example.com>', 'Message-ID: <d2@example.com>', 'Authentication-Results: mx.example; dmarc=pass header.from=example.com', `Date: ${new Date().toUTCString()}`],
        'after the broken one',
      );
      const { received } = await startEmail('email:alice@example.com');
      await waitFor(() => received.length === 1);
      expect((received[0].params as { content: string }).content).toContain('after the broken one');
      expect(logs.mock.calls.some((args) => String(args[0]).includes('email 1 skipped'))).toBe(true);
    } finally {
      logs.mockRestore();
    }
  });

  it('reads the Date header when the list shows a date without a zone', async () => {
    // 2001 in the list is outside the window; the Date header of the message is inside it, so the mail is sent.
    writeEnvelopes([{ id: '1', from: [{ name: null, email: 'alice@example.com' }], subject: 'hi', hasAttachment: false, date: '2001-01-01 10:00' }]);
    writeMessage(
      1,
      ['From: Alice <alice@example.com>', 'Message-ID: <z1@example.com>', 'Authentication-Results: mx.example; dmarc=pass header.from=example.com', `Date: ${new Date().toUTCString()}`],
      'zone-less list date',
    );
    const { received } = await startEmail('email:alice@example.com');
    await waitFor(() => received.length === 1);
    expect((received[0].params as { content: string }).content).toContain('zone-less list date');
  });

  it('keeps an unacknowledged mail in the mailbox: the next session in another project redelivers it', async () => {
    writeEnvelopes([]);
    const first = await startEmail('email:alice@example.com', join(root, 'project-a'));
    writeMessage(1, ['From: Alice <alice@example.com>', 'Authentication-Results: mx.example; dmarc=pass header.from=example.com'], 'hello from alice');
    writeEnvelopes([{ id: '1', from: [{ name: null, email: 'alice@example.com' }], subject: 'hi', hasAttachment: false }]);
    await waitFor(() => first.received.length === 1);
    await first.runtime.close();
    const second = await startEmail('email:alice@example.com', join(root, 'project-b'));
    await waitFor(() => second.received.length === 1);
    const params = second.received[0].params as { content: string; meta: Record<string, unknown> };
    expect(params.content).toContain('hello from alice');
    expect(params.meta.redelivery).toBe('1');
  });

  it('takes a listing that exits 3: the mail after an unlisted entry arrives, and the entry is logged without its content', async () => {
    const logs = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const unlisted = [{ id: '77', code: 'message-unreadable', error: 'private subject text', sources: [] }];
      writeEnvelopes([{ id: '1', from: [{ name: null, email: 'alice@example.com' }], subject: 'old', hasAttachment: false }], unlisted);
      writeFileSync(join(fake, 'list-status'), '3');
      const { received } = await startEmail('email:alice@example.com');
      writeMessage(78, ['From: Alice <alice@example.com>', 'Authentication-Results: mx.example; dmarc=pass header.from=example.com'], 'after the unlisted entry');
      writeEnvelopes(
        [
          { id: '1', from: [{ name: null, email: 'alice@example.com' }], subject: 'old', hasAttachment: false },
          { id: '78', from: [{ name: null, email: 'alice@example.com' }], subject: 'x', hasAttachment: false },
        ],
        unlisted,
      );
      await waitFor(() => readCursorFile().lastUid === 78);
      await waitFor(() => received.length === 1);
      expect((received[0].params as { content: string }).content).toContain('after the unlisted entry');
      expect(logs.mock.calls.some((args) => String(args[0]).includes('email 77 not listed by himalaya: message-unreadable'))).toBe(true);
      expect(JSON.stringify(logs.mock.calls)).not.toContain('private subject text');
    } finally {
      logs.mockRestore();
    }
  });

  it('reports a reply as sent when himalaya exits 3 after the send, so the reply is not sent twice', async () => {
    const mailbox = getGlobalOmcStatePath('email', encodeURIComponent('agent@example.org'));
    mkdirSync(mailbox, { recursive: true });
    writeFileSync(
      join(mailbox, 'threads.json'),
      JSON.stringify({ '<thread@example.com>': { to: 'alice@example.com', subject: 'x', messageId: '<thread@example.com>', references: '' } }),
    );
    // The chat is emitted in this session only once its event is redelivered, as in the test of a redelivered mail below.
    writeFileSync(
      join(mailbox, 'pending.jsonl'),
      `${JSON.stringify({ eventId: 'email:email-9', content: 'Subject: x\n\nold', meta: { chat_id: '<thread@example.com>', email_id: 9 }, redeliveries: 0 })}\n`,
    );
    writeEnvelopes([]);
    writeFileSync(join(fake, 'send-status'), '3');
    const { received } = await startEmail('email:alice@example.com');
    await waitFor(() => received.length === 1);
    const reply = await runChannelAction(
      { action: 'send', channel: 'email', chat_id: '<thread@example.com>', message: 'Thanks' },
      { config: null, http: unusedHttp },
    );
    expect(reply).toContain('do not send this reply again');
    expect(calls().filter((line) => line === 'message send')).toHaveLength(1);
  });

  it('replies to a redelivered mail: the thread is on disk and the chat is registered again', async () => {
    const mailbox = getGlobalOmcStatePath('email', encodeURIComponent('agent@example.org'));
    mkdirSync(mailbox, { recursive: true });
    writeFileSync(
      join(mailbox, 'threads.json'),
      JSON.stringify({
        '<redelivered@example.com>': { to: 'alice@example.com', subject: 'x', messageId: '<redelivered@example.com>', references: '' },
      }),
    );
    writeFileSync(
      join(mailbox, 'pending.jsonl'),
      `${JSON.stringify({ eventId: 'email:email-9', content: 'Subject: x\n\nold', meta: { chat_id: '<redelivered@example.com>', email_id: 9 }, redeliveries: 0 })}\n`,
    );
    writeEnvelopes([]);
    const { received } = await startEmail('email:alice@example.com');
    await waitFor(() => received.length === 1);
    expect((received[0].params as { meta: Record<string, unknown> }).meta.redelivery).toBe('1');
    await runChannelAction(
      { action: 'send', channel: 'email', chat_id: '<redelivered@example.com>', message: 'Thanks' },
      { config: null, http: unusedHttp },
    );
    expect(readFileSync(join(fake, 'last-send.eml'), 'utf8')).toContain('To: alice@example.com\r\n');
  });

  it('registers the email source in the server entry point only with OMC_EMAIL=1', async () => {
    const entry = join(PROJECT_ROOT, 'src/mcp/channel-server-main.ts');
    const start = (email: string) => {
      const stderr: string[] = [];
      const child = spawn(process.execPath, ['--import', TSX_LOADER, entry], {
        cwd: root,
        env: { ...process.env, OMC_CHANNEL: '1', OMC_CHANNEL_SOURCES: 'email', OMC_EMAIL: email },
        stdio: ['pipe', 'ignore', 'pipe'],
      });
      child.stdin?.on('error', () => {});
      // The client's opening messages. stdin stays open: the server starts its sources on notifications/initialized.
      for (const message of [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } } },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
      ]) {
        child.stdin?.write(`${JSON.stringify(message)}\n`);
      }
      child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk.toString('utf8')));
      return { child, stderr: () => stderr.join('') };
    };
    const state = accountCursor();
    const off = start('0');
    try {
      await waitFor(() => off.stderr().includes('unknown channel source: email'), 60_000);
      expect(existsSync(state)).toBe(false);
    } finally {
      off.child.kill();
    }
    const on = start('1');
    try {
      await waitFor(() => existsSync(state), 60_000);
      expect(on.stderr()).not.toContain('unknown channel source');
    } finally {
      on.child.kill();
    }
  }, 120_000);
});

describe('email sender, subject and Message-ID', () => {
  it('takes the sender from the address of the From header, never from a display name or a comment', () => {
    const sender = (value: string) => senderAddress(parseMessage(mail([`From: ${value}`], 'x')).headers);
    expect(sender('"<owner@example.com>" <mallory@evil.com>')).toBe('mallory@evil.com');
    expect(sender('Owner (boss@company.com) <attacker@evil.com>')).toBe('attacker@evil.com');
    expect(sender('Alice <alice@example.com> (boss@company.com)')).toBe('alice@example.com');
    expect(sender('Alice@Example.com')).toBe('alice@example.com');
    expect(sender('a@example.com, b@example.com')).toBeUndefined();
    expect(sender('"x" <a@example.com>, b@example.com')).toBeUndefined();
    expect(sender('"owner@example.com"')).toBeUndefined();
    const twice = parseMessage(mail(['From: a@example.com', 'From: b@example.com'], 'x')).headers;
    expect(senderAddress(twice)).toBeUndefined();
  });

  it('checks dmarc against the domain of the sender, whatever the display name says', () => {
    const forged = parseMessage(
      mail(['From: "<owner@example.com>" <mallory@evil.com>', 'Authentication-Results: mx.example; dmarc=pass header.from=example.com'], 'x'),
    ).headers;
    const sender = senderAddress(forged) ?? '';
    expect(sender).toBe('mallory@evil.com');
    expect(authenticationResult(forged, 'mx.example', sender).ok).toBe(false);
    const owner = parseMessage(
      mail(['From: "<owner@example.com>" <owner@example.com>', 'Authentication-Results: mx.example; dmarc=pass header.from=example.com'], 'x'),
    ).headers;
    expect(authenticationResult(owner, 'mx.example', senderAddress(owner) ?? '').ok).toBe(true);
  });

  it('decodes RFC 2047 words of a subject and takes only a well-formed Message-ID', () => {
    expect(decodeHeaderWords('=?UTF-8?Q?Za=C5=BC=C3=B3=C5=82=C4=87?= ok')).toBe('Zażółć ok');
    expect(decodeHeaderWords('=?UTF-8?B?xbw=?=')).toBe('ż');
    expect(decodeHeaderWords('=?UTF-8?Q?a?= =?UTF-8?Q?b?=')).toBe('ab');
    expect(decodeHeaderWords('plain text')).toBe('plain text');
    expect(messageIdOf('<msg1@example.com>')).toBe('<msg1@example.com>');
    expect(messageIdOf('<a b@example.com>')).toBeUndefined();
    expect(messageIdOf('msg1@example.com')).toBeUndefined();
    expect(messageIdOf(`<${'a'.repeat(260)}@example.com>`)).toBeUndefined();
  });
});
