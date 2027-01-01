import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { executeTeamApiOperation } from '../api-interop.js';
import { executeRemoteTeamApi } from '../remote-api-client.js';
import { remoteWorkerDir } from '../remote-host-store.js';
import { remoteWorkerId } from '../remote-protocol.js';
import { teamStateRoot } from '../state-paths.js';

const TEAM = 'team-a';
const WORKER = 'worker-1';
const LEADER_UNREACHABLE = 'The leader has not answered yet. Run the same command again to get its answer.';
const ENTRY_NAME = /^(\d{12})-(.+)\.json$/;
const CLAIM = { team_name: TEAM, task_id: '1', worker: WORKER, claim_token: 'claim-1' };

interface SeenEntry {
  name: string;
  op: string;
  input: Record<string, unknown>;
}

let root: string;
let cwd: string;
let home: string;
let savedOmcHome: string | undefined;
let savedRemoteHome: string | undefined;

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-remote-api-')));
  cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-remote-api-cwd-')));
  savedOmcHome = process.env.OMC_HOME;
  savedRemoteHome = process.env.OMC_TEAM_REMOTE_HOME;
  process.env.OMC_HOME = root;
  delete process.env.OMC_TEAM_REMOTE_HOME;
  home = remoteWorkerDir(remoteWorkerId(TEAM, WORKER, 'instance-1'));
  mkdirSync(join(home, 'outbox'), { recursive: true });
  mkdirSync(join(home, 'replies'), { recursive: true });
});

afterEach(() => {
  if (savedOmcHome === undefined) delete process.env.OMC_HOME;
  else process.env.OMC_HOME = savedOmcHome;
  if (savedRemoteHome === undefined) delete process.env.OMC_TEAM_REMOTE_HOME;
  else process.env.OMC_TEAM_REMOTE_HOME = savedRemoteHome;
  rmSync(root, { recursive: true, force: true });
  rmSync(cwd, { recursive: true, force: true });
});

function outbox(): string[] {
  return readdirSync(join(home, 'outbox'));
}

/** Plays the leader: answers each outbox entry once, with the reply that `answer` builds from the entry. */
function leaderAnswers(answer: (entry: SeenEntry) => unknown): { seen: SeenEntry[]; stop: () => void } {
  const seen: SeenEntry[] = [];
  const timer = setInterval(() => {
    for (const name of readdirSync(join(home, 'outbox')).sort()) {
      const match = ENTRY_NAME.exec(name);
      if (match === null || seen.some((entry) => entry.name === name)) continue;
      const record = JSON.parse(readFileSync(join(home, 'outbox', name), 'utf8')) as { op: string; input: Record<string, unknown> };
      const entry = { name, op: record.op, input: record.input };
      seen.push(entry);
      writeFileSync(join(home, 'replies', `${match[2]}.json`), JSON.stringify(answer(entry)));
    }
  }, 5);
  return { seen, stop: () => clearInterval(timer) };
}

describe('executeRemoteTeamApi', () => {
  it('keeps the entry of a mutation that got no answer, and the same command later takes its answer', async () => {
    const first = await executeRemoteTeamApi(home, 'claim-task', CLAIM, { waitMs: 100 });
    expect(first).toEqual({ ok: false, operation: 'claim-task', error: { code: 'leader_unreachable', message: LEADER_UNREACHABLE } });
    const [entryName] = outbox();
    expect(outbox()).toHaveLength(1);

    const leader = leaderAnswers(() => ({ ok: true, operation: 'claim-task', data: { claim_token: 'token-1' } }));
    try {
      const second = await executeRemoteTeamApi(home, 'claim-task', CLAIM, { waitMs: 2_000 });
      expect(second).toEqual({ ok: true, operation: 'claim-task', data: { claim_token: 'token-1' } });
      expect(leader.seen.map((entry) => entry.name)).toEqual([entryName]);
      expect(outbox()).toEqual([]);
    } finally {
      leader.stop();
    }
  });

  it('makes one entry for each of two renew-task-claim calls, each with its own answer', async () => {
    let count = 0;
    const leader = leaderAnswers(() => ({ ok: true, operation: 'renew-task-claim', data: { token: `token-${++count}` } }));
    try {
      const first = await executeRemoteTeamApi(home, 'renew-task-claim', CLAIM, { waitMs: 2_000 });
      const second = await executeRemoteTeamApi(home, 'renew-task-claim', CLAIM, { waitMs: 2_000 });
      expect(first).toEqual({ ok: true, operation: 'renew-task-claim', data: { token: 'token-1' } });
      expect(second).toEqual({ ok: true, operation: 'renew-task-claim', data: { token: 'token-2' } });
      expect(leader.seen).toHaveLength(2);
      expect(leader.seen[0].name).not.toBe(leader.seen[1].name);
    } finally {
      leader.stop();
    }
  });

  it('answers a message without a leader with queued:true and keeps its entry; an identical message makes a second entry', async () => {
    const message = { team_name: TEAM, from_worker: WORKER, to_worker: 'leader-fixed', body: 'hello' };
    expect(await executeRemoteTeamApi(home, 'send-message', message, { waitMs: 50 }))
      .toEqual({ ok: true, operation: 'send-message', data: { queued: true } });
    expect(outbox()).toHaveLength(1);

    expect(await executeRemoteTeamApi(home, 'send-message', message, { waitMs: 50 }))
      .toEqual({ ok: true, operation: 'send-message', data: { queued: true } });
    expect(outbox()).toHaveLength(2);
  });

  it('refuses a request larger than 256 KiB before it writes anything', async () => {
    const result = await executeRemoteTeamApi(home, 'send-message', { team_name: TEAM, body: 'x'.repeat(300 * 1024) }, { waitMs: 50 });
    expect(result).toMatchObject({ ok: false, operation: 'send-message', error: { code: 'request_too_large' } });
    expect(outbox()).toEqual([]);
    expect(existsSync(join(home, 'outbox-seq'))).toBe(false);
  });

  it('numbers entries with 12 digits, and the numbers keep rising after the entries are removed', async () => {
    const leader = leaderAnswers(() => ({ ok: true, operation: 'read-config', data: {} }));
    try {
      await executeRemoteTeamApi(home, 'read-config', { team_name: TEAM }, { waitMs: 2_000 });
      expect(outbox()).toEqual([]);
      await executeRemoteTeamApi(home, 'read-config', { team_name: TEAM }, { waitMs: 2_000 });
    } finally {
      leader.stop();
    }
    const [first, second] = leader.seen.map((entry) => entry.name);
    expect(first.slice(0, 12)).toBe('000000000001');
    expect(second.slice(0, 12)).toBe('000000000002');
  });

  it('removes the entry of a read that got no answer and fails with leader_unreachable', async () => {
    const result = await executeRemoteTeamApi(home, 'read-task', { team_name: TEAM, task_id: '1' }, { waitMs: 100 });
    expect(result).toEqual({ ok: false, operation: 'read-task', error: { code: 'leader_unreachable', message: LEADER_UNREACHABLE } });
    expect(outbox()).toEqual([]);
  });
});

describe('executeTeamApiOperation with OMC_TEAM_REMOTE_HOME', () => {
  it('sends a direct send-message to the remote home and writes nothing to the local team state', async () => {
    process.env.OMC_TEAM_REMOTE_HOME = home;
    const leader = leaderAnswers(() => ({ ok: true, operation: 'send-message', data: { queued: true } }));
    try {
      const result = await executeTeamApiOperation('send-message', { team_name: TEAM, from_worker: WORKER, to_worker: 'leader-fixed', body: 'hello' }, cwd);
      expect(result).toEqual({ ok: true, operation: 'send-message', data: { queued: true } });
      expect(leader.seen.map((entry) => [entry.op, entry.input.body])).toEqual([['send-message', 'hello']]);
      expect(existsSync(teamStateRoot(cwd, TEAM))).toBe(false);
    } finally {
      leader.stop();
    }
  });
});
