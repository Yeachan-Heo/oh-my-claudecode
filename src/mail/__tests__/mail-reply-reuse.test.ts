import { basename, join } from 'node:path';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authenticate, type AuthenticateResult } from 'mailauth';
import { acquireLease, processLeaseOwner } from '../../mcp/channel-lease.js';
import { killProcessTree } from '../../platform/process-utils.js';
import { claudeReply, replyPath, runIsolated } from '../isolated.js';
import { cursorFile, leaseFile, pendingFile, readPending, writeCursor } from '../cursor.js';
import { acceptPush, mailJobsPending, mailStateDir, runTriggerPoll, type MailTrigger } from '../trigger.js';

vi.mock('mailauth', () => ({ authenticate: vi.fn() }));
vi.mock('../../platform/process-utils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../platform/process-utils.js')>()),
  killProcessTree: vi.fn(),
}));

const ACCOUNT = 'agent@example.com';

// A stand-in for the claude CLI: it counts its runs in runs.log and drains its stdin. Its reply names the run, so the reply of
// a later run can be told from an earlier one. While the empty flag file exists, it prints nothing.
const FAKE_CLAUDE = `#!/bin/sh
echo run >> "$FAKE_CLAUDE_DIR/runs.log"
cat > /dev/null
if [ -f "$FAKE_CLAUDE_DIR/empty" ]; then exit 0; fi
printf 'reply from the stub, run %s' "$(wc -l < "$FAKE_CLAUDE_DIR/runs.log" | tr -d ' ')"
`;

/** Puts the stand-in claude first on PATH, with its run counter in `root`. */
function stubClaude(root: string): void {
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'claude'), FAKE_CLAUDE);
  chmodSync(join(bin, 'claude'), 0o755);
  vi.stubEnv('PATH', `${bin}${process.env.PATH ? `:${process.env.PATH}` : ''}`);
  vi.stubEnv('FAKE_CLAUDE_DIR', root);
}

describe('mail reply on Windows', () => {
  let dir: string;
  let platform: PropertyDescriptor;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'omc-mail-win-'));
    platform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', platform);
    vi.unstubAllEnvs();
    vi.mocked(killProcessTree).mockReset();
    rmSync(dir, { recursive: true, force: true });
  });

  it('starts claude through cmd.exe with every argument quoted, and sends the prompt over stdin', async () => {
    // A stand-in for cmd.exe: it records its arguments (NUL separated) and its stdin, then prints a fixed reply.
    const argsFile = join(dir, 'cmd-args');
    const stdinFile = join(dir, 'cmd-stdin');
    const comSpec = join(dir, 'cmd');
    writeFileSync(
      comSpec,
      ['#!/bin/sh', `printf '%s\\0' "$@" > '${argsFile}'`, `cat > '${stdinFile}'`, "printf 'reply from cmd'", ''].join('\n'),
    );
    chmodSync(comSpec, 0o755);
    vi.stubEnv('COMSPEC', comSpec);
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });

    const prompt = 'Answer the mail.\na & b "c" %d%';
    await expect(claudeReply(prompt)).resolves.toBe('reply from cmd');

    const argv = readFileSync(argsFile, 'utf8').split('\0').slice(0, -1);
    expect(argv).toEqual([
      '/d',
      '/s',
      '/c',
      'claude -p --tools "" --disallowedTools mcp__* --strict-mcp-config --max-turns 3 --permission-prompts none --no-session-persistence',
    ]);
    expect(readFileSync(stdinFile, 'utf8')).toBe(prompt);
  });

  it('on Windows ends the whole run when it passes the time limit', async () => {
    // A stand-in for cmd.exe that does not end on its own: the run stops only when the tree is ended.
    const comSpec = join(dir, 'cmd');
    writeFileSync(comSpec, ['#!/bin/sh', 'cat > /dev/null', 'exec sleep 1000', ''].join('\n'));
    chmodSync(comSpec, 0o755);
    vi.stubEnv('COMSPEC', comSpec);
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    const ended: number[] = [];
    vi.mocked(killProcessTree).mockImplementation(async (pid, signal) => {
      ended.push(pid);
      process.kill(pid, signal);
      return true;
    });

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const reply = claudeReply('Answer the mail.');
      const failed = expect(reply).rejects.toThrow('claude mail run timed out');
      vi.advanceTimersByTime(10 * 60_000);
      await failed;
    } finally {
      vi.useRealTimers();
    }
    expect(ended).toHaveLength(1);
  });
});

describe('the saved reply of a run', () => {
  let root: string;
  let outDir: string;
  const key = 'mail:szef@firma.pl:uid:7';
  const runCount = () => (existsSync(join(root, 'runs.log')) ? readFileSync(join(root, 'runs.log'), 'utf8').trim().split('\n').length : 0);

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-mail-saved-'));
    outDir = join(root, 'out');
    stubClaude(root);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it('an empty file under the reply name is not a reply: claude runs and its reply is saved', async () => {
    mkdirSync(outDir, { recursive: true });
    writeFileSync(replyPath(outDir, key), '');

    const file = await runIsolated({ key, prompt: 'x', outDir });

    expect(readFileSync(file, 'utf8')).toBe('reply from the stub, run 1');
    expect(runCount()).toBe(1);
  });

  it('a reply that claude does not give is not saved, so the next attempt runs claude again', async () => {
    writeFileSync(join(root, 'empty'), '');
    await expect(runIsolated({ key, prompt: 'x', outDir })).rejects.toThrow('claude mail run gave an empty reply');
    expect(existsSync(replyPath(outDir, key))).toBe(false);

    rmSync(join(root, 'empty'));
    const file = await runIsolated({ key, prompt: 'x', outDir });

    expect(readFileSync(file, 'utf8')).toBe('reply from the stub, run 2');
    expect(runCount()).toBe(2);
  });

  it('a partial temp file of an interrupted publish is not a reply', async () => {
    mkdirSync(outDir, { recursive: true });
    const file = replyPath(outDir, key);
    writeFileSync(join(outDir, `.${basename(file)}.tmp.interrupted`), 'reply from the st');

    const saved = await runIsolated({ key, prompt: 'x', outDir });

    expect(readFileSync(saved, 'utf8')).toBe('reply from the stub, run 1');
    expect(runCount()).toBe(1);
  });

  it('a published reply is private to the owner and leaves no temp file behind', async () => {
    const file = await runIsolated({ key, prompt: 'x', outDir });

    expect(readdirSync(outDir)).toEqual([basename(file)]);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });
});

describe('a mail reply kept across jobs', () => {
  let root: string;
  let trigger: MailTrigger;
  let notified: string[];
  let logged: string[];
  let mailbox: Map<number, string>;
  const NOW = Date.now();
  const fresh = () => `Date: ${new Date(NOW - 5 * 60_000).toUTCString()}`;
  const runsLog = () => join(root, 'runs.log');
  const runCount = () => (existsSync(runsLog()) ? readFileSync(runsLog(), 'utf8').trim().split('\n').length : 0);
  const envelope = (id: number) => ({ id, from: 'szef@firma.pl', subject: 'Zrob kopie', hasAttachment: false });
  /** A mail of the owner as himalaya prints it raw, and as a relay pushes it in the raw field. */
  const mailWith = (messageId: string, body: string) =>
    ['From: szef@firma.pl', 'Subject: Zrob kopie', `Message-ID: ${messageId}`, fresh(), '', body, ''].join('\n');
  // The mailbox answers `message read <uid> --raw` from the map; any other call is a test error.
  const readMailbox = async (args: readonly string[]): Promise<string> => {
    const raw = mailbox.get(Number(args[2]));
    if (args[0] !== 'message' || raw === undefined) throw new Error(`no mail for ${args.join(' ')}`);
    return raw;
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-mail-reuse-'));
    stubClaude(root);
    vi.stubEnv('CLAUDE_CONFIG_DIR', join(root, 'claude'));
    vi.mocked(authenticate).mockResolvedValue({ dmarc: { status: { result: 'pass' } } } as unknown as AuthenticateResult);
    notified = [];
    logged = [];
    mailbox = new Map();
    trigger = {
      account: ACCOUNT,
      stateDir: mailStateDir(),
      config: {
        admit: { allowedSenders: ['szef@firma.pl'], min: 'verified', maxAgeMinutes: 60 },
        delivery: 'isolated',
        deliver: true,
      },
      session: async () => true,
      passThrough: async () => undefined,
      legacyCursor: () => undefined,
      platforms: () => ['telegram'],
      notify: async (text) => {
        notified.push(text);
      },
      log: (line) => logged.push(line),
      retryDelayMs: 0,
    };
    acquireLease(leaseFile(trigger.stateDir, ACCOUNT), processLeaseOwner);
    writeCursor(cursorFile(trigger.stateDir, ACCOUNT), { lastUid: 0 });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it('is sent on the next poll, and claude does not run again for the mail', async () => {
    const body = {
      messages: [
        {
          id: 'k-1',
          from: 'szef@firma.pl',
          subject: 's',
          body: 'x',
          raw: ['From: szef@firma.pl', 'Message-ID: <kopia@firma.pl>', fresh()].join('\n') + '\n\nZrób kopię.\n',
        },
      ],
    };
    // Every attempt of the first job fails: no bot channel is enabled, so no piece of the reply reaches an owner platform.
    trigger.platforms = () => {
      throw new Error('no Telegram or Discord bot channel is enabled for the mail reply');
    };
    expect((await acceptPush(trigger, body)).status).toBe(202);
    await waitFor(() => !mailJobsPending(trigger));
    expect(logged.some((line) => line.includes('given up after 3 failed attempts'))).toBe(true);
    expect(readPending(pendingFile(trigger.stateDir, ACCOUNT))).toHaveLength(1);
    expect(runCount()).toBe(1);

    // The next poll queues the waiting push again, in a new job with an empty state. Its reply is sent, and no run starts.
    trigger.platforms = () => ['telegram'];
    await runTriggerPoll(trigger, [], noMailboxRead);
    await waitFor(() => notified.length === 1);
    expect(notified).toEqual(['reply from the stub, run 1']);
    expect(runCount()).toBe(1);
  });

  it('a new mail under a UID that a renumbered mailbox gave before is run, and gets its own reply', async () => {
    mailbox.set(5, mailWith('<a@firma.pl>', 'Zrob kopie A.'));
    await runTriggerPoll(trigger, [envelope(5)], readMailbox);
    await waitFor(() => !mailJobsPending(trigger));
    expect(notified).toEqual(['reply from the stub, run 1']);

    // The mailbox is renumbered: UID 5 now names other mail, which is new to the trigger.
    await runTriggerPoll(trigger, [envelope(1)], readMailbox);
    await waitFor(() => !mailJobsPending(trigger));
    expect(logged.some((line) => line.includes('mailbox UIDs fell below the cursor'))).toBe(true);

    mailbox.set(5, mailWith('<b@firma.pl>', 'Zrob kopie B.'));
    await runTriggerPoll(trigger, [envelope(1), envelope(5)], readMailbox);
    await waitFor(() => !mailJobsPending(trigger));
    expect(notified).toEqual(['reply from the stub, run 1', 'reply from the stub, run 2']);
    expect(runCount()).toBe(2);
  });

  it('a mail polled from the mailbox and then pushed by the relay runs claude once, and its reply is sent once', async () => {
    mailbox.set(1, mailWith('<m@firma.pl>', 'Zrob kopie M.'));
    // The poll gets its reply, but no bot channel delivers it: every attempt fails, and the mail is not kept for a later poll.
    trigger.platforms = () => {
      throw new Error('no Telegram or Discord bot channel is enabled for the mail reply');
    };
    await runTriggerPoll(trigger, [envelope(1)], readMailbox);
    await waitFor(() => !mailJobsPending(trigger));
    expect(logged.some((line) => line.includes('given up after 3 failed attempts'))).toBe(true);
    expect(runCount()).toBe(1);
    expect(notified).toEqual([]);

    // The relay posts the same mail. Its reply is the one the poll saved: no second run, and one send.
    trigger.platforms = () => ['telegram'];
    const push = { messages: [{ id: 'p-1', from: 'szef@firma.pl', subject: 's', body: 'x', raw: mailWith('<m@firma.pl>', 'Zrob kopie M.') }] };
    expect((await acceptPush(trigger, push)).status).toBe(202);
    await waitFor(() => !mailJobsPending(trigger));
    expect(notified).toEqual(['reply from the stub, run 1']);
    expect(runCount()).toBe(1);
  });

  // A push carries no mailbox read, so the poll reads nothing.
  async function noMailboxRead(): Promise<string> {
    throw new Error('the push test reads no mail');
  }
});

async function waitFor(predicate: () => boolean, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the mail trigger');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
