import { execFileSync } from 'node:child_process';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { readCrashIndex, readCrashRows, recordCrash, writeCrashIndex } from '../../scripts/lib/crash-log.cjs';
import { parseDsn, relayCrashes, startCrashRelayInBackground } from '../../scripts/lib/crash-relay.mjs';

const SCRIPT_PATH = join(__dirname, '..', '..', 'scripts', 'session-start.mjs');
const PUBLIC_KEY = 'abc123publickey';
const OFF_RULES = ['email', 'ipv4', 'host', 'home'] as const;

interface Received {
  url: string;
  auth: string;
  contentType: string;
  body: string;
}

let directory: string;
let logDir: string;
let server: Server;
let port: number;
let received: Received[];

function listen(): Promise<void> {
  return new Promise((resolve) => {
    server = createServer((req: IncomingMessage, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        received.push({
          url: req.url ?? '',
          auth: String(req.headers['x-sentry-auth'] ?? ''),
          contentType: String(req.headers['content-type'] ?? ''),
          body: Buffer.concat(chunks).toString('utf8'),
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"id":"ok"}');
      });
    });
    server.listen(0, '127.0.0.1', () => {
      port = (server.address() as { port: number }).port;
      resolve();
    });
  });
}

// The relay that session start spawns is detached: after the second post it still writes crash-index.json and removes its
// claim. Done means both signatures carry relayed_at and no claim is left; after that the relay itself writes nothing.
function relayFinished(): boolean {
  try {
    const index = JSON.parse(readFileSync(join(logDir, 'crash-index.json'), 'utf8')) as Record<string, { relayed_at?: string }>;
    const relayed = Object.values(index).filter((entry) => entry.relayed_at).length;
    return relayed === 2 && !readdirSync(logDir).some((name) => name.endsWith('.relay-claim'));
  } catch {
    return false;
  }
}

function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    OMC_CRASH_LOG: '1',
    OMC_CRASH_LOG_DIR: logDir,
    OMC_CRASH_SENTRY_DSN: `http://${PUBLIC_KEY}@127.0.0.1:${port}/42`,
    ...extra,
  };
}

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'omc-crash-relay-'));
  logDir = join(directory, 'crash');
  received = [];
  await listen();
  recordCrash({ component: 'hook', hook: 'a.mjs', kind: 'exit-nonzero', exitCode: 3, message: 'boom' }, { OMC_CRASH_LOG: '1', OMC_CRASH_LOG_DIR: logDir });
  recordCrash({ component: 'hook', hook: 'b.mjs', kind: 'timeout', exitCode: 0, message: 'timed out after 300ms' }, { OMC_CRASH_LOG: '1', OMC_CRASH_LOG_DIR: logDir });
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  // The detached session-start helper of the spawn test may still write under `directory`. rmSync's maxRetries only retries
  // the final rmdir after one recursive pass, so re-run the whole removal until the helper has exited.
  const deadline = Date.now() + 8_000;
  for (;;) {
    try {
      rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      return;
    } catch (error) {
      if (Date.now() > deadline) throw error;
    }
  }
});

describe('crash relay to Sentry', () => {
  it('without a DSN it sends nothing and does not read the journal', async () => {
    // A directory named like the journal makes any read throw; the relay must return before it reads.
    const blocked = join(directory, 'blocked');
    mkdirSync(join(blocked, 'crashes.jsonl'), { recursive: true });
    const result = await relayCrashes({ env: { OMC_CRASH_LOG: '1', OMC_CRASH_LOG_DIR: blocked } });
    expect(result).toMatchObject({ sent: 0, reason: 'no-dsn' });
    expect(received).toHaveLength(0);
  });

  it('with a DSN it posts one envelope per signature to the project endpoint and stores relayed_at', async () => {
    const result = await relayCrashes({ env: env() });
    expect(result).toMatchObject({ sent: 2, refused: 0 });
    expect(received).toHaveLength(2);
    for (const request of received) {
      expect(request.url).toBe('/api/42/envelope/');
      expect(request.contentType).toBe('application/x-sentry-envelope');
      expect(request.auth).toContain(`sentry_key=${PUBLIC_KEY}`);
      const [header, item, event] = request.body.split('\n');
      expect(JSON.parse(header)).toHaveProperty('sent_at');
      expect(JSON.parse(item)).toMatchObject({ type: 'event' });
      expect(JSON.parse(event)).toMatchObject({ logger: 'omc-crash' });
    }
    const index = JSON.parse(readFileSync(join(logDir, 'crash-index.json'), 'utf8')) as Record<string, { relayed_at?: string }>;
    const relayed = Object.values(index).filter((entry) => entry.relayed_at);
    expect(relayed).toHaveLength(2);
  });

  it('a second run sends nothing for signatures already relayed', async () => {
    await relayCrashes({ env: env() });
    received = [];
    expect(await relayCrashes({ env: env() })).toMatchObject({ sent: 0 });
    expect(received).toHaveLength(0);
  });

  it('the envelope message is the sanitized text: no e-mail, home path or internal address is sent', async () => {
    recordCrash({ component: 'hook', hook: 'd.mjs', kind: 'exit-nonzero', exitCode: 3, message: 'failed at /home/jan/clients/acme/x.js for jan@example.com via 10.1.2.3' }, { OMC_CRASH_LOG: '1', OMC_CRASH_LOG_DIR: logDir });
    expect(await relayCrashes({ env: env() })).toMatchObject({ sent: 3 });
    const request = received.find((entry) => entry.body.includes('"hook":"d.mjs"'));
    if (!request) throw new Error('no envelope for d.mjs');
    const event = JSON.parse(request.body.split('\n')[2]) as { message: string };
    expect(event.message).toContain('[email]');
    expect(event.message).toContain('[ip]');
    expect(event.message).toContain('[path]');
    expect(event.message).not.toMatch(/jan|acme|clients|10\.1\.2\.3/);
  });

  it('a sanitizer refusal skips the signature and sends no envelope for it', async () => {
    recordCrash({ component: 'hook', hook: 'c.mjs', kind: 'exit-nonzero', exitCode: 3, message: 'failed at /srv/work/y.js' }, { OMC_CRASH_LOG: '1', OMC_CRASH_LOG_DIR: logDir });
    const result = await relayCrashes({ env: env(), rules: OFF_RULES });
    expect(result).toMatchObject({ sent: 2, refused: 1 });
    expect(received.every((request) => !request.body.includes('c.mjs'))).toBe(true);
  });

  it('session start spawns the relay detached, and the envelope reaches the endpoint', async () => {
    const home = join(directory, 'home');
    const project = join(directory, 'project');
    mkdirSync(join(project, '.git'), { recursive: true });
    mkdirSync(join(project, '.omc', 'state'), { recursive: true });
    mkdirSync(join(directory, 'plugin'), { recursive: true });
    execFileSync(process.execPath, [SCRIPT_PATH], {
      input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'relay-session', cwd: project }),
      encoding: 'utf-8',
      env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), CLAUDE_PLUGIN_ROOT: join(directory, 'plugin'), ...env() },
    });
    const deadline = Date.now() + 8000;
    while (!relayFinished() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    expect(relayFinished()).toBe(true);
    expect(received.length).toBeGreaterThanOrEqual(2);
  });

  it('with the switch off it sends nothing and starts nothing, even when a DSN is set', async () => {
    const off = { ...env(), OMC_CRASH_LOG: '0' };
    expect(await relayCrashes({ env: off })).toMatchObject({ sent: 0, reason: 'off' });
    expect(startCrashRelayInBackground(off)).toBeUndefined();
    expect(existsSync(join(logDir, 'crash-index.json'))).toBe(false);
    expect(received).toHaveLength(0);
  });

  it('a session start without the switch writes no crash index and sends nothing', async () => {
    const home = join(directory, 'home');
    const project = join(directory, 'project');
    mkdirSync(join(project, '.git'), { recursive: true });
    mkdirSync(join(project, '.omc', 'state'), { recursive: true });
    mkdirSync(join(directory, 'plugin'), { recursive: true });
    execFileSync(process.execPath, [SCRIPT_PATH], {
      input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'relay-off-session', cwd: project }),
      encoding: 'utf-8',
      env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), CLAUDE_PLUGIN_ROOT: join(directory, 'plugin'), ...env({ OMC_CRASH_LOG: '' }) },
    });
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(existsSync(join(logDir, 'crash-index.json'))).toBe(false);
    expect(received).toHaveLength(0);
  });

  it('a DSN with a malformed percent escape in the key is no DSN: nothing throws and nothing is sent', async () => {
    const bad = `http://%zz@127.0.0.1:${port}/42`;
    expect(parseDsn(bad)).toBeUndefined();
    expect(startCrashRelayInBackground({ ...env(), OMC_CRASH_SENTRY_DSN: bad })).toBeUndefined();
    expect(await relayCrashes({ env: { ...env(), OMC_CRASH_SENTRY_DSN: bad } })).toMatchObject({ sent: 0, reason: 'no-dsn' });
    expect(received).toHaveLength(0);
  });

  it('a failed post leaves the signatures unsent, and the next run sends them', async () => {
    const failed = await relayCrashes({
      env: env(),
      post: async () => {
        throw new Error('network down');
      },
    });
    expect(failed).toMatchObject({ sent: 0, reason: 'post-failed' });
    expect(existsSync(join(logDir, 'crash-index.json'))).toBe(false);
    expect(await relayCrashes({ env: env() })).toMatchObject({ sent: 2 });
  });

  it('a report that writes its issue address during the relay keeps that address', async () => {
    const signature = (readCrashRows(logDir) as Array<{ signature: string }>)[0].signature;
    const issueUrl = 'https://github.example/owner/repo/issues/1';
    const result = await relayCrashes({
      env: env(),
      post: async () => {
        // The report of `omc crash report` lands between two posts of the relay.
        const index = readCrashIndex(logDir);
        index[signature] = { ...index[signature], issue_url: issueUrl };
        writeCrashIndex(logDir, index);
      },
    });
    expect(result).toMatchObject({ sent: 2 });
    const index = JSON.parse(readFileSync(join(logDir, 'crash-index.json'), 'utf8')) as Record<string, { relayed_at?: string; issue_url?: string }>;
    expect(index[signature]).toMatchObject({ issue_url: issueUrl });
    expect(Object.values(index).filter((entry) => entry.relayed_at)).toHaveLength(2);
  });

  it('a signature claimed by another relay is not posted, and a stale claim is taken over and then removed', async () => {
    const signatures = [...new Set((readCrashRows(logDir) as Array<{ signature: string }>).map((row) => row.signature))];
    for (const signature of signatures) writeFileSync(join(logDir, `${signature}.relay-claim`), '999');
    expect(await relayCrashes({ env: env() })).toMatchObject({ sent: 0 });
    expect(received).toHaveLength(0);

    const old = new Date(Date.now() - 11 * 60 * 1000);
    for (const signature of signatures) utimesSync(join(logDir, `${signature}.relay-claim`), old, old);
    expect(await relayCrashes({ env: env() })).toMatchObject({ sent: 2 });
    expect(readdirSync(logDir).filter((name) => name.endsWith('.relay-claim'))).toEqual([]);
  });
});
