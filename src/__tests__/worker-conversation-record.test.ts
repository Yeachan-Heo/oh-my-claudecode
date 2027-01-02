import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { recordWorkerConversation } from '../../scripts/lib/worker-conversation.mjs';

const NOW = Date.UTC(2026, 11, 31, 4, 0, 0);
const fixtures: string[] = [];

afterAll(() => {
  for (const dir of fixtures) rmSync(dir, { recursive: true, force: true });
});

interface Fixture {
  workerDir: string;
  file: string;
  stateRoot: string;
}

function fixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'omc-worker-conversation-'));
  fixtures.push(dir);
  const stateRoot = join(dir, 'team-state');
  const workerDir = join(stateRoot, 'workers', 'worker-1');
  mkdirSync(workerDir, { recursive: true });
  return { workerDir, file: join(workerDir, 'provider-session.json'), stateRoot };
}

function workerEnv(stateRoot: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { OMC_TEAM_WORKER: 't1/worker-1', OMC_TEAM_STATE_ROOT: stateRoot, OMC_WORKER_LAUNCH_ATTEMPT_ID: 'a-1', ...extra };
}

function record(env: NodeJS.ProcessEnv, sessionId: string, hostPid: number, data: Record<string, unknown> = {}): boolean {
  return recordWorkerConversation({
    data: { session_id: sessionId, transcript_path: `/t/${sessionId}.jsonl`, cwd: '/work/w1', ...data },
    env,
    hostPid,
    now: NOW,
  });
}

function readRecord(file: string): Record<string, unknown> {
  return JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
}

describe('recordWorkerConversation', () => {
  it('writes the session of a team worker with its launch, host and transcript', () => {
    const fx = fixture();
    expect(record(workerEnv(fx.stateRoot), 's-1', 100)).toBe(true);
    expect(readRecord(fx.file)).toEqual({
      schema_version: 1,
      provider: 'claude',
      session_id: 's-1',
      transcript_path: '/t/s-1.jsonl',
      cwd: '/work/w1',
      launch_attempt_id: 'a-1',
      host_pid: 100,
      source: 'hook',
      recorded_at: '2026-12-31T04:00:00.000Z',
    });
  });

  it('records null for a missing transcript path and cwd falls back to directory', () => {
    const fx = fixture();
    expect(record(workerEnv(fx.stateRoot), 's-1', 100, { transcript_path: undefined, cwd: undefined, directory: '/dir/x' })).toBe(true);
    expect(readRecord(fx.file)).toMatchObject({ transcript_path: null, cwd: '/dir/x' });
  });

  it('a /clear of the same host and launch replaces the session', () => {
    const fx = fixture();
    const env = workerEnv(fx.stateRoot);
    record(env, 's-1', 100);
    expect(record(env, 's-2', 100)).toBe(true);
    expect(readRecord(fx.file).session_id).toBe('s-2');
  });

  it('keeps the worker session against another host of the same launch', () => {
    const fx = fixture();
    const env = workerEnv(fx.stateRoot);
    record(env, 's-1', process.pid);
    record(env, 's-2', process.pid);
    expect(record(env, 's-3', 200)).toBe(false);
    expect(readRecord(fx.file).session_id).toBe('s-2');
  });

  it('replaces the record of an earlier launch', () => {
    const fx = fixture();
    record(workerEnv(fx.stateRoot, { OMC_WORKER_LAUNCH_ATTEMPT_ID: 'a-0' }), 's-1', 100);
    expect(record(workerEnv(fx.stateRoot), 's-2', 200)).toBe(true);
    expect(readRecord(fx.file)).toMatchObject({ session_id: 's-2', launch_attempt_id: 'a-1', host_pid: 200 });
  });

  it('replaces an unreadable record', () => {
    const fx = fixture();
    writeFileSync(fx.file, '{not json');
    expect(record(workerEnv(fx.stateRoot), 's-1', 100)).toBe(true);
    expect(readRecord(fx.file).session_id).toBe('s-1');
  });

  it('a launch without an attempt id never counts as the same launch', () => {
    const fx = fixture();
    record(workerEnv(fx.stateRoot), 's-1', 100);
    const env = workerEnv(fx.stateRoot, { OMC_WORKER_LAUNCH_ATTEMPT_ID: undefined });
    expect(record(env, 's-2', 200)).toBe(true);
    expect(readRecord(fx.file)).toMatchObject({ session_id: 's-2', launch_attempt_id: null });
  });

  it('writes nothing and creates no directory when the worker directory is missing', () => {
    const fx = fixture();
    rmSync(fx.workerDir, { recursive: true, force: true });
    expect(record(workerEnv(fx.stateRoot), 's-1', 100)).toBe(false);
    expect(existsSync(fx.workerDir)).toBe(false);
  });

  it('writes nothing outside a team worker', () => {
    const fx = fixture();
    expect(record(workerEnv(fx.stateRoot, { OMC_TEAM_WORKER: '' }), 's-1', 100)).toBe(false);
    expect(existsSync(fx.file)).toBe(false);
  });

  it.each(['t1', 't1/worker-1/x', 'T1/worker-1', 't1/worker_1', '../t1/worker-1'])('rejects the worker name %s', (value) => {
    const fx = fixture();
    expect(record(workerEnv(fx.stateRoot, { OMC_TEAM_WORKER: value }), 's-1', 100)).toBe(false);
    expect(existsSync(fx.file)).toBe(false);
  });

  it('needs an absolute state root', () => {
    const fx = fixture();
    expect(record(workerEnv(fx.stateRoot, { OMC_TEAM_STATE_ROOT: 'team-state' }), 's-1', 100)).toBe(false);
    expect(existsSync(fx.file)).toBe(false);
  });

  it.each(['', 'bad id', 'a/b', 'a'.repeat(129)])('rejects the session id %j', (sessionId) => {
    const fx = fixture();
    expect(record(workerEnv(fx.stateRoot), sessionId, 100)).toBe(false);
    expect(existsSync(fx.file)).toBe(false);
  });

  it('accepts a session id of 128 characters', () => {
    const fx = fixture();
    expect(record(workerEnv(fx.stateRoot), 'a'.repeat(128), 100)).toBe(true);
  });

  it('returns false without input instead of throwing', () => {
    const fx = fixture();
    expect(recordWorkerConversation({ data: null, env: workerEnv(fx.stateRoot), hostPid: 100, now: NOW })).toBe(false);
    expect(existsSync(fx.file)).toBe(false);
  });

  it('records host_pid null when the host pid is not a positive integer', () => {
    const fx = fixture();
    expect(record(workerEnv(fx.stateRoot), 's-1', Number.NaN)).toBe(true);
    expect(readRecord(fx.file)).toMatchObject({ host_pid: null });
  });

  it('leaves no temporary file next to the record', () => {
    const fx = fixture();
    record(workerEnv(fx.stateRoot), 's-1', 100);
    record(workerEnv(fx.stateRoot), 's-2', 100);
    expect(readdirSync(fx.workerDir)).toEqual(['provider-session.json']);
  });

  it.skipIf(process.platform === 'win32')('writes the record readable by its owner only', () => {
    const fx = fixture();
    record(workerEnv(fx.stateRoot), 's-1', 100);
    expect(statSync(fx.file).mode & 0o777).toBe(0o600);
  });
});
