import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
