import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { currentProcessStartIdentity, PROCESS_START_PROBE_TIMEOUT_MS } from '../../../team/team-owner-epoch.js';

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const SESSION_START = join(REPO_ROOT, 'scripts', 'session-start.mjs');
const STATUS_SOURCE = pathToFileURL(join(REPO_ROOT, 'src', 'features', 'service', 'status.ts')).href;
const TSX_LOADER = pathToFileURL(createRequire(join(REPO_ROOT, 'package.json')).resolve('tsx/esm')).href;
const HOOK_TIMEOUT_MS = 60_000;
const MINUTE_MS = 60_000;

// The reply listener comes from a stub dist that records each start. The service module is the real source, loaded through tsx.
const REPLY_LISTENER_STUB = `
export async function buildDaemonConfig() {
  return { stub: true };
}
export function startReplyListener() {
  appendFileSync(process.env.REPLY_START_LOG, 'start\\n');
  return { success: true, message: 'ok' };
}
`;
const REPLY_LISTENER_STUB_IMPORTS = "import { appendFileSync } from 'node:fs';\n";

interface Fixture {
  home: string;
  work: string;
  plugin: string;
  stateDir: string;
  startLog: string;
}

function makeFixture(options: { statusModule: boolean }): Fixture {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-svc-reply-start-')));
  const work = join(home, 'work');
  const plugin = join(home, 'plugin');
  mkdirSync(join(work, '.git'), { recursive: true });
  mkdirSync(join(plugin, 'dist', 'notifications'), { recursive: true });
  writeFileSync(join(plugin, 'package.json'), '{"type":"module"}\n');
  writeFileSync(join(plugin, 'dist', 'notifications', 'reply-listener.js'), REPLY_LISTENER_STUB_IMPORTS + REPLY_LISTENER_STUB);
  if (options.statusModule) {
    mkdirSync(join(plugin, 'dist', 'features', 'service'), { recursive: true });
    writeFileSync(join(plugin, 'dist', 'features', 'service', 'status.js'), `export * from ${JSON.stringify(STATUS_SOURCE)};\n`);
  }
  return { home, work, plugin, stateDir: join(home, 'state'), startLog: join(home, 'reply-starts.log') };
}

/** The service record lives in <home>/.omc/services whatever OMC_STATE_DIR says; the hook runs with a different OMC_STATE_DIR. */
function writeServiceState(fixture: Fixture, record: Record<string, unknown> | string): void {
  const dir = join(fixture.home, '.omc', 'services');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'reply-listener.json'), typeof record === 'string' ? record : JSON.stringify(record));
}

function serviceState(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    pid: null,
    start_identity: null,
    started_at: null,
    version: null,
    failures: [],
    last_exit: null,
    last_exit_at: null,
    stopped_at: null,
    gave_up_at: null,
    reason: null,
    ...overrides,
  };
}

/** Runs a session start and returns how many times the hook started the reply listener. */
function sessionStartListenerStarts(fixture: Fixture): number {
  const result = spawnSync(process.execPath, ['--import', TSX_LOADER, SESSION_START], {
    cwd: fixture.work,
    encoding: 'utf8',
    input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'svc-reply-start', cwd: fixture.work, source: 'startup' }),
    env: {
      ...process.env,
      HOME: fixture.home,
      USERPROFILE: fixture.home,
      CLAUDE_PLUGIN_ROOT: fixture.plugin,
      OMC_STATE_DIR: fixture.stateDir,
      OMC_NOTIFY: '0',
      REPLY_START_LOG: fixture.startLog,
    },
  });
  if (result.status !== 0) throw new Error(`session start exited with ${result.status}: ${result.stderr}`);
  return existsSync(fixture.startLog) ? readFileSync(fixture.startLog, 'utf8').split('\n').filter(Boolean).length : 0;
}

/** A pid of a process that has already exited. */
function deadPid(): number {
  const pid = spawnSync(process.execPath, ['-e', '']).pid;
  if (pid === undefined) throw new Error('spawnSync returned no pid');
  return pid;
}

const isoAgo = (ms: number): string => new Date(Date.now() - ms).toISOString();

describe('reply listener start at session start while a service runs the listener', () => {
  it('does not start the listener while the service program is alive', () => {
    const identity = currentProcessStartIdentity(process.pid, PROCESS_START_PROBE_TIMEOUT_MS);
    expect(identity).not.toBeNull();
    const fixture = makeFixture({ statusModule: true });
    try {
      writeServiceState(fixture, serviceState({ pid: process.pid, start_identity: identity, started_at: isoAgo(0) }));
      expect(sessionStartListenerStarts(fixture)).toBe(0);
    } finally {
      rmSync(fixture.home, { recursive: true, force: true });
    }
  }, HOOK_TIMEOUT_MS);

  it('does not start the listener in the gap between a code 75 exit and the next child', () => {
    const fixture = makeFixture({ statusModule: true });
    try {
      writeServiceState(fixture, serviceState({
        pid: deadPid(), start_identity: 'exited-child', last_exit: 75, last_exit_at: isoAgo(3_000),
      }));
      expect(sessionStartListenerStarts(fixture)).toBe(0);
    } finally {
      rmSync(fixture.home, { recursive: true, force: true });
    }
  }, HOOK_TIMEOUT_MS);

  it('starts the listener once, when the service has given up', () => {
    const identity = currentProcessStartIdentity(process.pid, PROCESS_START_PROBE_TIMEOUT_MS);
    const fixture = makeFixture({ statusModule: true });
    try {
      writeServiceState(fixture, serviceState({
        pid: process.pid, start_identity: identity, gave_up_at: isoAgo(0), reason: 'six failures in 15 minutes',
      }));
      expect(sessionStartListenerStarts(fixture)).toBe(1);
    } finally {
      rmSync(fixture.home, { recursive: true, force: true });
    }
  }, HOOK_TIMEOUT_MS);

  it('starts the listener once, when the last service exit is older than a minute', () => {
    const fixture = makeFixture({ statusModule: true });
    try {
      writeServiceState(fixture, serviceState({
        pid: deadPid(), start_identity: 'exited-child', last_exit: 1, last_exit_at: isoAgo(MINUTE_MS + 5_000),
      }));
      expect(sessionStartListenerStarts(fixture)).toBe(1);
    } finally {
      rmSync(fixture.home, { recursive: true, force: true });
    }
  }, HOOK_TIMEOUT_MS);

  it('starts the listener as before when the service record cannot be read', () => {
    const fixture = makeFixture({ statusModule: true });
    try {
      writeServiceState(fixture, '{"pid": ');
      expect(sessionStartListenerStarts(fixture)).toBe(1);
    } finally {
      rmSync(fixture.home, { recursive: true, force: true });
    }
  }, HOOK_TIMEOUT_MS);

  it('starts the listener as before when there is no service record', () => {
    const fixture = makeFixture({ statusModule: true });
    try {
      expect(sessionStartListenerStarts(fixture)).toBe(1);
    } finally {
      rmSync(fixture.home, { recursive: true, force: true });
    }
  }, HOOK_TIMEOUT_MS);

  it('starts the listener as before when the service module cannot be loaded', () => {
    const identity = currentProcessStartIdentity(process.pid, PROCESS_START_PROBE_TIMEOUT_MS);
    const fixture = makeFixture({ statusModule: false });
    try {
      writeServiceState(fixture, serviceState({ pid: process.pid, start_identity: identity, started_at: isoAgo(0) }));
      expect(sessionStartListenerStarts(fixture)).toBe(1);
    } finally {
      rmSync(fixture.home, { recursive: true, force: true });
    }
  }, HOOK_TIMEOUT_MS);
});
