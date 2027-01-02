import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type ChildProcess, execFileSync, spawn, spawnSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { getGlobalOmcStatePath } from '../../scripts/lib/global-state-root.mjs';
import {
  claimConflicts,
  findWorkRefs,
  recordWorkRef,
  recordWorktreeRef,
  refFromBranch,
  refFromPrompt,
  repoName,
  touchWorkSession,
  workRefsOn,
  type StoredWorkRef,
  type WorkIntent,
} from '../../scripts/lib/work-refs.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;

let home: string;
let savedOmcHome: string | undefined;

function recordFile(sessionId: string): string {
  return getGlobalOmcStatePath('work-refs', `session-${sessionId}.json`);
}

/** The pid of a process that has already exited: spawnSync returns after the child is reaped. */
function deadPid(): number {
  return spawnSync(process.execPath, ['-e', '']).pid;
}

const peers: ChildProcess[] = [];

/** The pid of a process that stays up for the test run. A session is live only while its host pid is, so each host gets its own. */
function livePid(): number {
  const peer = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  peers.push(peer);
  return peer.pid as number;
}

/** Sets the write time of the record of `sessionId` to `at`, as if it was written then. */
function ageRecord(sessionId: string, at: number): void {
  const path = recordFile(sessionId);
  const value = JSON.parse(readFileSync(path, 'utf8'));
  value.written_at = new Date(at).toISOString();
  writeFileSync(path, JSON.stringify(value));
}

function recordRef(sessionId: string, pid: number, number: number, intent: WorkIntent, repo = 'shop'): StoredWorkRef {
  const stored = recordWorkRef({
    sessionId,
    cwd: join(home, sessionId),
    pid,
    ref: { number, repo, intent, source: 'prompt' },
  });
  if (stored === null) throw new Error(`ref of ${sessionId} was not recorded`);
  return stored;
}

beforeEach(() => {
  home = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-work-refs-')));
  savedOmcHome = process.env.OMC_HOME;
  process.env.OMC_HOME = home;
});

afterAll(() => {
  for (const peer of peers) peer.kill();
});

afterEach(() => {
  if (savedOmcHome === undefined) delete process.env.OMC_HOME;
  else process.env.OMC_HOME = savedOmcHome;
  rmSync(home, { recursive: true, force: true });
});

describe('workRefsOn', () => {
  it('is on only for the value 1 of OMC_WORK_REFS', () => {
    expect(workRefsOn({ OMC_WORK_REFS: '1' })).toBe(true);
    expect(workRefsOn({ OMC_WORK_REFS: '0' })).toBe(false);
    expect(workRefsOn({ OMC_WORK_REFS: 'true' })).toBe(false);
    expect(workRefsOn({ OMC_WORK_REFS: '' })).toBe(false);
    expect(workRefsOn({})).toBe(false);
  });
});

describe('refFromPrompt', () => {
  type Expected = { number: number; repo: string | null; intent: WorkIntent } | null;

  it.each<[string, Expected]>([
    ['fix issue #123', { number: 123, repo: null, intent: 'work' }],
    ['Napraw #123, ciąg dalszy #120', { number: 123, repo: null, intent: 'work' }],
    ['review PR #45', { number: 45, repo: null, intent: 'work' }],
    ['pracuj nad #45', { number: 45, repo: null, intent: 'work' }],
    ['zrób #12', { number: 12, repo: null, intent: 'work' }],
    ['co ustaliliśmy w #123?', { number: 123, repo: null, intent: 'mention' }],
    ['fix the thing. Then look at #123', { number: 123, repo: null, intent: 'mention' }],
    ['nie pracuj nad #45', { number: 45, repo: null, intent: 'mention' }],
    ["don't fix #12", { number: 12, repo: null, intent: 'mention' }],
    ['take a look at #123', { number: 123, repo: null, intent: 'mention' }],
    ['fixes #12', { number: 12, repo: null, intent: 'work' }],
    ['fix config.json for #12', { number: 12, repo: null, intent: 'work' }],
    ['see page.html#123', null],
    ['compare #12 and #13', null],
    ['color #112233', null],
    ['step #3', null],
    ['kolor #333', null],
    ['zmień kolor na #333', null],
    ['color: #333', null],
    ['ustaw #333 jako kolor', null],
    ['see index.#333', null],
    ['zrób #333', { number: 333, repo: null, intent: 'work' }],
    ['co ustaliliśmy w #333?', { number: 333, repo: null, intent: 'mention' }],
    ['fix the colour picker #12', { number: 12, repo: null, intent: 'work' }],
  ])('reads %j', (text, expected) => {
    expect(refFromPrompt(text)).toEqual(expected);
  });

  it('reads a URL of an issue or a merge request, and keeps only the repository name in lower case', () => {
    expect(refFromPrompt('Please fix https://github.com/Acme/Shop/pull/77')).toEqual({ number: 77, repo: 'shop', intent: 'work' });
    expect(refFromPrompt('see https://gitlab.example/group/Shop/-/merge_requests/5')).toEqual({ number: 5, repo: 'shop', intent: 'mention' });
  });

  it('reads owner/repo#N with the repository name', () => {
    expect(refFromPrompt('fix acme/Shop#9')).toEqual({ number: 9, repo: 'shop', intent: 'work' });
  });

  it('reads only the first 4000 characters', () => {
    expect(refFromPrompt(`${'x'.repeat(4000)} fix #123`)).toBeNull();
  });
});

describe('refFromBranch', () => {
  it('reads the number of a work branch and nothing from other branches', () => {
    expect(refFromBranch('fix/123-login')).toEqual({ number: 123, repo: null, intent: 'work' });
    expect(refFromBranch('feature-45_x')).toEqual({ number: 45, repo: null, intent: 'work' });
    expect(refFromBranch('release/2026')).toBeNull();
  });
});

describe('repoName', () => {
  it('is the last part of the origin URL, without .git, in lower case', () => {
    const dir = join(home, 'Work-Clone');
    mkdirSync(dir);
    execFileSync('git', ['init', '-q', dir]);
    execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', 'https://example.com/Owner/Shop.git']);
    expect(repoName(dir)).toBe('shop');
  });

  it('is the full project path when there is no origin', () => {
    const dir = join(home, 'Plain-Dir');
    mkdirSync(dir);
    expect(repoName(dir)).toBe(dir);
  });

  it('tells two directories of one name apart when neither has an origin', () => {
    const one = join(home, 'one', 'shop');
    const two = join(home, 'two', 'shop');
    mkdirSync(one, { recursive: true });
    mkdirSync(two, { recursive: true });
    expect(repoName(one)).not.toBe(repoName(two));
  });
});

describe('claimConflicts', () => {
  it('warns only within one project when two directories of one name have no origin', () => {
    const one = join(home, 'one', 'shop');
    const two = join(home, 'two', 'shop');
    mkdirSync(one, { recursive: true });
    mkdirSync(two, { recursive: true });
    const ref = { number: 123, repo: null, intent: 'work' as const, source: 'prompt' as const };
    const alpha = recordWorkRef({ sessionId: 'alpha', cwd: one, pid: livePid(), ref });
    const beta = recordWorkRef({ sessionId: 'beta', cwd: two, pid: livePid(), ref });
    const gamma = recordWorkRef({ sessionId: 'gamma', cwd: one, pid: livePid(), ref });
    expect(alpha).not.toBeNull();
    expect(claimConflicts({ sessionId: 'beta', refs: [beta as StoredWorkRef] })).toEqual([]);
    expect(claimConflicts({ sessionId: 'gamma', refs: [gamma as StoredWorkRef] }).map((conflict) => conflict.sessionId)).toEqual(['alpha']);
  });

  it('warns a second live session that works on the same number', () => {
    recordRef('alpha', livePid(), 123, 'work');
    const stored = recordRef('beta', livePid(), 123, 'work');
    expect(claimConflicts({ sessionId: 'beta', refs: [stored] })).toEqual([
      { sessionId: 'alpha', cwd: resolve(home, 'alpha'), number: 123, repo: 'shop', theirIntent: 'work' },
    ]);
  });

  it('reports a mention from the other session when this session works on the number', () => {
    recordRef('alpha', livePid(), 123, 'mention');
    const stored = recordRef('beta', livePid(), 123, 'work');
    expect(claimConflicts({ sessionId: 'beta', refs: [stored] })).toEqual([
      { sessionId: 'alpha', cwd: resolve(home, 'alpha'), number: 123, repo: 'shop', theirIntent: 'mention' },
    ]);
  });

  it('stays silent when both sessions only mention the number', () => {
    recordRef('alpha', livePid(), 123, 'mention');
    const stored = recordRef('beta', livePid(), 123, 'mention');
    expect(claimConflicts({ sessionId: 'beta', refs: [stored] })).toEqual([]);
  });

  it('reports a pair once, so the same command a second time is silent', () => {
    recordRef('alpha', livePid(), 123, 'work');
    const stored = recordRef('beta', livePid(), 123, 'work');
    expect(claimConflicts({ sessionId: 'beta', refs: [stored] })).toHaveLength(1);
    expect(claimConflicts({ sessionId: 'beta', refs: [stored] })).toEqual([]);
  });

  it('stays silent when the other session is dead', () => {
    recordRef('alpha', deadPid(), 123, 'work');
    const stored = recordRef('beta', livePid(), 123, 'work');
    expect(claimConflicts({ sessionId: 'beta', refs: [stored] })).toEqual([]);
  });

  it('stays silent for the same number in another repository', () => {
    recordRef('alpha', livePid(), 123, 'work', 'other');
    const stored = recordRef('beta', livePid(), 123, 'work', 'shop');
    expect(claimConflicts({ sessionId: 'beta', refs: [stored] })).toEqual([]);
  });
});

describe('recordWorkRef', () => {
  it('keeps the newest ten numbers of a session', () => {
    for (let number = 101; number <= 112; number += 1) recordRef('alpha', livePid(), number, 'mention');
    const numbers = findWorkRefs().map((ref) => ref.number).sort((a, b) => a - b);
    expect(numbers).toEqual(Array.from({ length: 10 }, (_, index) => 103 + index));
  });

  it('keeps a work intent when a mention of the same number follows', () => {
    recordRef('alpha', livePid(), 123, 'work');
    recordRef('alpha', livePid(), 123, 'mention');
    expect(findWorkRefs({ number: 123 }).map((ref) => ref.intent)).toEqual(['work']);
  });
});

describe('findWorkRefs and worktrees', () => {
  it('lists only live sessions', () => {
    recordRef('alpha', deadPid(), 123, 'work');
    recordRef('beta', livePid(), 123, 'work');
    expect(findWorkRefs({ number: 123 }).map((ref) => ref.sessionId)).toEqual(['beta']);
  });

  it('lists a teleported worktree while its directory exists', () => {
    const worktree = join(home, 'worktree-9');
    mkdirSync(worktree);
    recordWorktreeRef({ cwd: worktree, number: 9, repo: 'shop' });
    expect(findWorkRefs({ number: 9 })).toEqual([
      { sessionId: null, cwd: resolve(worktree), number: 9, repo: 'shop', intent: 'work', source: 'teleport', at: expect.any(String) },
    ]);
    rmSync(worktree, { recursive: true, force: true });
    expect(findWorkRefs({ number: 9 })).toEqual([]);
  });
});

describe('cleanup', () => {
  it('removes dead records last written more than seven days ago on the next write, and keeps the rest', () => {
    recordRef('dead-old', deadPid(), 5, 'work');
    recordRef('live-old', livePid(), 6, 'work');
    recordRef('dead-new', deadPid(), 7, 'work');
    const garbage = getGlobalOmcStatePath('work-refs', 'session-garbage.json');
    writeFileSync(garbage, '{not json');
    const old = Date.now() - 8 * DAY_MS;
    ageRecord('dead-old', old);
    ageRecord('live-old', old);

    recordRef('writer', livePid(), 8, 'mention');

    expect(existsSync(recordFile('dead-old'))).toBe(false);
    expect(existsSync(recordFile('live-old'))).toBe(true);
    expect(existsSync(recordFile('dead-new'))).toBe(true);
    expect(existsSync(garbage)).toBe(true);
  });

  it('removes the record of a teleported worktree whose directory is gone on the next write, at once', () => {
    const gone = join(home, 'worktree-gone');
    const kept = join(home, 'worktree-kept');
    mkdirSync(gone);
    mkdirSync(kept);
    recordWorktreeRef({ cwd: gone, number: 9, repo: 'shop' });
    recordWorktreeRef({ cwd: kept, number: 10, repo: 'shop' });
    rmSync(gone, { recursive: true, force: true });
    recordRef('dead-now', deadPid(), 5, 'work');

    recordRef('writer', livePid(), 8, 'mention');

    const worktrees = readdirSync(getGlobalOmcStatePath('work-refs')).filter((name) => name.startsWith('worktree-'));
    expect(worktrees).toHaveLength(1);
    expect(findWorkRefs({ number: 10 }).map((ref) => ref.sessionId)).toEqual([null]);
    expect(existsSync(recordFile('dead-now'))).toBe(true);
  });
});

// Records of one host process: a /clear or a /resume in the same process leaves several records with the same pid.
describe('records of one host process', () => {
  it('reports only the record written last for one host process', () => {
    const host = livePid();
    recordRef('alpha', host, 123, 'work');
    recordRef('beta', host, 123, 'work');
    expect(findWorkRefs({ number: 123 }).map((ref) => ref.sessionId)).toEqual(['beta']);
  });

  it('gives no conflict to a session that replaced the record of its process', () => {
    const host = livePid();
    recordRef('alpha', host, 123, 'work');
    const stored = recordRef('beta', host, 123, 'work');
    expect(claimConflicts({ sessionId: 'beta', refs: [stored] })).toEqual([]);
  });

  it('makes an older session live again when it is touched after another record of its process was written', () => {
    const host = livePid();
    recordRef('alpha', host, 123, 'work');
    recordRef('beta', host, 124, 'work');
    expect(touchWorkSession({ sessionId: 'alpha', cwd: join(home, 'alpha'), pid: host })).toBe(true);
    expect(findWorkRefs({ number: 123 }).map((ref) => ref.sessionId)).toEqual(['alpha']);
    expect(findWorkRefs({ number: 124 })).toEqual([]);
  });

  it('leaves the record alone when its pid and directory did not change and no newer record exists', () => {
    const host = livePid();
    recordRef('alpha', host, 123, 'work');
    const before = readFileSync(recordFile('alpha'), 'utf8');
    expect(touchWorkSession({ sessionId: 'alpha', cwd: join(home, 'alpha'), pid: host })).toBe(false);
    expect(readFileSync(recordFile('alpha'), 'utf8')).toBe(before);
  });

  it('writes nothing when touched for a session without a record', () => {
    expect(touchWorkSession({ sessionId: 'nobody', cwd: home, pid: livePid() })).toBe(false);
    expect(existsSync(recordFile('nobody'))).toBe(false);
  });

  // Why this fails on the code before this change: touchWorkSession returns false for a session without a record, so the record of
  // alpha stays the current one for its process and gamma is told about alpha.
  it('gives no conflict from the record before /clear when the cleared session names no number', () => {
    const host = livePid();
    recordRef('alpha', host, 123, 'work');
    expect(touchWorkSession({ sessionId: 'beta', cwd: join(home, 'beta'), pid: host })).toBe(true);

    const stored = recordRef('gamma', livePid(), 123, 'work');
    expect(claimConflicts({ sessionId: 'gamma', refs: [stored] })).toEqual([]);
    expect(findWorkRefs({ number: 123 }).map((ref) => ref.sessionId)).toEqual(['gamma']);
  });

  // Why this fails on the code before this change: touchWorkSession writes nothing for a session without a record of its own.
  it('writes an empty record for a session cleared without a number when another record of its process exists', () => {
    const host = livePid();
    recordRef('alpha', host, 123, 'work');
    expect(touchWorkSession({ sessionId: 'beta', cwd: join(home, 'beta'), pid: host })).toBe(true);

    const value = JSON.parse(readFileSync(recordFile('beta'), 'utf8'));
    expect(value.pid).toBe(host);
    expect(value.refs).toEqual([]);
  });

  // Guard: passes on the code before this change too. A record of the same pid with another start identity is another process,
  // so it does not make a session without a record write one.
  it('refreshes the record of a pid that another process took since the record was written', () => {
    const host = livePid();
    recordRef('alpha', host, 123, 'work');
    const value = JSON.parse(readFileSync(recordFile('alpha'), 'utf8'));
    const identity = value.pid_start;
    value.pid_start = 'start-of-another-process';
    writeFileSync(recordFile('alpha'), JSON.stringify(value));
    expect(findWorkRefs({ number: 123 })).toEqual([]);

    expect(touchWorkSession({ sessionId: 'alpha', cwd: join(home, 'alpha'), pid: host })).toBe(true);
    expect(JSON.parse(readFileSync(recordFile('alpha'), 'utf8')).pid_start).toBe(identity);
    expect(findWorkRefs({ number: 123 }).map((ref) => ref.sessionId)).toEqual(['alpha']);
  });

  it('writes nothing for a session without a record when the same pid has another start identity', () => {
    const host = livePid();
    recordRef('alpha', host, 123, 'work');
    const value = JSON.parse(readFileSync(recordFile('alpha'), 'utf8'));
    value.pid_start = 'another-start';
    writeFileSync(recordFile('alpha'), JSON.stringify(value));

    expect(touchWorkSession({ sessionId: 'beta', cwd: join(home, 'beta'), pid: host })).toBe(false);
    expect(existsSync(recordFile('beta'))).toBe(false);
  });

  it('writes the new pid of a session that runs in a new process', () => {
    recordRef('alpha', deadPid(), 123, 'work');
    const host = livePid();
    expect(touchWorkSession({ sessionId: 'alpha', cwd: join(home, 'alpha'), pid: host })).toBe(true);
    expect(findWorkRefs({ number: 123 }).map((ref) => ref.sessionId)).toEqual(['alpha']);
  });

  it('keeps a replaced record of a live process past seven days, so its session keeps its numbers on /resume', () => {
    const host = livePid();
    recordRef('alpha', host, 123, 'work');
    recordRef('beta', host, 124, 'work');
    ageRecord('alpha', Date.now() - 8 * DAY_MS);
    expect(findWorkRefs({ number: 123 })).toEqual([]);

    recordRef('writer', livePid(), 8, 'mention');
    expect(existsSync(recordFile('alpha'))).toBe(true);

    expect(touchWorkSession({ sessionId: 'alpha', cwd: join(home, 'alpha'), pid: host })).toBe(true);
    expect(findWorkRefs({ number: 123 }).map((ref) => ref.sessionId)).toEqual(['alpha']);
  });

  it('ignores a record whose write time is not a valid date', () => {
    recordRef('alpha', livePid(), 123, 'work');
    const value = JSON.parse(readFileSync(recordFile('alpha'), 'utf8'));
    value.written_at = 'yesterday';
    writeFileSync(recordFile('alpha'), JSON.stringify(value));
    expect(findWorkRefs({ number: 123 })).toEqual([]);
  });
});
