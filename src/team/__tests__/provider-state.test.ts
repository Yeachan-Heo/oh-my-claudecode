import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  PROVIDER_STATE_STALE_MS,
  readProviderState,
  reconcileWithPane,
  writeProviderStateSync,
  type ProviderStateRecord,
} from '../provider-state.js';
import { paneHasChoiceDialog } from '../pane-readiness.js';
import { absPath, TeamPaths } from '../state-paths.js';

const TEAM = 'alpha-team';
const WORKER = 'worker-1';
const ATTEMPT = 'attempt-a';
const NOW = Date.parse('2026-12-31T06:00:00.000Z');

let cwd = '';
let restoreEnv: (() => void) | undefined;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  cwd = await mkdtemp(join(tmpdir(), 'omc-provider-state-'));
  const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, OMC_STATE_DIR: process.env.OMC_STATE_DIR };
  process.env.HOME = cwd;
  process.env.USERPROFILE = cwd;
  delete process.env.OMC_STATE_DIR;
  restoreEnv = () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
});

afterEach(async () => {
  vi.useRealTimers();
  restoreEnv?.();
  await rm(cwd, { recursive: true, force: true });
});

function iso(offsetMs: number): string {
  return new Date(NOW + offsetMs).toISOString();
}

function record(overrides: Partial<ProviderStateRecord> = {}): ProviderStateRecord {
  return {
    schema_version: 1,
    provider: 'codex',
    source: 'hook',
    launch_attempt_id: ATTEMPT,
    state: 'working',
    updated_at: iso(0),
    ...overrides,
  };
}

function statePath(): string {
  return absPath(cwd, TeamPaths.providerState(TEAM, WORKER));
}

async function writeRaw(text: string): Promise<void> {
  await mkdir(dirname(statePath()), { recursive: true });
  await writeFile(statePath(), text);
}

// A JSON document of exactly `bytes` bytes, padded through turn_id.
function sizedJson(bytes: number): string {
  const empty = JSON.stringify(record({ turn_id: '' }));
  return JSON.stringify(record({ turn_id: 'x'.repeat(bytes - Buffer.byteLength(empty)) }));
}

const MTIME = NOW - 5 * 60_000;

function rolloutPath(): string {
  return join(cwd, 'sessions', 'rollout-2026-12-31T05-00-00-session-1.jsonl');
}

/** Writes the rollout and dates its file five minutes back, so the file's mtime is fixed and never ahead of NOW. */
async function writeRollout(lines: string[]): Promise<void> {
  await mkdir(dirname(rolloutPath()), { recursive: true });
  await writeFile(rolloutPath(), `${lines.join('\n')}\n`);
  await utimes(rolloutPath(), new Date(MTIME), new Date(MTIME));
}

/** One rollout line: an event_msg record stamped `offsetMs` from NOW. */
function eventLine(offsetMs: number, payload: Record<string, unknown>): string {
  return JSON.stringify({ timestamp: iso(offsetMs), type: 'event_msg', payload });
}

/** Seventeen records of about 64 KiB, which together push every earlier record out of the last 1 MiB. */
function bulkLines(offsetMs: number): string[] {
  const payload = { text: 'x'.repeat(64 * 1024) };
  return Array.from({ length: 17 }, () => JSON.stringify({ timestamp: iso(offsetMs), type: 'response_item', payload }));
}

/** The worker's recorded conversation, pointing at the rollout unless overridden. */
async function writeConversation(overrides: Record<string, unknown> = {}): Promise<void> {
  const file = absPath(cwd, `${TeamPaths.workerDir(TEAM, WORKER)}/provider-session.json`);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({
    schema_version: 1,
    provider: 'codex',
    session_id: 'session-1',
    transcript_path: rolloutPath(),
    cwd,
    launch_attempt_id: ATTEMPT,
    host_pid: null,
    source: 'hook',
    recorded_at: iso(0),
    ...overrides,
  }));
}

describe('TeamPaths.providerState', () => {
  it('points at provider-state.json inside the worker directory', () => {
    expect(TeamPaths.providerState(TEAM, WORKER)).toBe(
      '.omc/state/team/alpha-team/workers/worker-1/provider-state.json',
    );
  });
});

describe('readProviderState', () => {
  it('returns the record a writer stored for the same launch attempt', async () => {
    const stored = record({
      state: 'waiting',
      reason: 'permission',
      turn_id: 'turn-1',
      session_id: 'session-1',
      transcript_path: '/tmp/rollout.jsonl',
    });
    writeProviderStateSync(statePath(), stored);

    await expect(readProviderState(TEAM, WORKER, cwd, ATTEMPT)).resolves.toEqual(stored);
  });

  it('returns null when no file exists yet', async () => {
    await expect(readProviderState(TEAM, WORKER, cwd, ATTEMPT)).resolves.toBeNull();
  });

  it('returns null for broken JSON and leaves the file as it was', async () => {
    const broken = '{"schema_version": 1, "state":';
    await writeRaw(broken);

    await expect(readProviderState(TEAM, WORKER, cwd, ATTEMPT)).resolves.toBeNull();
    await expect(readFile(statePath(), 'utf8')).resolves.toBe(broken);
  });

  it('accepts a file of exactly 16 KiB and refuses one byte more', async () => {
    await writeRaw(sizedJson(16 * 1024));
    await expect(readProviderState(TEAM, WORKER, cwd, ATTEMPT)).resolves.not.toBeNull();

    await writeRaw(sizedJson(16 * 1024 + 1));
    await expect(readProviderState(TEAM, WORKER, cwd, ATTEMPT)).resolves.toBeNull();
  });

  it('returns null for an unknown state', async () => {
    await writeRaw(JSON.stringify(record({ state: 'paused' as ProviderStateRecord['state'] })));

    await expect(readProviderState(TEAM, WORKER, cwd, ATTEMPT)).resolves.toBeNull();
  });

  it('returns null for an unparseable updated_at', async () => {
    await writeRaw(JSON.stringify(record({ updated_at: 'not-a-date' })));

    await expect(readProviderState(TEAM, WORKER, cwd, ATTEMPT)).resolves.toBeNull();
  });

  it('accepts updated_at exactly 60 s ahead and refuses one millisecond more', async () => {
    await writeRaw(JSON.stringify(record({ updated_at: iso(60_000) })));
    await expect(readProviderState(TEAM, WORKER, cwd, ATTEMPT)).resolves.not.toBeNull();

    await writeRaw(JSON.stringify(record({ updated_at: iso(60_001) })));
    await expect(readProviderState(TEAM, WORKER, cwd, ATTEMPT)).resolves.toBeNull();
  });

  it('returns null when the caller has no launch attempt id', async () => {
    await writeRaw(JSON.stringify(record()));

    await expect(readProviderState(TEAM, WORKER, cwd, undefined)).resolves.toBeNull();
  });

  it('returns null when the record belongs to another launch attempt', async () => {
    await writeRaw(JSON.stringify(record({ launch_attempt_id: 'attempt-b' })));

    await expect(readProviderState(TEAM, WORKER, cwd, ATTEMPT)).resolves.toBeNull();
  });

  it('returns null when the record has no launch attempt id', async () => {
    const { launch_attempt_id: _drop, ...withoutAttempt } = record();
    await writeRaw(JSON.stringify(withoutAttempt));

    await expect(readProviderState(TEAM, WORKER, cwd, ATTEMPT)).resolves.toBeNull();
  });

  it('returns null for an unknown source or schema version', async () => {
    await writeRaw(JSON.stringify(record({ source: 'telepathy' as ProviderStateRecord['source'] })));
    await expect(readProviderState(TEAM, WORKER, cwd, ATTEMPT)).resolves.toBeNull();

    await writeRaw(JSON.stringify({ ...record(), schema_version: 2 }));
    await expect(readProviderState(TEAM, WORKER, cwd, ATTEMPT)).resolves.toBeNull();
  });

  it('drops a malformed reason and keeps the rest of the record', async () => {
    const stored = record({ state: 'waiting', turn_id: 'turn-1' });
    await writeRaw(JSON.stringify({ ...stored, reason: 'Not A Reason' }));

    const result = await readProviderState(TEAM, WORKER, cwd, ATTEMPT);

    expect(result).toStrictEqual(stored);
    expect(result).not.toHaveProperty('reason');
  });
});

describe('readProviderState with the Codex rollout of the conversation', () => {
  it('reads a started turn as working, from the rollout alone', async () => {
    await writeRollout([eventLine(0, { type: 'task_started', turn_id: 't1' })]);
    await writeConversation();

    await expect(readProviderState(TEAM, WORKER, cwd, ATTEMPT)).resolves.toStrictEqual({
      schema_version: 1,
      provider: 'codex',
      source: 'rollout',
      launch_attempt_id: ATTEMPT,
      state: 'working',
      turn_id: 't1',
      updated_at: iso(0),
      transcript_path: rolloutPath(),
    });
  });

  it('reads a completed turn as idle', async () => {
    await writeRollout([
      eventLine(0, { type: 'task_started', turn_id: 't1' }),
      eventLine(1000, { type: 'task_complete', turn_id: 't1' }),
    ]);
    await writeConversation();

    await expect(readProviderState(TEAM, WORKER, cwd, ATTEMPT)).resolves.toMatchObject({
      source: 'rollout',
      state: 'idle',
      turn_id: 't1',
      updated_at: iso(1000),
    });
  });

  it('reads a turn that ends with an error as failed, with the named reason', async () => {
    await writeRollout([
      eventLine(0, { type: 'task_started', turn_id: 't1' }),
      eventLine(1000, { type: 'task_complete', turn_id: 't1', error: { codex_error_info: 'usage_limit_exceeded' } }),
    ]);
    await writeConversation();

    await expect(readProviderState(TEAM, WORKER, cwd, ATTEMPT)).resolves.toMatchObject({
      source: 'rollout',
      state: 'failed',
      reason: 'usage_limit_exceeded',
      turn_id: 't1',
    });
  });

  it('names a failed turn after the key of its error object, and falls back to provider_error', async () => {
    await writeRollout([eventLine(0, { type: 'task_complete', turn_id: 't1', error: { codex_error_info: { usage_limit_exceeded: {} } } })]);
    await writeConversation();
    await expect(readProviderState(TEAM, WORKER, cwd, ATTEMPT)).resolves.toMatchObject({
      state: 'failed',
      reason: 'usage_limit_exceeded',
    });

    await writeRollout([eventLine(0, { type: 'task_complete', turn_id: 't1', error: { codex_error_info: 'Not A Reason' } })]);
    await expect(readProviderState(TEAM, WORKER, cwd, ATTEMPT)).resolves.toMatchObject({
      state: 'failed',
      reason: 'provider_error',
    });
  });

  it('reads an interrupted turn as idle with reason interrupted', async () => {
    await writeRollout([
      eventLine(0, { type: 'task_started', turn_id: 't1' }),
      eventLine(1000, { type: 'turn_aborted', turn_id: 't1', reason: 'interrupted' }),
    ]);
    await writeConversation();

    await expect(readProviderState(TEAM, WORKER, cwd, ATTEMPT)).resolves.toMatchObject({
      state: 'idle',
      reason: 'interrupted',
      turn_id: 't1',
    });
  });

  it('reads a turn of more than 1 MiB of later records as working, without a turn id', async () => {
    await writeRollout([eventLine(0, { type: 'task_started', turn_id: 't1' }), ...bulkLines(500)]);
    await writeConversation();

    await expect(readProviderState(TEAM, WORKER, cwd, ATTEMPT)).resolves.toStrictEqual({
      schema_version: 1,
      provider: 'codex',
      source: 'rollout',
      launch_attempt_id: ATTEMPT,
      state: 'working',
      updated_at: iso(500),
      transcript_path: rolloutPath(),
    });
  });

  it('reads the error that ends a turn started before the last 1 MiB as failed, with that turn id', async () => {
    await writeRollout([
      eventLine(0, { type: 'task_started', turn_id: 't1' }),
      ...bulkLines(500),
      eventLine(1000, { type: 'task_complete', turn_id: 't1', error: { codex_error_info: 'usage_limit_exceeded' } }),
    ]);
    await writeConversation();

    await expect(readProviderState(TEAM, WORKER, cwd, ATTEMPT)).resolves.toMatchObject({
      state: 'failed',
      reason: 'usage_limit_exceeded',
      turn_id: 't1',
      updated_at: iso(1000),
    });
  });

  it('reads the same ending without an error as idle, with no reason', async () => {
    await writeRollout([
      eventLine(0, { type: 'task_started', turn_id: 't1' }),
      ...bulkLines(500),
      eventLine(1000, { type: 'task_complete', turn_id: 't1' }),
    ]);
    await writeConversation();

    const result = await readProviderState(TEAM, WORKER, cwd, ATTEMPT);
    expect(result).toMatchObject({ state: 'idle', turn_id: 't1' });
    expect(result).not.toHaveProperty('reason');
  });

  it('dates a rollout with no readable record by the file mtime', async () => {
    const oneLine = JSON.stringify({ timestamp: iso(0), type: 'response_item', payload: 'x'.repeat(1024 * 1024 + 1) });
    await writeRollout([oneLine]);
    await writeConversation();

    await expect(readProviderState(TEAM, WORKER, cwd, ATTEMPT)).resolves.toStrictEqual({
      schema_version: 1,
      provider: 'codex',
      source: 'rollout',
      launch_attempt_id: ATTEMPT,
      state: 'working',
      updated_at: new Date(MTIME).toISOString(),
      transcript_path: rolloutPath(),
    });
  });

  it('refuses a rollout time more than 60 s ahead, and accepts one exactly 60 s ahead', async () => {
    await writeConversation();
    await writeRollout([eventLine(60_000, { type: 'task_started', turn_id: 't1' })]);
    await expect(readProviderState(TEAM, WORKER, cwd, ATTEMPT)).resolves.not.toBeNull();

    await writeRollout([eventLine(60_001, { type: 'task_started', turn_id: 't1' })]);
    await expect(readProviderState(TEAM, WORKER, cwd, ATTEMPT)).resolves.toBeNull();
  });

  it('reads no rollout of another launch attempt', async () => {
    await writeRollout([eventLine(0, { type: 'task_started', turn_id: 't1' })]);
    await writeConversation({ launch_attempt_id: 'attempt-b' });

    await expect(readProviderState(TEAM, WORKER, cwd, ATTEMPT)).resolves.toBeNull();
  });

  it('reads no file whose name is not a rollout', async () => {
    const sessionFile = join(cwd, 'sessions', 'session-1.jsonl');
    await mkdir(dirname(sessionFile), { recursive: true });
    await writeFile(sessionFile, `${eventLine(0, { type: 'task_started', turn_id: 't1' })}\n`);
    await writeConversation({ transcript_path: sessionFile });

    await expect(readProviderState(TEAM, WORKER, cwd, ATTEMPT)).resolves.toBeNull();
  });
});

describe('readProviderState with a hook record and the rollout of the same worker', () => {
  it('ends a working hook turn with the rollout error of that turn, and leaves the hook file as it was', async () => {
    writeProviderStateSync(statePath(), record({ state: 'working', turn_id: 't1', transcript_path: rolloutPath() }));
    await writeRollout([
      eventLine(0, { type: 'task_started', turn_id: 't1' }),
      eventLine(1000, { type: 'task_complete', turn_id: 't1', error: { codex_error_info: 'usage_limit_exceeded' } }),
    ]);
    const before = await readFile(statePath(), 'utf8');

    await expect(readProviderState(TEAM, WORKER, cwd, ATTEMPT)).resolves.toMatchObject({
      source: 'rollout',
      state: 'failed',
      reason: 'usage_limit_exceeded',
      turn_id: 't1',
    });
    await expect(readFile(statePath(), 'utf8')).resolves.toBe(before);
  });

  it('keeps the hook record when the rollout ends an earlier turn', async () => {
    const stored = record({ state: 'working', turn_id: 't1', transcript_path: rolloutPath(), updated_at: iso(2000) });
    writeProviderStateSync(statePath(), stored);
    await writeRollout([
      eventLine(0, { type: 'task_started', turn_id: 't0' }),
      eventLine(1000, { type: 'task_complete', turn_id: 't0', error: { codex_error_info: 'usage_limit_exceeded' } }),
    ]);

    await expect(readProviderState(TEAM, WORKER, cwd, ATTEMPT)).resolves.toStrictEqual(stored);
  });

  it('dates a working hook turn that the rollout still shows running by the newer time, so it is not dropped as stale', async () => {
    writeProviderStateSync(
      statePath(),
      record({ state: 'working', turn_id: 't1', transcript_path: rolloutPath(), updated_at: iso(-PROVIDER_STATE_STALE_MS - 1000) }),
    );
    await writeRollout([eventLine(-1000, { type: 'task_started', turn_id: 't1' })]);

    const result = await readProviderState(TEAM, WORKER, cwd, ATTEMPT);

    expect(result).toMatchObject({ source: 'hook', state: 'working', updated_at: iso(-1000) });
    expect(reconcileWithPane(result, { busy: false, idle: true, choiceOpen: false }, NOW)).not.toBeNull();
  });

  it('takes a rollout end without a turn id as the end of the hook turn', async () => {
    writeProviderStateSync(statePath(), record({ state: 'working', turn_id: 't1', transcript_path: rolloutPath(), updated_at: iso(-1000) }));
    await writeRollout([eventLine(0, { type: 'task_complete' })]);

    await expect(readProviderState(TEAM, WORKER, cwd, ATTEMPT)).resolves.toMatchObject({
      source: 'rollout',
      state: 'idle',
      updated_at: iso(0),
    });
  });

  it('takes a newer turn of the rollout over an older hook turn', async () => {
    writeProviderStateSync(statePath(), record({ state: 'idle', turn_id: 't1', transcript_path: rolloutPath(), updated_at: iso(-5000) }));
    await writeRollout([eventLine(-1000, { type: 'task_started', turn_id: 't2' })]);

    await expect(readProviderState(TEAM, WORKER, cwd, ATTEMPT)).resolves.toMatchObject({
      source: 'rollout',
      state: 'working',
      turn_id: 't2',
      updated_at: iso(-1000),
    });
  });

  it('keeps a hook turn the rollout still runs, when its idle record was replaced by a working one', async () => {
    writeProviderStateSync(statePath(), record({ state: 'idle', turn_id: 't1', transcript_path: rolloutPath(), updated_at: iso(-60_000) }));
    writeProviderStateSync(statePath(), record({ state: 'working', turn_id: 't1', transcript_path: rolloutPath(), updated_at: iso(-30_000) }));
    await writeRollout([eventLine(-20_000, { type: 'task_started', turn_id: 't1' })]);

    await expect(readProviderState(TEAM, WORKER, cwd, ATTEMPT)).resolves.toMatchObject({
      source: 'hook',
      state: 'working',
      turn_id: 't1',
      updated_at: iso(-20_000),
    });
  });

  it('returns a hook record of another provider as it is, without reading its rollout', async () => {
    const stored = record({ provider: 'claude', state: 'working', transcript_path: rolloutPath() });
    writeProviderStateSync(statePath(), stored);
    await writeRollout([eventLine(1000, { type: 'task_complete', turn_id: 't1' })]);

    await expect(readProviderState(TEAM, WORKER, cwd, ATTEMPT)).resolves.toStrictEqual(stored);
  });
});

describe('reconcileWithPane', () => {
  const idlePane = { busy: false, idle: true, choiceOpen: false };
  const busyPane = { busy: true, idle: false, choiceOpen: false };
  const dialogPane = { busy: false, idle: true, choiceOpen: true };
  const stale = iso(-PROVIDER_STATE_STALE_MS - 1);

  it('returns null for a missing record', () => {
    expect(reconcileWithPane(null, idlePane, NOW)).toBeNull();
  });

  it.each([
    ['working', dialogPane],
    ['working', idlePane],
    ['working', busyPane],
    ['waiting', dialogPane],
    ['waiting', idlePane],
    ['waiting', busyPane],
  ] as const)('leaves an acp record unchanged when it is %s on a %j pane', (state, pane) => {
    const acp = record({ source: 'acp', state, updated_at: stale });

    expect(reconcileWithPane(acp, pane, NOW)).toBe(acp);
  });

  it('turns a working record into waiting with choice_dialog and keeps its timestamp, even when stale', () => {
    const working = record({ updated_at: stale });

    expect(reconcileWithPane(working, dialogPane, NOW)).toStrictEqual({
      ...working,
      state: 'waiting',
      reason: 'choice_dialog',
    });
  });

  it('keeps a working record working while busy with a dialog open', () => {
    const working = record();
    const busyWithDialog = { busy: true, idle: false, choiceOpen: true };

    expect(reconcileWithPane(working, busyWithDialog, NOW)).toBe(working);
  });

  it('turns waiting back into working without a reason once the screen is busy', () => {
    const base = record();

    expect(reconcileWithPane({ ...base, state: 'waiting', reason: 'permission' }, busyPane, NOW))
      .toStrictEqual(base);
  });

  it('keeps waiting while the dialog stays open or the screen is idle', () => {
    const waiting = record({ state: 'waiting', reason: 'permission' });

    expect(reconcileWithPane(waiting, dialogPane, NOW)).toBe(waiting);
    expect(reconcileWithPane(waiting, idlePane, NOW)).toBe(waiting);
  });

  it('gives a choice dialog the screen no longer shows back to the screen', () => {
    const dialog = record({ state: 'waiting', reason: 'choice_dialog' });

    expect(reconcileWithPane(dialog, idlePane, NOW)).toBeNull();
  });

  it('keeps a choice dialog record while the dialog stays open', () => {
    const dialog = record({ state: 'waiting', reason: 'choice_dialog' });

    expect(reconcileWithPane(dialog, dialogPane, NOW)).toBe(dialog);
  });

  it('keeps a fresh working record on an idle screen', () => {
    const working = record();

    expect(reconcileWithPane(working, idlePane, NOW)).toBe(working);
  });

  it('keeps a working record exactly at the stale age on an idle screen', () => {
    const working = record({ updated_at: iso(-PROVIDER_STATE_STALE_MS) });

    expect(reconcileWithPane(working, idlePane, NOW)).toBe(working);
  });

  it('drops a working record one millisecond past the stale age on an idle screen', () => {
    expect(reconcileWithPane(record({ updated_at: stale }), idlePane, NOW)).toBeNull();
  });

  it('keeps an old working record while the screen is busy', () => {
    const old = record({ updated_at: stale });

    expect(reconcileWithPane(old, busyPane, NOW)).toBe(old);
  });

  it('drops a stale working rollout record on an idle screen, as it does a hook record', () => {
    expect(reconcileWithPane(record({ source: 'rollout', updated_at: stale }), idlePane, NOW)).toBeNull();
  });

  it.each(['idle', 'failed'] as const)('keeps a %s record unchanged on an idle screen', (state) => {
    const entry = record({ state, updated_at: stale });

    expect(reconcileWithPane(entry, idlePane, NOW)).toBe(entry);
  });
});

describe('paneHasChoiceDialog', () => {
  it('reports an open choice dialog only when a focused numbered choice is drawn', () => {
    expect(paneHasChoiceDialog('› 1. Yes\n  2. No', 'codex')).toBe(true);
    expect(paneHasChoiceDialog('› ', 'codex')).toBe(false);
  });
});
