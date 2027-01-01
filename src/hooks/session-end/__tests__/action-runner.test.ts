import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'child_process';

const childProcess = vi.hoisted(() => ({ spawn: vi.fn() }));
const processUtils = vi.hoisted(() => ({
  getProcessStartIdentity: vi.fn(),
  getProcessStartIdentitySync: vi.fn(() => 'sync-identity'),
  terminateOwnedProcessTree: vi.fn(async (): Promise<'terminated' | 'unknown'> => 'terminated'),
}));
const manifest = vi.hoisted(() => ({ markSessionEndActionRunner: vi.fn(() => ({})) }));

// Partial mock: the notification chain (notifications/tmux.ts -> team/*) calls promisify(execFile) at import time, so the real exports stay.
vi.mock('child_process', async () => ({ ...(await vi.importActual<typeof import('child_process')>('child_process')), ...childProcess }));

// notify() sends Telegram through https.request (dispatcher.ts); every request is recorded with its host and body.
const httpsWrites = vi.hoisted(() => [] as Array<{ host: string; body: string }>);
vi.mock('https', () => {
  const EventEmitter = require('events');
  return {
    request: vi.fn((options: { hostname?: string; host?: string }, callback: (res: unknown) => void) => {
      const req = new EventEmitter();
      const host = options.hostname ?? options.host ?? '';
      req.write = vi.fn((chunk: string | Buffer) => {
        httpsWrites.push({ host, body: String(chunk) });
      });
      req.end = vi.fn(() => {
        const res = new EventEmitter();
        res.statusCode = 200;
        res.resume = vi.fn();
        callback(res);
        setImmediate(() => {
          res.emit('data', Buffer.from('{"ok":true,"result":{"message_id":1}}'));
          res.emit('end');
        });
      });
      req.destroy = vi.fn();
      return req;
    }),
  };
});
vi.mock('../../../platform/process-utils.js', () => processUtils);
vi.mock('../cleanup-manifest.js', async () => {
  const actual = await vi.importActual<typeof import('../cleanup-manifest.js')>('../cleanup-manifest.js');
  return { ...actual, markSessionEndActionRunner: manifest.markSessionEndActionRunner };
});

import { runSessionEndAction, runnerEnvironment } from '../action-runner.js';
import { prepareCoreManifest, sessionEndJobsDirectory } from '../cleanup-manifest.js';
import type { SessionEndActionName } from '../cleanup-manifest.js';
import { getGlobalOmcStateRoot } from '../../../utils/paths.js';

const directories: string[] = [];

/** The platforms a session-end notification reaches under one action's environment: the configuration and gate that the callback and notification actions both read (session-end/index.ts). */
async function platformsDecidedBy(env: NodeJS.ProcessEnv): Promise<string[]> {
  const saved = { ...process.env };
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, env);
  try {
    vi.resetModules();
    const { buildConfigFromEnv, getEnabledPlatforms, getNotificationConfig } = await import('../../../notifications/config.js');
    const config = getNotificationConfig();
    return config && buildConfigFromEnv() !== null ? getEnabledPlatforms(config, 'session-end') : [];
  } finally {
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, saved);
  }
}

/** Runs fn with process.env replaced by env, as the action child sees it, and restores the environment after. */
async function withEnv<T>(env: NodeJS.ProcessEnv, fn: () => Promise<T>): Promise<T> {
  const saved = { ...process.env };
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, env);
  try {
    vi.resetModules();
    return await fn();
  } finally {
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, saved);
  }
}

/** The chat queue entries under OMC_HOME, read as the action child sees them. */
async function queuedChats(env: NodeJS.ProcessEnv): Promise<Array<{ event: string; ownerSessionId: string }>> {
  return withEnv(env, async () => {
    const { outboxRoot } = await import('../../../notifications/outbox.js');
    const dir = join(outboxRoot(), 'chat');
    return readdirSync(dir)
      .filter((name) => name.endsWith('.json'))
      .map((name) => JSON.parse(readFileSync(join(dir, name), 'utf8')) as { event: string; ownerSessionId: string });
  });
}

/**
 * Runs the source of a spawned settlement child with its open-alerts import pointed at a recording module, and returns what the
 * child settled, as the child sees its own OMC_HOME and token. The built open-alerts module is not in the test tree.
 */
function runSettleChild(source: string, env: NodeJS.ProcessEnv, home: string): unknown {
  const recorder = join(home, 'settle-recorder.mjs');
  const record = join(home, 'settled.json');
  writeFileSync(
    recorder,
    `import { writeFileSync } from 'node:fs';\n` +
      `export function settleAlert(subject, outcome) {\n` +
      `  writeFileSync(${JSON.stringify(record)}, JSON.stringify({ subject, outcome, home: process.env.OMC_HOME, token: process.env.OMC_TELEGRAM_BOT_TOKEN }));\n` +
      `  return Promise.resolve();\n` +
      `}\n`,
  );
  const runnable = source.replace(/^import\(("[^"]*")\)/, `import(${JSON.stringify(pathToFileURL(recorder).href)})`);
  if (runnable === source) throw new Error('settlement child source has no open-alerts import');
  execFileSync(process.execPath, ['--input-type=module', '-e', runnable], { env, stdio: 'ignore' });
  return JSON.parse(readFileSync(record, 'utf8'));
}

function context(directory: string, actionName: SessionEndActionName = 'foreground-cleanup') {
  return {
    directory,
    sessionId: 'fast-exit',
    job: { jobId: 'job-id' },
    actionName,
    action: { attempts: 1, idempotencyKey: 'action-key', payload: {} },
    ownerNonce: 'owner',
    runnerNonce: 'runner',
    deadlineAt: Date.now() + 5_000,
  } as Parameters<typeof runSessionEndAction>[0];
}

afterEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

beforeEach(() => {
  processUtils.getProcessStartIdentitySync.mockReturnValue('sync-identity');
  manifest.markSessionEndActionRunner.mockReturnValue({});
});

describe('SessionEnd action runner', () => {
  it('observes a fast child exit via microtask after synchronous identity capture', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'omc-action-runner-'));
    directories.push(directory);
    const child = Object.assign(new EventEmitter(), { pid: 12345, unref: vi.fn() });
    childProcess.spawn.mockImplementation(() => {
      queueMicrotask(() => child.emit('exit', 7));
      return child;
    });
    manifest.markSessionEndActionRunner.mockReturnValue({});

    await expect(runSessionEndAction(context(directory), async () => undefined)).resolves.toEqual({
      code: 'runner-exit-7',
      completed: false,
    });
  });

  it('waits for a delayed process-tree kill after a deadline even when the child exits immediately', async () => {
    vi.useFakeTimers();
    const now = Date.now();
    const directory = mkdtempSync(join(tmpdir(), 'omc-action-runner-'));
    directories.push(directory);
    const child = Object.assign(new EventEmitter(), { pid: 12347, unref: vi.fn() });
    childProcess.spawn.mockReturnValue(child);

    let finishKill!: () => void;
    processUtils.terminateOwnedProcessTree.mockImplementation(() => new Promise<'terminated'>((resolve) => { finishKill = () => resolve('terminated'); }));
    const result = runSessionEndAction({ ...context(directory), deadlineAt: now + 10 }, async () => undefined);

    await vi.advanceTimersByTimeAsync(10);
    expect(processUtils.terminateOwnedProcessTree).toHaveBeenCalledWith(expect.objectContaining({
      pid: 12347, expectedStartIdentity: 'sync-identity', force: true,
    }));
    child.emit('exit', 0);
    let settled = false;
    void result.then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);

    finishKill();
    await expect(result).resolves.toEqual({ code: 'runner-deadline', completed: false });
  });

  it('returns after the post-kill deadline when Windows-style tree termination fails and the child never exits', async () => {
    vi.useFakeTimers();
    const now = Date.now();
    const directory = mkdtempSync(join(tmpdir(), 'omc-action-runner-'));
    directories.push(directory);
    const child = Object.assign(new EventEmitter(), { pid: 12348, unref: vi.fn() });
    childProcess.spawn.mockReturnValue(child);

    processUtils.terminateOwnedProcessTree.mockResolvedValue('unknown');

    const result = runSessionEndAction({ ...context(directory), deadlineAt: now + 10 }, async () => undefined);
    await vi.advanceTimersByTimeAsync(10 + 250);

    await expect(result).resolves.toEqual({ code: 'runner-deadline', completed: false });
    expect(processUtils.terminateOwnedProcessTree).toHaveBeenCalledWith(expect.objectContaining({
      pid: 12348, expectedStartIdentity: 'sync-identity', force: true,
    }));
    expect(child.unref).toHaveBeenCalledOnce();
  });

  it.each([
    { layout: 'legacy telegram block with the telegram and ntfy switches', legacy: true, env: { OMC_TELEGRAM: '1', OMC_NTFY: '1', OMC_NTFY_TOPIC: 'omc-test-topic' }, sent: ['telegram', 'ntfy'] },
    { layout: 'legacy telegram block without a chat adapter', legacy: true, env: { OMC_TELEGRAM: '1' }, sent: [] as string[] },
    { layout: 'ntfy switch alone', legacy: false, env: { OMC_NTFY: '1', OMC_NTFY_TOPIC: 'omc-test-topic' }, sent: ['ntfy'] },
  ])('sends one session-end message per platform, tagged as the legacy callback tags it: $layout', async ({ legacy, env, sent }) => {
    const configDir = mkdtempSync(join(tmpdir(), 'omc-action-config-'));
    directories.push(configDir);
    writeFileSync(join(configDir, '.omc-config.json'), JSON.stringify(legacy ? { stopHookCallbacks: { telegram: { enabled: true, botToken: '123:legacy', chatId: '42', tagList: ['@alice', 'bob'] } } } : {}));
    vi.stubEnv('CLAUDE_CONFIG_DIR', configDir);
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    const directory = mkdtempSync(join(tmpdir(), 'omc-action-runner-env-'));
    directories.push(directory);
    const fetchCalls: Array<{ url: string; body: string }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      fetchCalls.push({ url: String(url), body: String(init?.body ?? '') });
      return new Response('{"ok":true}', { status: 200 });
    }));
    httpsWrites.length = 0;
    const callbackEnv = runnerEnvironment(context(directory, 'callback'));
    const notificationEnv = runnerEnvironment(context(directory, 'notification'));

    // The notification action: notify() sends to the platforms of the migrated config. The parent runs it only with an explicit
    // configuration (session-end/index.ts), so the row without one has nothing to notify.
    const notified = await platformsDecidedBy(notificationEnv);
    expect(notified).toEqual(sent);
    if (sent.length > 0) {
      await withEnv(notificationEnv, async () => {
        const { notify } = await import('../../../notifications/index.js');
        await notify('session-end', { sessionId: 'fast-exit', projectPath: directory, durationMs: 1_000, timestamp: new Date().toISOString() });
      });
    }

    // The callback action: the legacy callback skips the platforms notify() covers, as the parent passes them (session-end/index.ts).
    await withEnv(callbackEnv, async () => {
      const { triggerStopCallbacks } = await import('../callbacks.js');
      // formatSessionSummary reads every field below; a partial object would fail inside the callback and send nothing.
      const metrics = { session_id: 'fast-exit', duration_ms: 1_000, reason: 'other', agents_spawned: 0, agents_completed: 0, modes_used: [], started_at: '', ended_at: new Date().toISOString() };
      await triggerStopCallbacks(metrics as never, { session_id: 'fast-exit', cwd: directory }, {
        skipPlatforms: notified.filter((platform): platform is 'telegram' | 'discord' | 'slack' => platform === 'telegram' || platform === 'discord' || platform === 'slack'),
      });
    });

    const telegramTexts = [
      ...httpsWrites.filter((write) => write.host === 'api.telegram.org').map((write) => JSON.parse(write.body).text as string),
      ...fetchCalls.filter((call) => call.url.startsWith('https://api.telegram.org/')).map((call) => JSON.parse(call.body).text as string),
    ];
    expect(telegramTexts).toHaveLength(legacy ? 1 : 0);
    for (const text of telegramTexts) expect(text.startsWith('@alice @bob\n')).toBe(true);
    expect(fetchCalls.filter((call) => call.url.startsWith('https://ntfy.sh/'))).toHaveLength(sent.includes('ntfy') ? 1 : 0);
    // The callback action never gets the ntfy topic: only the notification action delivers to ntfy.
    expect(callbackEnv.OMC_NTFY_TOPIC).toBeUndefined();
  });

  it('settles the ended session question in a detached process with the notification environment, and drops only its questions', async () => {
    const configDir = mkdtempSync(join(tmpdir(), 'omc-action-config-settle-'));
    directories.push(configDir);
    writeFileSync(join(configDir, '.omc-config.json'), JSON.stringify({}));
    vi.stubEnv('CLAUDE_CONFIG_DIR', configDir);
    vi.stubEnv('OMC_NOTIFY_OUTBOX', '1');
    vi.stubEnv('OMC_TELEGRAM', '1');
    vi.stubEnv('OMC_TELEGRAM_BOT_TOKEN', '123:settle');
    vi.stubEnv('OMC_TELEGRAM_CHAT_ID', '42');
    const home = mkdtempSync(join(tmpdir(), 'omc-action-home-settle-'));
    directories.push(home);
    vi.stubEnv('OMC_HOME', home);
    const directory = mkdtempSync(join(tmpdir(), 'omc-action-runner-settle-'));
    directories.push(directory);
    const child = Object.assign(new EventEmitter(), { pid: 12352, unref: vi.fn() });
    childProcess.spawn.mockReset();
    childProcess.spawn.mockReturnValue(child);
    const notificationEnv = runnerEnvironment(context(directory, 'notification'));

    const queued = await withEnv(notificationEnv, async () => {
      const chat = await import('../../../notifications/chat-outbox.js');
      const { outboxRoot } = await import('../../../notifications/outbox.js');
      const { runSessionEndNotifications } = await import('../index.js');
      const alert = { purpose: 'alert' as const, platform: 'telegram' as const, target: '123:42' };
      chat.enqueueChat({ ...alert, event: 'ask-user-question', ownerSessionId: 's1', sessionIds: ['s1'], parts: ['Which?'] });
      chat.enqueueChat({ ...alert, event: 'session-stop', ownerSessionId: 's1', sessionIds: ['s1'], parts: ['Stopped'] });
      chat.enqueueChat({ ...alert, event: 'approval-request', ownerSessionId: 'run1', sessionIds: ['run1', 's1'], parts: ['Approve?'] });
      chat.enqueueChat({ ...alert, purpose: 'reply', event: 'channel-block', ownerSessionId: 's1', sessionIds: ['s1'], parts: ['Blocked'] });

      await runSessionEndNotifications(directory, 's1');

      const dir = join(outboxRoot(), 'chat');
      return readdirSync(dir)
        .filter((name) => name.endsWith('.json'))
        .map((name) => JSON.parse(readFileSync(join(dir, name), 'utf8')) as { purpose: string; event: string; ownerSessionId: string; sessionIds: string[] });
    });

    expect(queued).toEqual(expect.arrayContaining([
      expect.objectContaining({ purpose: 'alert', event: 'session-stop', ownerSessionId: 's1' }),
      expect.objectContaining({ purpose: 'alert', event: 'approval-request', ownerSessionId: 'run1', sessionIds: ['run1', 's1'] }),
      expect.objectContaining({ purpose: 'reply', event: 'channel-block', ownerSessionId: 's1' }),
    ]));
    expect(queued.some((entry) => entry.event === 'ask-user-question' && entry.ownerSessionId === 's1')).toBe(false);

    const settle = childProcess.spawn.mock.calls.find(([, args]) => (args as string[]).some((arg) => arg.includes('settleAlert')));
    expect(settle).toBeDefined();
    const [command, args, options] = settle as [string, string[], { detached: boolean; stdio: string; env: NodeJS.ProcessEnv }];
    expect(command).toBe(process.execPath);
    expect(args[2]).toContain('ask:s1');
    expect(options).toMatchObject({ detached: true, stdio: 'ignore' });
    expect(options.env).toMatchObject({ OMC_NOTIFY_OUTBOX: '1', OMC_TELEGRAM_BOT_TOKEN: '123:settle' });
    expect(runSettleChild(args[2], options.env, home)).toEqual({ subject: 'ask:s1', outcome: 'closed', home, token: '123:settle' });
  });

  it('neither settles nor drops queued chats without OMC_NOTIFY_OUTBOX=1', async () => {
    const configDir = mkdtempSync(join(tmpdir(), 'omc-action-config-off-'));
    directories.push(configDir);
    writeFileSync(join(configDir, '.omc-config.json'), JSON.stringify({}));
    const home = mkdtempSync(join(tmpdir(), 'omc-action-home-off-'));
    directories.push(home);
    const directory = mkdtempSync(join(tmpdir(), 'omc-action-runner-off-'));
    directories.push(directory);
    vi.stubEnv('CLAUDE_CONFIG_DIR', configDir);
    vi.stubEnv('OMC_HOME', home);
    vi.stubEnv('OMC_NOTIFY_OUTBOX', '1');
    const queueEnv = runnerEnvironment(context(directory, 'notification'));
    const offEnv: NodeJS.ProcessEnv = { ...queueEnv };
    delete offEnv.OMC_NOTIFY_OUTBOX;
    childProcess.spawn.mockReset();
    childProcess.spawn.mockReturnValue(Object.assign(new EventEmitter(), { pid: 12353, unref: vi.fn() }));

    await withEnv(queueEnv, async () => {
      const chat = await import('../../../notifications/chat-outbox.js');
      chat.enqueueChat({ purpose: 'alert', platform: 'telegram', target: '123:42', event: 'ask-user-question', ownerSessionId: 's1', sessionIds: ['s1'], parts: ['Which?'] });
    });
    childProcess.spawn.mockClear();

    await withEnv(offEnv, async () => {
      const { runSessionEndNotifications } = await import('../index.js');
      await runSessionEndNotifications(directory, 's1');
    });

    expect(childProcess.spawn).not.toHaveBeenCalled();
    expect((await queuedChats(queueEnv)).map((entry) => entry.event)).toEqual(['ask-user-question']);
  });

  it('keeps the fresh question of a session resumed after its end job, in the queue and on the chat', async () => {
    const configDir = mkdtempSync(join(tmpdir(), 'omc-action-config-resumed-'));
    directories.push(configDir);
    writeFileSync(join(configDir, '.omc-config.json'), JSON.stringify({}));
    const home = mkdtempSync(join(tmpdir(), 'omc-action-home-resumed-'));
    directories.push(home);
    const directory = mkdtempSync(join(tmpdir(), 'omc-action-runner-resumed-'));
    directories.push(directory);
    vi.stubEnv('CLAUDE_CONFIG_DIR', configDir);
    const stateDir = mkdtempSync(join(tmpdir(), 'omc-action-state-resumed-'));
    directories.push(stateDir);
    vi.stubEnv('OMC_HOME', home);
    vi.stubEnv('OMC_STATE_DIR', stateDir);
    vi.stubEnv('OMC_NOTIFY_OUTBOX', '1');
    const env = runnerEnvironment(context(directory, 'notification'));
    childProcess.spawn.mockReset();
    childProcess.spawn.mockReturnValue(Object.assign(new EventEmitter(), { pid: 12354, unref: vi.fn() }));

    // The session's end creates its job; SessionStart of the resumed session then runs after it.
    expect(prepareCoreManifest(directory, 'resumed', { transcriptPath: '/tmp/transcript' })).not.toBeNull();
    const startedDir = join(sessionEndJobsDirectory(directory), '..', 'sessions', 'resumed');
    mkdirSync(startedDir, { recursive: true });
    writeFileSync(join(startedDir, 'last-start.json'), JSON.stringify({ started_at: new Date(Date.now() + 1_000).toISOString() }));

    await withEnv(env, async () => {
      const chat = await import('../../../notifications/chat-outbox.js');
      chat.enqueueChat({ purpose: 'alert', platform: 'telegram', target: '123:42', event: 'ask-user-question', ownerSessionId: 'resumed', sessionIds: ['resumed'], parts: ['Which?'] });
    });
    childProcess.spawn.mockClear();

    await withEnv(env, async () => {
      const { runSessionEndNotifications } = await import('../index.js');
      await runSessionEndNotifications(directory, 'resumed');
    });

    expect((await queuedChats(env)).map((entry) => entry.event)).toEqual(['ask-user-question']);
    expect(childProcess.spawn.mock.calls.some(([, args]) => (args as string[]).some((arg) => arg.includes('settleAlert')))).toBe(false);
  });

  it('tags the migrated legacy Telegram message on session-end only, not on session-idle', async () => {
    const configDir = mkdtempSync(join(tmpdir(), 'omc-action-config-tags-'));
    directories.push(configDir);
    writeFileSync(join(configDir, '.omc-config.json'), JSON.stringify({ stopHookCallbacks: { telegram: { enabled: true, botToken: '123:legacy', chatId: '42', tagList: ['@alice', 'bob'] } } }));
    vi.stubEnv('CLAUDE_CONFIG_DIR', configDir);
    vi.stubEnv('OMC_TELEGRAM', '1');
    const directory = mkdtempSync(join(tmpdir(), 'omc-action-runner-tags-'));
    directories.push(directory);
    httpsWrites.length = 0;
    const notificationEnv = runnerEnvironment(context(directory, 'notification'));
    const timestamp = new Date().toISOString();
    // Both events reach the migrated config through notify(); only session-end carries the legacy tags (config.ts migrates them for every event).
    await withEnv(notificationEnv, async () => {
      const { notify } = await import('../../../notifications/index.js');
      await notify('session-idle', { sessionId: 'fast-exit', projectPath: directory, timestamp });
      await notify('session-end', { sessionId: 'fast-exit', projectPath: directory, durationMs: 1_000, timestamp });
    });
    const texts = httpsWrites.filter((write) => write.host === 'api.telegram.org').map((write) => JSON.parse(write.body).text as string);
    expect(texts).toHaveLength(2);
    expect(texts[0].startsWith('@alice @bob\n')).toBe(false);
    expect(texts[1].startsWith('@alice @bob\n')).toBe(true);
  });

  it('passes model-provider auth and gh auth context to spawn-next without forwarding ambient AFK settings', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'omc-action-runner-auth-'));
    directories.push(directory);
    const child = Object.assign(new EventEmitter(), { pid: 12350, unref: vi.fn() });
    childProcess.spawn.mockImplementation(() => {
      queueMicrotask(() => child.emit('exit', 0));
      return child;
    });

    vi.stubEnv('ANTHROPIC_API_KEY', 'test-key');
    vi.stubEnv('ANTHROPIC_BASE_URL', 'https://example.invalid');
    vi.stubEnv('OMC_HOOK_BRIDGE', '/tmp/bridge.js');
    vi.stubEnv('OMC_AFK_INCLUDE_USER_SETTINGS', '1');

    // The spawn-next action launches claude chain links from its runner; the
    // passthrough must reach it or every link exits "Not logged in".
    const spawnNextContext = context(directory, 'foreground-cleanup');
    spawnNextContext.actionName = 'spawn-next';
    await runSessionEndAction(spawnNextContext, async () => undefined);
    const environment = childProcess.spawn.mock.calls[0][2].env as NodeJS.ProcessEnv;
    expect(environment).toMatchObject({
      ANTHROPIC_API_KEY: 'test-key',
      ANTHROPIC_BASE_URL: 'https://example.invalid',
      OMC_HOOK_BRIDGE: '/tmp/bridge.js',
    });
    // The opt-in is stored in the durable chain ledger, not copied from the
    // process that happens to recover this action.
    expect(environment).not.toHaveProperty('OMC_AFK_INCLUDE_USER_SETTINGS');
    if (process.platform === 'win32') {
      expect(environment).toHaveProperty('APPDATA', process.env.APPDATA);
      expect(environment).toHaveProperty('LOCALAPPDATA', process.env.LOCALAPPDATA);
    }
  });

  it('does not pass model-provider auth to non spawn-next action children', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'test-key');
    vi.stubEnv('OMC_AFK_INCLUDE_USER_SETTINGS', '1');
    for (const name of ['callback', 'openclaw', 'foreground-cleanup'] as const) {
      const directory = mkdtempSync(join(tmpdir(), 'omc-action-runner-noauth-'));
      directories.push(directory);
      const child = Object.assign(new EventEmitter(), { pid: 12351, unref: vi.fn() });
      childProcess.spawn.mockReset();
      childProcess.spawn.mockImplementation(() => {
        queueMicrotask(() => child.emit('exit', 0));
        return child;
      });
      const ctx = context(directory, 'foreground-cleanup');
      ctx.actionName = name;
      ctx.action = { ...ctx.action, payload: {} } as typeof ctx.action;
      await runSessionEndAction(ctx, async () => undefined);
      const environment = childProcess.spawn.mock.calls[0][2].env as NodeJS.ProcessEnv;
      expect(environment).not.toHaveProperty('ANTHROPIC_API_KEY');
      expect(environment).not.toHaveProperty('OMC_AFK_INCLUDE_USER_SETTINGS');
    }
  });

  it('passes notification credentials only to notification action children', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'omc-action-runner-'));
    directories.push(directory);
    const child = Object.assign(new EventEmitter(), { pid: 12346, unref: vi.fn() });
    childProcess.spawn.mockImplementation(() => {
      queueMicrotask(() => child.emit('exit', 0));
      return child;
    });

    vi.stubEnv('OMC_DISCORD_WEBHOOK_URL', 'https://discord.com/api/webhooks/secret');
    vi.stubEnv('OMC_DISCORD', '1');
    vi.stubEnv('OMC_SECRETS_HELPER', '1');
    vi.stubEnv('OMC_SECRETS_OP', '1');

    await runSessionEndAction(context(directory, 'notification'), async () => undefined);
    const notificationEnvironment = childProcess.spawn.mock.calls[0][2].env as NodeJS.ProcessEnv;
    expect(notificationEnvironment).toMatchObject({
      OMC_DISCORD: '1',
      OMC_DISCORD_WEBHOOK_URL: 'https://discord.com/api/webhooks/secret',
      OMC_SECRETS_HELPER: '1',
      OMC_SECRETS_OP: '1',
    });

    await runSessionEndAction(context(directory, 'foreground-cleanup'), async () => undefined);
    const cleanupEnvironment = childProcess.spawn.mock.calls[1][2].env as NodeJS.ProcessEnv;
    expect(cleanupEnvironment).not.toHaveProperty('OMC_DISCORD');
    expect(cleanupEnvironment).not.toHaveProperty('OMC_DISCORD_WEBHOOK_URL');
    expect(cleanupEnvironment).not.toHaveProperty('OMC_SECRETS_HELPER');
    expect(cleanupEnvironment).not.toHaveProperty('OMC_SECRETS_OP');
  });

  it.each([
    ['recorded by the ended session', { OMC_OPENCLAW: '1', OMC_OPENCLAW_CONFIG: '/tmp/ended.json', OPENCLAW_REPLY_CHANNEL: '#ended', OPENCLAW_REPLY_TARGET: '@ended', OPENCLAW_REPLY_THREAD: 'ended-thread', TMUX: '/tmp/tmux-ended', TMUX_PANE: '%7' }],
    ['recorded without a reply channel', { OMC_OPENCLAW: '1' }],
    ['recorded with OpenClaw off', {}],
    ['missing from the job', undefined],
  ])('gives the openclaw runner only the OpenClaw settings %s, never those of the worker', async (_name, recorded) => {
    const directory = mkdtempSync(join(tmpdir(), 'omc-action-runner-'));
    directories.push(directory);
    const child = Object.assign(new EventEmitter(), { pid: 12349, unref: vi.fn() });
    childProcess.spawn.mockImplementation(() => {
      queueMicrotask(() => child.emit('exit', 0));
      return child;
    });
    const keys = ['OMC_OPENCLAW', 'OMC_OPENCLAW_CONFIG', 'OPENCLAW_REPLY_CHANNEL', 'OPENCLAW_REPLY_TARGET', 'OPENCLAW_REPLY_THREAD', 'TMUX', 'TMUX_PANE', 'OPENCLAW_REPLY_TOKEN'];
    for (const key of keys) vi.stubEnv(key, key === 'OMC_OPENCLAW' ? '1' : 'other-session');
    vi.stubEnv('PATH', '/usr/bin');
    vi.stubEnv('OMC_DISCORD_WEBHOOK_URL', 'not-for-openclaw');

    const runContext = context(directory, 'openclaw');
    runContext.action.payload = recorded ? { openClawEnvironment: { ...recorded, PATH: '/not-a-routing-key', OPENCLAW_REPLY_TOKEN: 'not-a-routing-key' } } : {};
    await runSessionEndAction(runContext, async () => undefined);
    const environment = childProcess.spawn.mock.calls[0][2].env as NodeJS.ProcessEnv;
    expect(Object.fromEntries(keys.flatMap((key) => key in environment ? [[key, environment[key]]] : []))).toEqual(recorded ?? {});
    expect(environment.PATH).toBe('/usr/bin');
    expect(environment).not.toHaveProperty('OMC_DISCORD_WEBHOOK_URL');
  });

  it('fails closed without signalling any PID when synchronous identity capture returns null', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'omc-action-runner-identity-null-'));
    directories.push(directory);
    const child = Object.assign(new EventEmitter(), { pid: 99999, unref: vi.fn(), kill: vi.fn() });
    childProcess.spawn.mockImplementation(() => child);
    processUtils.getProcessStartIdentitySync.mockReturnValueOnce(null as unknown as string);

    const result = await runSessionEndAction(context(directory), async () => undefined);

    expect(result.code).toBe('runner-identity-unavailable');
    expect(result.completed).toBe(false);
    // No signal must be sent to any PID or process group when identity is null
    expect(child.kill).not.toHaveBeenCalled();
    expect(processUtils.terminateOwnedProcessTree).not.toHaveBeenCalled();
  });

  it('uses synchronous identity for owned-tree termination on deadline', async () => {
    vi.useFakeTimers();
    const now = Date.now();
    const directory = mkdtempSync(join(tmpdir(), 'omc-action-runner-sync-id-'));
    directories.push(directory);
    const child = Object.assign(new EventEmitter(), { pid: 88888, unref: vi.fn() });
    childProcess.spawn.mockReturnValue(child);
    processUtils.getProcessStartIdentitySync.mockReturnValueOnce('sync-id-88888');
    processUtils.terminateOwnedProcessTree.mockImplementation(() => new Promise<'terminated'>(resolve => queueMicrotask(() => resolve('terminated'))));
    manifest.markSessionEndActionRunner.mockReturnValue({});

    const shortContext = { ...context(directory), deadlineAt: now + 10 };
    const resultP = runSessionEndAction(shortContext, async () => undefined);
    await vi.advanceTimersByTimeAsync(10);
    await vi.advanceTimersByTimeAsync(0);
    child.emit('exit', 0);
    const result = await resultP;

    expect(processUtils.terminateOwnedProcessTree).toHaveBeenCalledWith(
      expect.objectContaining({ pid: 88888, expectedStartIdentity: 'sync-id-88888', force: true }),
    );
    expect(result.completed).toBe(false);
  });

  it('proves real platform-branch identity capture succeeds for a live process', async () => {
    const { createRequire } = await import('node:module');
    const nodeRequire = createRequire(import.meta.url);
    const pid = process.pid;
    let identity: string | null = null;
    if (process.platform === 'linux') {
      const fs = nodeRequire('node:fs');
      try {
        const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
        const closeParen = stat.lastIndexOf(')');
        if (closeParen !== -1) {
          const fields = stat.substring(closeParen + 2).split(' ');
          const startTime = parseInt(fields[19] ?? '', 10);
          if (!Number.isNaN(startTime)) identity = String(startTime);
        }
      } catch { /* non-Linux */ }
    } else if (process.platform === 'darwin') {
      const cp = nodeRequire('node:child_process');
      // Same reading as run.cjs: lstart has no zone, so ps runs in UTC and the text is parsed as UTC.
      const result = cp.spawnSync('ps', ['-p', String(pid), '-o', 'lstart='],
        { encoding: 'utf8', timeout: 2000, windowsHide: true, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } });
      if (result.status === 0 && result.stdout) {
        const time = new Date(`${result.stdout.trim()} UTC`).getTime();
        if (!Number.isNaN(time)) identity = `mac:${time}`;
      }
    }
    if (process.platform === 'linux' || process.platform === 'darwin') {
      expect(identity).not.toBeNull();
      expect(typeof identity).toBe('string');
      expect(identity!.length).toBeGreaterThan(0);
    }
  });

  describe('runnerEnvironment()', () => {
    it('passes through OMC_HOME, XDG_STATE_HOME, and XDG_CONFIG_HOME', () => {
      const omcHome = '/custom/omc/home';
      const xdgStateHome = '/custom/state';
      const xdgConfigHome = '/custom/config';
      vi.stubEnv('OMC_HOME', omcHome);
      vi.stubEnv('XDG_STATE_HOME', xdgStateHome);
      vi.stubEnv('XDG_CONFIG_HOME', xdgConfigHome);
      vi.stubEnv('PATH', '/usr/bin');

      const directory = mkdtempSync(join(tmpdir(), 'omc-action-runner-'));
      directories.push(directory);
      const env = runnerEnvironment(context(directory));

      expect(env.OMC_HOME).toBe(omcHome);
      expect(env.XDG_STATE_HOME).toBe(xdgStateHome);
      expect(env.XDG_CONFIG_HOME).toBe(xdgConfigHome);
    });

    it('resolves global state root consistently with parent env using passed-through vars', () => {
      const omcHome = '/custom/omc/home';
      vi.stubEnv('OMC_HOME', omcHome);
      vi.stubEnv('PATH', '/usr/bin');

      const directory = mkdtempSync(join(tmpdir(), 'omc-action-runner-'));
      directories.push(directory);
      const parentRoot = getGlobalOmcStateRoot();
      const env = runnerEnvironment(context(directory));
      const childEnvState = { ...process.env, ...env };
      const childRoot = join(childEnvState.OMC_HOME || '', 'state');

      expect(env.OMC_HOME).toBe(omcHome);
      expect(childRoot).toBe(parentRoot);
    });

    it('passes OMC_TEMP_CLEANUP through, because the foreground cleanup runs in this child and reads it', () => {
      vi.stubEnv('OMC_TEMP_CLEANUP', 'clean');
      vi.stubEnv('PATH', '/usr/bin');

      const directory = mkdtempSync(join(tmpdir(), 'omc-action-runner-'));
      directories.push(directory);

      expect(runnerEnvironment(context(directory)).OMC_TEMP_CLEANUP).toBe('clean');
    });

    it('gives OMC_TEMP_CLEANUP to the foreground cleanup runner and to no other action', () => {
      vi.stubEnv('OMC_TEMP_CLEANUP', 'clean');
      vi.stubEnv('PATH', '/usr/bin');

      const directory = mkdtempSync(join(tmpdir(), 'omc-action-runner-'));
      directories.push(directory);

      for (const name of ['callback', 'notification', 'openclaw', 'spawn-next'] as const) {
        const ctx = context(directory, 'foreground-cleanup');
        ctx.actionName = name;
        ctx.action.payload = {};
        expect(runnerEnvironment(ctx)).not.toHaveProperty('OMC_TEMP_CLEANUP');
      }
      expect(runnerEnvironment(context(directory, 'foreground-cleanup'))).toHaveProperty('OMC_TEMP_CLEANUP', 'clean');
    });

    it('gives OMC_ATTENTION to the foreground cleanup runner and to no other action', () => {
      vi.stubEnv('OMC_ATTENTION', '1');
      vi.stubEnv('PATH', '/usr/bin');

      const directory = mkdtempSync(join(tmpdir(), 'omc-action-runner-'));
      directories.push(directory);

      for (const name of ['callback', 'notification', 'openclaw', 'spawn-next'] as const) {
        const ctx = context(directory, 'foreground-cleanup');
        ctx.actionName = name;
        ctx.action.payload = {};
        expect(runnerEnvironment(ctx)).not.toHaveProperty('OMC_ATTENTION');
      }
      expect(runnerEnvironment(context(directory, 'foreground-cleanup'))).toHaveProperty('OMC_ATTENTION', '1');
    });

    it('gives OMC_TEAM_KILL_PANE_TREE 0 and 1 to the team cleanup runner and to no other action', () => {
      vi.stubEnv('PATH', '/usr/bin');

      const directory = mkdtempSync(join(tmpdir(), 'omc-action-runner-'));
      directories.push(directory);

      for (const value of ['0', '1']) {
        vi.stubEnv('OMC_TEAM_KILL_PANE_TREE', value);
        expect(runnerEnvironment(context(directory, 'team-cleanup'))).toHaveProperty('OMC_TEAM_KILL_PANE_TREE', value);
        for (const name of ['foreground-cleanup', 'wiki-capture', 'python-cleanup', 'reply-cleanup', 'callback', 'notification', 'openclaw', 'spawn-next'] as const) {
          const ctx = context(directory, 'team-cleanup');
          ctx.actionName = name;
          ctx.action.payload = {};
          expect(runnerEnvironment(ctx)).not.toHaveProperty('OMC_TEAM_KILL_PANE_TREE');
        }
      }
    });

    it('gives OMC_RECOVER to the team cleanup runner and to no other action', () => {
      vi.stubEnv('OMC_RECOVER', '1');
      vi.stubEnv('PATH', '/usr/bin');

      const directory = mkdtempSync(join(tmpdir(), 'omc-action-runner-'));
      directories.push(directory);

      expect(runnerEnvironment(context(directory, 'team-cleanup'))).toHaveProperty('OMC_RECOVER', '1');
      for (const name of ['foreground-cleanup', 'wiki-capture', 'python-cleanup', 'reply-cleanup', 'callback', 'notification', 'openclaw', 'spawn-next'] as const) {
        const ctx = context(directory, 'team-cleanup');
        ctx.actionName = name;
        ctx.action.payload = {};
        expect(runnerEnvironment(ctx)).not.toHaveProperty('OMC_RECOVER');
      }
    });

    it('forwards the outbox switch and configured webhook signing secret to notification actions only', () => {
      const configDir = mkdtempSync(join(tmpdir(), 'omc-action-config-outbox-'));
      directories.push(configDir);
      writeFileSync(join(configDir, '.omc-config.json'), JSON.stringify({
        notifications: {
          enabled: true,
          webhook: { enabled: true, url: 'https://example.invalid/hook', secretEnv: 'OMC_TEST_WEBHOOK_SECRET' },
        },
      }));
      vi.stubEnv('CLAUDE_CONFIG_DIR', configDir);
      vi.stubEnv('OMC_NOTIFY_OUTBOX', '1');
      vi.stubEnv('OMC_TEST_WEBHOOK_SECRET', 'top-secret');
      vi.stubEnv('UNRELATED_SECRET', 'not-forwarded');
      const directory = mkdtempSync(join(tmpdir(), 'omc-action-runner-outbox-'));
      directories.push(directory);

      for (const name of ['callback', 'notification'] as const) {
        expect(runnerEnvironment(context(directory, name))).toMatchObject({
          OMC_NOTIFY_OUTBOX: '1',
          OMC_TEST_WEBHOOK_SECRET: 'top-secret',
        });
      }
      for (const name of ['foreground-cleanup', 'openclaw', 'spawn-next'] as const) {
        const ctx = context(directory);
        ctx.actionName = name;
        ctx.action.payload = {};
        const env = runnerEnvironment(ctx);
        expect(env).not.toHaveProperty('OMC_NOTIFY_OUTBOX');
        expect(env).not.toHaveProperty('OMC_TEST_WEBHOOK_SECRET');
      }
      expect(runnerEnvironment(context(directory, 'notification'))).not.toHaveProperty('UNRELATED_SECRET');
    });

    it('drops unrelated env vars that are not in the allow-list', () => {
      vi.stubEnv('UNRELATED_VAR', 'should-not-pass');
      vi.stubEnv('PATH', '/usr/bin');

      const directory = mkdtempSync(join(tmpdir(), 'omc-action-runner-'));
      directories.push(directory);
      const env = runnerEnvironment(context(directory));

      expect(env.UNRELATED_VAR).toBeUndefined();
    });

    it('gives the notification action the chat adapter switch and its settings, and no other action', () => {
      vi.stubEnv('OMC_NTFY', '1');
      vi.stubEnv('OMC_NTFY_TOPIC', 'alerts');
      vi.stubEnv('PATH', '/usr/bin');

      const directory = mkdtempSync(join(tmpdir(), 'omc-action-runner-'));
      directories.push(directory);

      expect(runnerEnvironment(context(directory, 'notification'))).toMatchObject({ OMC_NTFY: '1', OMC_NTFY_TOPIC: 'alerts' });
      expect(runnerEnvironment(context(directory, 'foreground-cleanup')).OMC_NTFY).toBeUndefined();
      expect(runnerEnvironment(context(directory, 'foreground-cleanup')).OMC_NTFY_TOPIC).toBeUndefined();
    });

    it('forwards the presence switches and reading inputs to notification actions only', () => {
      const keys = ['OMC_PRESENCE_GATE', 'OMC_PRESENCE_PROFILE_AWAY', 'TMUX'];
      const saved = keys.map((key) => process.env[key]);
      process.env.OMC_PRESENCE_GATE = '1';
      process.env.OMC_PRESENCE_PROFILE_AWAY = 'tel';
      process.env.TMUX = '/tmp/tmux-1000/default,1,0';
      try {
        const directory = '/tmp/omc-runner-presence';
        const notification = runnerEnvironment({ ...context(directory), actionName: 'notification' });
        expect(notification).toMatchObject({
          OMC_PRESENCE_GATE: '1',
          OMC_PRESENCE_PROFILE_AWAY: 'tel',
          TMUX: '/tmp/tmux-1000/default,1,0',
        });
        expect(runnerEnvironment({ ...context(directory), actionName: 'spawn-next' })).not.toHaveProperty('OMC_PRESENCE_GATE');
      } finally {
        keys.forEach((key, index) => {
          if (saved[index] === undefined) delete process.env[key];
          else process.env[key] = saved[index];
        });
      }
    });
  });
});
