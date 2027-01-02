import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { recordWorkerConversation } from '../../../scripts/lib/worker-conversation.mjs';
import { withLaunchMarker } from '../api-interop.js';
import { absPath, TeamPaths } from '../state-paths.js';
import type { WorkerInfo } from '../types.js';
import {
  codexHomeOfWorker,
  findCodexWorkerConversation,
  locateTranscript,
  readWorkerConversation,
  resolveWorkerConversation,
  withConversationResume,
  type WorkerConversation,
} from '../worker-conversation.js';

const TEAM = 'team-a';
const WORKER = 'worker-1';
const ATTEMPT = '0123456789abcdef';
const MARKER = '[launch:0123456789ab]';
const STARTED_AT = new Date(Date.now() - 60_000).toISOString();

const HOOK_RECORD: WorkerConversation = {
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
  let savedUserProfile: string | undefined;
  let savedCodexHome: string | undefined;

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'worker-conversation-')));
    cwd = join(root, 'leader');
    home = join(root, 'home');
    codexHome = join(root, 'codex-leader');
    mkdirSync(cwd);
    mkdirSync(home);
    mkdirSync(codexHome);
    savedHome = process.env.HOME;
    savedUserProfile = process.env.USERPROFILE;
    savedCodexHome = process.env.CODEX_HOME;
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.CODEX_HOME = codexHome;
  });

  afterEach(() => {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (savedUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = savedUserProfile;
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

  describe('withLaunchMarker', () => {
    it('marks a Codex worker whose recorded conversation is of another provider', () => {
      // HOOK_RECORD is a Claude conversation of the current launch attempt: it does not stand for the Codex conversation.
      expect(withLaunchMarker('go', workerInfo(), HOOK_RECORD)).toBe(`go ${MARKER}`);
    });

    it('leaves the trigger as it is for a Codex conversation of the current launch attempt', () => {
      expect(withLaunchMarker('go', workerInfo(), { ...HOOK_RECORD, provider: 'codex', source: 'rollout', host_pid: null })).toBe('go');
    });
  });

  describe('recordWorkerConversation', () => {
    const RECORD_WORKER = 'worker-1';
    let stateRoot: string;
    let recordFileMjs: string;

    beforeEach(() => {
      stateRoot = join(root, 'team-state');
      mkdirSync(join(stateRoot, 'workers', RECORD_WORKER), { recursive: true });
      recordFileMjs = join(stateRoot, 'workers', RECORD_WORKER, 'provider-session.json');
    });

    function hookEnv(): NodeJS.ProcessEnv {
      return { OMC_TEAM_WORKER: `${TEAM}/${RECORD_WORKER}`, OMC_TEAM_STATE_ROOT: stateRoot, OMC_WORKER_LAUNCH_ATTEMPT_ID: ATTEMPT };
    }

    /** A SessionStart of `sessionId` run by `hostPid`, with the SessionStart `source`. */
    function start(sessionId: string, hostPid: number, source: string): boolean {
      return recordWorkerConversation({
        data: { session_id: sessionId, transcript_path: null, cwd, source },
        env: hookEnv(),
        hostPid,
        now: Date.parse(STARTED_AT),
      });
    }

    function recordedSession(): unknown {
      return (JSON.parse(readFileSync(recordFileMjs, 'utf8')) as { session_id: unknown }).session_id;
    }

    /** The pid of a process that has exited, so no host runs under it. */
    function endedPid(): number {
      return spawnSync(process.execPath, ['-e', '0']).pid;
    }

    it('replaces the worker session with the session of a /clear run by another host of the same launch', () => {
      expect(start('s-1', 100, 'startup')).toBe(true);
      expect(start('s-2', 200, 'clear')).toBe(true);
      expect(recordedSession()).toBe('s-2');
    });

    it('keeps the worker session against a start by another host of the same launch that is not a /clear', () => {
      expect(start('s-1', process.pid, 'startup')).toBe(true);
      expect(start('s-2', 200, 'startup')).toBe(false);
      expect(start('s-3', 200, 'resume')).toBe(false);
      expect(recordedSession()).toBe('s-1');
    });

    it('replaces the worker session of a host that has ended, with a start by another host of the same launch', () => {
      expect(start('s-1', endedPid(), 'startup')).toBe(true);
      expect(start('s-2', 200, 'startup')).toBe(true);
      expect(recordedSession()).toBe('s-2');
    });

    it.skipIf(process.platform === 'win32')('does not read a record that is a named pipe, and replaces it', () => {
      execFileSync('mkfifo', [recordFileMjs]);
      // A read of the pipe would wait for a writer that never comes: the check runs in a child process with a timeout, so that
      // such a read fails the test instead of hanging it.
      const moduleUrl = new URL('../../../scripts/lib/worker-conversation.mjs', import.meta.url).href;
      const script = [
        `import { recordWorkerConversation } from ${JSON.stringify(moduleUrl)};`,
        `const written = recordWorkerConversation({ data: { session_id: 's-2', transcript_path: null, cwd: ${JSON.stringify(cwd)}, source: 'startup' }, env: ${JSON.stringify(hookEnv())}, hostPid: 200 });`,
        'process.stdout.write(String(written));',
      ].join('\n');
      const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 10_000 });
      expect(child.error).toBeUndefined();
      expect(child.stdout).toBe('true');
      expect(lstatSync(recordFileMjs).isFile()).toBe(true);
      expect(recordedSession()).toBe('s-2');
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

    it('finds the one rollout that holds the launch marker among two of the cwd', async () => {
      rollout(codexHome, 'marked', { message: `hi ${MARKER}` });
      rollout(codexHome, 'plain');
      expect(await findCodexWorkerConversation(query(false))).toEqual({
        sessionId: 'codex-marked',
        transcriptPath: join(codexHome, 'sessions', '2026', '12', '31', 'rollout-2026-12-31T04-00-00-marked.jsonl'),
      });
    });

    it('finds nothing when two rollouts hold the launch marker', async () => {
      rollout(codexHome, 'first', { message: MARKER });
      rollout(codexHome, 'second', { message: MARKER });
      expect(await findCodexWorkerConversation(query(true))).toBeNull();
    });

    it('does not read a rollout last modified before the launch', async () => {
      rollout(codexHome, 'old', { message: MARKER, mtime: new Date(Date.parse(STARTED_AT) - 3_600_000) });
      expect(await findCodexWorkerConversation(query(false))).toBeNull();
    });

    it('takes a single new rollout without a marker only for an exclusive cwd', async () => {
      rollout(codexHome, 'new');
      expect((await findCodexWorkerConversation(query(true)))?.sessionId).toBe('codex-new');
      expect(await findCodexWorkerConversation(query(false))).toBeNull();
    });

    it('finds nothing among two new rollouts without a marker', async () => {
      rollout(codexHome, 'a');
      rollout(codexHome, 'b');
      expect(await findCodexWorkerConversation(query(true))).toBeNull();
    });

    it('ignores a new rollout that started before the launch', async () => {
      rollout(codexHome, 'before', { startedAt: new Date(Date.parse(STARTED_AT) - 3_600_000).toISOString() });
      expect(await findCodexWorkerConversation(query(true))).toBeNull();
    });

    it('reads a rollout again once its size changes', async () => {
      rollout(codexHome, 'growing', { message: 'hello' });
      expect(await findCodexWorkerConversation(query(false))).toBeNull();
      rollout(codexHome, 'growing', { message: MARKER });
      expect((await findCodexWorkerConversation(query(false)))?.sessionId).toBe('codex-growing');
    });

    it('does not read an unchanged rollout again', async () => {
      const mtime = new Date();
      rollout(codexHome, 'steady', { message: 'a'.repeat(MARKER.length), mtime });
      expect(await findCodexWorkerConversation(query(false))).toBeNull();
      // Same size and modification time, now holding the marker: the earlier read of this rollout is kept.
      rollout(codexHome, 'steady', { message: MARKER, mtime });
      expect(await findCodexWorkerConversation(query(false))).toBeNull();
    });

    /** A Codex rollout of the cwd holding `records` after its session record, as the provider writes them. */
    function rolloutOf(name: string, records: unknown[]): void {
      const dir = join(codexHome, 'sessions', '2026', '12', '31');
      mkdirSync(dir, { recursive: true });
      const meta = { type: 'session_meta', payload: { id: `codex-${name}`, cwd, timestamp: new Date().toISOString() } };
      const lines = [meta, ...records].map((record) => JSON.stringify(record));
      writeFileSync(join(dir, `rollout-2026-12-31T04-00-00-${name}.jsonl`), `${lines.join('\n')}\n`);
    }

    it('finds the rollout of a working directory that is reached through a link', async () => {
      const link = join(root, 'leader-link');
      symlinkSync(cwd, link, 'dir');
      rollout(codexHome, 'linked-cwd', { message: MARKER });
      expect((await findCodexWorkerConversation({ ...query(false), workerCwd: link }))?.sessionId).toBe('codex-linked-cwd');
    });

    it('does not find the launch marker quoted in an agent message or a tool output', async () => {
      rolloutOf('quoted', [
        { type: 'event_msg', payload: { type: 'user_message', message: 'hello' } },
        { type: 'event_msg', payload: { type: 'agent_message', message: `saw ${MARKER}` } },
        { type: 'response_item', payload: { type: 'function_call_output', output: `grep: ${MARKER}` } },
      ]);
      expect(await findCodexWorkerConversation(query(false))).toBeNull();
    });

    it('finds the launch marker in a user message written as a response item', async () => {
      rolloutOf('response', [
        { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `${MARKER} go` }] } },
      ]);
      expect((await findCodexWorkerConversation(query(false)))?.sessionId).toBe('codex-response');
    });
  });

  describe('withConversationResume', () => {
    it('puts --resume first for claude, before the launch arguments', () => {
      expect(withConversationResume('claude', ['--dangerously-skip-permissions', '--model', 'opus'], 's-1')).toEqual([
        '--resume',
        's-1',
        '--dangerously-skip-permissions',
        '--model',
        'opus',
      ]);
    });

    it('gives only --resume and the id for claude without launch arguments', () => {
      expect(withConversationResume('claude', [], 's-1')).toEqual(['--resume', 's-1']);
    });

    it('puts resume and the id last for codex, after the launch arguments', () => {
      expect(withConversationResume('codex', ['--model', 'gpt-5'], 'c-1')).toEqual(['--model', 'gpt-5', 'resume', 'c-1']);
    });

    it('does not change the launch arguments it is given', () => {
      const args = ['--model', 'opus'];
      withConversationResume('claude', args, 's-1');
      withConversationResume('codex', args, 'c-1');
      expect(args).toEqual(['--model', 'opus']);
    });

    it.each(['gemini', 'opencode', undefined])('has no resume for the provider %s', (provider) => {
      expect(withConversationResume(provider as WorkerInfo['worker_cli'], [], 's-1')).toBeNull();
    });

    it.each(['', '-x', '--resume', 'a/b', '../s-1', 'a b', 'a'.repeat(129)])(
      'has no resume for the session id %j',
      (sessionId) => {
        expect(withConversationResume('claude', [], sessionId)).toBeNull();
        expect(withConversationResume('codex', [], sessionId)).toBeNull();
      },
    );
  });

  describe('locateTranscript', () => {
    const CODEX_CONVERSATION: WorkerConversation = {
      schema_version: 1,
      provider: 'codex',
      session_id: 'c-1',
      transcript_path: null,
      cwd: '/work',
      launch_attempt_id: ATTEMPT,
      host_pid: null,
      source: 'rollout',
      recorded_at: '2026-12-31T04:00:00.000Z',
    };
    const CLAUDE_CONVERSATION: WorkerConversation = { ...HOOK_RECORD, session_id: 's-1', transcript_path: null };

    /** A Codex rollout named as Codex names it: `rollout-<start>-<session id>.jsonl`, under `<codexDir>/sessions`. */
    function codexRollout(codexDir: string, sessionId: string, start = '2026-12-31T04-00-00'): string {
      const dir = join(codexDir, 'sessions', '2026', '12', '31');
      mkdirSync(dir, { recursive: true });
      const path = join(dir, `rollout-${start}-${sessionId}.jsonl`);
      writeFileSync(path, '');
      return path;
    }

    it('returns the recorded transcript of claude while the file exists', () => {
      const transcript = join(root, 'claude-s-1.jsonl');
      writeFileSync(transcript, '');
      expect(locateTranscript(workerInfo({ worker_cli: 'claude' }), { ...CLAUDE_CONVERSATION, transcript_path: transcript })).toBe(transcript);
    });

    it('returns null for claude when the recorded transcript is gone', () => {
      const transcript = join(root, 'gone.jsonl');
      expect(locateTranscript(workerInfo({ worker_cli: 'claude' }), { ...CLAUDE_CONVERSATION, transcript_path: transcript })).toBeNull();
    });

    it('returns null for claude when no transcript was recorded', () => {
      expect(locateTranscript(workerInfo({ worker_cli: 'claude' }), CLAUDE_CONVERSATION)).toBeNull();
    });

    it('finds the codex rollout of the session by its id under the worker home', () => {
      const path = codexRollout(join(home, '.codex'), 'c-1');
      expect(locateTranscript(workerInfo(), CODEX_CONVERSATION)).toBe(path);
    });

    it('looks in the account home of the worker, not in the default home', () => {
      const dir = join(root, 'account');
      codexRollout(join(home, '.codex'), 'c-1');
      const path = codexRollout(dir, 'c-1');
      const worker = workerInfo({ cli_home: { account: 'codex-2', variable: 'CODEX_HOME', dir } });
      expect(locateTranscript(worker, CODEX_CONVERSATION)).toBe(path);
    });

    it('returns null for codex when the home has no sessions directory', () => {
      expect(locateTranscript(workerInfo(), CODEX_CONVERSATION)).toBeNull();
    });

    it('returns null for codex when the home of the worker is unknown, without reading the default home', () => {
      codexRollout(join(home, '.codex'), 'c-1');
      expect(locateTranscript(workerInfo({ launch_env: undefined }), CODEX_CONVERSATION)).toBeNull();
    });

    it('returns null for codex when the home does not exist', () => {
      const dir = join(root, 'missing-account');
      const worker = workerInfo({ cli_home: { account: 'codex-2', variable: 'CODEX_HOME', dir } });
      expect(() => locateTranscript(worker, CODEX_CONVERSATION)).not.toThrow();
      expect(locateTranscript(worker, CODEX_CONVERSATION)).toBeNull();
    });

    it('returns null for codex when two rollouts carry the same session id', () => {
      codexRollout(join(home, '.codex'), 'c-1', '2026-12-30T04-00-00');
      codexRollout(join(home, '.codex'), 'c-1', '2026-12-31T04-00-00');
      expect(locateTranscript(workerInfo(), CODEX_CONVERSATION)).toBeNull();
    });

    it('does not match a rollout whose id only ends with the session id', () => {
      codexRollout(join(home, '.codex'), 'xc-1');
      expect(locateTranscript(workerInfo(), CODEX_CONVERSATION)).toBeNull();
    });

    it('does not follow a link to a directory outside the sessions tree', () => {
      const outside = join(root, 'outside');
      codexRollout(outside, 'c-1');
      const sessions = join(home, '.codex', 'sessions');
      mkdirSync(sessions, { recursive: true });
      symlinkSync(outside, join(sessions, 'linked'), 'dir');
      expect(locateTranscript(workerInfo(), CODEX_CONVERSATION)).toBeNull();
    });

    it('does not return a rollout that is a link', () => {
      const target = codexRollout(join(root, 'outside'), 'c-1');
      const dir = join(home, '.codex', 'sessions', '2026', '12', '31');
      mkdirSync(dir, { recursive: true });
      symlinkSync(target, join(dir, 'rollout-2026-12-31T04-00-00-c-1.jsonl'));
      expect(locateTranscript(workerInfo(), CODEX_CONVERSATION)).toBeNull();
    });

    it('returns null for an id outside the resumable shape, whatever the provider', () => {
      expect(locateTranscript(workerInfo(), { ...CODEX_CONVERSATION, session_id: '../c-1' })).toBeNull();
      expect(locateTranscript(workerInfo({ worker_cli: 'claude' }), { ...CLAUDE_CONVERSATION, session_id: '-s-1' })).toBeNull();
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
      // The record's provider is claude, so the worker runs claude: a record of another provider is not returned.
      expect(await resolveWorkerConversation(config, workerInfo({ worker_cli: 'claude' }), cwd)).toEqual(HOOK_RECORD);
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

    it('does not return a Claude record of the same launch to a Codex worker, and records its own rollout', async () => {
      startWorker();
      writeFileSync(recordFile(), JSON.stringify(HOOK_RECORD));
      const path = rollout(defaultCodexHome(), 'marked', { message: MARKER });
      expect(await resolveWorkerConversation(config, workerInfo(), cwd)).toMatchObject({
        provider: 'codex',
        session_id: 'codex-marked',
        transcript_path: path,
      });
      expect(await readWorkerConversation(TEAM, WORKER, cwd)).toMatchObject({ provider: 'codex', session_id: 'codex-marked' });
    });

    it('does not return a Codex record of the same launch to a Claude worker', async () => {
      startWorker();
      writeFileSync(recordFile(), JSON.stringify({ ...HOOK_RECORD, provider: 'codex', session_id: 'codex-1', source: 'rollout', host_pid: null }));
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

    it('takes the one new rollout of a worktree that its worker reaches through a link to the directory', async () => {
      startWorker();
      const worktree = join(root, 'worktree-3');
      mkdirSync(worktree);
      const link = join(root, 'worktree-link');
      symlinkSync(worktree, link, 'dir');
      rollout(defaultCodexHome(), 'linked', { cwd: worktree });
      const worker = workerInfo({ working_dir: worktree, worktree_path: link });
      expect((await resolveWorkerConversation(config, worker, cwd))?.session_id).toBe('codex-linked');
    });

    it('compares a worktree that no longer exists as text, and takes its one new rollout', async () => {
      startWorker();
      const gone = join(root, 'worktree-gone');
      rollout(defaultCodexHome(), 'gone', { cwd: gone });
      const worker = workerInfo({ working_dir: gone, worktree_path: gone });
      expect((await resolveWorkerConversation(config, worker, cwd))?.session_id).toBe('codex-gone');
    });
  });
});
