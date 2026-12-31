import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authenticate, type AuthenticateResult } from 'mailauth';
import { acquireLease, processLeaseOwner } from '../../mcp/channel-lease.js';
import { claudeReply } from '../isolated.js';
import { leaseFile, pendingFile, readPending } from '../cursor.js';
import { acceptPush, mailJobsPending, mailStateDir, runTriggerPoll, type MailTrigger } from '../trigger.js';

vi.mock('mailauth', () => ({ authenticate: vi.fn() }));

const ACCOUNT = 'agent@example.com';

// A stand-in for the claude CLI: it counts its runs in runs.log, drains its stdin and prints a fixed reply, with no newline.
const FAKE_CLAUDE = `#!/bin/sh
echo run >> "$FAKE_CLAUDE_DIR/runs.log"
cat > /dev/null
printf 'reply from the stub'
`;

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
});

describe('a push reply kept by a failed send', () => {
  let root: string;
  let trigger: MailTrigger;
  let notified: string[];
  let logged: string[];
  const NOW = Date.now();
  const fresh = () => `Date: ${new Date(NOW - 5 * 60_000).toUTCString()}`;
  // A push carries no mailbox read, so the poll reads nothing.
  const noMailboxRead = async (): Promise<string> => {
    throw new Error('the push test reads no mail');
  };
  const runsLog = () => join(root, 'runs.log');
  const runCount = () => (existsSync(runsLog()) ? readFileSync(runsLog(), 'utf8').trim().split('\n').length : 0);

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-mail-reuse-'));
    const bin = join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'claude'), FAKE_CLAUDE);
    chmodSync(join(bin, 'claude'), 0o755);
    vi.stubEnv('PATH', `${bin}${process.env.PATH ? `:${process.env.PATH}` : ''}`);
    vi.stubEnv('FAKE_CLAUDE_DIR', root);
    vi.stubEnv('CLAUDE_CONFIG_DIR', join(root, 'claude'));
    vi.mocked(authenticate).mockResolvedValue({ dmarc: { status: { result: 'pass' } } } as unknown as AuthenticateResult);
    notified = [];
    logged = [];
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
    expect(notified).toEqual(['reply from the stub']);
    expect(runCount()).toBe(1);
  });
});

async function waitFor(predicate: () => boolean, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the mail trigger');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
