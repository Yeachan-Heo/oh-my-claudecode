/**
 * Tests of the leader's side of a remote worker's files: what leaderFilesFor sends and what acceptHostFile stores. Each test runs with
 * HOME, USERPROFILE and OMC_HOME in a temporary directory and with the clock fixed, so none of them depends on the speed of the machine.
 * Where the leader already has a reader for a file, the stored file is read back through that reader.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, truncateSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { readShutdownAck } from '../monitor.js';
import { readProviderState } from '../provider-state.js';
import {
  acceptHostFile,
  leaderFileMissing,
  leaderFilesFor,
  REMOTE_DIR_MAX_ENTRIES,
  type HostFileInput,
  type LeaderFileCache,
  type LeaderFilesInput,
} from '../remote-leader-files.js';
import { REMOTE_FILE_MAX_BYTES } from '../remote-protocol.js';
import { HOST_JSON_MAX_BYTES } from '../remote-sync-wire.js';
import { teamStateRoot } from '../state-paths.js';
import { teamReadWorkerHeartbeat } from '../team-ops.js';
import { readWorkerConversation } from '../worker-conversation.js';
import { readWorkerProviderError } from '../worker-provider-error.js';

const TEAM = 'demo-team';
const WORKER = 'worker-1';
const OTHER = 'worker-2';
const PANEL_ATTEMPT = 'panel-attempt-1';
const HOST_ATTEMPT = 'host-attempt-1';
const NOW = Date.parse('2026-12-31T06:00:00.000Z');
const FIVE_MINUTES = 5 * 60_000;
const REMOTE_REPO = '/home/host/repo';
const REMOTE_PREFIX = 'omc-host';
const ENV_KEYS = ['HOME', 'USERPROFILE', 'OMC_HOME', 'OMC_STATE_DIR'] as const;

let base = '';
let teamRoot = '';
const saved = new Map<string, string | undefined>();

function iso(offsetMs: number): string {
  return new Date(NOW + offsetMs).toISOString();
}

function rewrite(): LeaderFilesInput['rewrite'] {
  return { localStateRoot: teamRoot, localRepo: base, remoteRepo: REMOTE_REPO, localCliPrefix: 'omc', remoteCliPrefix: REMOTE_PREFIX };
}

function put(path: string, content: string | Buffer): void {
  mkdirSync(dirname(join(teamRoot, path)), { recursive: true });
  writeFileSync(join(teamRoot, path), content);
}

function text(path: string): string {
  return readFileSync(join(teamRoot, path), 'utf8');
}

function json(path: string): Record<string, unknown> {
  return JSON.parse(text(path)) as Record<string, unknown>;
}

type HostOverrides = Partial<Pick<HostFileInput, 'hostState' | 'panelLaunchAttemptId' | 'nowMs'>>;

/** Hands one file from the host to the leader. A JSON object is sent as its text. */
function accept(path: string, body: string | Buffer | object, overrides: HostOverrides = {}) {
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  return acceptHostFile({
    teamRoot,
    worker: WORKER,
    path,
    bytes,
    hostState: { now: iso(0), launch_attempt_id: HOST_ATTEMPT, received_ms: NOW },
    panelLaunchAttemptId: PANEL_ATTEMPT,
    nowMs: NOW,
    ...overrides,
  });
}

/** Whether the file system of a directory finds a name under another letter case, as the default macOS and Windows file systems do. */
function ignoresLetterCase(directory: string): boolean {
  const probe = join(directory, 'LetterCase.probe');
  writeFileSync(probe, '');
  try {
    return existsSync(join(directory, 'lettercase.probe'));
  } finally {
    rmSync(probe, { force: true });
  }
}

beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-leader-files-')));
  for (const key of ENV_KEYS) saved.set(key, process.env[key]);
  process.env.HOME = base;
  process.env.USERPROFILE = base;
  process.env.OMC_HOME = base;
  delete process.env.OMC_STATE_DIR;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  teamRoot = teamStateRoot(base, TEAM);
  mkdirSync(teamRoot, { recursive: true });
});

afterEach(() => {
  vi.useRealTimers();
  for (const key of ENV_KEYS) {
    const value = saved.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  saved.clear();
  rmSync(base, { recursive: true, force: true });
});

describe('leaderFilesFor', () => {
  function seedLeaderState(): void {
    put('config.json', '{"name":"demo-team"}\n');
    put('manifest.json', '{}\n');
    put(`mailbox/${WORKER}.json`, JSON.stringify({ worker: WORKER, messages: [] }));
    put('mailbox/leader-fixed.json', JSON.stringify({
      worker: 'leader-fixed',
      messages: [
        { message_id: 'from-worker-1', from_worker: WORKER, to_worker: 'leader-fixed', body: 'report' },
        { message_id: 'from-worker-2', from_worker: OTHER, to_worker: 'leader-fixed', body: 'other report' },
      ],
    }));
    put('tasks/task-1.json', JSON.stringify({ id: '1', owner: WORKER, claim: { owner: WORKER, token: 'token-1', leased_until: iso(0) } }));
    put('tasks/task-2.json', JSON.stringify({ id: '2', owner: OTHER, claim: { owner: OTHER, token: 'token-2', leased_until: iso(0) } }));
    put('tasks/task-3.json', JSON.stringify({ id: '3', owner: OTHER, claim: { owner: OTHER, token: 'token-3', leased_until: iso(0) } }));
    put(`workers/${WORKER}/inbox.md`, `Write to ${teamRoot}/workers/${WORKER}/status.json. Repo: ${base}/src. Run omc team api mailbox-list. Keep .omc/state.\n`);
    put(`workers/${WORKER}/AGENTS.md`, `Read ${teamRoot}/config.json and run omc team api read-config.\n`);
    put(`workers/${WORKER}/shutdown-request.json`, '{"from":"leader-fixed"}\n');
    put(`workers/${WORKER}/files/in/a.txt`, 'a');
    put(`workers/${WORKER}/files/in/sub/b.txt`, 'b');
    put(`workers/${WORKER}/.ready`, '');
    put(`workers/${WORKER}/status.json`, '{"state":"unknown","updated_at":""}\n');
    put(`workers/${WORKER}/heartbeat.json`, '{}\n');
    put(`workers/${WORKER}/shutdown-ack.json`, '{"status":"reject","reason":"still working","updated_at":"2026-12-31T05:00:00.000Z"}\n');
  }

  function sent(firstSync: boolean, assignedTasks: string[] = ['3'], cache?: LeaderFileCache) {
    return leaderFilesFor({ teamRoot, worker: WORKER, assignedTasks, firstSync, rewrite: rewrite(), cache });
  }

  function bytesOf(path: string): string {
    const found = sent(false).files.find((file) => file.path === path);
    if (found === undefined) throw new Error(`${path} was not sent`);
    return found.read().toString('utf8');
  }

  it('sends exactly the worker files, its own tasks and the tasks it is assigned to', () => {
    seedLeaderState();
    const result = sent(false);

    expect(result.files.map((file) => file.path).sort()).toEqual([
      'config.json',
      'manifest.json',
      `mailbox/${WORKER}.json`,
      'mailbox/leader-fixed.json',
      'tasks/task-1.json',
      'tasks/task-3.json',
      `workers/${WORKER}/AGENTS.md`,
      `workers/${WORKER}/files/in/a.txt`,
      `workers/${WORKER}/files/in/sub/b.txt`,
      `workers/${WORKER}/inbox.md`,
      `workers/${WORKER}/shutdown-request.json`,
    ].sort());
    expect(result.problems).toEqual([]);
  });

  it('removes another worker claim token and keeps the worker own token', () => {
    seedLeaderState();

    const task1 = JSON.parse(bytesOf('tasks/task-1.json')) as { claim: { token?: string } };
    const task3 = JSON.parse(bytesOf('tasks/task-3.json')) as { claim: { token?: string; owner: string } };
    expect(task1.claim.token).toBe('token-1');
    expect(task3.claim.owner).toBe(OTHER);
    expect(task3.claim).not.toHaveProperty('token');
  });

  it('sends only the messages the worker sent in the leader copy of the mailbox', () => {
    seedLeaderState();

    const copy = JSON.parse(bytesOf('mailbox/leader-fixed.json')) as { worker: string; messages: Array<{ message_id: string }> };
    expect(copy.worker).toBe('leader-fixed');
    expect(copy.messages.map((message) => message.message_id)).toEqual(['from-worker-1']);
  });

  it('sends the four start files on the first sync only', () => {
    seedLeaderState();
    const startFiles = [`workers/${WORKER}/.ready`, `workers/${WORKER}/status.json`, `workers/${WORKER}/heartbeat.json`, `workers/${WORKER}/shutdown-ack.json`];

    const first = sent(true).files.map((file) => file.path);
    const later = sent(false).files.map((file) => file.path);

    for (const path of startFiles) {
      expect(first).toContain(path);
      expect(later).not.toContain(path);
    }
  });

  it('rewrites the leader paths and the omc prefix in inbox.md and AGENTS.md, and starts inbox.md with the read sentence', () => {
    seedLeaderState();

    expect(bytesOf(`workers/${WORKER}/inbox.md`)).toBe([
      `Read $OMC_TEAM_STATE_ROOT/workers/${WORKER}/AGENTS.md first.`,
      `Write to $OMC_TEAM_STATE_ROOT/workers/${WORKER}/status.json. Repo: ${REMOTE_REPO}/src. Run ${REMOTE_PREFIX} team api mailbox-list. Keep .omc/state.`,
      '',
    ].join('\n'));
    expect(bytesOf(`workers/${WORKER}/AGENTS.md`)).toBe(
      `Read $OMC_TEAM_STATE_ROOT/config.json and run ${REMOTE_PREFIX} team api read-config.\n`,
    );
  });

  it('replaces the leader repository path only at a name boundary', () => {
    const repo = join(base, 'repo');
    put(`workers/${WORKER}/inbox.md`, `Repo: ${repo}. Old copy: ${repo}-old/src. Part: ${repo}/src.\n`);

    const inbox = leaderFilesFor({
      teamRoot,
      worker: WORKER,
      assignedTasks: [],
      firstSync: false,
      rewrite: { ...rewrite(), localRepo: repo },
    }).files.find((file) => file.path === `workers/${WORKER}/inbox.md`);
    if (inbox === undefined) throw new Error('inbox.md was not sent');

    expect(inbox.read().toString('utf8')).toContain(`Repo: ${REMOTE_REPO}. Old copy: ${repo}-old/src. Part: ${REMOTE_REPO}/src.`);
  });

  it('replaces a repository path after a URL scheme, a short option or an equals sign, and leaves a longer name that starts with it', () => {
    const repo = join(base, 'repo');
    put(`workers/${WORKER}/inbox.md`, `Clone: file://${repo}/src. Build: -I${repo}/include. Root: --root=${repo}/src. Old: ${repo}-old/src.\n`);

    const inbox = leaderFilesFor({
      teamRoot,
      worker: WORKER,
      assignedTasks: [],
      firstSync: false,
      rewrite: { ...rewrite(), localRepo: repo },
    }).files.find((file) => file.path === `workers/${WORKER}/inbox.md`);
    if (inbox === undefined) throw new Error('inbox.md was not sent');

    // The leader's path in a file URL, after a short option, or after `=` is a path to the leader's repository, so the host gets its own.
    // A name that only begins with the repository path (`repo-old`) is a different name and stays.
    expect(inbox.read().toString('utf8')).toContain(
      `Clone: file://${REMOTE_REPO}/src. Build: -I${REMOTE_REPO}/include. Root: --root=${REMOTE_REPO}/src. Old: ${repo}-old/src.`,
    );
  });

  it('sends the first 200 entries of a directory and reports the rest', () => {
    seedLeaderState();
    const dir = join(teamRoot, `workers/${WORKER}/files/in/many`);
    mkdirSync(dir, { recursive: true });
    for (let index = 0; index <= REMOTE_DIR_MAX_ENTRIES; index += 1) {
      writeFileSync(join(dir, `f${String(index).padStart(3, '0')}`), 'x');
    }

    const result = sent(false);
    const sentInDir = result.files.filter((file) => file.path.startsWith(`workers/${WORKER}/files/in/many/`));

    expect(sentInDir).toHaveLength(REMOTE_DIR_MAX_ENTRIES);
    expect(result.problems).toEqual([`workers/${WORKER}/files/in/many: 1 entries over the ${REMOTE_DIR_MAX_ENTRIES} limit, not sent`]);
  });

  it('gives each file the sha256 of its bytes, and its bytes from read()', () => {
    seedLeaderState();
    const file = sent(false).files.find((entry) => entry.path === `workers/${WORKER}/files/in/a.txt`);

    expect(file?.sha256).toBe(createHash('sha256').update('a').digest('hex'));
    expect(file?.read().toString('utf8')).toBe('a');
  });

  it('keeps the hash of a file from the cache while its size and mtime are unchanged', () => {
    seedLeaderState();
    const cache: LeaderFileCache = new Map();
    const path = `workers/${WORKER}/files/in/a.txt`;
    sent(false, ['3'], cache);
    const cached = cache.get(path);
    if (cached === undefined) throw new Error('the scan did not keep the hash of the file');
    cache.set(path, { ...cached, sha256: 'from-cache' });

    expect(sent(false, ['3'], cache).files.find((file) => file.path === path)?.sha256).toBe('from-cache');
  });

  it('hashes a file again when its size changes, and drops the cache entry of a file that is gone', () => {
    seedLeaderState();
    const cache: LeaderFileCache = new Map();
    const path = `workers/${WORKER}/files/in/a.txt`;
    const gone = `workers/${WORKER}/files/in/gone.txt`;
    put(gone, 'g');
    sent(false, ['3'], cache);
    expect(cache.has(gone)).toBe(true);

    put(path, 'changed');
    rmSync(join(teamRoot, gone));
    const file = sent(false, ['3'], cache).files.find((entry) => entry.path === path);

    expect(file?.sha256).toBe(createHash('sha256').update('changed').digest('hex'));
    expect(cache.has(gone)).toBe(false);
  });

  it('does not send a file over 64 MiB and reports it', () => {
    seedLeaderState();
    const big = join(teamRoot, `workers/${WORKER}/files/in/big.bin`);
    writeFileSync(big, '');
    truncateSync(big, REMOTE_FILE_MAX_BYTES + 1);

    const result = sent(false);

    expect(result.files.map((file) => file.path)).not.toContain(`workers/${WORKER}/files/in/big.bin`);
    expect(result.problems).toEqual([`workers/${WORKER}/files/in/big.bin: larger than 64 MiB, not sent`]);
  });

  it.skipIf(process.platform === 'darwin')('sends the first of two names equal under Unicode normalization and reports the second as a problem', () => {
    seedLeaderState();
    const folder = `workers/${WORKER}/files/in/forms`;
    put(`${folder}/e\u0301.txt`, 'decomposed');
    put(`${folder}/\u00e9.txt`, 'composed');

    const result = sent(false);
    const inFolder = result.files.map((file) => file.path).filter((path) => path.startsWith(`${folder}/`));

    expect(inFolder).toEqual([`${folder}/e\u0301.txt`]);
    expect(result.problems).toEqual([`${folder}/\u00e9.txt: the same name as ${folder}/e\u0301.txt in another Unicode form, not sent`]);
  });

  it.skipIf(process.platform === 'darwin')('sends a name whose Unicode form is not yet taken when the earlier form was not sent', () => {
    seedLeaderState();
    const folder = `workers/${WORKER}/files/in/forms`;
    put(`${folder}/e\u0301.txt`, '');
    truncateSync(join(teamRoot, `${folder}/e\u0301.txt`), REMOTE_FILE_MAX_BYTES + 1);
    put(`${folder}/\u00e9.txt`, 'composed');

    const result = sent(false);
    const inFolder = result.files.map((file) => file.path).filter((path) => path.startsWith(`${folder}/`));

    expect(inFolder).toEqual([`${folder}/\u00e9.txt`]);
    expect(result.problems).toEqual([`${folder}/e\u0301.txt: larger than 64 MiB, not sent`]);
  });
});

describe('leaderFileMissing', () => {
  it('is false for a file that is there and true for one that is not', () => {
    put(`workers/${WORKER}/files/in/here.txt`, 'x');

    expect(leaderFileMissing(teamRoot, `workers/${WORKER}/files/in/here.txt`)).toBe(false);
    expect(leaderFileMissing(teamRoot, `workers/${WORKER}/files/in/gone.txt`)).toBe(true);
  });

  it('is true where a directory of the leader stands in place of the file', () => {
    put(`workers/${WORKER}/files/in/folder/keep.txt`, 'x');

    expect(leaderFileMissing(teamRoot, `workers/${WORKER}/files/in/folder`)).toBe(true);
  });

  it('is true under the old name of a file and a folder the leader renamed only in letter case, and false under the new one', () => {
    const inbox = join(teamRoot, `workers/${WORKER}/files/in`);
    put(`workers/${WORKER}/files/in/a.txt`, 'x');
    put(`workers/${WORKER}/files/in/dir/x`, 'x');
    renameSync(join(inbox, 'a.txt'), join(inbox, 'A.txt'));
    renameSync(join(inbox, 'dir'), join(inbox, 'Dir'));

    expect(leaderFileMissing(teamRoot, `workers/${WORKER}/files/in/a.txt`)).toBe(true);
    expect(leaderFileMissing(teamRoot, `workers/${WORKER}/files/in/dir/x`)).toBe(true);
    expect(leaderFileMissing(teamRoot, `workers/${WORKER}/files/in/A.txt`)).toBe(false);
    expect(leaderFileMissing(teamRoot, `workers/${WORKER}/files/in/Dir/x`)).toBe(false);
  });
});

describe('acceptHostFile', () => {
  const STATUS = `workers/${WORKER}/status.json`;

  it('refuses an empty status.json and leaves the leader file as it was', () => {
    put(STATUS, '{"state":"working","updated_at":"2026-12-31T05:59:00.000Z"}\n');

    const answer = accept(STATUS, {});

    expect(answer.rejected).toEqual(expect.any(String));
    expect(text(STATUS)).toBe('{"state":"working","updated_at":"2026-12-31T05:59:00.000Z"}\n');
  });

  it('refuses a status with another launch attempt and leaves the leader file as it was', () => {
    put(STATUS, '{"state":"idle","updated_at":""}\n');

    const answer = accept(STATUS, { state: 'working', updated_at: iso(0), launch_attempt_id: 'some-older-launch' });

    expect(answer.rejected).toMatch(/launch_attempt_id/);
    expect(text(STATUS)).toBe('{"state":"idle","updated_at":""}\n');
  });

  it('stores a status of the host launch with the panel launch attempt in its place', () => {
    const answer = accept(STATUS, { state: 'working', updated_at: iso(0), launch_attempt_id: HOST_ATTEMPT });

    expect(answer).toEqual({});
    expect(json(STATUS)).toEqual({ state: 'working', updated_at: iso(0), launch_attempt_id: PANEL_ATTEMPT });
  });

  it('does not add a launch attempt to a status that has none', () => {
    expect(accept(STATUS, { state: 'idle', updated_at: iso(0) })).toEqual({});
    expect(json(STATUS)).toEqual({ state: 'idle', updated_at: iso(0) });
  });

  it('moves the clock fields of a provider state by the host clock offset, so the leader reader accepts it', async () => {
    const path = `workers/${WORKER}/provider-state.json`;
    const answer = accept(path, {
      schema_version: 1,
      provider: 'claude',
      source: 'hook',
      state: 'working',
      launch_attempt_id: HOST_ATTEMPT,
      updated_at: iso(FIVE_MINUTES),
      transcript_path: '/host/rollout.jsonl',
    }, { hostState: { now: iso(FIVE_MINUTES), launch_attempt_id: HOST_ATTEMPT, received_ms: NOW } });

    expect(answer).toEqual({});
    expect(json(path)).toEqual({
      schema_version: 1,
      provider: 'claude',
      source: 'hook',
      state: 'working',
      launch_attempt_id: PANEL_ATTEMPT,
      updated_at: iso(0),
    });
    await expect(readProviderState(TEAM, WORKER, base, PANEL_ATTEMPT)).resolves.toMatchObject({
      state: 'working',
      launch_attempt_id: PANEL_ATTEMPT,
      updated_at: iso(0),
    });
  });

  it('moves the clock fields of a heartbeat and a shutdown ack, as the leader readers see them', async () => {
    const heartbeat = `workers/${WORKER}/heartbeat.json`;
    const ack = `workers/${WORKER}/shutdown-ack.json`;
    const hostState = { now: iso(FIVE_MINUTES), launch_attempt_id: HOST_ATTEMPT, received_ms: NOW };

    expect(accept(heartbeat, { pid: 7, last_turn_at: iso(FIVE_MINUTES), turn_count: 2, alive: true }, { hostState })).toEqual({});
    expect(accept(ack, { status: 'accept', reason: 'ok', updated_at: iso(FIVE_MINUTES) }, { hostState })).toEqual({});

    await expect(teamReadWorkerHeartbeat(TEAM, WORKER, base)).resolves.toMatchObject({ last_turn_at: iso(0), pid: 7 });
    await expect(readShutdownAck(TEAM, WORKER, base)).resolves.toEqual({ status: 'accept', reason: 'ok', updated_at: iso(0) });
  });

  it('moves the clock fields by the time the host line arrived, not by the leader clock at the store', () => {
    const path = `workers/${WORKER}/verdict.json`;
    const answer = accept(path, {
      role: 'critic', task_id: '1', verdict: 'approve', summary: 'ok', findings: [], recorded_at: iso(0),
    }, { hostState: { now: iso(0), received_ms: NOW }, nowMs: NOW + 30_000 });

    expect(answer).toEqual({});
    expect(json(path)).toMatchObject({ recorded_at: iso(0) });
  });

  it('leaves an empty or missing clock field alone and moves the others', () => {
    const path = `workers/${WORKER}/verdict.json`;
    const hostState = { now: iso(FIVE_MINUTES), received_ms: NOW };
    expect(accept(path, {
      role: 'critic', task_id: '1', verdict: 'approve', summary: 'ok', findings: [], at: '', recorded_at: iso(FIVE_MINUTES),
    }, { hostState })).toEqual({});
    expect(json(path)).toMatchObject({ at: '', recorded_at: iso(0) });
    expect(json(path)).not.toHaveProperty('updated_at');
  });

  it('refuses a provider state with a missing or another launch attempt and writes nothing', () => {
    const path = `workers/${WORKER}/provider-state.json`;
    const fields = { schema_version: 1, provider: 'claude', source: 'hook', state: 'idle', updated_at: iso(0) };

    expect(accept(path, fields).rejected).toMatch(/launch_attempt_id/);
    expect(accept(path, { ...fields, launch_attempt_id: 'other-launch' }).rejected).toMatch(/launch_attempt_id/);
    expect(existsSync(join(teamRoot, path))).toBe(false);
  });

  it('moves a provider session record to a null transcript path that the conversation reader accepts', async () => {
    const path = `workers/${WORKER}/provider-session.json`;
    const answer = accept(path, {
      schema_version: 1,
      provider: 'claude',
      session_id: 'session-1',
      transcript_path: '/host/rollout.jsonl',
      cwd: '/host/repo',
      launch_attempt_id: HOST_ATTEMPT,
      host_pid: 42,
      source: 'hook',
      recorded_at: iso(0),
    });

    expect(answer).toEqual({});
    expect(json(path)).toMatchObject({ transcript_path: null, launch_attempt_id: PANEL_ATTEMPT });
    await expect(readWorkerConversation(TEAM, WORKER, base)).resolves.toMatchObject({
      session_id: 'session-1',
      transcript_path: null,
      launch_attempt_id: PANEL_ATTEMPT,
    });
  });

  it('refuses a provider session whose session id is not a session id', () => {
    const answer = accept(`workers/${WORKER}/provider-session.json`, {
      schema_version: 1,
      provider: 'claude',
      session_id: 'bad id!',
      transcript_path: null,
      cwd: '/host/repo',
      launch_attempt_id: HOST_ATTEMPT,
      host_pid: null,
      source: 'hook',
      recorded_at: iso(0),
    });

    expect(answer.rejected).toBe('provider-session.json has the wrong shape');
  });

  it('stores a provider failure under the panel launch attempt that the failure reader accepts', async () => {
    const path = `workers/${WORKER}/provider-failure.json`;

    expect(accept(path, { schema_version: 1, error: 'rate_limit', at: iso(0), launch_attempt_id: HOST_ATTEMPT })).toEqual({});

    await expect(readWorkerProviderError(TEAM, base, { name: WORKER, launch_attempt_id: PANEL_ATTEMPT })).resolves.toMatchObject({
      error: 'rate_limit',
      launch_attempt_id: PANEL_ATTEMPT,
    });
  });

  it('stores a file without a launch attempt as it is: a heartbeat with another launch keeps it', () => {
    const path = `workers/${WORKER}/heartbeat.json`;
    const body = { pid: 1, last_turn_at: iso(0), turn_count: 1, alive: true, launch_attempt_id: 'other-launch' };

    expect(accept(path, body)).toEqual({});
    expect(json(path)).toEqual(body);
  });

  it('refuses a heartbeat that has no last_turn_at', () => {
    expect(accept(`workers/${WORKER}/heartbeat.json`, {}).rejected).toBe('heartbeat.json has no last_turn_at');
  });

  it('refuses a shutdown ack that is still pending', () => {
    expect(accept(`workers/${WORKER}/shutdown-ack.json`, { status: 'pending', updated_at: iso(0) }).rejected)
      .toBe('shutdown-ack.json has no accept or reject status');
  });

  it('checks a verdict with the verdict parser, and checks its launch attempt only when it is there', () => {
    const verdict = `workers/${WORKER}/verdict.json`;
    const named = `workers/${WORKER}/verdict-1-a1.json`;

    expect(accept(verdict, { role: 'critic', task_id: '1', verdict: 'maybe', summary: 'ok', findings: [] }).rejected)
      .toBe('verdict_invalid_verdict:maybe');
    expect(accept(verdict, { role: 'critic', task_id: '1', verdict: 'approve', summary: 'ok', findings: [], launch_attempt_id: 'other' }).rejected)
      .toMatch(/launch_attempt_id/);

    expect(accept(verdict, { role: 'critic', task_id: '1', verdict: 'approve', summary: 'ok', findings: [] })).toEqual({});
    expect(json(verdict)).not.toHaveProperty('launch_attempt_id');
    expect(accept(named, { role: 'critic', task_id: '1', verdict: 'revise', summary: 'fix', findings: [], launch_attempt_id: HOST_ATTEMPT })).toEqual({});
    expect(json(named)).toMatchObject({ launch_attempt_id: PANEL_ATTEMPT });
  });

  it('stores a ready file as it is', () => {
    expect(accept(`workers/${WORKER}/.ready`, '')).toEqual({});
    expect(text(`workers/${WORKER}/.ready`)).toBe('');
  });

  it('refuses a task file from the host and leaves the tasks as they were', () => {
    put('tasks/task-1.json', '{"id":"1"}\n');

    expect(accept('tasks/task-1.json', { id: '1', owner: WORKER, claim: { owner: WORKER, token: 'x' } }).rejected)
      .toBe('the host may not send this path for the worker');
    expect(text('tasks/task-1.json')).toBe('{"id":"1"}\n');
  });

  it('refuses a path of another worker, a path that is not a host file, and a path that leaves its area', () => {
    expect(accept(`workers/${OTHER}/status.json`, { state: 'idle', updated_at: iso(0) }).rejected)
      .toBe('the host may not send this path for the worker');
    expect(accept(`workers/${WORKER}/inbox.md`, 'x').rejected).toBe('the host may not send this path for the worker');
    expect(accept(`workers/${WORKER}/files/out/../../../escape.txt`, 'x').rejected).toBeDefined();
    expect(existsSync(join(teamRoot, `workers/${OTHER}/status.json`))).toBe(false);
    expect(existsSync(join(base, 'escape.txt'))).toBe(false);
  });

  it('refuses a JSON file over its size limit before reading it', () => {
    const answer = accept(STATUS, Buffer.alloc(HOST_JSON_MAX_BYTES + 1, 'a'));

    expect(answer.rejected).toBe(`the file is larger than ${HOST_JSON_MAX_BYTES} bytes`);
    expect(existsSync(join(teamRoot, STATUS))).toBe(false);
  });

  it('stores a file under files/out, and refuses one over 64 MiB', () => {
    const path = `workers/${WORKER}/files/out/report.bin`;

    expect(accept(path, Buffer.from([1, 2, 3]))).toEqual({});
    expect(readFileSync(join(teamRoot, path))).toEqual(Buffer.from([1, 2, 3]));
    expect(accept(`workers/${WORKER}/files/out/big.bin`, Buffer.alloc(REMOTE_FILE_MAX_BYTES + 1)).rejected)
      .toBe('the file is larger than 64 MiB');
  });

  it('refuses a new file in a files/out directory that already holds 200 entries, and still replaces an existing one', () => {
    const dir = `workers/${WORKER}/files/out`;
    for (let index = 0; index < REMOTE_DIR_MAX_ENTRIES; index += 1) put(`${dir}/old-${index}.txt`, 'x');

    expect(accept(`${dir}/new.txt`, 'x').rejected).toBe('the directory already holds 200 entries');
    expect(existsSync(join(teamRoot, `${dir}/new.txt`))).toBe(false);
    expect(accept(`${dir}/old-0.txt`, 'replaced')).toEqual({});
    expect(text(`${dir}/old-0.txt`)).toBe('replaced');
  });

  it('stores a new file in a files/out directory that holds 200 subdirectories, because only files count toward the limit', () => {
    const dir = `workers/${WORKER}/files/out`;
    for (let index = 0; index < REMOTE_DIR_MAX_ENTRIES; index += 1) put(`${dir}/sub-${index}/keep.txt`, 'x');

    expect(accept(`${dir}/new.txt`, 'x')).toEqual({});
    expect(text(`${dir}/new.txt`)).toBe('x');
  });

  it('refuses a new directory under files/out when the directory above it already holds 200 entries', () => {
    const dir = `workers/${WORKER}/files/out`;
    for (let index = 0; index < REMOTE_DIR_MAX_ENTRIES; index += 1) put(`${dir}/old-${index}.txt`, 'x');

    expect(accept(`${dir}/new-dir/file.txt`, 'x').rejected).toBe(`the directory already holds ${REMOTE_DIR_MAX_ENTRIES} entries`);
    expect(existsSync(join(teamRoot, `${dir}/new-dir`))).toBe(false);
  });

  it('refuses a new directory in a subdirectory of files/out that already holds 200 entries', () => {
    const dir = `workers/${WORKER}/files/out/sub`;
    for (let index = 0; index < REMOTE_DIR_MAX_ENTRIES; index += 1) put(`${dir}/old-${index}.txt`, 'x');

    expect(accept(`${dir}/new-dir/file.txt`, 'x').rejected).toBe(`the directory already holds ${REMOTE_DIR_MAX_ENTRIES} entries`);
    expect(existsSync(join(teamRoot, `${dir}/new-dir`))).toBe(false);
  });

  it('refuses a host file whose name the leader cannot store, and leaves no temporary file behind', () => {
    const dir = `workers/${WORKER}/files/out`;

    expect(accept(`${dir}/${'n'.repeat(256)}`, 'x').rejected).toEqual(expect.any(String));
    expect(readdirSync(join(teamRoot, dir))).toEqual([]);
  });

  it('refuses a host file whose directory is a file the leader holds', () => {
    const dir = `workers/${WORKER}/files/out`;
    put(`${dir}/report.txt`, 'kept');

    expect(accept(`${dir}/report.txt/part.bin`, 'x').rejected).toEqual(expect.any(String));
    expect(text(`${dir}/report.txt`)).toBe('kept');
  });

  it('refuses a host file whose name is a directory the leader holds, on every platform', () => {
    const dir = `workers/${WORKER}/files/out`;
    put(`${dir}/folder/keep.txt`, 'kept');

    expect(accept(`${dir}/folder`, 'x').rejected).toBe('the leader holds a directory at this path');
    expect(text(`${dir}/folder/keep.txt`)).toBe('kept');
  });

  it('refuses a name that differs from a held name only in letter case where the system ignores case, and stores both names where it does not', () => {
    const dir = `workers/${WORKER}/files/out`;
    put(`${dir}/a.txt`, 'kept');
    put(`${dir}/dir/x`, 'kept');
    const upper = accept(`${dir}/A.txt`, 'new');
    const nested = accept(`${dir}/Dir/x`, 'new');

    if (ignoresLetterCase(teamRoot)) {
      expect(upper.rejected).toBe('the leader holds this file under another form of its name: a.txt');
      expect(nested.rejected).toBe('the leader holds this file under another form of its name: dir');
      expect(text(`${dir}/a.txt`)).toBe('kept');
      expect(text(`${dir}/dir/x`)).toBe('kept');
    } else {
      expect(upper).toEqual({});
      expect(nested).toEqual({});
      expect(text(`${dir}/a.txt`)).toBe('kept');
      expect(text(`${dir}/A.txt`)).toBe('new');
      expect(text(`${dir}/dir/x`)).toBe('kept');
      expect(text(`${dir}/Dir/x`)).toBe('new');
    }
  });

  it.skipIf(process.platform !== 'win32')('refuses a name in another Unicode form when the system finds it by letter case, and keeps the file it holds', () => {
    const dir = `workers/${WORKER}/files/out`;
    // NTFS keeps the two forms apart, but its case folding finds the decomposed name at the upper-case entry, which the NFC entry must not stand for.
    put(`${dir}/E\u0301.txt`, 'kept');
    put(`${dir}/\u00e9.txt`, 'other');

    expect(accept(`${dir}/e\u0301.txt`, 'new').rejected).toMatch(/^the leader holds this file under another form of its name: /);
    expect(text(`${dir}/E\u0301.txt`)).toBe('kept');
  });

  it('replaces a stored file whose name is another Unicode form of the same name, where the system treats the two forms as one name', () => {
    const dir = `workers/${WORKER}/files/out`;
    const stored = `${dir}/cafe\u0301.txt`;
    const sent = `${dir}/caf\u00e9.txt`;
    put(stored, 'old');
    const sameName = existsSync(join(teamRoot, sent));

    expect(accept(sent, 'new')).toEqual({});
    expect(text(sent)).toBe('new');
    expect(readdirSync(join(teamRoot, dir))).toHaveLength(sameName ? 1 : 2);
  });
});
