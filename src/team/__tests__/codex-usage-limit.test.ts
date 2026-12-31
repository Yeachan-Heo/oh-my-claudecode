import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readCodexRolloutTail } from '../codex-rollout-tail.js';
import {
  codexUsageLimitOf,
  findCodexConversationFiles,
  readCodexWorkerLimit,
  readCodexWorkerTail,
} from '../codex-usage-limit.js';
import { absPath, TeamPaths } from '../state-paths.js';
import type { TeamInstanceId, TeamConfig, WorkerInfo } from '../types.js';
import { loadWorkerLaunchAttempt } from '../worker-launch-ack.js';

vi.mock('../worker-launch-ack.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../worker-launch-ack.js')>()),
  loadWorkerLaunchAttempt: vi.fn(),
}));

const TEAM = 'alpha-team';
const WORKER = 'worker-1';
const ATTEMPT = 'attempt-7f3c9a1b2d4e';
const SESSION = '0198a1b2-c3d4-4e5f-8a6b-7c8d9e0f1a2b';
const PART = '0198a1b2-c3d4-4e5f-8a6b-000000000001';
const OTHER = '0198a1b2-c3d4-4e5f-8a6b-0000000000aa';
const ROLLOUT = `rollout-2026-12-31T09-00-00-${SESSION}.jsonl`;
const CONFIG = { name: TEAM, instance_id: 'instance-1' as TeamInstanceId } as Pick<TeamConfig, 'name' | 'instance_id'>;

// Times of the limit cases: the turn starts at 09:00, the limit is hit at 09:30 and the window resets at 10:00 or 12:00.
const iso = (hour: number, minute = 0): string =>
  `2026-12-31T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00.000Z`;
const NOW = Date.parse(iso(9, 31));
const STARTED = Date.parse(iso(9));

const ev = (time: string, payload: Record<string, unknown>): string =>
  JSON.stringify({ timestamp: time, type: 'event_msg', payload });
const limits = (primary?: unknown, secondary?: unknown): Record<string, unknown> => ({
  type: 'token_count',
  rate_limits: { primary, secondary },
});
const window = (usedPercent: number, resetsAt?: string): Record<string, unknown> => ({
  used_percent: usedPercent,
  resets_at: resetsAt === undefined ? undefined : Date.parse(resetsAt) / 1000,
});
const usageError = (time: string): string =>
  ev(time, { type: 'task_complete', turn_id: 't1', error: { codex_error_info: 'usage_limit_exceeded' } });

let dir = '';
let restoreEnv: (() => void) | undefined;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'omc-codex-limit-'));
  const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, CODEX_HOME: process.env.CODEX_HOME };
  process.env.HOME = dir;
  process.env.USERPROFILE = dir;
  process.env.CODEX_HOME = join(dir, 'leader-codex-home-empty');
  restoreEnv = () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  vi.mocked(loadWorkerLaunchAttempt).mockReset();
});

afterEach(async () => {
  restoreEnv?.();
  await rm(dir, { recursive: true, force: true });
});

async function rolloutAt(path: string, lines: string[]): Promise<string> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${lines.join('\n')}\n`);
  return path;
}

async function rolloutFile(lines: string[], name = ROLLOUT): Promise<string> {
  return rolloutAt(join(dir, name), lines);
}

describe('codexUsageLimitOf', () => {
  it('reads the latest reset of the full windows when a failed turn hits the limit', async () => {
    const path = await rolloutFile([
      ev(iso(9, 10), limits(window(100, iso(10)), window(100, iso(12)))),
      usageError(iso(9, 30)),
    ]);

    expect(codexUsageLimitOf(readCodexRolloutTail(path), { startedAtMs: STARTED, nowMs: NOW })).toEqual({
      limited: true,
      at: iso(9, 30),
      resetsAt: iso(12),
    });
  });

  it('has no reset time when a full window has none', async () => {
    const path = await rolloutFile([
      ev(iso(9, 10), limits(window(100, iso(10)), window(100))),
      usageError(iso(9, 30)),
    ]);

    expect(codexUsageLimitOf(readCodexRolloutTail(path), { startedAtMs: STARTED, nowMs: NOW })).toEqual({ limited: true, at: iso(9, 30) });
  });

  it('takes the fullest window from 90% up when no window is full', async () => {
    const path = await rolloutFile([
      ev(iso(9, 10), limits(window(40, iso(10)), window(95, iso(12)))),
      usageError(iso(9, 30)),
    ]);

    expect(codexUsageLimitOf(readCodexRolloutTail(path), { startedAtMs: STARTED, nowMs: NOW })).toEqual({
      limited: true,
      at: iso(9, 30),
      resetsAt: iso(12),
    });
  });

  it('counts a separate error event with the limit code, even when the turn then completes without error', async () => {
    const path = await rolloutFile([
      ev(iso(9, 20), { type: 'task_started', turn_id: 't1' }),
      ev(iso(9, 30), { type: 'error', codex_error_info: 'usage_limit_exceeded', message: 'limit' }),
      ev(iso(9, 35), { type: 'task_complete', turn_id: 't1' }),
    ]);

    expect(codexUsageLimitOf(readCodexRolloutTail(path), { startedAtMs: STARTED, nowMs: NOW })).toEqual({ limited: true, at: iso(9, 30) });
  });

  it('is not a limit once the turn starts again after it', async () => {
    const path = await rolloutFile([usageError(iso(9, 30)), ev(iso(9, 40), { type: 'task_started', turn_id: 't2' })]);

    expect(codexUsageLimitOf(readCodexRolloutTail(path), { startedAtMs: STARTED, nowMs: NOW })).toEqual({ limited: false });
  });

  it('is not a limit when it was hit before the start of the launch', async () => {
    const path = await rolloutFile([usageError(iso(8, 0))]);

    expect(codexUsageLimitOf(readCodexRolloutTail(path), { startedAtMs: Date.parse(iso(9, 45)), nowMs: NOW })).toEqual({ limited: false });
  });

  it('is not a limit when its reset is already in the past', async () => {
    const path = await rolloutFile([
      ev(iso(9, 10), limits(window(100, iso(10)))),
      usageError(iso(9, 30)),
    ]);

    expect(codexUsageLimitOf(readCodexRolloutTail(path), { startedAtMs: STARTED, nowMs: Date.parse(iso(10, 5)) })).toEqual({ limited: false });
  });

  it('is not a limit when a turn started earlier ends with it: the running turn is the one that counts', async () => {
    const path = await rolloutFile([
      ev(iso(9, 0), { type: 'task_started', turn_id: 't1' }),
      ev(iso(9, 30), { type: 'task_complete', turn_id: 't0', error: { codex_error_info: 'usage_limit_exceeded' } }),
    ]);

    expect(readCodexRolloutTail(path)?.state).toBe('running');
    expect(codexUsageLimitOf(readCodexRolloutTail(path), { startedAtMs: STARTED, nowMs: NOW })).toEqual({ limited: false });
  });

  it('is not a limit when the rollout holds no turn event', async () => {
    const path = await rolloutFile([ev(iso(9, 30), { type: 'agent_message', message: 'hi' })]);

    expect(readCodexRolloutTail(path)?.state).toBeNull();
    expect(codexUsageLimitOf(readCodexRolloutTail(path), { startedAtMs: STARTED, nowMs: NOW })).toEqual({ limited: false });
  });
});

describe('findCodexConversationFiles', () => {
  it('lists the rollout of the conversation with its further parts and their .zst forms; a non-UUID id has none', async () => {
    const sessions = join(dir, 'codex', 'sessions', '2026', '12', '31');
    for (const name of [
      `rollout-2026-12-31T09-00-00-${SESSION}.jsonl`,
      `rollout-2026-12-31T09-00-00-${SESSION}_${PART}.jsonl`,
      `rollout-2026-12-31T09-00-00-${SESSION}.jsonl.zst`,
      `rollout-2026-12-31T09-00-00-${OTHER}.jsonl`,
      'notes.txt',
    ]) {
      await rolloutAt(join(sessions, name), ['{}']);
    }
    const home = join(dir, 'codex');

    expect(findCodexConversationFiles(home, SESSION).map((path) => basename(path)).sort()).toEqual([
      `rollout-2026-12-31T09-00-00-${SESSION}.jsonl`,
      `rollout-2026-12-31T09-00-00-${SESSION}.jsonl.zst`,
      `rollout-2026-12-31T09-00-00-${SESSION}_${PART}.jsonl`,
    ]);
    expect(findCodexConversationFiles(home, 'not-a-uuid')).toEqual([]);
  });
});

/** The worker's state of a Codex conversation in `cwd`: its launch attempt, its start record and its provider record. */
function workerOf(work: string, extra: Partial<WorkerInfo> = {}): WorkerInfo {
  return {
    name: WORKER,
    index: 1,
    role: 'executor',
    assigned_tasks: [],
    worker_cli: 'codex',
    launch_attempt_id: ATTEMPT,
    pane_id: '%7',
    working_dir: work,
    ...extra,
  } as WorkerInfo;
}

async function recordConversation(cwd: string, sessionId: string, attemptId: string, work: string): Promise<void> {
  const path = absPath(cwd, `${TeamPaths.workerDir(TEAM, WORKER)}/provider-session.json`);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(
    path,
    JSON.stringify({
      schema_version: 1,
      provider: 'codex',
      session_id: sessionId,
      transcript_path: null,
      cwd: work,
      launch_attempt_id: attemptId,
      host_pid: null,
      source: 'hook',
      recorded_at: new Date().toISOString(),
    }),
  );
}

async function recordLaunchStart(cwd: string): Promise<void> {
  const path = absPath(cwd, TeamPaths.workerLaunchStarted(TEAM, WORKER, ATTEMPT));
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify({ attempt_id: ATTEMPT, written_at: new Date(Date.now() - 60_000).toISOString() }));
}

/** A rollout of `work` that carries the launch marker of ATTEMPT and ends with a usage limit, ten seconds ago. */
async function limitedRollout(home: string, sessionId: string, work: string, now: number): Promise<string> {
  const sessions = join(home, 'sessions', '2026', '12', '31');
  return rolloutAt(join(sessions, `rollout-2026-12-31T09-00-00-${sessionId}.jsonl`), [
    JSON.stringify({ timestamp: iso(9), type: 'session_meta', payload: { id: sessionId, cwd: work, timestamp: iso(9) } }),
    JSON.stringify({
      timestamp: iso(9),
      type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `[launch:${ATTEMPT.slice(0, 12)}] go` }] },
    }),
    ev(iso(9), { type: 'task_started', turn_id: 't1' }),
    ev(new Date(now - 10_000).toISOString(), {
      type: 'token_count',
      rate_limits: { primary: { used_percent: 100, resets_at: (now + 3_600_000) / 1000 } },
    }),
    ev(new Date(now - 10_000).toISOString(), {
      type: 'task_complete',
      turn_id: 't1',
      error: { codex_error_info: 'usage_limit_exceeded' },
    }),
  ]);
}

async function plainRollout(home: string, sessionId: string, work: string): Promise<string> {
  const sessions = join(home, 'sessions', '2026', '12', '31');
  return rolloutAt(join(sessions, `rollout-2026-12-31T09-00-00-${sessionId}.jsonl`), [
    JSON.stringify({ timestamp: iso(9), type: 'session_meta', payload: { id: sessionId, cwd: work, timestamp: iso(9) } }),
    ev(iso(9), { type: 'task_started', turn_id: 't9' }),
    ev(iso(9, 5), { type: 'task_complete', turn_id: 't9' }),
  ]);
}

describe('readCodexWorkerLimit', () => {
  it('is not a limit when the conversation is recorded in an old home that ends with a limit and the current home holds another rollout', async () => {
    const now = Date.now();
    const work = join(dir, 'work');
    const oldHome = join(dir, 'codex-old');
    const newHome = join(dir, 'codex-new');
    await limitedRollout(oldHome, SESSION, work, now);
    await plainRollout(newHome, OTHER, work);
    await recordConversation(dir, SESSION, ATTEMPT, work);
    vi.mocked(loadWorkerLaunchAttempt).mockResolvedValue({ attempt_id: ATTEMPT, created_at: new Date(now - 30_000).toISOString() } as never);

    const worker = workerOf(work, { cli_home: { variable: 'CODEX_HOME', dir: newHome } as WorkerInfo['cli_home'] });

    expect(await readCodexWorkerLimit(CONFIG, worker, dir, now)).toEqual({ limited: false });
  });

  it('finds the limit when the recorded conversation has an old launch but the rollout carries the new launch marker', async () => {
    const now = Date.now();
    const work = join(dir, 'work');
    const home = join(dir, 'codex');
    await limitedRollout(home, SESSION, work, now);
    await recordConversation(dir, OTHER, 'attempt-old', work);
    await recordLaunchStart(dir);
    vi.mocked(loadWorkerLaunchAttempt).mockResolvedValue({ attempt_id: ATTEMPT, created_at: new Date(now - 30_000).toISOString() } as never);

    const worker = workerOf(work, { cli_home: { variable: 'CODEX_HOME', dir: home } as WorkerInfo['cli_home'] });
    const result = await readCodexWorkerLimit(CONFIG, worker, dir, now);

    expect(result.limited).toBe(true);
    expect(result.at).toBe(new Date(now - 10_000).toISOString());
    expect(result.resetsAt).toBe(new Date(now + 3_600_000).toISOString());
  });

  it('finds the limit in the default home of a worker without an account, whatever the leader CODEX_HOME is', async () => {
    const now = Date.now();
    const work = join(dir, 'work');
    // The leader's CODEX_HOME is an empty directory; the worker without an account reads `~/.codex`.
    await mkdir(process.env.CODEX_HOME as string, { recursive: true });
    await limitedRollout(join(dir, '.codex'), SESSION, work, now);
    await recordLaunchStart(dir);
    vi.mocked(loadWorkerLaunchAttempt).mockResolvedValue({ attempt_id: ATTEMPT, created_at: new Date(now - 30_000).toISOString() } as never);

    const worker = workerOf(work, { launch_env: {} });
    expect(await readCodexWorkerTail(CONFIG, worker, dir)).not.toBeNull();
    expect(await readCodexWorkerLimit(CONFIG, worker, dir, now)).toMatchObject({ limited: true });
  });

  it('is no limit for a newest rollout that is compressed', async () => {
    const now = Date.now();
    const work = join(dir, 'work');
    const home = join(dir, 'codex');
    const plain = await limitedRollout(home, SESSION, work, now);
    const zst = join(home, 'sessions', '2026', '12', '31', `rollout-2026-12-31T09-00-00-${SESSION}.jsonl.zst`);
    await writeFile(zst, 'compressed');
    await utimes(plain, new Date(now - 60_000), new Date(now - 60_000));
    await recordConversation(dir, SESSION, ATTEMPT, work);

    const worker = workerOf(work, { cli_home: { variable: 'CODEX_HOME', dir: home } as WorkerInfo['cli_home'] });

    expect(await readCodexWorkerTail(CONFIG, worker, dir)).toBeNull();
  });
});
