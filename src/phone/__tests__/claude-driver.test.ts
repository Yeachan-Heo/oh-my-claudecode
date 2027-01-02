import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PhoneConfig } from '../config.js';
import { bridgeAccess } from '../drivers/bridge-access.js';
import { settingsPathFor, writeSettings } from '../../../scripts/lib/bg-session.mjs';
import { classifyBlocked, classifyStartFailure, createClaudeDriver, sessionContextKey } from '../drivers/claude.js';
import type { DriverContext } from '../session-driver.js';
import { buildSessionSettings, type BridgeAccess } from '../session-settings.js';

// The gate path is the package's own; a test moves it to see that the saved key follows the settings file.
const gatePath = vi.hoisted(() => ({ moved: undefined as string | undefined }));
vi.mock('../session-settings.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../session-settings.js')>();
  return {
    ...real,
    buildSessionSettings: (ctx: DriverContext, access: BridgeAccess) => {
      const settings = real.buildSessionSettings(ctx, access);
      if (gatePath.moved !== undefined) {
        for (const group of Object.values(settings.hooks).flat()) for (const hook of group.hooks) hook.args[0] = gatePath.moved;
      }
      return settings;
    },
  };
});

// A stand-in for the claude command. Its replies come from state.json in FAKE_DIR; every call is recorded there.
// `agents --json` prints the rows, `logs <id>` prints the log, and a start or a resume prints `backgrounded · <id>`
// (or the reply's output) and exits with the reply's status. A reply with `wait` touches agent-waiting in the bridge dir.
const FAKE = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const file = path.join(process.env.FAKE_DIR, 'state.json');
const state = JSON.parse(fs.readFileSync(file, 'utf8'));
const argv = process.argv.slice(2);
state.calls.push(argv);
const finish = (code) => {
  fs.writeFileSync(file, JSON.stringify(state));
  process.exit(code);
};
if (argv[0] === '--version') {
  console.log(state.version + ' (Claude Code)');
  finish(0);
}
if (argv[0] === 'agents') {
  console.log(JSON.stringify(state.rows));
  finish(0);
}
if (argv[0] === 'logs') {
  console.log(state.logs);
  finish(0);
}
if (argv[0] === 'stop') {
  console.log('stopped');
  finish(0);
}
const resume = argv.includes('--resume');
const reply = resume ? state.resume : state.start;
const output = reply.output !== undefined ? reply.output : reply.id ? 'backgrounded · ' + reply.id : '';
if (!resume && reply.status === 0 && reply.id) {
  const name = argv[argv.indexOf('--name') + 1];
  state.rows.push({ id: reply.id, sessionId: reply.id + '-full', name, state: reply.rowState || 'done' });
}
if (reply.status === 0 && reply.wait) fs.writeFileSync(path.join(state.bridgeDir, 'agent-waiting'), '');
console.log(output);
finish(reply.status);
`;

interface Row {
  id: string;
  sessionId: string;
  name: string;
  state: string;
}

interface Reply {
  status: number;
  output?: string;
  id?: string;
  rowState?: string;
  wait?: boolean;
}

interface FakeState {
  version: string;
  rows: Row[];
  logs: string;
  start: Reply;
  resume: Reply;
  bridgeDir: string;
  calls: string[][];
}

interface Fixture {
  root: string;
  sessionDir: string;
  bridgeDir: string;
  starter: string;
  env: NodeJS.ProcessEnv;
}

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A folder layout like the phone's: phone/session, phone/run/bridge, and a claude config with trust for the session. */
function fixture(trusted = true): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'phone-claude-driver-'));
  roots.push(root);
  const sessionDir = join(root, 'phone', 'session');
  const bridgeDir = join(root, 'phone', 'run', 'bridge');
  const configDir = join(root, 'claude-config');
  mkdirSync(sessionDir, { recursive: true });
  mkdirSync(bridgeDir, { recursive: true });
  mkdirSync(configDir);
  const projects = trusted ? { [realpathSync(sessionDir)]: { hasTrustDialogAccepted: true } } : {};
  writeFileSync(join(configDir, '.claude.json'), JSON.stringify({ projects }));
  const starter = join(root, 'claude');
  writeFileSync(starter, FAKE);
  chmodSync(starter, 0o755);
  const f: Fixture = {
    root,
    sessionDir,
    bridgeDir,
    starter,
    env: { PATH: process.env.PATH, FAKE_DIR: root, CLAUDE_CONFIG_DIR: configDir },
  };
  setFake(f, {});
  return f;
}

function setFake(f: Fixture, patch: Partial<FakeState>): void {
  const state: FakeState = {
    version: '2.1.345',
    rows: [],
    logs: '',
    start: { status: 0, id: 'aaaaaaaa', rowState: 'done', wait: true },
    resume: { status: 0, id: 'cccccccc', wait: true },
    bridgeDir: f.bridgeDir,
    calls: [],
    ...patch,
  };
  writeFileSync(join(f.root, 'state.json'), JSON.stringify(state));
}

function calls(f: Fixture): string[][] {
  return (JSON.parse(readFileSync(join(f.root, 'state.json'), 'utf8')) as FakeState).calls;
}

function row(id: string, name: string, state: string): Row {
  return { id, sessionId: `${id}-full`, name, state };
}

/** The run state of the phone's session, as the driver saves it. */
function recordPath(f: Fixture, name = 'omc-phone'): string {
  return join(f.root, 'phone', 'run', `${name}.json`);
}

function writeRecord(f: Fixture, record: Record<string, unknown>, name = 'omc-phone'): void {
  writeFileSync(recordPath(f, name), JSON.stringify(record));
}

function readRecord(f: Fixture, name = 'omc-phone'): Record<string, unknown> {
  return JSON.parse(readFileSync(recordPath(f, name), 'utf8')) as Record<string, unknown>;
}

/** A record of the phone's session as a start saves it: its settings file exists and its key is the one of ctx. */
function currentRecord(f: Fixture, ctx: DriverContext, id: string): void {
  const access = bridgeAccess(ctx);
  const settingsFile = writeSettings(settingsPathFor({ dir: join(f.root, 'phone', 'run'), name: 'omc-phone' }), buildSessionSettings(ctx, access));
  writeRecord(f, { id, settingsFile, contextKey: sessionContextKey(ctx, access) });
}

type WrittenSettings = {
  model?: string;
  hooks: Record<string, Array<{ hooks: Array<{ args: string[] }> }>>;
  disableAllHooks?: boolean;
  permissions: { allow: string[] };
  env: Record<string, string>;
};

function settingsOf(file: unknown): WrittenSettings {
  return JSON.parse(readFileSync(file as string, 'utf8')) as WrittenSettings;
}

/** The argv of the starts (not the resumes) the fake claude got. */
function startsOf(f: Fixture): string[][] {
  return calls(f).filter((argv) => argv.includes('--bg') && !argv.includes('--resume'));
}

/** The context of the same phone on opus instead of sonnet. */
function opusOf(ctx: DriverContext): DriverContext {
  return { ...ctx, config: { ...CONFIG, session: { ...CONFIG.session, model: 'opus' } } };
}

/** The context of the same phone with another effort: the effort is the only change. */
function effortOf(ctx: DriverContext, effort: string): DriverContext {
  return { ...ctx, config: { ...CONFIG, session: { ...CONFIG.session, effort } } };
}

/** The session of the phone has finished its turn (row done, no fresh marker); the next call asks for `next`. */
function finishedThen(f: Fixture, next: DriverContext) {
  rmSync(join(f.bridgeDir, 'agent-waiting'), { force: true });
  setFake(f, {
    rows: [row('aaaaaaaa', 'omc-phone', 'done')],
    calls: calls(f),
    start: { status: 0, id: 'dddddddd', rowState: 'done', wait: true },
  });
  return driverOf(f).ensureWaiting(next, WAITS);
}

/** A session replaced once: one stop of the phone's session, one new start, and no resume. */
function expectReplaced(f: Fixture): void {
  expect(calls(f).filter((argv) => argv[0] === 'stop')).toEqual([['stop', 'aaaaaaaa']]);
  expect(startsOf(f)).toHaveLength(2);
  expect(calls(f).some((argv) => argv.includes('--resume'))).toBe(false);
}

const CONFIG: PhoneConfig = {
  accountId: '',
  from: '',
  ownerNumber: '',
  fishVoiceId: '',
  language: 'pl-PL',
  livekitUrl: '',
  livekitSipUri: '',
  port: 8092,
  missedCallPort: 8093,
  model: 'agent',
  session: { model: 'sonnet', effort: 'medium' },
  directories: [],
  keywords: [],
  pronunciation: {},
  storeText: true,
  missedCall: false,
  incomingCall: false,
  callNote: false,
};

function ctxOf(f: Fixture, sessionName = 'omc-phone'): DriverContext {
  return {
    sessionName,
    sessionDir: f.sessionDir,
    bridgeDir: f.bridgeDir,
    bridgeCommand: join(f.root, 'phone', 'bin', 'omc-phone-bridge'),
    config: CONFIG,
    env: f.env,
    purpose: 'call',
  };
}

function driverOf(f: Fixture) {
  return createClaudeDriver({ starter: f.starter, access: bridgeAccess, managedRoot: join(f.root, 'managed') });
}

/** Short waits: the driver's logic is the same, only the time it waits is smaller. */
const WAITS = { liveMs: 300, startMs: 300 };

describe('ensureWaiting', () => {
  it('is ready at once when a live session has a fresh agent-waiting, and does not wake it', async () => {
    const f = fixture();
    const ctx = ctxOf(f);
    setFake(f, { rows: [row('aaaaaaaa', 'omc-phone', 'done')] });
    currentRecord(f, ctx, 'aaaaaaaa');
    writeFileSync(join(f.bridgeDir, 'agent-waiting'), '');
    expect(await driverOf(f).ensureWaiting(ctx, WAITS)).toEqual({ ok: true });
    expect(calls(f).some((argv) => argv.includes('--bg'))).toBe(false);
  });

  it('wakes a finished session through its newest copy and keeps the copy the wake gives', async () => {
    const f = fixture();
    const ctx = ctxOf(f);
    setFake(f, { rows: [row('aaaaaaaa', 'omc-phone', 'done'), row('bbbbbbbb', 'omc-phone', 'done')] });
    currentRecord(f, ctx, 'bbbbbbbb');
    expect(await driverOf(f).ensureWaiting(ctx, WAITS)).toEqual({ ok: true });
    const resume = calls(f).find((argv) => argv.includes('--resume')) ?? [];
    expect(resume[resume.indexOf('--resume') + 1]).toBe('bbbbbbbb-full');
    expect(readRecord(f).id).toBe('cccccccc');
  });

  it('gives busy after the live window, and marks the call incoming, when the session is working', async () => {
    const f = fixture();
    const ctx = ctxOf(f);
    setFake(f, { rows: [row('aaaaaaaa', 'omc-phone', 'working')] });
    currentRecord(f, ctx, 'aaaaaaaa');
    const began = Date.now();
    expect(await driverOf(f).ensureWaiting(ctx, WAITS)).toMatchObject({ ok: false, reason: 'busy' });
    expect(existsSync(join(f.bridgeDir, 'incoming'))).toBe(true);
    expect(Date.now() - began).toBeGreaterThanOrEqual(WAITS.liveMs - 10);
  });

  it('gives limit at once for a blocked session whose log names a usage limit', async () => {
    const f = fixture();
    const ctx = ctxOf(f);
    setFake(f, { rows: [row('aaaaaaaa', 'omc-phone', 'blocked')], logs: 'Error: usage limit reached' });
    currentRecord(f, ctx, 'aaaaaaaa');
    expect(await driverOf(f).ensureWaiting(ctx, WAITS)).toMatchObject({ ok: false, reason: 'limit' });
    expect(calls(f)).toContainEqual(['logs', 'aaaaaaaa']);
  });

  it('gives blocked for a blocked session whose log names no limit', async () => {
    const f = fixture();
    const ctx = ctxOf(f);
    setFake(f, { rows: [row('aaaaaaaa', 'omc-phone', 'blocked')], logs: 'waiting for a permission answer' });
    currentRecord(f, ctx, 'aaaaaaaa');
    expect(await driverOf(f).ensureWaiting(ctx, WAITS)).toMatchObject({ ok: false, reason: 'blocked' });
  });

  it('finds a limit that shows after the start, before the start window is over', async () => {
    const f = fixture();
    const ctx = ctxOf(f);
    setFake(f, { start: { status: 0, id: 'dddddddd', rowState: 'blocked' }, logs: 'usage limit reached' });
    const began = Date.now();
    expect(await driverOf(f).ensureWaiting(ctx, { liveMs: 300, startMs: 10_000 })).toMatchObject({
      ok: false,
      reason: 'limit',
    });
    expect(Date.now() - began).toBeLessThan(5_000);
    expect(readRecord(f).id).toBe('dddddddd');
  });

  it('gives start_failed when a new session does not wait in time', async () => {
    const f = fixture();
    const ctx = ctxOf(f);
    setFake(f, { start: { status: 0, id: 'eeeeeeee', rowState: 'done' } });
    expect(await driverOf(f).ensureWaiting(ctx, WAITS)).toMatchObject({ ok: false, reason: 'start_failed' });
  });

  it('gives untrusted for exit 1 with the trust text at the start', async () => {
    const f = fixture();
    const ctx = ctxOf(f);
    setFake(f, { start: { status: 1, output: 'Workspace not trusted' } });
    expect(await driverOf(f).ensureWaiting(ctx, WAITS)).toMatchObject({ ok: false, reason: 'untrusted' });
  });

  it('gives untrusted before any start when the folder is not trusted', async () => {
    const f = fixture(false);
    const ctx = ctxOf(f);
    expect(await driverOf(f).ensureWaiting(ctx, WAITS)).toMatchObject({ ok: false, reason: 'untrusted' });
    expect(calls(f).some((argv) => argv.includes('--bg'))).toBe(false);
  });

  it('gives claude_too_old below Claude Code 2.1.345 and starts nothing', async () => {
    const f = fixture();
    const ctx = ctxOf(f);
    setFake(f, { version: '2.1.344' });
    expect(await driverOf(f).ensureWaiting(ctx, WAITS)).toMatchObject({ ok: false, reason: 'claude_too_old' });
    expect(calls(f).some((argv) => argv.includes('--bg'))).toBe(false);
  });

  it('gives start_failed when the start prints no session id', async () => {
    const f = fixture();
    const ctx = ctxOf(f);
    setFake(f, { start: { status: 0, output: 'started without an id' } });
    expect(await driverOf(f).ensureWaiting(ctx, WAITS)).toMatchObject({ ok: false, reason: 'start_failed' });
  });
});

describe('stop', () => {
  it('stops only the session of the phone, not other sessions on the host', async () => {
    const f = fixture();
    const ctx = ctxOf(f);
    setFake(f, {
      rows: [row('aaaaaaaa', 'omc-phone', 'done'), row('eeeeeeee', 'other-session', 'done'), row('ffffffff', 'omc-phone-try', 'done')],
    });
    writeRecord(f, { id: 'aaaaaaaa' });
    await driverOf(f).stop(ctx);
    expect(calls(f).filter((argv) => argv[0] === 'stop')).toEqual([['stop', 'aaaaaaaa']]);
    expect(readRecord(f).id).toBeUndefined();
  });
});

describe('settings of a start and of a wake', () => {
  it('gives a start its settings file, with the gate hooks and disableAllHooks false', async () => {
    const f = fixture();
    const ctx = ctxOf(f);
    expect(await driverOf(f).ensureWaiting(ctx, WAITS)).toEqual({ ok: true });
    const file = readRecord(f).settingsFile;
    const start = startsOf(f)[0] ?? [];
    expect(start[start.indexOf('--settings') + 1]).toBe(file);
    const written = settingsOf(file);
    expect(written.hooks.PreToolUse).toBeDefined();
    expect(written.hooks.PostToolUse).toBeDefined();
    expect(written.disableAllHooks).toBe(false);
  });

  it('wakes a session whose settings are the same, through the same settings file, and starts nothing new', async () => {
    const f = fixture();
    const ctx = ctxOf(f);
    expect(await driverOf(f).ensureWaiting(ctx, WAITS)).toEqual({ ok: true });
    const file = readRecord(f).settingsFile;
    expect(await finishedThen(f, ctx)).toEqual({ ok: true });
    const resume = calls(f).find((argv) => argv.includes('--resume')) ?? [];
    expect(resume[resume.indexOf('--settings') + 1]).toBe(file);
    expect(startsOf(f)).toHaveLength(1);
  });

  it('replaces the session once when the model changed: one stop and one new start, with the new model', async () => {
    const f = fixture();
    const ctx = ctxOf(f);
    expect(await driverOf(f).ensureWaiting(ctx, WAITS)).toEqual({ ok: true });
    expect(await finishedThen(f, opusOf(ctx))).toEqual({ ok: true });
    expectReplaced(f);
    expect(settingsOf(readRecord(f).settingsFile).model).toBe('opus');
  });

  it('replaces the session once when only the effort changed: one stop, one new start, with the new effort', async () => {
    const f = fixture();
    const ctx = ctxOf(f);
    expect(await driverOf(f).ensureWaiting(ctx, WAITS)).toEqual({ ok: true });
    const high = effortOf(ctx, 'high');
    expect(sessionContextKey(high, bridgeAccess(high))).not.toBe(sessionContextKey(ctx, bridgeAccess(ctx)));
    expect(await finishedThen(f, high)).toEqual({ ok: true });
    expectReplaced(f);
    const start = startsOf(f)[1] ?? [];
    expect(start[start.indexOf('--effort') + 1]).toBe('high');
  });

  it('replaces the session once when the gate moved: one stop and one new start, with the new gate path', async () => {
    const f = fixture();
    const ctx = ctxOf(f);
    expect(await driverOf(f).ensureWaiting(ctx, WAITS)).toEqual({ ok: true });
    const moved = join(f.root, 'moved', 'phone-gate.mjs');
    gatePath.moved = moved;
    try {
      expect(await finishedThen(f, ctx)).toEqual({ ok: true });
    } finally {
      gatePath.moved = undefined;
    }
    expectReplaced(f);
    expect(settingsOf(readRecord(f).settingsFile).hooks.PreToolUse?.[0]?.hooks[0]?.args[0]).toBe(moved);
  });

  it('removes the settings file of the session it replaces, once the new session has started', async () => {
    const f = fixture();
    const ctx = ctxOf(f);
    expect(await driverOf(f).ensureWaiting(ctx, WAITS)).toEqual({ ok: true });
    const before = readRecord(f).settingsFile as string;
    expect(await finishedThen(f, opusOf(ctx))).toEqual({ ok: true });
    expectReplaced(f);
    expect(existsSync(before)).toBe(false);
    expect(existsSync(readRecord(f).settingsFile as string)).toBe(true);
  });

  it('replaces the session once when its settings file is gone: one stop and one new start', async () => {
    const f = fixture();
    const ctx = ctxOf(f);
    expect(await driverOf(f).ensureWaiting(ctx, WAITS)).toEqual({ ok: true });
    rmSync(readRecord(f).settingsFile as string);
    expect(await finishedThen(f, ctx)).toEqual({ ok: true });
    expectReplaced(f);
  });

  it('leaves the session alone while a call runs, even when its settings are out of date', async () => {
    const f = fixture();
    const ctx = ctxOf(f);
    expect(await driverOf(f).ensureWaiting(ctx, WAITS)).toEqual({ ok: true });
    writeFileSync(join(f.bridgeDir, 'call'), String(process.pid));
    expect(await finishedThen(f, opusOf(ctx))).toEqual({ ok: true });
    expect(calls(f).some((argv) => argv[0] === 'stop')).toBe(false);
    expect(startsOf(f)).toHaveLength(1);
    expect(calls(f).some((argv) => argv.includes('--resume'))).toBe(true);
    expect(readRecord(f).id).toBe('cccccccc');
  });

  it('leaves the session alone while an incoming call runs, even when its settings are out of date', async () => {
    const f = fixture();
    const ctx = ctxOf(f);
    expect(await driverOf(f).ensureWaiting(ctx, WAITS)).toEqual({ ok: true });
    writeFileSync(join(f.bridgeDir, 'incoming-call'), String(process.pid));
    expect(await finishedThen(f, opusOf(ctx))).toEqual({ ok: true });
    expect(calls(f).some((argv) => argv[0] === 'stop')).toBe(false);
    expect(startsOf(f)).toHaveLength(1);
    expect(calls(f).some((argv) => argv.includes('--resume'))).toBe(true);
    expect(readRecord(f).id).toBe('cccccccc');
  });

  it('starts no session when the resume fails while an incoming call runs, and stops none', async () => {
    const f = fixture();
    const ctx = ctxOf(f);
    currentRecord(f, ctx, 'aaaaaaaa');
    writeFileSync(join(f.bridgeDir, 'incoming-call'), String(process.pid));
    setFake(f, {
      rows: [row('aaaaaaaa', 'omc-phone', 'done')],
      resume: { status: 1, output: 'no such session' },
      start: { status: 0, id: 'dddddddd', rowState: 'done', wait: true },
    });
    expect(await driverOf(f).ensureWaiting(ctx, WAITS)).toMatchObject({ ok: false, reason: 'start_failed' });
    expect(calls(f).some((argv) => argv[0] === 'stop')).toBe(false);
    expect(startsOf(f)).toHaveLength(0);
  });

  it('starts one new session when the resume of the saved session fails', async () => {
    const f = fixture();
    const ctx = ctxOf(f);
    expect(await driverOf(f).ensureWaiting(ctx, WAITS)).toEqual({ ok: true });
    rmSync(join(f.bridgeDir, 'agent-waiting'), { force: true });
    setFake(f, {
      rows: [row('aaaaaaaa', 'omc-phone', 'done')],
      calls: calls(f),
      resume: { status: 1, output: 'no such session' },
      start: { status: 0, id: 'dddddddd', rowState: 'done', wait: true },
    });
    expect(await driverOf(f).ensureWaiting(ctx, WAITS)).toEqual({ ok: true });
    expect(calls(f).filter((argv) => argv.includes('--resume'))).toHaveLength(1);
    expect(startsOf(f)).toHaveLength(2);
    expect(readRecord(f).id).toBe('dddddddd');
  });

  it('stops the session of the phone before a new one starts when the resume fails, so two sessions never wait on one bridge', async () => {
    const f = fixture();
    const ctx = ctxOf(f);
    currentRecord(f, ctx, 'aaaaaaaa');
    setFake(f, {
      rows: [row('aaaaaaaa', 'omc-phone', 'done')],
      resume: { status: 1, output: 'no such session' },
      start: { status: 0, id: 'dddddddd', rowState: 'done', wait: true },
    });
    expect(await driverOf(f).ensureWaiting(ctx, WAITS)).toEqual({ ok: true });
    const steps = calls(f)
      .filter((argv) => argv[0] === 'stop' || argv.includes('--bg'))
      .map((argv) => (argv[0] === 'stop' ? 'stop' : argv.includes('--resume') ? 'resume' : 'start'));
    expect(steps).toEqual(['resume', 'stop', 'start']);
  });

  it('replaces an outdated session that waits: its row is working and its marker is fresh; one stop, one start, and not ready on the old marker', async () => {
    const f = fixture();
    const ctx = ctxOf(f);
    setFake(f, {
      rows: [row('aaaaaaaa', 'omc-phone', 'working')],
      start: { status: 0, id: 'dddddddd', rowState: 'done', wait: false },
    });
    currentRecord(f, ctx, 'aaaaaaaa');
    writeFileSync(join(f.bridgeDir, 'agent-waiting'), '');
    expect(await driverOf(f).ensureWaiting(opusOf(ctx), WAITS)).toMatchObject({ ok: false, reason: 'start_failed' });
    expect(calls(f).filter((argv) => argv[0] === 'stop')).toEqual([['stop', 'aaaaaaaa']]);
    expect(startsOf(f)).toHaveLength(1);
  });

  it('is ready once the new session writes its own marker, after the old session of the same model was replaced', async () => {
    const f = fixture();
    const ctx = ctxOf(f);
    setFake(f, {
      rows: [row('aaaaaaaa', 'omc-phone', 'working')],
      start: { status: 0, id: 'dddddddd', rowState: 'done', wait: true },
    });
    currentRecord(f, ctx, 'aaaaaaaa');
    writeFileSync(join(f.bridgeDir, 'agent-waiting'), '');
    expect(await driverOf(f).ensureWaiting(opusOf(ctx), WAITS)).toEqual({ ok: true });
    expect(calls(f).filter((argv) => argv[0] === 'stop')).toEqual([['stop', 'aaaaaaaa']]);
    expect(startsOf(f)).toHaveLength(1);
  });
});

describe('managed settings and the user settings', () => {
  it.each(['disableAllHooks', 'allowManagedHooksOnly'])(
    'refuses to start while managed settings set %s, and names that setting and its file',
    async (key) => {
      const f = fixture();
      const ctx = ctxOf(f);
      const managed = join(f.root, 'managed', 'managed-settings.json');
      mkdirSync(join(f.root, 'managed'));
      writeFileSync(managed, JSON.stringify({ [key]: true }));
      const result = await driverOf(f).ensureWaiting(ctx, WAITS);
      expect(result).toMatchObject({ ok: false, reason: 'start_failed' });
      expect(result.ok ? '' : result.hint).toContain(key);
      expect(result.ok ? '' : result.hint).toContain(managed);
      expect(startsOf(f)).toHaveLength(0);
    },
  );

  it('writes disableAllHooks false, so a user setting of true does not switch the gate off', async () => {
    const f = fixture();
    const ctx = ctxOf(f);
    writeFileSync(join(f.root, 'claude-config', 'settings.json'), JSON.stringify({ disableAllHooks: true }));
    expect(await driverOf(f).ensureWaiting(ctx, WAITS)).toEqual({ ok: true });
    expect(settingsOf(readRecord(f).settingsFile).disableAllHooks).toBe(false);
  });

  it('starts although the user settings.json is broken: the managed check reads the managed files only', async () => {
    const f = fixture();
    const ctx = ctxOf(f);
    writeFileSync(join(f.root, 'claude-config', 'settings.json'), '{ not json');
    expect(await driverOf(f).ensureWaiting(ctx, WAITS)).toEqual({ ok: true });
    expect(startsOf(f)).toHaveLength(1);
  });
});

describe('prepare', () => {
  it('writes the instruction and saves no state; a start then gets the settings, and no launcher', async () => {
    const f = fixture();
    const ctx = ctxOf(f);
    const access = bridgeAccess(ctx);
    await driverOf(f).prepare(ctx);
    expect(readFileSync(join(f.sessionDir, 'CLAUDE.md'), 'utf8')).toContain(access.howTo);
    expect(existsSync(recordPath(f))).toBe(false);
    expect(existsSync(ctx.bridgeCommand)).toBe(false);
    expect(await driverOf(f).ensureWaiting(ctx, WAITS)).toEqual({ ok: true });
    const settings = settingsOf(readRecord(f).settingsFile);
    expect(settings.permissions.allow).toEqual(access.allow);
    expect(settings.env.DISABLE_OMC).toBe('1');
    expect(settings.env.OPENAI_API_KEY).toBe('');
  });

  it('writes no settings file: the run folder holds only the bridge folder after a prepare', async () => {
    const f = fixture();
    await driverOf(f).prepare(ctxOf(f));
    expect(readdirSync(join(f.root, 'phone', 'run'))).toEqual(['bridge']);
  });
});

describe('prepare with an access function', () => {
  it('asks the access for the context it prepares the session with, and writes the files it names', async () => {
    const f = fixture();
    const ctx = ctxOf(f);
    const access = vi.fn((c: DriverContext) => ({ ...bridgeAccess(c), files: { 'probe.txt': 'from the access' } }));
    await createClaudeDriver({ starter: f.starter, access }).prepare(ctx);
    expect(access).toHaveBeenCalledWith(ctx);
    expect(readFileSync(join(f.sessionDir, 'probe.txt'), 'utf8')).toBe('from the access');
  });
});

describe('bridgeAccess', () => {
  it('gives four rules for the launcher, no environment of its own and no file', () => {
    const f = fixture();
    const ctx = ctxOf(f);
    const access = bridgeAccess(ctx);
    expect(access.allow).toEqual(['wait', 'say', 'answer', 'later'].map((name) => `Bash(${ctx.bridgeCommand} ${name} *)`));
    expect(access.env).toEqual({});
    expect(access.files).toEqual({});
  });

  it('writes a launcher path with a space the same quoted way in the rules, the instruction and the wait prompt', async () => {
    const f = fixture();
    const ctx = { ...ctxOf(f), bridgeCommand: join(f.root, 'phone bin', "it's", 'omc-phone-bridge') };
    const quoted = `'${join(f.root, 'phone bin', "it'\\''s", 'omc-phone-bridge')}'`;
    const access = bridgeAccess(ctx);
    expect(access.allow).toEqual(['wait', 'say', 'answer', 'later'].map((name) => `Bash(${quoted} ${name} *)`));
    expect(access.howTo).toContain(quoted);
    setFake(f, { start: { status: 0, id: 'aaaaaaaa', rowState: 'done', wait: true } });
    expect(await driverOf(f).ensureWaiting(ctx, WAITS)).toMatchObject({ ok: true });
    expect(calls(f).find((argv) => argv.includes('--bg'))).toContain(`Return to the phone line and run ${quoted} wait.`);
  });

  it('tells the session the four commands with the launcher path', () => {
    const f = fixture();
    const ctx = ctxOf(f);
    const { howTo } = bridgeAccess(ctx);
    expect(howTo).toContain(ctx.bridgeCommand);
    for (const name of ['wait', 'answer', 'say', 'later']) expect(howTo).toContain(` ${name}`);
  });
});

describe('classifiers', () => {
  it.each([
    ['trust text with exit 1', 'Workspace not trusted', 1, 'untrusted'],
    ['trust text with another exit', 'Workspace not trusted', 2, 'start_failed'],
    ['exit 1 without the trust text', 'boom', 1, 'start_failed'],
    ['no exit status (spawn error)', 'Workspace not trusted', null, 'start_failed'],
  ] as const)('classifies a start failure: %s', (_, output, status, expected) => {
    expect(classifyStartFailure(output, status)).toBe(expected);
  });

  it.each([
    ['usage limit reached', 'limit'],
    ['Rate limit hit', 'limit'],
    ['session stopped by the host', 'blocked'],
    ['', 'blocked'],
  ] as const)('classifies a blocked log: %j', (log, expected) => {
    expect(classifyBlocked(log)).toBe(expected);
  });
});
