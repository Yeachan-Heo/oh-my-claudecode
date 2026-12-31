import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { absPath, TeamPaths } from '../state-paths.js';
import type { WorkerInfo } from '../types.js';
import {
  codexHomeOfWorker,
  findCodexWorkerConversation,
  readWorkerConversation,
  resolveWorkerConversation,
} from '../worker-conversation.js';

const TEAM = 'team-a';
const WORKER = 'worker-1';
const ATTEMPT = '0123456789abcdef';
const MARKER = '[launch:0123456789ab]';
const STARTED_AT = new Date(Date.now() - 60_000).toISOString();

const HOOK_RECORD = {
  schema_version: 1,
  provider: 'claude',
  session_id: 's-1',
  transcript_path: null,
  cwd: '/work',
  launch_attempt_id: ATTEMPT,
  host_pid: 100,
  source: 'hook',
  recorded_at: '2026-12-31T04:00:00.000Z',
};

describe('worker conversation', () => {
  let root: string;
  let cwd: string;
  let home: string;
  let codexHome: string;
  let savedHome: string | undefined;
  let savedCodexHome: string | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'worker-conversation-'));
    cwd = join(root, 'leader');
    home = join(root, 'home');
    codexHome = join(root, 'codex-leader');
    mkdirSync(cwd);
    mkdirSync(home);
    mkdirSync(codexHome);
    savedHome = process.env.HOME;
    savedCodexHome = process.env.CODEX_HOME;
    process.env.HOME = home;
    process.env.CODEX_HOME = codexHome;
  });

  afterEach(() => {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (savedCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = savedCodexHome;
    rmSync(root, { recursive: true, force: true });
  });

  /** The state of the worker: its directory and the start record of the launch attempt. */
  function startWorker(startedAt: string = STARTED_AT): void {
    mkdirSync(absPath(cwd, TeamPaths.workerDir(TEAM, WORKER)), { recursive: true });
    const startedPath = absPath(cwd, TeamPaths.workerLaunchStarted(TEAM, WORKER, ATTEMPT));
    mkdirSync(dirname(startedPath), { recursive: true });
    writeFileSync(startedPath, JSON.stringify({ attempt_id: ATTEMPT, written_at: startedAt }));
  }

  function recordFile(): string {
    return absPath(cwd, `${TeamPaths.workerDir(TEAM, WORKER)}/provider-session.json`);
  }

  function workerInfo(overrides: Partial<WorkerInfo> = {}): WorkerInfo {
    return {
      name: WORKER,
      index: 1,
      role: 'executor',
      worker_cli: 'codex',
      assigned_tasks: [],
      launch_attempt_id: ATTEMPT,
      working_dir: cwd,
      launch_env: {},
      ...overrides,
    };
  }

  /** A Codex rollout under `<codexHome>/sessions`; `message` is the first user message. */
  function rollout(
    codexDir: string,
    name: string,
    options: { cwd?: string; startedAt?: string; message?: string; mtime?: Date } = {},
  ): string {
    const dir = join(codexDir, 'sessions', '2026', '12', '31');
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `rollout-2026-12-31T04-00-00-${name}.jsonl`);
    const meta = {
      type: 'session_meta',
      payload: { id: `codex-${name}`, cwd: options.cwd ?? cwd, timestamp: options.startedAt ?? new Date().toISOString() },
    };
    const message = { type: 'event_msg', payload: { type: 'user_message', message: options.message ?? 'hello' } };
    writeFileSync(path, `${JSON.stringify(meta)}\n${JSON.stringify(message)}\n`);
    if (options.mtime) utimesSync(path, options.mtime, options.mtime);
    return path;
  }

  describe('readWorkerConversation', () => {
    it('returns the record the hook wrote', async () => {
      startWorker();
      writeFileSync(recordFile(), JSON.stringify(HOOK_RECORD));
      expect(await readWorkerConversation(TEAM, WORKER, cwd)).toEqual(HOOK_RECORD);
    });

    it('returns null when there is no record', async () => {
      startWorker();
      expect(await readWorkerConversation(TEAM, WORKER, cwd)).toBeNull();
    });

    it('returns null for invalid JSON', async () => {
      startWorker();
      writeFileSync(recordFile(), '{not json');
      expect(await readWorkerConversation(TEAM, WORKER, cwd)).toBeNull();
    });

    it('returns null for an unknown schema version', async () => {
      startWorker();
      writeFileSync(recordFile(), JSON.stringify({ ...HOOK_RECORD, schema_version: 2 }));
      expect(await readWorkerConversation(TEAM, WORKER, cwd)).toBeNull();
    });

    it('returns null when a field has the wrong type', async () => {
      startWorker();
      writeFileSync(recordFile(), JSON.stringify({ ...HOOK_RECORD, host_pid: '100' }));
      expect(await readWorkerConversation(TEAM, WORKER, cwd)).toBeNull();
    });

    it('returns null for a worker name that is not a path segment of the state', async () => {
      startWorker();
      writeFileSync(recordFile(), JSON.stringify(HOOK_RECORD));
      expect(await readWorkerConversation(TEAM, '../worker-1', cwd)).toBeNull();
    });
  });

  describe('codexHomeOfWorker', () => {
    it('is unknown when the worker has neither a launch env nor an account home', () => {
      expect(codexHomeOfWorker(workerInfo({ launch_env: undefined }))).toBeNull();
    });

    it('is the default home for an empty launch env, not the leader CODEX_HOME', () => {
      expect(codexHomeOfWorker(workerInfo({ launch_env: {} }))).toBe(join(home, '.codex'));
    });

    it('is the account home when the worker names one', () => {
      const dir = join(root, 'account');
      expect(codexHomeOfWorker(workerInfo({ cli_home: { account: 'codex-2', variable: 'CODEX_HOME', dir } }))).toBe(dir);
    });

    it('is unknown when the passthrough names CODEX_HOME and the role has no account', () => {
      const launch_env = { OMC_TEAM_WORKER_ENV_PASSTHROUGH: 'CODEX_HOME' };
      expect(codexHomeOfWorker(workerInfo({ launch_env }))).toBeNull();
    });
  });

  describe('findCodexWorkerConversation', () => {
    const query = (exclusiveCwd: boolean, startedAfterMs = Date.parse(STARTED_AT) - 5_000) => ({
      codexHome,
      workerCwd: cwd,
      launchAttemptId: ATTEMPT,
      startedAfterMs,
      exclusiveCwd,
    });

    it('finds the one rollout that holds the launch marker among two of the cwd', () => {
      rollout(codexHome, 'marked', { message: `hi ${MARKER}` });
      rollout(codexHome, 'plain');
      expect(findCodexWorkerConversation(query(false))).toEqual({
        sessionId: 'codex-marked',
        transcriptPath: join(codexHome, 'sessions', '2026', '12', '31', 'rollout-2026-12-31T04-00-00-marked.jsonl'),
      });
    });

    it('finds nothing when two rollouts hold the launch marker', () => {
      rollout(codexHome, 'first', { message: MARKER });
      rollout(codexHome, 'second', { message: MARKER });
      expect(findCodexWorkerConversation(query(true))).toBeNull();
    });

    it('does not read a rollout last modified before the launch', () => {
      rollout(codexHome, 'old', { message: MARKER, mtime: new Date(Date.parse(STARTED_AT) - 3_600_000) });
      expect(findCodexWorkerConversation(query(false))).toBeNull();
    });

    it('takes a single new rollout without a marker only for an exclusive cwd', () => {
      rollout(codexHome, 'new');
      expect(findCodexWorkerConversation(query(true))?.sessionId).toBe('codex-new');
      expect(findCodexWorkerConversation(query(false))).toBeNull();
    });

    it('finds nothing among two new rollouts without a marker', () => {
      rollout(codexHome, 'a');
      rollout(codexHome, 'b');
      expect(findCodexWorkerConversation(query(true))).toBeNull();
    });

    it('ignores a new rollout that started before the launch', () => {
      rollout(codexHome, 'before', { startedAt: new Date(Date.parse(STARTED_AT) - 3_600_000).toISOString() });
      expect(findCodexWorkerConversation(query(true))).toBeNull();
    });
  });

  describe('resolveWorkerConversation', () => {
    const config = { name: TEAM };
    const defaultCodexHome = () => join(home, '.codex');

    it('records the rollout of the launch marker and returns it', async () => {
      startWorker();
      const path = rollout(defaultCodexHome(), 'marked', { message: MARKER });
      const record = await resolveWorkerConversation(config, workerInfo(), cwd);
      expect(record).toMatchObject({
        provider: 'codex',
        session_id: 'codex-marked',
        transcript_path: path,
        cwd,
        launch_attempt_id: ATTEMPT,
        host_pid: null,
        source: 'rollout',
      });
      expect(await readWorkerConversation(TEAM, WORKER, cwd)).toEqual(record);
    });

    it('returns a record of the same launch attempt as it is, without searching', async () => {
      startWorker();
      writeFileSync(recordFile(), JSON.stringify(HOOK_RECORD));
      expect(await resolveWorkerConversation(config, workerInfo(), cwd)).toEqual(HOOK_RECORD);
    });

    it('replaces the record of another launch attempt', async () => {
      startWorker();
      writeFileSync(recordFile(), JSON.stringify({ ...HOOK_RECORD, launch_attempt_id: 'older-attempt-0' }));
      rollout(defaultCodexHome(), 'marked', { message: MARKER });
      expect((await resolveWorkerConversation(config, workerInfo(), cwd))?.session_id).toBe('codex-marked');
      expect((await readWorkerConversation(TEAM, WORKER, cwd))?.launch_attempt_id).toBe(ATTEMPT);
    });

    it('has no conversation, and reads no Codex home, when the passthrough names CODEX_HOME', async () => {
      startWorker();
      rollout(defaultCodexHome(), 'marked', { message: MARKER });
      const worker = workerInfo({ launch_env: { OMC_TEAM_WORKER_ENV_PASSTHROUGH: 'CODEX_HOME' } });
      expect(await resolveWorkerConversation(config, worker, cwd)).toBeNull();
      expect(existsSync(recordFile())).toBe(false);
    });

    it('has no conversation for a worker without a launch env', async () => {
      startWorker();
      rollout(defaultCodexHome(), 'marked', { message: MARKER });
      expect(await resolveWorkerConversation(config, workerInfo({ launch_env: undefined }), cwd)).toBeNull();
    });

    it('has no conversation for a worker of another provider', async () => {
      startWorker();
      rollout(defaultCodexHome(), 'marked', { message: MARKER });
      expect(await resolveWorkerConversation(config, workerInfo({ worker_cli: 'claude' }), cwd)).toBeNull();
    });

    it('has no conversation without the start record of the launch', async () => {
      mkdirSync(absPath(cwd, TeamPaths.workerDir(TEAM, WORKER)), { recursive: true });
      rollout(defaultCodexHome(), 'marked', { message: MARKER });
      expect(await resolveWorkerConversation(config, workerInfo(), cwd)).toBeNull();
    });

    it('takes the one new rollout of a worker with a worktree of its own', async () => {
      startWorker();
      const worktree = join(root, 'worktree-1');
      mkdirSync(worktree);
      rollout(defaultCodexHome(), 'only', { cwd: worktree });
      const worker = workerInfo({ working_dir: worktree, worktree_path: worktree });
      expect((await resolveWorkerConversation(config, worker, cwd))?.session_id).toBe('codex-only');
    });

    it('takes nothing when the worktree has two new rollouts and no marker', async () => {
      startWorker();
      const worktree = join(root, 'worktree-2');
      mkdirSync(worktree);
      rollout(defaultCodexHome(), 'a', { cwd: worktree });
      rollout(defaultCodexHome(), 'b', { cwd: worktree });
      const worker = workerInfo({ working_dir: worktree, worktree_path: worktree });
      expect(await resolveWorkerConversation(config, worker, cwd)).toBeNull();
    });
  });
});
