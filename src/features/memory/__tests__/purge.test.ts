import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { basename, dirname, join, resolve, sep } from 'path';
import { copyName } from '../../memory-bundle/import.js';
import { setConsent } from '../../memory-bundle/sync.js';
import { sha256Hex } from '../../../hooks/wiki/history.js';
import { runWikiLifecycle } from '../../../hooks/wiki/lifecycle.js';
import { globalWikiDir } from '../../../hooks/wiki/memory-index.js';
import { type Claim, writeClaimUnsafe } from '../../../hooks/wiki/claims.js';
import { readPage, withWikiLock } from '../../../hooks/wiki/storage.js';
import { clearWorktreeCache } from '../../../lib/worktree-paths.js';
import { approveEntry, approveGlobalEntry, isApproved, isGlobalApproved } from '../approvals.js';
import { createEntry, type EntryRecord, readEntry, replaceEntry, type ReplaceOptions } from '../entries.js';
import { globalWikiOf } from '../global.js';
import { registerProject } from '../projects.js';
import { copyRowKey, type CopyRowChoice, planPurge, PurgeError, PurgeNameError, purgeEntry, removeCopyRows } from '../purge.js';
import { type DeleteConsent, memoryDeleteCommand } from '../../../cli/commands/memory-delete.js';
import { lockPathFor } from '../../../lib/file-lock.js';
import { openFtsDatabase } from '../../../lib/fts-store.js';
import { TEAM_KEYS_FILE } from '../team-link.js';
import { shareEntry } from '../team.js';

/** The files of one name under one folder whose write fails with a permission error while they are set. A mock, not file modes, so the failure also happens for root. */
const blockedWrite = vi.hoisted(() => ({ folder: '', name: '' }));

vi.mock('../../../lib/atomic-write.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/atomic-write.js')>();
  return {
    ...actual,
    atomicWriteFileSync: (...args: Parameters<typeof actual.atomicWriteFileSync>) => {
      const path = resolve(String(args[0]));
      if (blockedWrite.folder !== '' && path.startsWith(blockedWrite.folder + sep) && basename(path) === blockedWrite.name) {
        throw Object.assign(new Error(`EACCES: permission denied, open '${path}'`), { code: 'EACCES' });
      }
      return actual.atomicWriteFileSync(...args);
    },
  };
});

const ALPHA = 'ALPHA-MARK';
const BETA = 'BETA-MARK';

const itWithLinks = process.platform === 'win32' ? it.skip : it;

let base: string;
let savedHome: string | undefined;
let savedUserProfile: string | undefined;
let savedOmcHome: string | undefined;
let savedStateDir: string | undefined;
let savedMemory: string | undefined;
let savedHistory: string | undefined;
let savedGuard: string | undefined;

beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'purge-')));
  savedHome = process.env.HOME;
  savedUserProfile = process.env.USERPROFILE;
  savedOmcHome = process.env.OMC_HOME;
  savedStateDir = process.env.OMC_STATE_DIR;
  savedMemory = process.env.OMC_MEMORY;
  savedHistory = process.env.OMC_WIKI_HISTORY;
  savedGuard = process.env.OMC_MEMORY_GUARD;
  process.env.HOME = join(base, 'home');
  process.env.USERPROFILE = process.env.HOME;
  process.env.OMC_HOME = join(base, 'omc-home');
  mkdirSync(process.env.HOME, { recursive: true });
  delete process.env.OMC_STATE_DIR;
  // Memory entries run with the memory switch on, which also turns the wiki history on.
  process.env.OMC_MEMORY = '1';
  delete process.env.OMC_WIKI_HISTORY;
  delete process.env.OMC_MEMORY_GUARD;
  clearWorktreeCache();
  // Only Date is faked: the tests name days in 2027 and do not depend on the real date.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2027, 0, 15, 12));
});

afterEach(() => {
  vi.useRealTimers();
  blockedWrite.folder = '';
  restoreEnv('HOME', savedHome);
  restoreEnv('USERPROFILE', savedUserProfile);
  restoreEnv('OMC_HOME', savedOmcHome);
  restoreEnv('OMC_STATE_DIR', savedStateDir);
  restoreEnv('OMC_MEMORY', savedMemory);
  restoreEnv('OMC_WIKI_HISTORY', savedHistory);
  restoreEnv('OMC_MEMORY_GUARD', savedGuard);
  rmSync(base, { recursive: true, force: true });
});

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function project(name: string): string {
  const dir = join(base, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function wikiOf(dir: string): string {
  return join(dir, '.omc', 'wiki');
}

function stateOf(dir: string): string {
  return join(dir, '.omc', 'state');
}

function writeText(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function stem(id: string): string {
  return id.slice(0, -'.md'.length);
}

function requireEntry(dir: string, id: string): EntryRecord {
  const entry = readEntry(dir, id);
  if (entry === null) throw new Error(`no entry ${id}`);
  return entry;
}

/** What a replacement must still find: the revision and file bytes the entry had when it was read. */
function optionsFor(entry: EntryRecord, requestId: string): ReplaceOptions {
  return { expectedRevision: entry.revision, expectedSha256: entry.sha256, requestId };
}

/** Every file under a folder whose text holds the needle. */
function filesContaining(dir: string, needle: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...filesContaining(path, needle));
    else if (entry.isFile() && readFileSync(path, 'utf8').includes(needle)) found.push(path);
  }
  return found;
}

function recallState(previews: Record<string, string>): string {
  const injected = Object.fromEntries(
    Object.entries(previews).map(([id, text]) => [id, { turn: 2, sha256: 'a'.repeat(64), preview: text }]),
  );
  return JSON.stringify({ turn: 2, injected, freeInjected: {}, pointed: {}, seen: {}, seenReady: false, judgeTimeouts: 0, judgeOffUntil: 0, hintTimes: [] });
}

/** A pending recall handle whose items name these public ids and carry the text. */
function handleText(items: Array<{ id: string; text: string }>): string {
  return JSON.stringify({
    runId: 'run-1',
    pid: null,
    procStart: null,
    startedAt: '2027-01-15T11:00:00.000Z',
    settledAt: null,
    items: items.map(item => ({ id: item.id, sha256: 'b'.repeat(64), preview: item.text, text: item.text })),
  });
}

/**
 * An entry that was replaced by another: the old one keeps a version in the history, and both are in the log, the receipts
 * and the conflict copies. The second entry holds ALPHA, the first holds BETA. The first entry is approved.
 */
function seed(name: string): { dir: string; first: string; second: string } {
  const dir = project(name);
  const created = createEntry(dir, { title: 'Cache TTL', body: `Cache TTL is 30 seconds. ${BETA}`, decidedOn: '2027-01-02' });
  const replaced = replaceEntry(
    dir,
    created.id,
    { title: 'Cache TTL v2', body: `Cache TTL is 60 seconds. ${ALPHA}`, decidedOn: '2027-01-03' },
    optionsFor(requireEntry(dir, created.id), 'req-replace-ttl'),
  );
  const omc = join(dir, '.omc');
  const conflicts = join(omc, 'state', 'memory-sync', 'conflicts');
  const stamp = '2027-01-03T10-00-00-000Z';
  writeText(join(conflicts, copyName(stamp, 'laptop', 'incoming', `wiki:${stem(created.id)}`)), `${BETA} conflict copy\n`);
  writeText(join(conflicts, copyName(stamp, 'laptop', 'incoming', `wiki:${stem(replaced.id)}`)), `${ALPHA} conflict copy\n`);
  writeText(
    join(omc, 'state', 'sessions', 's1', 'memory-recall.json'),
    recallState({ [`wiki:${stem(created.id)}`]: BETA, [`wiki:${stem(replaced.id)}`]: ALPHA }),
  );
  writeText(join(omc, 'state', 'memory-recall.json'), recallState({ [`wiki:${stem(replaced.id)}`]: ALPHA }));
  const queue = join(omc, 'state', 'memory-publish', 'queue');
  writeText(join(queue, '1700000000000-aaaaaaaaaaaa.json'), queuedEntry(dir, created.id, `Cache TTL is 30 seconds. ${BETA}`));
  writeText(join(queue, '1700000000001-bbbbbbbbbbbb.json'), queuedEntry(dir, replaced.id, `Cache TTL is 60 seconds. ${ALPHA}`));
  for (const suffix of ['', '-wal', '-shm']) writeText(join(omc, 'state', 'index', `memory.db${suffix}`), `${ALPHA} index\n`);
  approveEntry(dir, created.id, sha256Hex(readFileSync(join(wikiOf(dir), created.id))));
  return { dir, first: created.id, second: replaced.id };
}

/** A publish queue file: a page body waiting for a sink, as enqueuePublish writes it. */
function queuedEntry(dir: string, key: string, body: string): string {
  return JSON.stringify({ project: dir, key, kind: 'wiki', title: key, body, tags: [], sources: [], created: '2027-01-02T00:00:00.000Z', cwd: dir, sinks: ['gbrain'] });
}

/** A project entry and a library entry with the same id, each approved with the sha256 of its own text. */
function seedSameIdApproved(name: string): { dir: string; id: string; projectSha: string; librarySha: string } {
  const dir = project(name);
  const libraryId = createEntry(globalWikiOf(dir), { title: 'Port rule', body: `Reservations keep port 9090. ${ALPHA}` }).id;
  const id = createEntry(dir, { title: 'Port rule', body: 'Project keeps port 8080.' }).id;
  expect(id).toBe(libraryId);
  const projectSha = sha256Hex(readFileSync(join(wikiOf(dir), id)));
  const librarySha = sha256Hex(readFileSync(join(globalWikiOf(dir).wikiDir, id)));
  approveEntry(dir, id, projectSha);
  approveGlobalEntry(id, librarySha);
  return { dir, id, projectSha, librarySha };
}

function claimOf(id: string, subject: string, text: string): Claim {
  return {
    text,
    frontmatter: {
      format: 1,
      id,
      revision: 1,
      lifecycle: 'active',
      subject,
      claim_kind: 'fact',
      assertion_origin: 'source',
      evidence: [],
      recorded_at: '2027-01-02T00:00:00.000Z',
      updated_at: '2027-01-02T00:00:00.000Z',
    },
  };
}

function writeClaim(dir: string, claim: Claim): void {
  withWikiLock(dir, () => writeClaimUnsafe(dir, claim));
}

function writeReceipt(dir: string, requestId: string, request: Record<string, unknown>, claimIds: string[]): void {
  writeText(
    join(wikiOf(dir), '.receipts', `${requestId}.json`),
    JSON.stringify({ requestId, action: 'add', request: { requestId, ...request }, recordedAt: '2027-01-02T00:00:00.000Z', claimIds }, null, 2),
  );
}

describe('purge of a memory entry', () => {
  it('plans every place that keeps the entry text, in the order the purge runs them', () => {
    const { dir, first } = seed('plan');

    expect(planPurge(dir, first).items.map(item => item.kind)).toEqual([
      'receipt',
      'recall',
      'conflict',
      'publish',
      'log',
      'page',
      'history',
      'index-db',
      'index-db',
      'index-db',
      'approval',
    ]);
  });

  it('removes the entry from every store, so no file under the memory keeps its text', () => {
    const { dir, second } = seed('marker');
    expect(filesContaining(base, ALPHA).length).toBeGreaterThan(0);

    const result = purgeEntry(planPurge(dir, second));

    expect(result.remaining).toEqual([]);
    expect(filesContaining(base, ALPHA)).toEqual([]);
    expect(existsSync(join(wikiOf(dir), second))).toBe(false);
  });

  it('leaves the other entries, their versions and their log lines in place', () => {
    const { dir, first, second } = seed('others');
    const other = createEntry(dir, { title: 'Session cache', body: 'Session cache keeps 5 minutes.', decidedOn: '2027-01-02' });
    const secondPage = readFileSync(join(wikiOf(dir), second));

    purgeEntry(planPurge(dir, first));

    expect(readFileSync(join(wikiOf(dir), second))).toEqual(secondPage);
    expect(requireEntry(dir, other.id).title).toBe('Session cache');
    const index = readFileSync(join(wikiOf(dir), 'index.md'), 'utf8');
    expect(index).toContain(`](${second})`);
    expect(index).toContain(`](${other.id})`);
    expect(index).not.toContain(`](${first})`);
    const log = readFileSync(join(wikiOf(dir), 'log.md'), 'utf8');
    expect(log).toContain(`**Pages:** ${second}`);
    expect(log).toContain(`**Pages:** ${other.id}`);
    expect(log).not.toContain(first);
    expect(readdirSync(join(stateOf(dir), 'memory-sync', 'conflicts'))).toHaveLength(1);
    expect(readdirSync(join(stateOf(dir), 'memory-publish', 'queue'))).toEqual(['1700000000001-bbbbbbbbbbbb.json']);
    expect(readFileSync(join(stateOf(dir), 'sessions', 's1', 'memory-recall.json'), 'utf8')).toContain(`"wiki:${stem(second)}"`);
  });

  it('removes the archived copy and the versions of a merged entry, and keeps the entry it was merged into', () => {
    const dir = project('archive');
    const kept = createEntry(dir, { title: 'Cache TTL', body: 'Cache TTL is 30 seconds.', decidedOn: '2027-01-02' });
    const merged = createEntry(dir, { title: 'Cache TTL copy', body: 'Cache TTL is 30 seconds too.', decidedOn: '2027-01-02' });
    runWikiLifecycle(dir, { action: 'merge', page: kept.id, other: merged.id, requestId: 'req-merge-copy', reason: 'duplicate' });
    const archived = join(wikiOf(dir), 'archive', merged.id);
    expect(existsSync(archived)).toBe(true);

    const plan = planPurge(dir, merged.id);
    expect(plan.items.map(item => item.kind)).toEqual(expect.arrayContaining(['receipt', 'archive', 'history']));
    purgeEntry(plan);

    expect(existsSync(archived)).toBe(false);
    expect(existsSync(join(wikiOf(dir), '.history', stem(merged.id)))).toBe(false);
    expect(requireEntry(dir, kept.id).title).toBe('Cache TTL');
    expect(planPurge(dir, merged.id).items).toEqual([]);
  });

  it('removes the claims whose subject is the entry, with their receipts and their recall keys', () => {
    const dir = project('claims');
    const cache = createEntry(dir, { title: 'Cache TTL', body: 'Cache TTL is 30 seconds.', decidedOn: '2027-01-02' });
    const session = createEntry(dir, { title: 'Session cache', body: 'Session cache keeps 5 minutes.', decidedOn: '2027-01-02' });
    writeClaim(dir, claimOf('claim-cache-a', cache.id, 'Cache TTL is 30 seconds.'));
    writeClaim(dir, claimOf('claim-session-b', session.id, 'Session cache keeps 5 minutes.'));
    writeReceipt(dir, 'req-claim-a', { action: 'add', subject: cache.id, text: 'Cache TTL is 30 seconds.' }, ['claim-cache-a']);
    writeReceipt(dir, 'req-claim-b', { action: 'add', subject: session.id, text: 'Session cache keeps 5 minutes.' }, ['claim-session-b']);
    const recall = join(stateOf(dir), 'sessions', 's1', 'memory-recall.json');
    writeText(recall, recallState({ 'claim:claim-cache-a': 'Cache TTL is 30 seconds.' }));

    const plan = planPurge(dir, cache.id);
    expect(plan.items.map(item => item.kind)).toEqual(['receipt', 'recall', 'log', 'page', 'index', 'claim']);
    purgeEntry(plan);

    expect(existsSync(join(wikiOf(dir), 'claims', 'claim-cache-a.md'))).toBe(false);
    expect(existsSync(join(wikiOf(dir), 'claims', 'claim-session-b.md'))).toBe(true);
    expect(existsSync(join(wikiOf(dir), '.receipts', 'req-claim-a.json'))).toBe(false);
    expect(existsSync(join(wikiOf(dir), '.receipts', 'req-claim-b.json'))).toBe(true);
    expect(readFileSync(recall, 'utf8')).not.toContain('claim-cache-a');
  });

  it('finishes an interrupted purge on the next plan and leaves nothing behind', () => {
    const { dir, first, second } = seed('interrupted');
    const plan = planPurge(dir, first);

    // The first three items are the receipt, the recall state and the conflict copy; the run stops after them.
    const partial = purgeEntry({ ...plan, items: plan.items.slice(0, 3) });

    expect(partial.done).toEqual(plan.items.slice(0, 3));
    expect(partial.remaining).toEqual(plan.items.slice(3));
    expect(existsSync(join(wikiOf(dir), first))).toBe(true);

    const resumed = purgeEntry({ ...plan, items: partial.remaining });

    expect(resumed.done).toEqual(partial.remaining);
    expect(resumed.remaining).toEqual([]);
    expect(existsSync(join(wikiOf(dir), first))).toBe(false);
    expect(requireEntry(dir, second).title).toBe('Cache TTL v2');
  });

  itWithLinks('refuses a link where the entry file should be, and removes nothing', () => {
    const dir = project('link');
    createEntry(dir, { title: 'Session cache', body: 'Session cache keeps 5 minutes.', decidedOn: '2027-01-02' });
    const outside = join(base, 'outside.md');
    writeText(outside, 'outside text\n');
    symlinkSync(outside, join(wikiOf(dir), 'ghost.md'));

    expect(() => planPurge(dir, 'ghost.md')).toThrow(PurgeError);
    expect(readFileSync(outside, 'utf8')).toBe('outside text\n');
    expect(lstatSync(join(wikiOf(dir), 'ghost.md')).isSymbolicLink()).toBe(true);
  });

  itWithLinks('refuses a history folder that is reached through a link outside the memory, and removes nothing', () => {
    const dir = project('history-link');
    const created = createEntry(dir, { title: 'Cache TTL', body: 'Cache TTL is 30 seconds.', decidedOn: '2027-01-02' });
    replaceEntry(
      dir,
      created.id,
      { title: 'Cache TTL v2', body: 'Cache TTL is 60 seconds.', decidedOn: '2027-01-03' },
      optionsFor(requireEntry(dir, created.id), 'req-history-link'),
    );
    const history = join(wikiOf(dir), '.history');
    const moved = join(base, 'moved-history');
    renameSync(history, moved);
    symlinkSync(moved, history);

    expect(() => planPurge(dir, created.id)).toThrow(PurgeError);
    expect(existsSync(join(moved, stem(created.id), '1.md'))).toBe(true);
  });

  it('refuses an id that differs from the file name on disk only in letter case, and names the file on disk', () => {
    const dir = project('case');
    const id = createEntry(dir, { title: 'Port rule', body: 'Project keeps port 8080.', decidedOn: '2027-01-02' }).id;
    const other = `${id.charAt(0).toUpperCase()}${id.slice(1)}`;
    expect(other).not.toBe(id);

    expect(() => planPurge(dir, other)).toThrow(PurgeNameError);
    expect(() => planPurge(dir, other)).toThrow(`named ${id} on disk`);
    expect(existsSync(join(wikiOf(dir), id))).toBe(true);
  });

  it('records the deletion marker of an entry that only its archived copy holds', () => {
    const dir = project('archive-marker');
    const kept = createEntry(dir, { title: 'Cache TTL', body: 'Cache TTL is 30 seconds.', decidedOn: '2027-01-02' });
    const merged = createEntry(dir, { title: 'Cache TTL copy', body: 'Cache TTL is 30 seconds too.', decidedOn: '2027-01-02' });
    runWikiLifecycle(dir, { action: 'merge', page: kept.id, other: merged.id, requestId: 'req-merge-marker', reason: 'duplicate' });
    expect(existsSync(join(wikiOf(dir), merged.id))).toBe(false);

    const plan = planPurge(dir, merged.id);
    expect(plan.items.map(item => item.kind)).toContain('archive');
    purgeEntry(plan);

    const markersFile = join(stateOf(dir), 'memory-sync', 'deleted.json');
    const markers = JSON.parse(readFileSync(markersFile, 'utf8')) as { entries: Array<{ key: string }> };
    expect(markers.entries.map(entry => entry.key)).toEqual([`wiki:${stem(merged.id)}`]);
    expect(requireEntry(dir, kept.id).title).toBe('Cache TTL');
  });

  it('names a registered checkout that is not on disk as unavailable, not as skipped, and leaves the project scope alone', () => {
    const dir = project('skip-gone');
    const gone = project('skip-gone-checkout');
    registerProject(gone);
    rmSync(gone, { recursive: true, force: true });
    const libraryId = createEntry(globalWikiOf(dir), { title: 'Port rule', body: `Reservations keep port 9090. ${ALPHA}` }).id;

    const plan = planPurge(dir, libraryId, 'global');
    expect(plan.unavailable).toEqual([gone]);
    expect(plan.skipped).toEqual([]);
    expect(plan.items.map(item => item.kind)).toContain('page');
    expect(planPurge(dir, libraryId, 'project').unavailable).toEqual([]);
  });

  it('refuses an id that is not the file name of an entry', () => {
    const dir = project('ids');

    for (const id of ['../outside.md', 'index.md', 'log.md', 'LOG.md', 'sub/page.md', 'notes.txt']) {
      expect(() => planPurge(dir, id)).toThrow(PurgeError);
    }
  });

  it('plans nothing for an entry that does not exist, and changes nothing', () => {
    const dir = project('unknown');
    createEntry(dir, { title: 'Session cache', body: 'Session cache keeps 5 minutes.', decidedOn: '2027-01-02' });
    const before = filesContaining(base, 'Session cache keeps 5 minutes.');

    const plan = planPurge(dir, 'missing.md');

    expect(plan.items).toEqual([]);
    expect(purgeEntry(plan)).toEqual({ done: [], remaining: [], skipped: [] });
    expect(filesContaining(base, 'Session cache keeps 5 minutes.')).toEqual(before);
  });

  it('removes the approval of the entry and keeps the approval of another entry', () => {
    const { dir, first, second } = seed('approvals');
    const secondSha = sha256Hex(readFileSync(join(wikiOf(dir), second)));
    approveEntry(dir, second, secondSha);
    const firstSha = sha256Hex(readFileSync(join(wikiOf(dir), first)));
    expect(isApproved(dir, first, firstSha)).toBe(true);

    purgeEntry(planPurge(dir, first));

    expect(isApproved(dir, first, firstSha)).toBe(false);
    expect(isApproved(dir, second, secondSha)).toBe(true);
  });

  it('removes a library entry from the library, from the recall state, the conflicts and the index of every project, and keeps the project entry with the same id', () => {
    const dir = project('library');
    const other = project('library-other');
    registerProject(dir);
    registerProject(other);
    const library = globalWikiOf(dir).wikiDir;
    const libraryId = createEntry(globalWikiOf(dir), { title: 'Port rule', body: `Reservations keep port 9090. ${ALPHA}` }).id;
    const projectId = createEntry(dir, { title: 'Port rule', body: 'Project keeps port 8080.' }).id;
    expect(projectId).toBe(libraryId);
    writeText(join(stateOf(dir), 'index', 'memory.db'), `index ${ALPHA}`);
    writeText(join(stateOf(other), 'index', 'memory.db'), `index ${ALPHA}`);
    writeText(join(stateOf(other), 'memory-recall.json'), recallState({ [`global:${stem(libraryId)}`]: ALPHA }));
    writeText(
      join(stateOf(dir), 'memory-sync', 'conflicts', copyName('2027-01-03T10-00-00-000Z', 'laptop', 'incoming', `global:wiki:${stem(libraryId)}`)),
      `${ALPHA} conflict copy\n`,
    );

    const plan = planPurge(dir, libraryId, 'global');
    expect(plan.items.map(item => item.kind)).toEqual(expect.arrayContaining(['page', 'index-db', 'recall', 'conflict']));
    purgeEntry(plan);

    expect(existsSync(join(library, libraryId))).toBe(false);
    expect(existsSync(join(stateOf(dir), 'index', 'memory.db'))).toBe(false);
    expect(existsSync(join(stateOf(other), 'index', 'memory.db'))).toBe(false);
    expect(readFileSync(join(stateOf(other), 'memory-recall.json'), 'utf8')).not.toContain(`global:${stem(libraryId)}`);
    expect(filesContaining(base, ALPHA)).toEqual([]);
    expect(requireEntry(dir, projectId).title).toBe('Port rule');
  });

  it('removes the library index files with a global entry, and leaves them for a project entry', () => {
    const dir = project('library-index');
    const libraryId = createEntry(globalWikiOf(dir), { title: 'Gateway rule', body: `Gateway token rotates quarterly. ${ALPHA}` }).id;
    const projectId = createEntry(dir, { title: 'Project rule', body: 'Project keeps port 8080.' }).id;
    const libraryIndex = join(process.env.OMC_HOME as string, 'global-memory', 'state', 'index');
    for (const name of ['memory.db.v12', 'memory.db.v12-journal']) writeText(join(libraryIndex, name), `${ALPHA} library index\n`);
    writeText(join(libraryIndex, 'notes.txt'), 'kept\n');

    const projectPlan = planPurge(dir, projectId);
    expect(projectPlan.items.filter(item => item.path.startsWith(libraryIndex))).toEqual([]);

    const plan = planPurge(dir, libraryId, 'global');
    expect(plan.items.filter(item => item.kind === 'index-db' && item.path.startsWith(libraryIndex)).map(item => basename(item.path)).sort())
      .toEqual(['memory.db.v12', 'memory.db.v12-journal']);
    purgeEntry(plan);

    expect(existsSync(join(libraryIndex, 'memory.db.v12'))).toBe(false);
    expect(existsSync(join(libraryIndex, 'memory.db.v12-journal'))).toBe(false);
    expect(readFileSync(join(libraryIndex, 'notes.txt'), 'utf8')).toBe('kept\n');
    expect(requireEntry(dir, projectId).title).toBe('Project rule');
  });

  it('removes the library index database with a global entry, and leaves its lock files', () => {
    const dir = project('library-lock');
    const libraryId = createEntry(globalWikiOf(dir), { title: 'Gateway rule', body: `Gateway token rotates quarterly. ${ALPHA}` }).id;
    const libraryIndex = join(process.env.OMC_HOME as string, 'global-memory', 'state', 'index');
    const locks = ['memory.db.v12.build.lock', 'memory.db.v12.vectors.lock'];
    for (const name of ['memory.db.v12', ...locks]) writeText(join(libraryIndex, name), `${ALPHA} library index\n`);

    const plan = planPurge(dir, libraryId, 'global');
    expect(plan.items.filter(item => locks.includes(basename(item.path)))).toEqual([]);
    purgeEntry(plan);

    expect(existsSync(join(libraryIndex, 'memory.db.v12'))).toBe(false);
    for (const name of locks) expect(existsSync(join(libraryIndex, name))).toBe(true);
  });

  it('purges a library entry of the home directory, which is in no project, and creates no .omc there', () => {
    const home = process.env.HOME as string;
    const libraryId = createEntry(globalWikiOf(home), { title: 'Home rule', body: `Home keeps the shared rule. ${ALPHA}` }).id;
    const librarySha = readEntry(globalWikiOf(home), libraryId)?.sha256 ?? '';
    approveGlobalEntry(libraryId, librarySha);

    const plan = planPurge(home, libraryId, 'global');
    expect(plan.root).toBe(home);
    expect(plan.stateRoot).toBeNull();
    expect(plan.items.map(item => item.kind)).toEqual(expect.arrayContaining(['page', 'approval']));
    expect(purgeEntry(plan).remaining).toEqual([]);

    expect(readEntry(globalWikiOf(home), libraryId)).toBeNull();
    expect(isGlobalApproved(libraryId, librarySha)).toBe(false);
    expect(filesContaining(base, ALPHA)).toEqual([]);
    expect(existsSync(join(home, '.omc'))).toBe(false);
  });

  it('records the deletion marker of a library entry of the home directory beside the library', () => {
    const home = process.env.HOME as string;
    const libraryId = createEntry(globalWikiOf(home), { title: 'Home rule', body: `Home keeps the shared rule. ${ALPHA}` }).id;

    purgeEntry(planPurge(home, libraryId, 'global'));

    const markers = JSON.parse(readFileSync(join(dirname(globalWikiDir()), 'deleted.json'), 'utf8')) as { entries: Array<{ key: string }> };
    expect(markers.entries.map(entry => entry.key)).toEqual([`global:wiki:${stem(libraryId)}`]);
    expect(filesContaining(base, ALPHA)).toEqual([]);
    expect(existsSync(join(home, '.omc'))).toBe(false);
  });

  it('refuses a project entry of the home directory, and leaves its library entry and the home directory as they were', () => {
    const home = process.env.HOME as string;
    const libraryId = createEntry(globalWikiOf(home), { title: 'Home rule', body: `Home keeps the shared rule. ${ALPHA}` }).id;

    expect(() => planPurge(home, libraryId)).toThrow(PurgeError);
    expect(readEntry(globalWikiOf(home), libraryId)).not.toBeNull();
    expect(existsSync(join(home, '.omc'))).toBe(false);
  });

  it('without OMC_MEMORY=1 the home directory is refused for a library entry, as before', () => {
    delete process.env.OMC_MEMORY;

    expect(() => planPurge(process.env.HOME as string, 'home-rule.md', 'global')).toThrow(PurgeError);
  });

  it('removes the team copy of an entry, and leaves no copy for the next run', () => {
    const dir = project('team');
    const id = createEntry(dir, { title: 'Session cache', body: 'Session cache keeps 5 minutes.', decidedOn: '2027-01-02' }).id;
    const copy = shareEntry(dir, id).path;
    expect(planPurge(dir, id).items.map(item => item.kind)).toContain('shared');

    const result = purgeEntry(planPurge(dir, id));
    expect(existsSync(copy)).toBe(false);
    expect(result.remaining).toEqual([]);
  });

  itWithLinks('names the team folder when a team copy is a link, and purges the rest of the entry', () => {
    const dir = project('team-link');
    const bakery = createEntry(dir, { title: 'Bakery hours', body: 'Bakery opens at six.', decidedOn: '2027-01-02' }).id;
    const linked = shareEntry(dir, bakery).path;
    const outside = join(base, 'outside-copy.md');
    writeText(outside, 'outside text\n');
    unlinkSync(linked);
    symlinkSync(outside, linked);

    const plan = planPurge(dir, bakery);
    expect(plan.skipped).toEqual([{ kind: 'unreadable', path: join(dir, '.omc', 'wiki-shared'), reason: expect.stringContaining('is a link') }]);
    const result = purgeEntry(plan);

    expect(result.remaining).toEqual([]);
    expect(existsSync(join(wikiOf(dir), bakery))).toBe(false);
    expect(lstatSync(linked).isSymbolicLink()).toBe(true);
    expect(readFileSync(outside, 'utf8')).toBe('outside text\n');
  });

  it('removes the team copy named after the masked title, and keeps the copy of another entry made at the same time', () => {
    const dir = project('team-masked');
    const id = createEntry(dir, { title: 'Deploy key AKIAIOSFODNN7EXAMPLE', body: 'Deploy uses the key.', decidedOn: '2027-01-02' }).id;
    const copy = shareEntry(dir, id).path;
    const other = createEntry(dir, { title: 'Bakery hours', body: 'Bakery opens at six.', decidedOn: '2027-01-02' }).id;
    const otherCopy = shareEntry(dir, other).path;
    expect(requireEntry(dir, other).created).toBe(requireEntry(dir, id).created);
    expect(basename(copy)).not.toMatch(/akiaiosfodnn7example/i);
    expect(planPurge(dir, id).items.map(item => item.kind)).toContain('shared');

    purgeEntry(planPurge(dir, id));

    expect(existsSync(copy)).toBe(false);
    expect(existsSync(otherCopy)).toBe(true);
  });

  it('removes the team copy an earlier version wrote under the entry id, together with the masked one', () => {
    const dir = project('team-legacy');
    const id = createEntry(dir, { title: 'Deploy key AKIAIOSFODNN7EXAMPLE', body: 'Deploy uses the key.', decidedOn: '2027-01-02' }).id;
    const copy = shareEntry(dir, id).path;
    const legacy = join(dirname(copy), id);
    writeText(legacy, readFileSync(copy, 'utf8'));

    purgeEntry(planPurge(dir, id));

    expect(existsSync(legacy)).toBe(false);
    expect(existsSync(copy)).toBe(false);
  });

  it('removes the team copies of an entry under every name, also when the entry is only in the archive', () => {
    const dir = project('team-archived');
    const merged = createEntry(dir, { title: 'Deploy key AKIAIOSFODNN7EXAMPLE', body: 'Deploy uses the key.', decidedOn: '2027-01-02' }).id;
    const kept = createEntry(dir, { title: 'Deploy guide', body: 'Deploy guide text.', decidedOn: '2027-01-02' }).id;
    const copy = shareEntry(dir, merged).path;
    const legacy = join(dirname(copy), merged);
    writeText(legacy, readFileSync(copy, 'utf8'));
    runWikiLifecycle(dir, { action: 'merge', page: kept, other: merged, requestId: 'req-merge-team', reason: 'duplicate' });
    expect(existsSync(join(wikiOf(dir), merged))).toBe(false);
    expect(existsSync(join(wikiOf(dir), 'archive', merged))).toBe(true);

    const plan = planPurge(dir, merged);
    expect(plan.items.filter(item => item.kind === 'shared').map(item => item.path).sort()).toEqual([copy, legacy].sort());
    const result = purgeEntry(plan);

    expect(existsSync(copy)).toBe(false);
    expect(existsSync(legacy)).toBe(false);
    expect(result.remaining).toEqual([]);
  });

  it('finishes a purge that stopped before its team copies went, for an entry that is only in the archive', () => {
    const dir = project('team-restart');
    const merged = createEntry(dir, { title: 'Deploy key AKIAIOSFODNN7EXAMPLE', body: 'Deploy uses the key.', decidedOn: '2027-01-02' }).id;
    const kept = createEntry(dir, { title: 'Deploy guide', body: 'Deploy guide text.', decidedOn: '2027-01-02' }).id;
    const copy = shareEntry(dir, merged).path;
    runWikiLifecycle(dir, { action: 'merge', page: kept, other: merged, requestId: 'req-merge-restart', reason: 'duplicate' });

    const first = planPurge(dir, merged);
    // The run stopped before its team copies and its archived copy were removed.
    purgeEntry({ ...first, items: first.items.filter(item => item.kind !== 'shared' && item.kind !== 'archive') });
    expect(existsSync(copy)).toBe(true);
    expect(existsSync(join(wikiOf(dir), 'archive', merged))).toBe(true);

    const result = purgeEntry(planPurge(dir, merged));

    expect(result.remaining).toEqual([]);
    expect(existsSync(copy)).toBe(false);
    expect(existsSync(join(wikiOf(dir), 'archive', merged))).toBe(false);
    expect(planPurge(dir, merged).items).toEqual([]);
  });

  it('keeps a team file another person wrote under the name of the own copy of this entry, in this run and the next', () => {
    const dir = project('team-file-of-another-person');
    const id = createEntry(dir, { title: 'Bakery hours', body: 'Bakery opens at six.', decidedOn: '2027-01-02' }).id;
    const copy = shareEntry(dir, id).path;
    // A colleague shared an entry with the same title and creation time; their copy is put under the name of the own copy here.
    const colleague = project('team-file-of-another-person-colleague');
    const theirs = shareEntry(colleague, createEntry(colleague, { title: 'Bakery hours', body: 'Bakery opens at seven.', decidedOn: '2027-01-02' }).id).path;
    const theirText = readFileSync(theirs, 'utf8');
    writeText(copy, theirText);

    const first = planPurge(dir, id);
    expect(first.items.map(item => item.kind)).not.toContain('shared');
    expect(first.skipped).toEqual([]);
    const firstResult = purgeEntry(first);
    expect(firstResult.remaining).toEqual([]);
    expect(firstResult.skipped).toEqual([]);
    expect(readFileSync(copy, 'utf8')).toBe(theirText);

    const next = planPurge(dir, id);
    expect(next.items.map(item => item.kind)).not.toContain('shared');
    expect(next.skipped).toEqual([]);
    expect(purgeEntry(next).remaining).toEqual([]);
    expect(readFileSync(copy, 'utf8')).toBe(theirText);
  });

  it('removes its own team copy when the page is already gone, as after an interrupted purge', () => {
    const dir = project('team-by-hand');
    const id = createEntry(dir, { title: 'Bakery hours', body: 'Bakery opens at six.', decidedOn: '2027-01-02' }).id;
    const copy = shareEntry(dir, id).path;
    unlinkSync(join(wikiOf(dir), id));

    const plan = planPurge(dir, id);
    expect(plan.items).toContainEqual({ kind: 'shared', path: copy });
    expect(plan.skipped).toEqual([]);
    const result = purgeEntry(plan);

    expect(result.remaining).toEqual([]);
    expect(existsSync(copy)).toBe(false);
  });

  it('names the team copies without a key when the team key file is gone, and names them again on the next plan', () => {
    const dir = project('team-no-keys');
    const id = createEntry(dir, { title: 'Bakery hours', body: 'Bakery opens at six.', decidedOn: '2027-01-02' }).id;
    const copy = shareEntry(dir, id).path;
    unlinkSync(join(wikiOf(dir), TEAM_KEYS_FILE));
    const skipped = [{ kind: 'without-keys', path: expect.stringContaining(basename(copy)), reason: expect.any(String) }];

    const plan = planPurge(dir, id);
    expect(plan.items.map(item => item.kind)).not.toContain('shared');
    expect(plan.skipped).toEqual(skipped);
    const result = purgeEntry(plan);

    expect(result.error).toBeUndefined();
    expect(existsSync(join(wikiOf(dir), id))).toBe(false);
    expect(existsSync(copy)).toBe(true);
    expect(planPurge(dir, id).skipped).toEqual(skipped);
  });

  it('does not name a team copy of another entry, with another title, when the team key file is gone', () => {
    const dir = project('team-other-title-no-keys');
    const other = createEntry(dir, { title: 'Bakery hours', body: 'Bakery opens at six.', decidedOn: '2027-01-02' }).id;
    const copy = shareEntry(dir, other).path;
    const id = createEntry(dir, { title: 'Port rule', body: 'Port 8080 is open.', decidedOn: '2027-01-02' }).id;
    unlinkSync(join(wikiOf(dir), TEAM_KEYS_FILE));

    const plan = planPurge(dir, id);
    expect(plan.skipped).toEqual([]);
    expect(plan.items.map(item => item.kind)).not.toContain('shared');
    expect(purgeEntry(plan).remaining).toEqual([]);
    expect(existsSync(copy)).toBe(true);
  });

  it('names a team folder file that cannot be read, removes the team copy of the entry, and leaves the unreadable file', () => {
    const dir = project('team-unreadable');
    const id = createEntry(dir, { title: 'Bakery hours', body: 'Bakery opens at six.', decidedOn: '2027-01-02' }).id;
    const copy = shareEntry(dir, id).path;
    const unreadable = join(dirname(copy), 'unreadable-copy.md');
    mkdirSync(unreadable);

    const plan = planPurge(dir, id);
    expect(plan.skipped).toEqual([{ kind: 'unreadable', path: unreadable, reason: expect.any(String) }]);
    const result = purgeEntry(plan);

    expect(result.error).toBeUndefined();
    expect(existsSync(copy)).toBe(false);
    expect(existsSync(unreadable)).toBe(true);
    expect(result.remaining).toEqual([]);
  });

  it('stops part way in this project with the error, the items done and the items left, and a repeated purge finishes them', () => {
    const dir = project('team-stop');
    const id = createEntry(dir, { title: 'Bakery hours', body: 'Bakery opens at six.', decidedOn: '2027-01-02' }).id;
    const copy = shareEntry(dir, id).path;
    blockedWrite.folder = dir;
    blockedWrite.name = 'log.md';
    expect(planPurge(dir, id).items.map(item => item.kind)).toEqual(expect.arrayContaining(['shared', 'log', 'page']));

    const stopped = purgeEntry(planPurge(dir, id));

    expect(stopped.error).toContain('EACCES');
    expect(stopped.done.map(item => item.kind)).toContain('shared');
    expect(stopped.remaining.map(item => item.kind)).toEqual(expect.arrayContaining(['log', 'page']));
    expect(existsSync(copy)).toBe(false);
    expect(existsSync(join(wikiOf(dir), id))).toBe(true);

    blockedWrite.folder = '';
    const resumed = purgeEntry(planPurge(dir, id));

    expect(resumed.error).toBeUndefined();
    expect(resumed.remaining).toEqual([]);
    expect(existsSync(join(wikiOf(dir), id))).toBe(false);
  });

  it('keeps a file named after the entry that carries no team tag', () => {
    const dir = project('team-plain');
    const id = createEntry(dir, { title: 'Bakery hours', body: 'Bakery opens at six.', decidedOn: '2027-01-02' }).id;
    const copy = shareEntry(dir, id).path;
    const plain = join(dirname(copy), id);
    writeText(plain, readFileSync(copy, 'utf8').replace(/^team_entry: .*\n/m, ''));
    const plainText = readFileSync(plain, 'utf8');
    expect(plainText).not.toContain('team_entry:');

    const result = purgeEntry(planPurge(dir, id));

    expect(existsSync(copy)).toBe(false);
    expect(readFileSync(plain, 'utf8')).toBe(plainText);
    expect(result.remaining).toEqual([]);
  });

  it('keeps a team file another person put at the copy path after the plan was made', () => {
    const dir = project('team-replaced');
    const id = createEntry(dir, { title: 'Bakery hours', body: 'Bakery opens at six.', decidedOn: '2027-01-02' }).id;
    const copy = shareEntry(dir, id).path;
    const colleague = project('team-replaced-colleague');
    const theirs = shareEntry(colleague, createEntry(colleague, { title: 'Bakery hours', body: 'Bakery opens at seven.', decidedOn: '2027-01-02' }).id).path;
    const theirText = readFileSync(theirs, 'utf8');

    const plan = planPurge(dir, id);
    expect(plan.items).toContainEqual({ kind: 'shared', path: copy });
    writeText(copy, theirText);
    const result = purgeEntry(plan);

    expect(readFileSync(copy, 'utf8')).toBe(theirText);
    expect(result.done.map(item => item.kind)).not.toContain('shared');
    expect(result.remaining).toEqual([]);
  });

  it('removes a team copy under another name when it carries the entry tag', () => {
    const dir = project('team-renamed');
    const id = createEntry(dir, { title: 'Bakery hours', body: 'Bakery opens at six.', decidedOn: '2027-01-02' }).id;
    const copy = shareEntry(dir, id).path;
    const renamed = join(dirname(copy), 'moved-by-hand.md');
    renameSync(copy, renamed);

    const plan = planPurge(dir, id);
    expect(plan.items).toContainEqual({ kind: 'shared', path: renamed });
    const result = purgeEntry(plan);

    expect(existsSync(renamed)).toBe(false);
    expect(result.remaining).toEqual([]);
  });

  it('names the team folder when its keys cannot be read, and purges the rest of the entry', () => {
    const dir = project('team-keys');
    const id = createEntry(dir, { title: 'Bakery hours', body: 'Bakery opens at six.', decidedOn: '2027-01-02' }).id;
    const copy = shareEntry(dir, id).path;
    const keys = join(wikiOf(dir), TEAM_KEYS_FILE);
    const savedKeys = readFileSync(keys, 'utf8');
    writeText(keys, '{"keys": ');

    const plan = planPurge(dir, id);
    expect(plan.skipped).toEqual([
      { kind: 'unreadable', path: join(dir, '.omc', 'wiki-shared'), reason: expect.stringContaining('team keys cannot be read') },
    ]);
    const result = purgeEntry(plan);

    expect(result.remaining).toEqual([]);
    expect(existsSync(join(wikiOf(dir), id))).toBe(false);
    expect(existsSync(copy)).toBe(true);
    expect(readFileSync(keys, 'utf8')).toBe('{"keys": ');

    // The keys are repaired: the next plan holds only the team copy, and its run removes it.
    writeText(keys, savedKeys);
    const repaired = planPurge(dir, id);
    expect(repaired.items.map(item => item.kind)).toEqual(['shared']);
    expect(repaired.skipped).toEqual([]);
    expect(purgeEntry(repaired).remaining).toEqual([]);
    expect(existsSync(copy)).toBe(false);
  });

  it('keeps the team copy of a project entry when the library entry with the same id is purged', () => {
    const dir = project('team-global');
    const id = createEntry(dir, { title: 'Port rule', body: 'Project keeps port 8080.' }).id;
    const copy = shareEntry(dir, id).path;
    createEntry(globalWikiOf(dir), { title: 'Port rule', body: 'Reservations keep port 9090.' });
    expect(readEntry(globalWikiOf(dir), id)).not.toBeNull();

    const result = purgeEntry(planPurge(dir, id, 'global'));

    expect(result.remaining).toEqual([]);
    expect(readEntry(globalWikiOf(dir), id)).toBeNull();
    expect(existsSync(copy)).toBe(true);
    expect(requireEntry(dir, id).title).toBe('Port rule');
  });

  it('drops the superseded_by that names a removed replacement, keeps the page superseded, and leaves no dangling link', () => {
    const dir = project('predecessor');
    const old = createEntry(dir, { title: 'Cache TTL', body: 'Cache TTL is 30 seconds.', decidedOn: '2027-01-02' });
    const next = replaceEntry(
      dir,
      old.id,
      { title: 'Cache TTL v2', body: 'Cache TTL is 60 seconds.', decidedOn: '2027-01-03' },
      optionsFor(requireEntry(dir, old.id), 'req-predecessor'),
    );

    const plan = planPurge(dir, next.id);
    expect(plan.items.map(item => item.kind)).toContain('predecessor');
    purgeEntry(plan);

    expect(existsSync(join(wikiOf(dir), next.id))).toBe(false);
    expect(requireEntry(dir, old.id)).toMatchObject({ lifecycle: 'superseded' });
    expect(requireEntry(dir, old.id).supersededBy).toBeUndefined();
    expect(planPurge(dir, next.id).items).toEqual([]);
  });

  it('writes the predecessor without a history version that names the removed replacement', () => {
    const dir = project('predecessor-history');
    const old = createEntry(dir, { title: 'Cache TTL', body: 'Cache TTL is 30 seconds.', decidedOn: '2027-01-02' });
    const next = replaceEntry(
      dir,
      old.id,
      { title: 'Cache TTL v2', body: 'Cache TTL is 60 seconds.', decidedOn: '2027-01-03' },
      optionsFor(requireEntry(dir, old.id), 'req-predecessor-history'),
    );
    const history = join(wikiOf(dir), '.history');

    purgeEntry(planPurge(dir, next.id));

    expect(requireEntry(dir, old.id)).toMatchObject({ lifecycle: 'superseded' });
    expect(requireEntry(dir, old.id).supersededBy).toBeUndefined();
    expect(existsSync(history) ? filesContaining(history, next.id) : []).toEqual([]);
  });

  it('keeps the updated time of the predecessor when its replacement is removed', () => {
    const dir = project('predecessor-updated');
    const old = createEntry(dir, { title: 'Cache TTL', body: 'Cache TTL is 30 seconds.', decidedOn: '2027-01-02' });
    const next = replaceEntry(
      dir,
      old.id,
      { title: 'Cache TTL v2', body: 'Cache TTL is 60 seconds.', decidedOn: '2027-01-03' },
      optionsFor(requireEntry(dir, old.id), 'req-predecessor-updated'),
    );
    const updated = readPage(dir, old.id)?.frontmatter.updated;
    expect(updated).toBeDefined();
    // A later clock: a purge that stamps the page now would change its updated time.
    vi.setSystemTime(new Date(2027, 0, 20, 12));

    purgeEntry(planPurge(dir, next.id));

    expect(existsSync(join(wikiOf(dir), next.id))).toBe(false);
    expect(readPage(dir, old.id)?.frontmatter.superseded_by).toBeUndefined();
    expect(readPage(dir, old.id)?.frontmatter.updated).toBe(updated);
  });

  it('removes from a pending recall handle only the items that name the entry', () => {
    const dir = project('handles');
    const id = createEntry(dir, { title: 'Cache TTL', body: 'Cache TTL is 30 seconds.', decidedOn: '2027-01-02' }).id;
    const handle = join(stateOf(dir), 'recall', 'digest.json');
    writeText(
      handle,
      handleText([
        { id: `wiki:${stem(id)}`, text: ALPHA },
        { id: 'wiki:other-entry', text: BETA },
      ]),
    );

    const plan = planPurge(dir, id);
    expect(plan.items.map(item => item.kind)).toContain('recall-handle');
    purgeEntry(plan);

    const left = readFileSync(handle, 'utf8');
    expect(left).not.toContain(ALPHA);
    expect(left).toContain(BETA);
    expect(left).toContain('wiki:other-entry');
  });

  it('records a deletion marker for the entry with its key and a digest, and keeps no text', () => {
    const dir = project('marker');
    const id = createEntry(dir, { title: 'Session cache', body: `Session cache keeps 5 minutes. ${BETA}`, decidedOn: '2027-01-02' }).id;

    purgeEntry(planPurge(dir, id));

    const markers = readFileSync(join(stateOf(dir), 'memory-sync', 'deleted.json'), 'utf8');
    expect(markers).toContain(`"key": "wiki:${stem(id)}"`);
    expect(markers).toMatch(/"version": "[0-9a-f]{64}"/);
    expect(markers).not.toContain(BETA);
  });

  it('with the claims consent records a deletion marker for a claim of the entry, with no text, and removes its conflict copies', () => {
    const dir = project('claim-marker');
    const id = createEntry(dir, { title: 'Cache TTL', body: 'Cache TTL is 30 seconds.', decidedOn: '2027-01-02' }).id;
    writeClaim(dir, claimOf('cache-a', id, `Cache TTL is 30 seconds. ${BETA}`));
    setConsent(dir, { claims: true });
    const conflict = join(stateOf(dir), 'memory-sync', 'conflicts', copyName('2027-01-03T10-00-00-000Z', 'laptop', 'incoming', 'claim:claim-cache-a'));
    writeText(conflict, `${BETA} conflict copy\n`);

    purgeEntry(planPurge(dir, id));

    const markers = readFileSync(join(stateOf(dir), 'memory-sync', 'deleted.json'), 'utf8');
    expect(markers).toContain('"key": "claim:claim-cache-a"');
    expect(markers).not.toContain(BETA);
    expect(existsSync(conflict)).toBe(false);
  });

  it('without the claims consent a purge records the deletion marker of a claim of the entry too, and removes its conflict copies', () => {
    const dir = project('claim-no-consent');
    const id = createEntry(dir, { title: 'Cache TTL', body: 'Cache TTL is 30 seconds.', decidedOn: '2027-01-02' }).id;
    writeClaim(dir, claimOf('cache-a', id, `Cache TTL is 30 seconds. ${BETA}`));
    const conflict = join(stateOf(dir), 'memory-sync', 'conflicts', copyName('2027-01-03T10-00-00-000Z', 'laptop', 'incoming', 'claim:claim-cache-a'));
    writeText(conflict, `${BETA} conflict copy\n`);

    purgeEntry(planPurge(dir, id));

    expect(existsSync(join(wikiOf(dir), 'claims', 'cache-a.md'))).toBe(false);
    const markers = readFileSync(join(stateOf(dir), 'memory-sync', 'deleted.json'), 'utf8');
    expect(markers).toContain('"key": "claim:claim-cache-a"');
    expect(markers).not.toContain(BETA);
    expect(existsSync(conflict)).toBe(false);
  });

  it('leaves no file of the memory or the OMC home with the text of the removed entry', () => {
    const dir = project('no-text');
    const id = createEntry(dir, { title: 'Cache TTL', body: `Cache TTL is 30 seconds. ${ALPHA}`, decidedOn: '2027-01-02' }).id;
    const copy = shareEntry(dir, id).path;
    writeText(join(stateOf(dir), 'index', 'memory.db'), `index ${ALPHA}`);
    writeText(join(stateOf(dir), 'sessions', 's1', 'memory-recall.json'), recallState({ [`wiki:${stem(id)}`]: ALPHA }));
    writeText(join(stateOf(dir), 'recall', 'digest.json'), handleText([{ id: `wiki:${stem(id)}`, text: ALPHA }]));
    writeText(
      join(stateOf(dir), 'memory-sync', 'conflicts', copyName('2027-01-03T10-00-00-000Z', 'laptop', 'incoming', `wiki:${stem(id)}`)),
      `${ALPHA} conflict copy\n`,
    );
    expect(existsSync(copy)).toBe(true);
    expect(filesContaining(base, ALPHA).length).toBeGreaterThan(0);

    purgeEntry(planPurge(dir, id));

    expect(filesContaining(base, ALPHA)).toEqual([]);
  });

  it('removes the approval of the library entry and keeps the approval of the project entry with the same id', () => {
    const { dir, id, projectSha, librarySha } = seedSameIdApproved('approval-library');

    purgeEntry(planPurge(dir, id, 'global'));

    expect(isGlobalApproved(id, librarySha)).toBe(false);
    expect(isApproved(dir, id, projectSha)).toBe(true);
    expect(requireEntry(dir, id).title).toBe('Port rule');
  });

  it('removes the approval of the project entry and keeps the approval of the library entry with the same id', () => {
    const { dir, id, projectSha, librarySha } = seedSameIdApproved('approval-project');

    purgeEntry(planPurge(dir, id));

    expect(isApproved(dir, id, projectSha)).toBe(false);
    expect(isGlobalApproved(id, librarySha)).toBe(true);
    expect(existsSync(join(globalWikiOf(dir).wikiDir, id))).toBe(true);
  });

  it('plans nothing for the library when the id is only in the project, and keeps the project approval', () => {
    const dir = project('approval-typo');
    const id = createEntry(dir, { title: 'Port rule', body: 'Project keeps port 8080.' }).id;
    const sha = sha256Hex(readFileSync(join(wikiOf(dir), id)));
    approveEntry(dir, id, sha);

    const plan = planPurge(dir, id, 'global');

    expect(plan.items).toEqual([]);
    expect(purgeEntry(plan)).toEqual({ done: [], remaining: [], skipped: [] });
    expect(isApproved(dir, id, sha)).toBe(true);
    expect(requireEntry(dir, id).title).toBe('Port rule');
  });

  it('names a registered project it cannot read, purges the readable ones and leaves the project scope alone', () => {
    const dir = project('skip-own');
    const broken = project('skip-broken');
    registerProject(broken);
    const good = project('skip-good');
    registerProject(good);
    const libraryId = createEntry(globalWikiOf(dir), { title: 'Port rule', body: `Reservations keep port 9090. ${ALPHA}` }).id;
    writeText(join(stateOf(good), 'memory-recall.json'), recallState({ [`global:${stem(libraryId)}`]: ALPHA }));
    writeText(join(broken, '.git'), `gitdir: ${join(base, 'missing-git-dir')}\n`);

    const plan = planPurge(dir, libraryId, 'global');
    expect(plan.skipped.map(skip => skip.path)).toEqual([broken]);
    expect(plan.items.map(item => item.kind)).toEqual(expect.arrayContaining(['page', 'recall']));
    purgeEntry(plan);

    expect(existsSync(join(globalWikiOf(dir).wikiDir, libraryId))).toBe(false);
    expect(readFileSync(join(stateOf(good), 'memory-recall.json'), 'utf8')).not.toContain(`global:${stem(libraryId)}`);
    expect(planPurge(dir, libraryId, 'project').skipped).toEqual([]);
  });

  it('names the other project where a write fails, and purges the rest of the other projects and the library', () => {
    const dir = project('skip-write');
    const first = project('skip-write-first');
    const second = project('skip-write-second');
    registerProject(first);
    registerProject(second);
    const libraryId = createEntry(globalWikiOf(dir), { title: 'Port rule', body: `Reservations keep port 9090. ${ALPHA}` }).id;
    writeText(join(stateOf(first), 'memory-recall.json'), recallState({ [`global:${stem(libraryId)}`]: ALPHA }));
    writeText(join(stateOf(second), 'memory-recall.json'), recallState({ [`global:${stem(libraryId)}`]: ALPHA }));
    blockedWrite.folder = first;
    blockedWrite.name = 'memory-recall.json';

    const result = purgeEntry(planPurge(dir, libraryId, 'global'));

    expect(result.skipped).toEqual([{ kind: 'failed', path: expect.stringContaining(first), reason: expect.stringContaining('EACCES') }]);
    expect(result.remaining.map(item => item.kind)).toEqual(['recall']);
    expect(existsSync(join(globalWikiOf(dir).wikiDir, libraryId))).toBe(false);
    expect(readFileSync(join(stateOf(first), 'memory-recall.json'), 'utf8')).toContain(`global:${stem(libraryId)}`);
    expect(readFileSync(join(stateOf(second), 'memory-recall.json'), 'utf8')).not.toContain(`global:${stem(libraryId)}`);
  });

  it('stops at a write that fails in this project, before the page of the entry is removed', () => {
    const dir = project('skip-own-write');
    const id = createEntry(dir, { title: 'Session cache', body: 'Session cache keeps 5 minutes.', decidedOn: '2027-01-02' }).id;
    writeText(join(stateOf(dir), 'memory-recall.json'), recallState({ [`wiki:${stem(id)}`]: ALPHA }));
    blockedWrite.folder = dir;
    blockedWrite.name = 'memory-recall.json';

    const result = purgeEntry(planPurge(dir, id));

    expect(result.error).toContain('EACCES');
    expect(result.done.map(item => item.kind)).not.toContain('page');
    expect(result.remaining.map(item => item.kind)).toEqual(expect.arrayContaining(['recall', 'page']));
    expect(existsSync(join(wikiOf(dir), id))).toBe(true);
  });

  it('removes a library entry from the recall state of the library, the sessions included, and keeps the other entries', () => {
    const dir = project('library-recall');
    const libraryId = createEntry(globalWikiOf(dir), { title: 'Port rule', body: `Reservations keep port 9090. ${ALPHA}` }).id;
    const otherId = createEntry(globalWikiOf(dir), { title: 'Other rule', body: `Other rule keeps port 7070. ${BETA}` }).id;
    const library = dirname(globalWikiDir());
    const legacy = join(library, 'state', 'memory-recall.json');
    const session = join(library, 'state', 'sessions', 'library-session', 'memory-recall.json');
    const both = recallState({ [`global:${stem(libraryId)}`]: ALPHA, [`global:${stem(otherId)}`]: BETA });
    writeText(legacy, both);
    writeText(session, both);

    const plan = planPurge(dir, libraryId, 'global');
    expect(plan.items.map(item => item.path)).toEqual(expect.arrayContaining([legacy, session]));
    const result = purgeEntry(plan);

    expect(result.error).toBeUndefined();
    for (const path of [legacy, session]) {
      const text = readFileSync(path, 'utf8');
      expect(text).not.toContain(`global:${stem(libraryId)}`);
      expect(text).toContain(`global:${stem(otherId)}`);
    }
  });

  it('removes a library entry from its pending recall handle, and leaves the handle of another entry byte for byte', () => {
    const dir = project('library-handles');
    const libraryId = createEntry(globalWikiOf(dir), { title: 'Port rule', body: `Reservations keep port 9090. ${ALPHA}` }).id;
    const otherId = createEntry(globalWikiOf(dir), { title: 'Other rule', body: `Other rule keeps port 7070. ${BETA}` }).id;
    const state = join(dirname(globalWikiDir()), 'state');
    const mine = join(state, 'recall', 'library-digest.json');
    const other = join(state, 'recall', 'other-digest.json');
    writeText(mine, handleText([{ id: `global:${stem(libraryId)}`, text: ALPHA }]));
    writeText(other, handleText([{ id: `global:${stem(otherId)}`, text: BETA }]));
    const otherBefore = readFileSync(other, 'utf8');

    const plan = planPurge(dir, libraryId, 'global');
    expect(plan.items).toContainEqual({ kind: 'recall-handle', path: mine });
    const result = purgeEntry(plan);

    expect(result.error).toBeUndefined();
    expect(filesContaining(state, ALPHA)).toEqual([]);
    expect(readFileSync(other, 'utf8')).toBe(otherBefore);
  });

  it('removes a home directory library entry from its pending recall handle', () => {
    const home = process.env.HOME as string;
    const libraryId = createEntry(globalWikiOf(home), { title: 'Home rule', body: `Home keeps the shared rule. ${ALPHA}` }).id;
    const state = join(dirname(globalWikiDir()), 'state');
    writeText(join(state, 'recall', 'home-digest.json'), handleText([{ id: `global:${stem(libraryId)}`, text: ALPHA }]));

    const result = purgeEntry(planPurge(home, libraryId, 'global'));

    expect(result.remaining).toEqual([]);
    expect(filesContaining(state, ALPHA)).toEqual([]);
  });

  itWithLinks('refuses a link among the pending recall handles of the library, and removes nothing', () => {
    const dir = project('library-handle-link');
    const libraryId = createEntry(globalWikiOf(dir), { title: 'Port rule', body: `Reservations keep port 9090. ${ALPHA}` }).id;
    const handles = join(dirname(globalWikiDir()), 'state', 'recall');
    const outside = join(base, 'outside-handle.json');
    writeText(outside, handleText([{ id: `global:${stem(libraryId)}`, text: ALPHA }]));
    mkdirSync(handles, { recursive: true });
    symlinkSync(outside, join(handles, 'linked.json'));

    expect(() => planPurge(dir, libraryId, 'global')).toThrow(PurgeError);
    expect(readFileSync(outside, 'utf8')).toContain(ALPHA);
    expect(readEntry(globalWikiOf(dir), libraryId)).not.toBeNull();
  });
});

describe('removing the chosen copy rows', () => {
  const TEXT = 'Reservations keep port 8080 for the team rule.';

  function lineChoice(path: string, line: number, text: string): CopyRowChoice {
    return { storeId: 'notepad', path, row: { kind: 'line', line, text } };
  }

  it('removes only the chosen line and keeps its neighbours', () => {
    const dir = project('rows-lines');
    const path = join(dir, 'notes.md');
    writeText(path, `first line\n${TEXT}\nlast line\n`);

    const result = removeCopyRows([lineChoice(path, 2, TEXT)]);

    expect(result.refused).toEqual([]);
    expect(result.done).toHaveLength(1);
    expect(readFileSync(path, 'utf8')).toBe('first line\nlast line\n');
  });

  it('removes the chosen lines of one file in one change, and keeps the others in their order', () => {
    const dir = project('rows-many');
    const path = join(dir, 'notes.md');
    writeText(path, `keep a\n${TEXT}\nkeep b\n${TEXT}\nkeep c\n`);

    const result = removeCopyRows([lineChoice(path, 2, TEXT), lineChoice(path, 4, TEXT)]);

    expect(result.refused).toEqual([]);
    expect(readFileSync(path, 'utf8')).toBe('keep a\nkeep b\nkeep c\n');
  });

  it('refuses a line whose text changed after the list was shown, and changes nothing', () => {
    const dir = project('rows-changed');
    const path = join(dir, 'notes.md');
    writeText(path, `first line\n${TEXT} Edited later.\nlast line\n`);

    const result = removeCopyRows([lineChoice(path, 2, TEXT)]);

    expect(result.done).toEqual([]);
    expect(result.refused).toEqual([expect.objectContaining({ reason: expect.stringContaining('changed since the list was shown') })]);
    expect(readFileSync(path, 'utf8')).toContain('Edited later.');
  });

  it('refuses a file a running process holds a lock beside, and changes nothing', () => {
    const dir = project('rows-lock');
    const path = join(dir, 'notes.md');
    writeText(path, `${TEXT}\n`);
    writeText(lockPathFor(path), '{}');

    const result = removeCopyRows([lineChoice(path, 1, TEXT)]);

    expect(result.done).toEqual([]);
    expect(result.refused).toEqual([expect.objectContaining({ reason: expect.stringContaining('in use') })]);
    expect(readFileSync(path, 'utf8')).toBe(`${TEXT}\n`);
  });

  it('refuses a JSON file, which is never edited line by line', () => {
    const dir = project('rows-json');
    const path = join(dir, 'store.json');
    writeText(path, `{\n  "text": "${TEXT}"\n}\n`);

    const result = removeCopyRows([lineChoice(path, 2, `  "text": "${TEXT}"`)]);

    expect(result.done).toEqual([]);
    expect(result.refused).toEqual([expect.objectContaining({ reason: 'a JSON file is not edited line by line' })]);
  });

  it('removes only the chosen database row, and refuses a row whose value changed', () => {
    const dir = project('rows-db');
    const path = join(dir, 'store.db');
    const handle = openFtsDatabase(path);
    handle.db.exec('CREATE TABLE notes (body TEXT)');
    for (const body of ['first', 'middle', 'last']) handle.db.prepare('INSERT INTO notes (body) VALUES (?)').run(body);
    handle.close();
    const choices: CopyRowChoice[] = [
      { storeId: 'observations', path, row: { kind: 'row', table: 'notes', rowid: 2, column: 'body', text: 'middle' } },
      { storeId: 'observations', path, row: { kind: 'row', table: 'notes', rowid: 3, column: 'body', text: 'not the last' } },
    ];

    const result = removeCopyRows(choices);

    expect(result.done).toHaveLength(1);
    expect(result.refused).toEqual([expect.objectContaining({ reason: expect.stringContaining('changed since the list was shown') })]);
    const reopened = openFtsDatabase(path);
    const left = reopened.db.prepare('SELECT body FROM notes ORDER BY rowid').all() as Array<{ body: string }>;
    reopened.close();
    expect(left.map(row => row.body)).toEqual(['first', 'last']);
  });

  it('gives a key that changes with the text, and the same key for the same row', () => {
    const row = { kind: 'line' as const, line: 2, text: TEXT };
    expect(copyRowKey('/notes.md', row)).toBe(copyRowKey('/notes.md', { ...row }));
    expect(copyRowKey('/notes.md', row)).not.toBe(copyRowKey('/notes.md', { ...row, text: `${TEXT} Edited.` }));
    expect(copyRowKey('/notes.md', row)).toMatch(/^[0-9a-f]{12}$/);
  });
});

describe('the plan memory delete prints before it asks', () => {
  // Without a terminal and without --yes the command prints the plan and returns 2: nothing is asked and nothing is deleted.
  const noTerminal: DeleteConsent = {
    interactive: false,
    confirm: async () => {
      throw new Error('the question must not be asked without a terminal');
    },
  };

  async function printedPlan(id: string, options: { project: string; global?: boolean }): Promise<string> {
    const lines: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(await memoryDeleteCommand(id, options, noTerminal)).toBe(2);
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
    return lines.join('\n');
  }

  it('names the registered checkouts not on disk for --global, and the projects OMC does not know', async () => {
    const dir = project('plan-global');
    const gone = project('plan-global-gone');
    registerProject(gone);
    rmSync(gone, { recursive: true, force: true });
    const libraryId = createEntry(globalWikiOf(dir), { title: 'Port rule', body: `Reservations keep port 9090. ${ALPHA}` }).id;

    const output = await printedPlan(libraryId, { project: dir, global: true });

    expect(output).toContain(`With --global, left out and not cleaned: the registered checkouts not on disk (${gone}) and every project OMC does not know.`);
  });

  it('names no left-out projects for a plan in the project scope', async () => {
    const dir = project('plan-project');
    const id = createEntry(dir, { title: 'Port rule', body: 'Project keeps port 8080.', decidedOn: '2027-01-02' }).id;

    expect(await printedPlan(id, { project: dir })).not.toContain('left out and not cleaned');
  });

  it('says a team copy is matched by its tag, with its text from another entry when no entry of the id is in memory', async () => {
    const dir = project('plan-team');
    const id = createEntry(dir, { title: 'Bakery hours', body: 'Bakery opens at six.', decidedOn: '2027-01-02' }).id;
    const copy = shareEntry(dir, id).path;

    const withEntry = await printedPlan(id, { project: dir });
    expect(withEntry).toContain(`shared: ${copy}`);
    expect(withEntry).toContain("their text may come from another member's entry with this id and key, not from the entry in memory.");

    unlinkSync(join(wikiOf(dir), id));
    const withoutEntry = await printedPlan(id, { project: dir });
    expect(withoutEntry).toContain(
      "their text may come from another member's entry with this id and key, since no entry with this id is in memory.",
    );
    expect(existsSync(copy)).toBe(true);
  });
});
