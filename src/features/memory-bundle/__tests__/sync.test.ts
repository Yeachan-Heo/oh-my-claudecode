/**
 * Sub-step f: synchronisation of the memory bundles of several devices through a shared folder.
 */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryDeleteCommand } from '../../../cli/commands/memory-delete.js';
import { memoryExportCommand, memoryImportCommand, memorySyncCommand } from '../../../cli/commands/memory-bundle.js';
import { loadProjectMemory } from '../../../hooks/project-memory/storage.js';
import { runWikiLifecycle } from '../../../hooks/wiki/lifecycle.js';
import { deletePage, getWikiDir, readAllPages, readPage, withWikiLock, writePage } from '../../../hooks/wiki/storage.js';
import { type Claim, readClaim, writeClaimUnsafe } from '../../../hooks/wiki/claims.js';
import { getNotepadPath } from '../../../hooks/notepad/index.js';
import { getOmcRoot } from '../../../lib/worktree-paths.js';
import { readHistoryRows } from '../../../hooks/wiki/history.js';
import type { WikiImportedFrom } from '../../../hooks/wiki/types.js';
import { globalWikiDir } from '../../../hooks/wiki/memory-index.js';
import { globalWikiOf } from '../../memory/global.js';
import { readBundleDir, refreshBundleIndex, rootIndexData, versionOf, writeBundleDir } from '../bundle.js';
import { buildMemoryBundle, collectElements, maskElement, memoryOmcRootOf, pageElement } from '../collect.js';
import { copyName, importMemoryBundle } from '../import.js';
import { consentOf, deviceIdOf, recordDeletion, setConsent, syncMemory } from '../sync.js';
import { MEMORY_STORES } from '../../memory/stores.js';
import { planPurge, purgeEntry } from '../../memory/purge.js';
import { shareEntry, teamCopiesOfEntry } from '../../memory/team.js';
import { readTeamKeys, TEAM_KEYS_FILE, teamTagOf } from '../../memory/team-link.js';
import { note, tempDir, writeProjectMemory, writeText } from './test-helpers.js';

/** The one file whose write fails with a permission error while it is set. A mock, not file modes, so the failure also happens for root. */
const blockedWrite = vi.hoisted(() => ({ path: '' }));

vi.mock('../../../lib/atomic-write.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/atomic-write.js')>();
  return {
    ...actual,
    atomicWriteFileSync: (...args: Parameters<typeof actual.atomicWriteFileSync>) => {
      if (blockedWrite.path !== '' && resolve(String(args[0])) === blockedWrite.path) {
        throw Object.assign(new Error(`EACCES: permission denied, open '${String(args[0])}'`), { code: 'EACCES' });
      }
      return actual.atomicWriteFileSync(...args);
    },
  };
});

/** The skill files of a project under its two skill folders, as paths from the project root. */
function skillFiles(project: string): string[] {
  return ['.omc/skills', '.agents/skills']
    .flatMap((folder) => {
      const dir = join(project, folder);
      return existsSync(dir) ? readdirSync(dir, { encoding: 'utf8', recursive: true }).filter((name) => name.endsWith('.md')).map((name) => `${folder}/${name}`) : [];
    })
    .sort();
}

function page(filename: string, content: string, updated: string) {
  return {
    filename,
    frontmatter: {
      title: filename, tags: [], created: updated, updated, sources: [], links: [],
      category: 'reference' as const, confidence: 'high' as const, schemaVersion: 1,
    },
    content,
  };
}

/** A page made from an imported entry: the page, with the record of its source entry. */
function importedPage(filename: string, content: string, imported: WikiImportedFrom) {
  const base = page(filename, content, '2026-12-01T10:00:00.000Z');
  return { ...base, frontmatter: { ...base.frontmatter, imported_from: imported } };
}

// The source record of an imported page. Its digests are fixed test values.
const IMPORTED_FROM = {
  system: 'reverie',
  id: 'rev-0001',
  layer: 'l2',
  confidence: 0.82,
  edges: [{ to: 'rev-0002', type: 'evidence', weight: 0.5, created_at: '2026-12-31T00:00:00.000Z' }],
  source_digest: 'a3f1c9e07b52d84e6c1f9a0b3d7e2c58f4a6b9d1e0c3f7a2b5d8e6c4f9a1b0d3',
  page_digest: '7e2b5d8c1f4a9e06b3d2c7f5a8e1b4d9c6f0a3e7b2d5c8f1a4e9b6d3c0f7a2e5',
};
// The AWS example key is a fixed, public test value; it matches the secret mask.
const SECRET = 'AKIAIOSFODNN7EXAMPLE';

describe('omc memory sync', () => {
  let shared: string;
  let logged: string[];
  let errored: string[];

  beforeEach(() => {
    shared = tempDir('omc-sync-shared-');
    logged = [];
    errored = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(' ')); });
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errored.push(args.map(String).join(' ')); });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('keeps a page superseded on the first pull from a device that still has it active, and carries the state back', async () => {
    vi.stubEnv('OMC_WIKI_HISTORY', '1');
    const a = tempDir('omc-sync-lifecycle-a-');
    const b = tempDir('omc-sync-lifecycle-b-');
    for (const project of [a, b]) {
      writePage(project, page('old.md', 'old text\n', '2026-12-01T10:00:00.000Z'));
      writePage(project, page('new.md', 'new text\n', '2026-12-01T10:00:00.000Z'));
    }
    expect(await memorySyncCommand({ project: a, dir: shared, push: true })).toBe(0);
    runWikiLifecycle(b, { action: 'supersede', page: 'new.md', replaces: ['old.md'], expectedRevision: 1, requestId: 'sup-1', reason: 'replaced' });

    expect(await memorySyncCommand({ project: b, dir: shared })).toBe(0);
    expect(readPage(b, 'old.md')?.frontmatter).toMatchObject({ lifecycle: 'superseded', superseded_by: 'new.md' });
    expect(readPage(b, 'new.md')?.frontmatter.supersedes).toEqual(['old.md']);

    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);
    expect(readPage(a, 'old.md')?.frontmatter).toMatchObject({ lifecycle: 'superseded', superseded_by: 'new.md' });
    expect(readPage(a, 'new.md')?.frontmatter.supersedes).toEqual(['old.md']);
  });

  it('carries the imported_from record of a page to another device, and a later sync changes nothing', async () => {
    const a = tempDir('omc-sync-imported-a-');
    const b = tempDir('omc-sync-imported-b-');
    writePage(a, importedPage('imported.md', 'imported text\n', IMPORTED_FROM));
    expect(await memorySyncCommand({ project: a, dir: shared, push: true })).toBe(0);

    expect(await memorySyncCommand({ project: b, dir: shared, pull: true })).toBe(0);
    expect(readPage(b, 'imported.md')?.frontmatter.imported_from).toEqual(IMPORTED_FROM);

    // The first sync of B that pushes publishes its device folder, so that sync writes its files. The sync after it changes nothing on either side.
    expect(await memorySyncCommand({ project: b, dir: shared })).toBe(0);
    logged.length = 0;
    expect(await memorySyncCommand({ project: b, dir: shared })).toBe(0);
    expect(logged.join('\n')).toContain('changed 0');
    logged.length = 0;
    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);
    expect(logged.join('\n')).toContain('changed 0');
    expect(readPage(a, 'imported.md')?.frontmatter.imported_from).toEqual(IMPORTED_FROM);
  });

  it('masks a secret in the imported_from record before a sync carries it to another device', async () => {
    const a = tempDir('omc-sync-imported-secret-a-');
    const b = tempDir('omc-sync-imported-secret-b-');
    writePage(a, importedPage('secret.md', 'secret text\n', { ...IMPORTED_FROM, source: `key ${SECRET}` }));
    expect(await memorySyncCommand({ project: a, dir: shared, push: true })).toBe(0);

    expect(await memorySyncCommand({ project: b, dir: shared, pull: true })).toBe(0);
    const carried = readPage(b, 'secret.md')?.frontmatter.imported_from;
    expect(carried?.id).toBe(IMPORTED_FROM.id);
    expect(carried?.source_digest).toBe(IMPORTED_FROM.source_digest);
    expect(carried?.page_digest).toBe(IMPORTED_FROM.page_digest);
    expect(JSON.stringify(carried)).not.toContain(SECRET);
  });

  /** Two devices with wiki history on and the same pages, both synced once. */
  async function lifecycleDevices(...filenames: string[]): Promise<{ a: string; b: string; sync: (...projects: string[]) => Promise<void> }> {
    vi.stubEnv('OMC_WIKI_HISTORY', '1');
    const a = tempDir('omc-sync-state-a-');
    const b = tempDir('omc-sync-state-b-');
    for (const project of [a, b]) {
      for (const filename of filenames) writePage(project, page(filename, `${filename} text\n`, '2026-12-01T10:00:00.000Z'));
    }
    const sync = async (...projects: string[]) => {
      for (const project of projects) expect(await memorySyncCommand({ project, dir: shared })).toBe(0);
    };
    await sync(a, b);
    return { a, b, sync };
  }

  it('leaves a page active on both devices after an undone supersede, also after a later edit of its text', async () => {
    const { a, b, sync } = await lifecycleDevices('old.md', 'new.md');
    const expectActive = () => {
      for (const project of [a, b]) {
        expect(readPage(project, 'old.md')?.frontmatter.lifecycle).toBeUndefined();
        expect(readPage(project, 'old.md')?.frontmatter.superseded_by).toBeUndefined();
        expect(readPage(project, 'new.md')?.frontmatter.supersedes).toBeUndefined();
      }
    };
    runWikiLifecycle(a, { action: 'supersede', page: 'new.md', replaces: ['old.md'], expectedRevision: 1, requestId: 'sup-1', reason: 'replaced' });
    await sync(a, b);
    expect(readPage(b, 'old.md')?.frontmatter.lifecycle).toBe('superseded');

    runWikiLifecycle(a, { action: 'undo', target: 'sup-1', requestId: 'undo-1', reason: 'mistake' });
    await sync(a, b, a);
    expectActive();

    const current = readPage(b, 'old.md')!;
    writePage(b, { ...current, content: 'edited on B\n', frontmatter: { ...current.frontmatter, updated: '2026-12-02T10:00:00.000Z' } });
    await sync(b, a, b);
    expectActive();
    expect(readPage(a, 'old.md')?.content).toContain('edited on B');
  });

  it('carries the pages a second supersede by the same page adds', async () => {
    const { a, b, sync } = await lifecycleDevices('old1.md', 'old2.md', 'new.md');
    runWikiLifecycle(a, { action: 'supersede', page: 'new.md', replaces: ['old1.md'], expectedRevision: 1, requestId: 'sup-1', reason: 'replaced' });
    await sync(a, b);
    expect(readPage(b, 'new.md')?.frontmatter.supersedes).toEqual(['old1.md']);

    const expectedRevision = readPage(a, 'new.md')!.frontmatter.revision!;
    runWikiLifecycle(a, { action: 'supersede', page: 'new.md', replaces: ['old2.md'], expectedRevision, requestId: 'sup-2', reason: 'replaced' });
    await sync(a, b);
    expect(readPage(b, 'new.md')?.frontmatter.supersedes).toEqual(['old1.md', 'old2.md']);
  });

  it('carries the superseded_by a merge points at the surviving page', async () => {
    const { a, b, sync } = await lifecycleDevices('old.md', 'dup.md', 'keeper.md');
    runWikiLifecycle(a, { action: 'supersede', page: 'dup.md', replaces: ['old.md'], expectedRevision: 1, requestId: 'sup-1', reason: 'replaced' });
    await sync(a, b);

    runWikiLifecycle(a, { action: 'merge', page: 'keeper.md', other: 'dup.md', requestId: 'merge-1', reason: 'same subject' });
    await sync(a, b);
    expect(readPage(b, 'old.md')?.frontmatter.superseded_by).toBe('keeper.md');
  });

  it('keeps no conflict copy for a wiki page that differs only in the revision each device counts', async () => {
    vi.stubEnv('OMC_WIKI_HISTORY', '1');
    const a = tempDir('omc-sync-revision-a-');
    const b = tempDir('omc-sync-revision-b-');
    writePage(a, page('same.md', 'same text\n', '2026-12-01T10:00:00.000Z'));
    writePage(b, page('same.md', 'same text\n', '2026-12-01T10:00:00.000Z'));
    writePage(b, page('same.md', 'same text\n', '2026-12-01T10:00:00.000Z'));
    expect(await memorySyncCommand({ project: a, dir: shared, push: true })).toBe(0);

    logged.length = 0;
    expect(await memorySyncCommand({ project: b, dir: shared, pull: true })).toBe(0);
    expect(logged.join('\n')).toContain('changed 0');
    expect(readPage(b, 'same.md')?.frontmatter.revision).toBe(2);
  });

  it('keeps skills in their folders through an import and three sync rounds, also for two skills with one id', async () => {
    const a = tempDir('omc-sync-skills-a-');
    const b = tempDir('omc-sync-skills-b-');
    writeText(join(a, '.omc', 'skills', 'deploy', 'SKILL.md'), '# deploy\n');
    writeText(join(a, '.agents', 'skills', 'deploy', 'SKILL.md'), '# deploy from agents\n');
    const expected = skillFiles(a);
    expect(expected).toHaveLength(2);

    const bundle = join(tempDir('omc-sync-skills-bundle-'), 'B');
    expect(await memoryExportCommand({ project: a, out: bundle })).toBe(0);
    expect(await memoryImportCommand(bundle, { project: a })).toBe(0);
    expect(skillFiles(a)).toEqual(expected);

    for (let round = 0; round < 3; round++) {
      expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);
      expect(await memorySyncCommand({ project: b, dir: shared })).toBe(0);
    }
    expect(skillFiles(a)).toEqual(expected);
    expect(skillFiles(b)).toEqual(expected);
  });

  it('carries a note from device A to device B, and a second sync on both changes nothing', async () => {
    const a = tempDir('omc-sync-a-');
    const b = tempDir('omc-sync-b-');
    await writeProjectMemory(a, [note('shared note from A')]);

    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);
    expect(await memorySyncCommand({ project: b, dir: shared })).toBe(0);
    expect((await loadProjectMemory(b))?.customNotes.map((entry) => entry.content)).toEqual(['shared note from A']);

    logged.length = 0;
    expect(await memorySyncCommand({ project: b, dir: shared })).toBe(0);
    expect(logged.join('\n')).toContain('changed 0');
    logged.length = 0;
    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);
    expect(logged.join('\n')).toContain('changed 0');
    expect((await loadProjectMemory(a))?.customNotes).toHaveLength(1);
  });

  it('keeps the newer of two different versions of one wiki page and puts the other in the conflicts folder', async () => {
    const a = tempDir('omc-sync-conflict-a-');
    const b = tempDir('omc-sync-conflict-b-');
    writePage(a, page('shared.md', 'A version\n', '2026-12-01T10:00:00.000Z'));
    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);

    writePage(b, page('shared.md', 'B version\n', '2026-12-02T10:00:00.000Z'));
    expect(await memorySyncCommand({ project: b, dir: shared })).toBe(0);

    const current = (await readAllPages(b)).find((entry) => entry.filename === 'shared.md');
    expect(current?.content).toBe('B version\n');
    const conflicts = join(getOmcRoot(b), 'state', 'memory-sync', 'conflicts');
    expect(existsSync(conflicts)).toBe(true);
    expect(readdirSync(conflicts).length).toBeGreaterThanOrEqual(1);
    expect(readdirSync(conflicts).map((name) => readFileSync(join(conflicts, name), 'utf8')).join('\n')).toContain('A version');

    // A syncs again. A has not changed the page since its last sync and B has, so A takes B's version.
    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);
    expect((await readAllPages(a)).find((entry) => entry.filename === 'shared.md')?.content).toBe('B version\n');
  });

  it('pulls into an empty folder the same set of pages and notes as the device it came from', async () => {
    const a = tempDir('omc-sync-pull-a-');
    await writeProjectMemory(a, [note('pulled note')]);
    writePage(a, page('pulled.md', 'pulled page\n', '2026-12-03T10:00:00.000Z'));
    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);

    const c = tempDir('omc-sync-pull-c-');
    expect(await memorySyncCommand({ project: c, dir: shared, pull: true })).toBe(0);
    expect((await readAllPages(c)).map((entry) => entry.filename).sort()).toEqual(['pulled.md']);
    expect((await loadProjectMemory(c))?.customNotes.map((entry) => entry.content)).toEqual(['pulled note']);
  });

  it('rejects a damaged device package with exit 2 and still imports the other devices', async () => {
    const a = tempDir('omc-sync-damaged-a-');
    await writeProjectMemory(a, [note('good note')]);
    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);

    // The name sorts before every device id, so a rejection that stops the loop would skip the good device.
    const broken = join(shared, '000-broken');
    mkdirSync(broken, { recursive: true });
    writeFileSync(join(broken, 'index.md'), 'not an index\n');
    writeFileSync(join(broken, 'notes.md'), 'damaged\n');

    const d = tempDir('omc-sync-damaged-d-');
    expect(await memorySyncCommand({ project: d, dir: shared, pull: true })).toBe(2);
    expect(errored.concat(logged).join('\n')).toContain('000-broken');
    expect((await loadProjectMemory(d))?.customNotes.map((entry) => entry.content)).toEqual(['good note']);
  });

  it('keeps one copy of a note with a commit SHA and a private block through repeated syncs on both devices', async () => {
    const a = tempDir('omc-sync-sha-a-');
    const b = tempDir('omc-sync-sha-b-');
    const local = 'Fixed in 0123456789abcdef0123456789abcdef01234567 <private>draft</private>';
    await writeProjectMemory(a, [note(local)]);
    for (const project of [a, b, a, b]) expect(await memorySyncCommand({ project, dir: shared })).toBe(0);
    expect((await loadProjectMemory(a))?.customNotes.map((entry) => entry.content)).toEqual([local]);
    expect((await loadProjectMemory(b))?.customNotes).toHaveLength(1);
  });

  it('takes a page that changed on one device only, without a conflict copy', async () => {
    const a = tempDir('omc-sync-base-a-');
    const b = tempDir('omc-sync-base-b-');
    writePage(a, page('base.md', 'v1\n', '2026-12-01T10:00:00.000Z'));
    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);
    expect(await memorySyncCommand({ project: b, dir: shared })).toBe(0);
    expect((await readAllPages(b)).find((entry) => entry.filename === 'base.md')?.content).toBe('v1\n');

    writePage(a, page('base.md', 'v2\n', '2026-12-02T10:00:00.000Z'));
    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);
    expect(await memorySyncCommand({ project: b, dir: shared })).toBe(0);
    expect((await readAllPages(b)).find((entry) => entry.filename === 'base.md')?.content).toBe('v2\n');
    expect(existsSync(join(getOmcRoot(b), 'state', 'memory-sync', 'conflicts'))).toBe(false);
  });

  it('takes the incoming version when both devices changed a page to the same updated time, and keeps the local text as a conflict copy', async () => {
    const a = tempDir('omc-sync-tie-a-');
    const b = tempDir('omc-sync-tie-b-');
    writePage(a, page('tie.md', 'v0\n', '2026-12-01T10:00:00.000Z'));
    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);
    expect(await memorySyncCommand({ project: b, dir: shared })).toBe(0);

    writePage(a, page('tie.md', 'A tie\n', '2026-12-02T10:00:00.000Z'));
    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);
    writePage(b, page('tie.md', 'B tie\n', '2026-12-02T10:00:00.000Z'));
    expect(await memorySyncCommand({ project: b, dir: shared })).toBe(0);

    expect((await readAllPages(b)).find((entry) => entry.filename === 'tie.md')?.content).toBe('A tie\n');
    const conflicts = join(getOmcRoot(b), 'state', 'memory-sync', 'conflicts');
    expect(readdirSync(conflicts).map((name) => readFileSync(join(conflicts, name), 'utf8')).join('\n')).toContain('B tie');

    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);
    expect((await readAllPages(a)).find((entry) => entry.filename === 'tie.md')?.content).toBe('A tie\n');
  });

  it('makes a new device id when the id on disk was made on another host, and keeps the old device folder', async () => {
    const a = tempDir('omc-sync-host-');
    await writeProjectMemory(a, [note('host note')]);
    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);
    const file = join(getOmcRoot(a), 'state', 'device-id');
    const oldId = readFileSync(file, 'utf8').split('\n')[0];
    writeFileSync(file, `${oldId}\nanother-host\n`);

    logged.length = 0;
    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);
    expect(errored.concat(logged).join('\n')).toContain('another-host');
    const newId = readFileSync(file, 'utf8').split('\n')[0];
    expect(newId).not.toBe(oldId);
    expect(readdirSync(shared)).toEqual(expect.arrayContaining([oldId, newId]));
  });

  /** The text of a wiki page of a project, or undefined. */
  const pageText = async (project: string, filename: string) => (await readAllPages(project)).find((entry) => entry.filename === filename)?.content;

  /** Every conflict copy a project keeps, as one text. */
  const conflictTexts = (project: string): string => {
    const dir = join(getOmcRoot(project), 'state', 'memory-sync', 'conflicts');
    return existsSync(dir) ? readdirSync(dir).map((name) => readFileSync(join(dir, name), 'utf8')).join('\n') : '';
  };

  it('keeps a local edit through two syncs while the other device still holds the older version', async () => {
    const a = tempDir('omc-sync-edit-a-');
    const b = tempDir('omc-sync-edit-b-');
    writePage(a, page('shared.md', 'A v1\n', '2026-12-01T10:00:00.000Z'));
    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);
    expect(await memorySyncCommand({ project: b, dir: shared })).toBe(0);

    writePage(a, page('shared.md', 'A v2\n', '2026-12-02T10:00:00.000Z'));
    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);
    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);
    expect(await pageText(a, 'shared.md')).toBe('A v2\n');
    expect(conflictTexts(a)).toContain('A v1');
  });

  it('keeps a local edit when it is pushed and then pulled, while the other device still holds the older version', async () => {
    const a = tempDir('omc-sync-push-pull-a-');
    const b = tempDir('omc-sync-push-pull-b-');
    writePage(a, page('shared.md', 'A v1\n', '2026-12-01T10:00:00.000Z'));
    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);
    expect(await memorySyncCommand({ project: b, dir: shared })).toBe(0);

    writePage(a, page('shared.md', 'A v2\n', '2026-12-02T10:00:00.000Z'));
    expect(await memorySyncCommand({ project: a, dir: shared, push: true })).toBe(0);
    expect(await memorySyncCommand({ project: a, dir: shared, pull: true })).toBe(0);
    expect(await pageText(a, 'shared.md')).toBe('A v2\n');
  });

  it('keeps a local edit that was never pushed when a pull-only sync is followed by the other device\'s newer change', async () => {
    const a = tempDir('omc-sync-unpushed-a-');
    const b = tempDir('omc-sync-unpushed-b-');
    writePage(a, page('shared.md', 'A v1\n', '2026-12-01T10:00:00.000Z'));
    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);
    expect(await memorySyncCommand({ project: b, dir: shared })).toBe(0);

    writePage(a, page('shared.md', 'A v2 local\n', '2026-12-02T10:00:00.000Z'));
    expect(await memorySyncCommand({ project: a, dir: shared, pull: true })).toBe(0);
    expect(await pageText(a, 'shared.md')).toBe('A v2 local\n');

    writePage(b, page('shared.md', 'B v3\n', '2026-12-03T10:00:00.000Z'));
    expect(await memorySyncCommand({ project: b, dir: shared })).toBe(0);
    expect(await memorySyncCommand({ project: a, dir: shared, pull: true })).toBe(0);
    expect(await pageText(a, 'shared.md')).toBe('B v3\n');
    expect(conflictTexts(a)).toContain('A v2 local');
  });

  it('keeps the private text of a page in conflicts when the other device changes the page and its version is taken', async () => {
    const a = tempDir('omc-sync-private-page-a-');
    const b = tempDir('omc-sync-private-page-b-');
    writePage(a, page('priv.md', 'public\n<private>draft</private>\n', '2026-12-01T10:00:00.000Z'));
    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);
    expect(await memorySyncCommand({ project: b, dir: shared })).toBe(0);
    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);

    writePage(b, page('priv.md', 'public\nB line\n', '2026-12-02T10:00:00.000Z'));
    expect(await memorySyncCommand({ project: b, dir: shared })).toBe(0);
    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);
    expect(await pageText(a, 'priv.md')).toBe('public\n<private>draft</private>\n');
    expect(conflictTexts(a)).toContain('B line');
    expect(errored.join('\n')).toContain('wiki page priv.md was not replaced');
  });

  it('keeps the private text of a skill in conflicts when the other device changes the skill and its version is taken', async () => {
    const a = tempDir('omc-sync-private-skill-a-');
    const b = tempDir('omc-sync-private-skill-b-');
    const skill = ['.omc', 'skills', 'deploy', 'SKILL.md'];
    writeText(join(a, ...skill), 'Deploy to <private>host1</private>\n');
    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);
    expect(await memorySyncCommand({ project: b, dir: shared })).toBe(0);
    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);

    writeText(join(b, ...skill), 'Deploy to the new host\n');
    expect(await memorySyncCommand({ project: b, dir: shared })).toBe(0);
    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);
    expect(readFileSync(join(a, ...skill), 'utf8')).toBe('Deploy to <private>host1</private>\n');
    expect(conflictTexts(a)).toContain('Deploy to the new host');
    expect(errored.join('\n')).toContain('skill .omc/skills/deploy/SKILL.md was not replaced');
  });

  it('keeps the private text of the notepad in conflicts when the other device changes the notepad and its version is taken', async () => {
    const a = tempDir('omc-sync-private-notepad-a-');
    const b = tempDir('omc-sync-private-notepad-b-');
    writeText(getNotepadPath(a), 'Scratch <private>key ideas</private>\n');
    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);
    expect(await memorySyncCommand({ project: b, dir: shared })).toBe(0);
    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);

    writeText(getNotepadPath(b), 'Scratch new\n');
    expect(await memorySyncCommand({ project: b, dir: shared })).toBe(0);
    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);
    expect(readFileSync(getNotepadPath(a), 'utf8')).toBe('Scratch <private>key ideas</private>\n');
    expect(conflictTexts(a)).toContain('Scratch new');
    expect(errored.join('\n')).toContain('notepad was not replaced');
  });

  it('keeps the private context of a directive in conflicts when the other device changes the directive and its version is taken', async () => {
    const a = tempDir('omc-sync-private-directive-a-');
    const b = tempDir('omc-sync-private-directive-b-');
    const timestamp = Date.UTC(2026, 11, 1);
    await writeProjectMemory(a, [], [{ timestamp, directive: 'Use pnpm', context: 'Ticket <private>internal</private>', source: 'explicit', priority: 'normal' }]);
    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);
    expect(await memorySyncCommand({ project: b, dir: shared })).toBe(0);
    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);

    await writeProjectMemory(b, [], [{ timestamp, directive: 'Use pnpm', context: 'Ticket 42', source: 'explicit', priority: 'normal' }]);
    expect(await memorySyncCommand({ project: b, dir: shared })).toBe(0);
    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);
    expect((await loadProjectMemory(a))?.userDirectives.map((entry) => entry.context)).toEqual(['Ticket <private>internal</private>']);
    expect(conflictTexts(a)).toContain('Ticket 42');
    expect(errored.join('\n')).toMatch(/directive dir-\S+ was not replaced/);
  });

  it('does not replace a directive whose context holds a private block when the bundle has the same directive masked', async () => {
    const a = tempDir('omc-import-directive-');
    const timestamp = Date.UTC(2026, 11, 1);
    await writeProjectMemory(a, [], [{ timestamp, directive: 'Use pnpm', context: 'Ticket <private>internal</private>', source: 'explicit', priority: 'normal' }]);
    const bundle = join(tempDir('omc-import-directive-bundle-'), 'B');
    expect(await memoryExportCommand({ project: a, out: bundle })).toBe(0);
    expect(await memoryImportCommand(bundle, { project: a })).toBe(0);
    expect((await loadProjectMemory(a))?.userDirectives.map((entry) => entry.context)).toEqual(['Ticket <private>internal</private>']);
  });

  it('does not replace the title of a wiki page that holds a private block when the bundle has the page masked', async () => {
    const a = tempDir('omc-import-frontmatter-');
    const base = page('title.md', 'body\n', '2026-12-01T10:00:00.000Z');
    writePage(a, { ...base, frontmatter: { ...base.frontmatter, title: 'Deploy <private>internal host</private>' } });
    const bundle = join(tempDir('omc-import-frontmatter-bundle-'), 'B');
    expect(await memoryExportCommand({ project: a, out: bundle })).toBe(0);
    expect(await memoryImportCommand(bundle, { project: a })).toBe(0);
    expect((await readAllPages(a)).find((entry) => entry.filename === 'title.md')?.frontmatter.title).toBe('Deploy <private>internal host</private>');
  });

  /** Gives a project a fixed device id, so the order of the device folders in a sync is known. */
  const setDeviceId = (project: string, id: string): void => {
    writeText(join(getOmcRoot(project), 'state', 'device-id'), `${id}\n${hostname()}\n`);
  };

  it.each([
    ['A sorts before B', 'a-device', 'b-device'],
    ['B sorts before A', 'b-device', 'a-device'],
  ])('keeps the newest edit when three devices sync in turn, with the device folders in either order (%s)', async (_order, idA, idB) => {
    const a = tempDir('omc-sync-three-a-');
    const b = tempDir('omc-sync-three-b-');
    const c = tempDir('omc-sync-three-c-');
    setDeviceId(a, idA);
    setDeviceId(b, idB);
    setDeviceId(c, 'c-device');
    const syncAll = async (): Promise<void> => {
      for (const project of [a, b, c]) expect(await memorySyncCommand({ project, dir: shared })).toBe(0);
    };

    // All three devices learn the same first version from each other.
    writePage(a, page('p.md', 'edit one\n', '2026-12-01T10:00:00.000Z'));
    await syncAll();
    await syncAll();

    // A edits, B takes the edit and edits again, C takes the newer edit and keeps the older one as a conflict copy, then A syncs.
    writePage(a, page('p.md', 'edit two\n', '2026-12-02T10:00:00.000Z'));
    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);
    expect(await memorySyncCommand({ project: b, dir: shared })).toBe(0);
    writePage(b, page('p.md', 'edit three\n', '2026-12-03T10:00:00.000Z'));
    expect(await memorySyncCommand({ project: b, dir: shared })).toBe(0);
    expect(await memorySyncCommand({ project: c, dir: shared })).toBe(0);
    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);
    await syncAll();

    for (const project of [a, b, c]) expect(await pageText(project, 'p.md')).toBe('edit three\n');
    expect(conflictTexts(a)).toContain('edit two');
    expect(conflictTexts(c)).toContain('edit two');
  });

  it.each([
    ['A is newer', '2026-12-03T10:00:00.000Z', '2026-12-02T10:00:00.000Z', 'A'],
    ['B is newer', '2026-12-02T10:00:00.000Z', '2026-12-03T10:00:00.000Z', 'B'],
  ])('keeps the newer of two edits that both devices pushed before either pulled (%s)', async (_label, updatedA, updatedB, winner) => {
    const a = tempDir('omc-sync-both-push-a-');
    const b = tempDir('omc-sync-both-push-b-');
    writePage(a, page('p.md', 'edit zero\n', '2026-12-01T10:00:00.000Z'));
    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);
    expect(await memorySyncCommand({ project: b, dir: shared })).toBe(0);
    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);

    writePage(a, page('p.md', 'edit A\n', updatedA));
    writePage(b, page('p.md', 'edit B\n', updatedB));
    expect(await memorySyncCommand({ project: a, dir: shared, push: true })).toBe(0);
    expect(await memorySyncCommand({ project: b, dir: shared, push: true })).toBe(0);
    expect(await memorySyncCommand({ project: a, dir: shared, pull: true })).toBe(0);
    expect(await memorySyncCommand({ project: b, dir: shared, pull: true })).toBe(0);

    const loser = winner === 'A' ? 'B' : 'A';
    expect(await pageText(a, 'p.md')).toBe(`edit ${winner}\n`);
    expect(await pageText(b, 'p.md')).toBe(`edit ${winner}\n`);
    expect(conflictTexts(a)).toContain(`edit ${loser}`);
    expect(conflictTexts(b)).toContain(`edit ${loser}`);
  });

  it('keeps an edit of one of two skills that share a folder name, on both devices, through two syncs', async () => {
    const a = tempDir('omc-sync-same-id-a-');
    const b = tempDir('omc-sync-same-id-b-');
    const omc = ['.omc', 'skills', 'deploy', 'SKILL.md'];
    const agents = ['.agents', 'skills', 'deploy', 'SKILL.md'];
    writeText(join(a, ...omc), 'omc v1\n');
    writeText(join(a, ...agents), 'agents v1\n');
    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);
    expect(await memorySyncCommand({ project: b, dir: shared })).toBe(0);
    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);

    writeText(join(a, ...agents), 'agents v2\n');
    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);
    expect(await memorySyncCommand({ project: b, dir: shared })).toBe(0);
    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);

    for (const project of [a, b]) {
      expect(readFileSync(join(project, ...agents), 'utf8')).toBe('agents v2\n');
      expect(readFileSync(join(project, ...omc), 'utf8')).toBe('omc v1\n');
    }
  });

  it('does not let an older folder version replace the newer local page it was synced with, after a deletion on another device', async () => {
    const orphan = tempDir('omc-sync-orphan-f-');
    const a = tempDir('omc-sync-orphan-a-');
    const e = tempDir('omc-sync-orphan-e-');
    setDeviceId(orphan, 'a-device');
    setDeviceId(a, 'b-device');
    setDeviceId(e, 'c-device');
    const sync = async (project: string): Promise<void> => {
      expect(await memorySyncCommand({ project, dir: shared })).toBe(0);
    };

    // The orphaned folder holds the old text W. A takes it, edits it to X and pushes X. E takes X, so A and E both hold X.
    writePage(orphan, page('p.md', 'edit W\n', '2026-12-01T10:00:00.000Z'));
    await sync(orphan);
    await sync(a);
    writePage(a, page('p.md', 'edit X\n', '2026-12-02T10:00:00.000Z'));
    await sync(a);
    await sync(e);
    await sync(a);
    expect(await pageText(e, 'p.md')).toBe('edit X\n');

    // E deletes the page. The next sync brings W back from the orphaned folder, and E pushes W.
    expect(deletePage(e, 'p.md')).toBeTruthy();
    await sync(e);
    expect(await pageText(e, 'p.md')).toBe('edit W\n');

    // A takes E's W, which is older than its own X: X stays, and W is kept as a conflict copy.
    await sync(a);
    expect(await pageText(a, 'p.md')).toBe('edit X\n');
    expect(conflictTexts(a)).toContain('edit W');
  });

  it('gives an imported skill and the notepad the time of the bundle, not the time of the import', async () => {
    const a = tempDir('omc-sync-mtime-a-');
    const b = tempDir('omc-sync-mtime-b-');
    setDeviceId(a, 'a-device');
    setDeviceId(b, 'b-device');
    const updated = new Date('2026-12-01T10:00:00.000Z');
    const skill = join(a, '.omc', 'skills', 'deploy', 'SKILL.md');
    writeText(skill, '# deploy v1\n');
    utimesSync(skill, updated, updated);
    writeText(getNotepadPath(a), 'notes v1\n');
    utimesSync(getNotepadPath(a), updated, updated);
    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);
    expect(await memorySyncCommand({ project: b, dir: shared })).toBe(0);

    const imported = join(b, '.omc', 'skills', 'deploy', 'SKILL.md');
    expect(readFileSync(imported, 'utf8')).toBe('# deploy v1\n');
    expect(statSync(imported).mtime.toISOString()).toBe(updated.toISOString());
    expect(readFileSync(getNotepadPath(b), 'utf8')).toBe('notes v1\n');
    expect(statSync(getNotepadPath(b)).mtime.toISOString()).toBe(updated.toISOString());
  });

  it('pulls a skill again after its write failed: the device keeps its version, and the next pull writes the new one', async () => {
    const a = tempDir('omc-sync-retry-a-');
    const b = realpathSync.native(tempDir('omc-sync-retry-b-'));
    setDeviceId(a, 'a-device');
    setDeviceId(b, 'b-device');
    const source = join(a, '.omc', 'skills', 'deploy', 'SKILL.md');
    const skill = join(b, '.omc', 'skills', 'deploy', 'SKILL.md');
    writeText(source, '# deploy v1\n');
    utimesSync(source, new Date('2026-12-01T10:00:00.000Z'), new Date('2026-12-01T10:00:00.000Z'));
    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);
    expect(await memorySyncCommand({ project: b, dir: shared })).toBe(0);
    expect(readFileSync(skill, 'utf8')).toBe('# deploy v1\n');

    writeText(source, '# deploy v2\n');
    utimesSync(source, new Date('2026-12-02T10:00:00.000Z'), new Date('2026-12-02T10:00:00.000Z'));
    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);

    blockedWrite.path = resolve(skill);
    try {
      logged.length = 0;
      errored.length = 0;
      expect(await memorySyncCommand({ project: b, dir: shared })).toBe(0);
      expect(logged.concat(errored).join('\n')).toContain('was not imported');
    } finally {
      blockedWrite.path = '';
    }
    expect(readFileSync(skill, 'utf8')).toBe('# deploy v1\n');

    expect(await memorySyncCommand({ project: b, dir: shared })).toBe(0);
    expect(readFileSync(skill, 'utf8')).toBe('# deploy v2\n');
  });

  it('takes the incoming skill on the next pull when the first write of it failed over a local skill that was never synced', async () => {
    const a = tempDir('omc-sync-retry-new-a-');
    const b = realpathSync.native(tempDir('omc-sync-retry-new-b-'));
    setDeviceId(a, 'a-device');
    setDeviceId(b, 'b-device');
    const source = join(a, '.omc', 'skills', 'deploy', 'SKILL.md');
    const skill = join(b, '.omc', 'skills', 'deploy', 'SKILL.md');
    writeText(source, '# deploy v2\n');
    utimesSync(source, new Date('2026-12-02T10:00:00.000Z'), new Date('2026-12-02T10:00:00.000Z'));
    writeText(skill, '# deploy local\n');
    utimesSync(skill, new Date('2026-11-01T10:00:00.000Z'), new Date('2026-11-01T10:00:00.000Z'));
    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);

    blockedWrite.path = resolve(skill);
    try {
      expect(await memorySyncCommand({ project: b, dir: shared })).toBe(0);
    } finally {
      blockedWrite.path = '';
    }
    expect(readFileSync(skill, 'utf8')).toBe('# deploy local\n');

    expect(await memorySyncCommand({ project: b, dir: shared })).toBe(0);
    expect(readFileSync(skill, 'utf8')).toBe('# deploy v2\n');
  });

  it.skipIf(process.platform === 'win32')('skips a skill whose folder is a symbolic link on this device, keeps the incoming text once as a conflict copy, and imports the rest', async () => {
    const a = tempDir('omc-sync-link-a-');
    const b = tempDir('omc-sync-link-b-');
    const outside = tempDir('omc-sync-link-outside-');
    const aSkill = join(a, '.omc', 'skills', 'review.md');
    writeText(aSkill, 'review A\n');
    utimesSync(aSkill, new Date('2027-06-01T10:00:00.000Z'), new Date('2027-06-01T10:00:00.000Z'));
    await writeProjectMemory(a, [note('note from A')]);
    const bSkill = join(outside, 'review.md');
    writeText(bSkill, 'review B\n');
    utimesSync(bSkill, new Date('2026-12-02T10:00:00.000Z'), new Date('2026-12-02T10:00:00.000Z'));
    mkdirSync(join(b, '.omc'), { recursive: true });
    symlinkSync(outside, join(b, '.omc', 'skills'));

    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);
    expect(await memorySyncCommand({ project: b, dir: shared })).toBe(0);
    expect(await memorySyncCommand({ project: b, dir: shared })).toBe(0);

    expect((await loadProjectMemory(b))?.customNotes.map((entry) => entry.content)).toContain('note from A');
    expect(errored.join('\n')).toContain('goes through a symbolic link');
    expect(readFileSync(bSkill, 'utf8')).toBe('review B\n');
    expect(readdirSync(join(getOmcRoot(b), 'state', 'memory-sync', 'conflicts'))).toHaveLength(1);
    expect(conflictTexts(b)).toContain('review A');
  });

  it('syncs a skill with CRLF line endings to another device without a conflict, and both devices keep its bytes', async () => {
    const a = tempDir('omc-sync-crlf-a-');
    const b = tempDir('omc-sync-crlf-b-');
    setDeviceId(a, 'a-device');
    setDeviceId(b, 'b-device');
    const skill = ['.omc', 'skills', 'deploy', 'SKILL.md'];
    const text = '# deploy\r\n\r\nStep one.\r\n';
    writeText(join(a, ...skill), text);
    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);
    expect(await memorySyncCommand({ project: b, dir: shared })).toBe(0);
    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);
    expect(await memorySyncCommand({ project: b, dir: shared })).toBe(0);

    expect(readFileSync(join(b, ...skill), 'utf8')).toBe(text);
    expect(readFileSync(join(a, ...skill), 'utf8')).toBe(text);
    expect(conflictTexts(a)).toBe('');
    expect(conflictTexts(b)).toBe('');
  });

  it('keeps the local text in conflicts when the other device takes a page of the same updated time', async () => {
    const a = tempDir('omc-sync-tie-live-a-');
    const b = tempDir('omc-sync-tie-live-b-');
    writePage(a, page('tie.md', 'base text\n', '2026-12-01T10:00:00.000Z'));
    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);
    expect(await memorySyncCommand({ project: b, dir: shared })).toBe(0);

    // A pushes only: a pull here would meet B's folder, which A never pulled, so the both-changed rule would decide instead.
    writePage(a, page('tie.md', 'folder text\n', '2026-12-01T10:00:00.000Z'));
    expect(await memorySyncCommand({ project: a, dir: shared, push: true })).toBe(0);
    expect(await memorySyncCommand({ project: b, dir: shared })).toBe(0);
    expect(await pageText(b, 'tie.md')).toBe('folder text\n');
    expect(conflictTexts(b)).toContain('base text');
  });

  it.skipIf(process.platform === 'win32')('keeps the incoming text of a skill behind a linked parent folder in conflicts once, next to the local skill', async () => {
    const a = tempDir('omc-sync-parent-link-a-');
    const b = tempDir('omc-sync-parent-link-b-');
    const outside = tempDir('omc-sync-parent-link-outside-');
    writeText(join(a, '.agents', 'skills', 'lint.md'), 'lint A\n');
    utimesSync(join(a, '.agents', 'skills', 'lint.md'), new Date('2026-12-04T10:00:00.000Z'), new Date('2026-12-04T10:00:00.000Z'));
    writeText(join(outside, 'skills', 'lint.md'), 'lint B\n');
    utimesSync(join(outside, 'skills', 'lint.md'), new Date('2026-12-03T10:00:00.000Z'), new Date('2026-12-03T10:00:00.000Z'));
    symlinkSync(outside, join(b, '.agents'));

    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);
    expect(await memorySyncCommand({ project: b, dir: shared })).toBe(0);
    expect(readFileSync(join(outside, 'skills', 'lint.md'), 'utf8')).toBe('lint B\n');
    expect(errored.join('\n')).toContain('goes through a symbolic link');
    expect(conflictTexts(b)).toContain('lint A');
    const conflicts = join(getOmcRoot(b), 'state', 'memory-sync', 'conflicts');
    expect(readdirSync(conflicts)).toHaveLength(1);

    expect(await memorySyncCommand({ project: b, dir: shared })).toBe(0);
    expect(readdirSync(conflicts)).toHaveLength(1);
  });

  it.skipIf(process.platform === 'win32')('keeps the skills a device pushed from a skill folder that is now a symbolic link, and warns about the folder', async () => {
    const a = tempDir('omc-sync-push-link-a-');
    const outside = tempDir('omc-sync-push-link-outside-');
    writeText(join(outside, 'lint.md'), 'lint v1\n');
    writeText(join(a, '.agents', 'skills', 'lint.md'), 'lint v1\n');
    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);
    // The shared folder holds .git (made by the fixture) next to the device folders; the device folder is the one not named from a dot.
    const [deviceId] = readdirSync(shared).filter((name) => !name.startsWith('.'));
    const pushed = join(shared, deviceId, 'skills', 'agents--skills--lint.md');
    const before = readFileSync(pushed, 'utf8');
    expect(before.endsWith('\n---\nlint v1\n')).toBe(true);

    rmSync(join(a, '.agents', 'skills'), { recursive: true });
    symlinkSync(outside, join(a, '.agents', 'skills'));
    errored.length = 0;
    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);
    expect(readFileSync(pushed, 'utf8')).toBe(before);
    expect(errored.join('\n')).toContain('push: skipped: ');
    expect(errored.join('\n')).toContain('skills: symbolic link: its content is not read');
  });

  it.skipIf(process.platform === 'win32')('keeps a skill a device pushed from a skill file that is now a symbolic link, while its target file exists', async () => {
    const a = tempDir('omc-sync-push-leaf-a-');
    const outside = tempDir('omc-sync-push-leaf-outside-');
    writeText(join(outside, 'lint.md'), 'lint v1\n');
    writeText(join(a, '.agents', 'skills', 'lint.md'), 'lint v1\n');
    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);
    const [deviceId] = readdirSync(shared).filter((name) => !name.startsWith('.'));
    const pushed = join(shared, deviceId, 'skills', 'agents--skills--lint.md');
    const before = readFileSync(pushed, 'utf8');
    expect(before.endsWith('\n---\nlint v1\n')).toBe(true);

    rmSync(join(a, '.agents', 'skills', 'lint.md'));
    symlinkSync(join(outside, 'lint.md'), join(a, '.agents', 'skills', 'lint.md'));
    errored.length = 0;
    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);
    expect(readFileSync(pushed, 'utf8')).toBe(before);
    expect(errored.join('\n')).toContain('lint.md: symbolic link: its content is not read');
  });

  it.skipIf(process.platform === 'win32')('pushes past an unreadable skill in the device folder, and reads that folder only while a skill folder holds a link', async () => {
    const a = tempDir('omc-sync-unreadable-a-');
    const outside = tempDir('omc-sync-unreadable-outside-');
    writeText(join(a, '.omc', 'skills', 'deploy.md'), '# deploy\n');
    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);
    // The shared folder holds .git (made by the fixture) next to the device folders; the device folder is the one not named from a dot.
    const [deviceId] = readdirSync(shared).filter((name) => !name.startsWith('.'));
    const stale = join(shared, deviceId, 'skills', 'omc--skills--stale.md');

    writeText(stale, 'not a bundle file\n');
    expect(await memorySyncCommand({ project: a, dir: shared, push: true })).toBe(0);
    expect(errored.join('\n')).not.toContain('stale');

    writeText(stale, 'not a bundle file\n');
    mkdirSync(join(a, '.agents'), { recursive: true });
    symlinkSync(outside, join(a, '.agents', 'skills'));
    expect(await memorySyncCommand({ project: a, dir: shared, push: true })).toBe(0);
    expect(errored.join('\n')).toContain('push: skipped: skills/omc--skills--stale.md: unreadable skill in the earlier bundle, skipped and removed from the bundle');
    expect(readFileSync(join(shared, deviceId, 'skills', 'omc--skills--deploy.md'), 'utf8')).toContain('# deploy\n');
  });

  it.skipIf(process.platform === 'win32')('pushes past a broken symbolic link in the device folder when no skill folder is a link, and the push drops it', async () => {
    const a = tempDir('omc-sync-broken-link-a-');
    writeText(join(a, '.omc', 'skills', 'deploy.md'), '# deploy\n');
    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);
    // The shared folder holds .git (made by the fixture) next to the device folders; the device folder is the one not named from a dot.
    const [deviceId] = readdirSync(shared).filter((name) => !name.startsWith('.'));
    symlinkSync(join(shared, 'missing'), join(shared, deviceId, 'skills', '.#x.md'));
    expect(await memorySyncCommand({ project: a, dir: shared, push: true })).toBe(0);
    expect(readdirSync(join(shared, deviceId, 'skills'))).not.toContain('.#x.md');
    expect(readFileSync(join(shared, deviceId, 'skills', 'omc--skills--deploy.md'), 'utf8')).toContain('# deploy\n');
  });

  it.skipIf(process.platform === 'win32')('pushes past a broken symbolic link in the device folder while a skill folder is a link, and names it', async () => {
    const a = tempDir('omc-sync-broken-link-linked-a-');
    const outside = tempDir('omc-sync-broken-link-outside-');
    writeText(join(outside, 'lint.md'), 'lint v1\n');
    writeText(join(a, '.agents', 'skills', 'lint.md'), 'lint v1\n');
    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);
    const [deviceId] = readdirSync(shared).filter((name) => !name.startsWith('.'));
    symlinkSync(join(shared, 'missing'), join(shared, deviceId, 'skills', '.#x.md'));
    rmSync(join(a, '.agents', 'skills'), { recursive: true });
    symlinkSync(outside, join(a, '.agents', 'skills'));
    errored.length = 0;
    expect(await memorySyncCommand({ project: a, dir: shared, push: true })).toBe(0);
    expect(errored.join('\n')).toContain('push: skipped: skills/.#x.md: unreadable in the earlier bundle, skipped and removed from the bundle');
    expect(readFileSync(join(shared, deviceId, 'skills', 'agents--skills--lint.md'), 'utf8')).toContain('lint v1');
  });
});

describe('omc memory sync with the consents, the global library and returned entries', () => {
  /** A device: its own project, and its own home with the global library under OMC_HOME. Both are real paths. */
  interface Device {
    project: string;
    home: string;
  }

  let shared: string;

  beforeEach(() => {
    shared = realpathSync.native(tempDir('omc-sync-consent-shared-'));
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  function deviceNamed(name: string): Device {
    return {
      project: realpathSync.native(tempDir(`omc-sync-${name}-`)),
      home: realpathSync.native(mkdtempSync(join(tmpdir(), `omc-sync-${name}-home-`))),
    };
  }

  /** Runs an action as the device: its home, its user profile and its OMC_HOME, so its global library is its own. */
  function onDevice<T>(device: Device, action: () => T): T {
    vi.stubEnv('HOME', device.home);
    vi.stubEnv('USERPROFILE', device.home);
    vi.stubEnv('OMC_HOME', join(device.home, 'omc'));
    return action();
  }

  /** A sync of the device into the shared folder, with its flags. Both directions unless a flag says one. */
  function sync(device: Device, flags: { push?: boolean; pull?: boolean; history?: boolean; global?: boolean; acceptReturned?: boolean } = {}): Promise<number> {
    onDevice(device, () => undefined);
    return memorySyncCommand({ project: device.project, dir: shared, ...flags });
  }

  function globalPages(device: Device) {
    return onDevice(device, () => readAllPages(globalWikiOf(device.project)));
  }

  /** The device folders that hold a global folder in the shared folder. */
  function globalFolders(): string[] {
    return readdirSync(shared).filter((name) => !name.startsWith('.') && existsSync(join(shared, name, 'global')));
  }

  /** The one device folder of the shared folder, for the tests in which a single device pushes. */
  function onlyFolder(): string {
    const [folder] = readdirSync(shared).filter((name) => !name.startsWith('.'));
    return join(shared, folder);
  }

  function approvedPage(filename: string, content: string) {
    const base = page(filename, content, '2026-12-01T10:00:00.000Z');
    return { ...base, frontmatter: { ...base.frontmatter, recall: true, recall_summary: content } };
  }

  it('keeps the global library on a device without the global consent, and shares it only after the consent', async () => {
    const a = deviceNamed('global-a');
    const b = deviceNamed('global-b');
    onDevice(a, () => writePage(globalWikiOf(a.project), page('rule.md', 'global rule\n', '2026-12-01T10:00:00.000Z')));

    expect(await sync(a, { push: true })).toBe(0);
    expect(globalFolders()).toEqual([]);
    expect(await sync(b, { pull: true })).toBe(0);
    expect(globalPages(b)).toEqual([]);
    expect(onDevice(a, () => consentOf(a.project))).toEqual({ history: false, claims: false, global: false });

    expect(await sync(a, { push: true, global: true })).toBe(0);
    expect(globalFolders()).toHaveLength(1);
    expect(await sync(b, { pull: true, global: true })).toBe(0);
    expect(globalPages(b).map((entry) => entry.content)).toEqual(['global rule\n']);
  });

  it('refuses a global folder whose page holds a text that the library list names, and imports no global page', async () => {
    const a = deviceNamed('library-list-a');
    const b = deviceNamed('library-list-b');
    onDevice(a, () => writePage(globalWikiOf(a.project), page('rule.md', 'rule with the library-only phrase\n', '2026-12-01T10:00:00.000Z')));
    expect(await sync(a, { push: true, global: true })).toBe(0);

    // The phrase is on the library's list of device b only, not on the list of its project.
    vi.stubEnv('OMC_MEMORY_GUARD', '1');
    onDevice(b, () => {
      const libraryList = join(dirname(globalWikiDir()), 'blacklist.json');
      mkdirSync(dirname(libraryList), { recursive: true });
      writeFileSync(libraryList, JSON.stringify([{ id: 'bl-libonly01', pattern: 'library-only phrase', kind: 'substring', reason: 'test', createdAt: '2026-12-01T00:00:00.000Z' }]));
      setConsent(b.project, { global: true });
    });
    const report = await onDevice(b, () => syncMemory({ projectRoot: b.project, dir: shared, push: false, pull: true }));

    expect(report.rejected).toEqual([expect.objectContaining({ reason: expect.stringMatching(/^BLACKLISTED:bl-libonly01 in .*blacklist\.json field content\./) })]);
    expect(globalPages(b)).toEqual([]);
  });

  it('remembers the global consent for the project, and withdrawing it takes the global folder away', async () => {
    const a = deviceNamed('remember-a');
    onDevice(a, () => writePage(globalWikiOf(a.project), page('note.md', 'remembered\n', '2026-12-01T10:00:00.000Z')));

    expect(await sync(a, { push: true, global: true })).toBe(0);
    expect(onDevice(a, () => consentOf(a.project))).toEqual({ history: false, claims: false, global: true });
    expect(await sync(a, { push: true })).toBe(0);
    expect(globalFolders()).toHaveLength(1);

    expect(await sync(a, { push: true, global: false })).toBe(0);
    expect(globalFolders()).toEqual([]);
    expect(onDevice(a, () => consentOf(a.project)).global).toBe(false);
  });

  it('keeps both versions of a global page that both devices changed: the newer one stays, the other is a conflict copy', async () => {
    const a = deviceNamed('global-conflict-a');
    const b = deviceNamed('global-conflict-b');
    onDevice(a, () => writePage(globalWikiOf(a.project), page('rule.md', 'base\n', '2026-12-01T10:00:00.000Z')));
    expect(await sync(a, { push: true, global: true })).toBe(0);
    expect(await sync(b, { pull: true, global: true })).toBe(0);

    onDevice(a, () => writePage(globalWikiOf(a.project), page('rule.md', 'A version\n', '2026-12-02T10:00:00.000Z')));
    expect(await sync(a, { push: true, global: true })).toBe(0);
    onDevice(b, () => writePage(globalWikiOf(b.project), page('rule.md', 'B version\n', '2026-12-03T10:00:00.000Z')));
    expect(await sync(b, { pull: true, push: true, global: true })).toBe(0);

    expect(globalPages(b).find((entry) => entry.filename === 'rule.md')?.content).toBe('B version\n');
    const conflicts = join(memoryOmcRootOf(b.project), 'state', 'memory-sync', 'conflicts');
    expect(readdirSync(conflicts).map((name) => readFileSync(join(conflicts, name), 'utf8')).join('\n')).toContain('A version');
  });

  it('sends the wiki history only with the history consent, and takes it only on a device that consents too', async () => {
    vi.stubEnv('OMC_WIKI_HISTORY', '1');
    const a = deviceNamed('history-a');
    const b = deviceNamed('history-b');
    const historyRowsOf = (device: Device) => onDevice(device, () => readHistoryRows(getWikiDir(device.project), 'h.md'));
    onDevice(a, () => {
      writePage(a.project, page('h.md', 'v1\n', '2026-12-01T10:00:00.000Z'));
      writePage(a.project, page('h.md', 'v2\n', '2026-12-02T10:00:00.000Z'));
    });

    expect(await sync(a, { push: true })).toBe(0);
    expect(readFileSync(join(onlyFolder(), 'wiki', 'h.md'), 'utf8')).not.toContain('"history"');
    expect(await sync(a, { push: true, history: true })).toBe(0);
    expect(readFileSync(join(onlyFolder(), 'wiki', 'h.md'), 'utf8')).toContain('"history"');

    expect(await sync(b, { pull: true })).toBe(0);
    expect(historyRowsOf(b)).toEqual([]);
    expect(onDevice(b, () => readPage(b.project, 'h.md'))?.content).toBe('v2\n');

    onDevice(a, () => writePage(a.project, page('h.md', 'v3\n', '2026-12-03T10:00:00.000Z')));
    expect(await sync(a, { push: true, history: true })).toBe(0);
    expect(await sync(b, { pull: true, history: true })).toBe(0);
    expect(historyRowsOf(b).length).toBeGreaterThan(0);
  });

  it('holds a deleted page that another device carries again, and takes it only when the user accepts it', async () => {
    const a = deviceNamed('deleted-a');
    const b = deviceNamed('deleted-b');
    onDevice(a, () => writePage(a.project, page('gone.md', 'kept text\n', '2026-12-01T10:00:00.000Z')));
    expect(await sync(a, { push: true })).toBe(0);
    expect(await sync(b, { pull: true, push: true })).toBe(0);

    onDevice(a, () => {
      const live = readPage(a.project, 'gone.md');
      if (live === null) throw new Error('the page to delete is missing');
      recordDeletion(a.project, pageElement(live), 'project');
      deletePage(a.project, 'gone.md');
    });
    expect(await sync(a, { pull: true, push: true })).toBe(3);
    expect(onDevice(a, () => readPage(a.project, 'gone.md'))).toBeNull();

    const markers = onDevice(a, () => readFileSync(join(memoryOmcRootOf(a.project), 'state', 'memory-sync', 'deleted.json'), 'utf8'));
    expect(markers).toContain('"key": "wiki:gone"');
    expect(markers).toMatch(/"version": "[0-9a-f]{64}"/);
    expect(markers).not.toContain('kept text');

    expect(await sync(a, { pull: true, push: true, acceptReturned: true })).toBe(0);
    expect(onDevice(a, () => readPage(a.project, 'gone.md'))?.content).toBe('kept text\n');
  });

  it('holds a deleted page that another device carries again with the same text and without the recall approval', async () => {
    const a = deviceNamed('recall-only-a');
    const b = deviceNamed('recall-only-b');
    onDevice(a, () => writePage(a.project, approvedPage('gone.md', 'kept text\n')));
    expect(await sync(a, { push: true })).toBe(0);
    expect(await sync(b, { pull: true, push: true })).toBe(0);
    // The copy of b has no approval: a device never takes one from a folder, so only the text is the same.
    expect(onDevice(b, () => readPage(b.project, 'gone.md'))?.frontmatter.recall).toBeUndefined();

    onDevice(a, () => {
      const live = readPage(a.project, 'gone.md');
      if (live === null) throw new Error('the page to delete is missing');
      recordDeletion(a.project, pageElement(live), 'project');
      deletePage(a.project, 'gone.md');
    });
    expect(await sync(a, { pull: true, push: true })).toBe(3);
    expect(onDevice(a, () => readPage(a.project, 'gone.md'))).toBeNull();
  });

  it('holds a deleted page by a marker written before the approval was left out of the marker', async () => {
    const a = deviceNamed('old-marker-a');
    const b = deviceNamed('old-marker-b');
    onDevice(a, () => writePage(a.project, approvedPage('gone.md', 'kept text\n')));
    expect(await sync(a, { push: true })).toBe(0);
    // This device approves its own copy, so its folder carries the approval as well.
    onDevice(b, () => writePage(b.project, approvedPage('gone.md', 'kept text\n')));
    expect(await sync(b, { push: true })).toBe(0);

    onDevice(a, () => {
      const live = readPage(a.project, 'gone.md');
      if (live === null) throw new Error('the page to delete is missing');
      // The version an earlier release wrote: the share version with the approval in it.
      const markers = join(memoryOmcRootOf(a.project), 'state', 'memory-sync', 'deleted.json');
      mkdirSync(dirname(markers), { recursive: true });
      writeFileSync(markers, JSON.stringify({ entries: [{ key: 'wiki:gone', version: versionOf(maskElement(pageElement(live))) }] }));
      deletePage(a.project, 'gone.md');
    });
    expect(await sync(a, { pull: true, push: true })).toBe(3);
    expect(onDevice(a, () => readPage(a.project, 'gone.md'))).toBeNull();
  });

  it('does not carry a recall approval from one device to another, for a project page or a global page', async () => {
    const a = deviceNamed('approval-a');
    const b = deviceNamed('approval-b');
    onDevice(a, () => {
      writePage(a.project, approvedPage('approved.md', 'approved text\n'));
      writePage(globalWikiOf(a.project), approvedPage('approved-global.md', 'global approved\n'));
    });
    expect(await sync(a, { push: true, global: true })).toBe(0);
    expect(await sync(b, { pull: true, global: true })).toBe(0);

    expect(onDevice(b, () => readPage(b.project, 'approved.md'))?.content).toBe('approved text\n');
    expect(onDevice(b, () => readPage(b.project, 'approved.md'))?.frontmatter.recall).toBeUndefined();
    expect(globalPages(b).find((entry) => entry.filename === 'approved-global.md')?.content).toBe('global approved\n');
    expect(globalPages(b).find((entry) => entry.filename === 'approved-global.md')?.frontmatter.recall).toBeUndefined();
  });

  it('holds a global entry that a deletion in another project of this device removed, when a folder of another device carries it again', async () => {
    const other = deviceNamed('global-returned-other');
    onDevice(other, () => writePage(globalWikiOf(other.project), page('gone.md', 'global text\n', '2026-12-01T10:00:00.000Z')));
    expect(await sync(other, { push: true, global: true })).toBe(0);

    // Two projects of one device: they share one global library, under one OMC_HOME.
    const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-sync-returned-home-')));
    const a: Device = { project: realpathSync.native(tempDir('omc-sync-returned-a-')), home };
    const b: Device = { project: realpathSync.native(tempDir('omc-sync-returned-b-')), home };
    expect(await sync(a, { pull: true, global: true })).toBe(0);
    expect(globalPages(b).map((entry) => entry.filename)).toEqual(['gone.md']);

    onDevice(a, () => {
      const live = readPage(globalWikiOf(a.project), 'gone.md');
      if (live === null) throw new Error('the global page to delete is missing');
      recordDeletion(a.project, pageElement(live), 'global');
      deletePage(globalWikiOf(a.project), 'gone.md');
    });
    expect(globalPages(b)).toEqual([]);
    expect(onDevice(a, () => readFileSync(join(dirname(globalWikiDir()), 'deleted.json'), 'utf8'))).toContain('"key": "global:wiki:gone"');

    onDevice(b, () => setConsent(b.project, { global: true }));
    const [otherFolder] = readdirSync(shared).filter((name) => !name.startsWith('.'));
    const report = await onDevice(b, () => syncMemory({ projectRoot: b.project, dir: shared, push: false, pull: true }));
    expect(report.code).toBe(0);
    expect(report.returned).toEqual([{ device: otherFolder, key: 'global:wiki:gone' }]);
    expect(report.restored).toEqual([]);
    expect(globalPages(b)).toEqual([]);
  });

  it('keeps a project deletion marker in its project: another project of this device takes the page again', async () => {
    const other = deviceNamed('project-marker-other');
    onDevice(other, () => writePage(other.project, page('shared.md', 'shared text\n', '2026-12-01T10:00:00.000Z')));
    expect(await sync(other, { push: true })).toBe(0);

    const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-sync-project-marker-home-')));
    const a: Device = { project: realpathSync.native(tempDir('omc-sync-project-marker-a-')), home };
    const b: Device = { project: realpathSync.native(tempDir('omc-sync-project-marker-b-')), home };
    expect(await sync(a, { pull: true })).toBe(0);
    onDevice(a, () => {
      const live = readPage(a.project, 'shared.md');
      if (live === null) throw new Error('the page to delete is missing');
      recordDeletion(a.project, pageElement(live), 'project');
      deletePage(a.project, 'shared.md');
    });

    const report = await onDevice(b, () => syncMemory({ projectRoot: b.project, dir: shared, push: false, pull: true }));
    expect(report.returned).toEqual([]);
    expect(onDevice(b, () => readPage(b.project, 'shared.md'))?.content).toBe('shared text\n');
  });

  it('refuses a sync while the global deletion markers cannot be read, and imports no global page', async () => {
    const other = deviceNamed('markers-corrupt-other');
    onDevice(other, () => writePage(globalWikiOf(other.project), page('rule.md', 'rule\n', '2026-12-01T10:00:00.000Z')));
    expect(await sync(other, { push: true, global: true })).toBe(0);

    const b = deviceNamed('markers-corrupt-b');
    onDevice(b, () => {
      mkdirSync(dirname(globalWikiDir()), { recursive: true });
      writeFileSync(join(dirname(globalWikiDir()), 'deleted.json'), '{ not json');
    });
    expect(await sync(b, { pull: true, global: true })).toBe(1);
    expect(globalPages(b)).toEqual([]);
  });
});

describe('omc memory sync with the team keys', () => {
  let shared: string;
  let logged: string[];
  let errored: string[];

  beforeEach(() => {
    shared = realpathSync.native(tempDir('omc-sync-team-shared-'));
    logged = [];
    errored = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(' ')); });
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errored.push(args.map(String).join(' ')); });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  /** Syncs each project with the shared folder, both directions. Every run must succeed. */
  async function syncAll(...projects: string[]): Promise<void> {
    for (const project of projects) expect(await memorySyncCommand({ project, dir: shared })).toBe(0);
  }

  /** The device folder of the shared folder: the only one in a test that has one device. */
  function deviceFolderOf(folder: string): string {
    const [device] = readdirSync(folder).filter((name) => !name.startsWith('.'));
    return join(folder, device);
  }

  /** Copies a team file into the shared folder of a project, the way the repository carries it to another checkout. */
  function takeTeamFile(from: string, to: string): string {
    const target = join(to, '.omc', 'wiki-shared', basename(from));
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(from, target);
    return target;
  }

  it('carries the team keys with the memory, and a device that pulls them recognises the team copy of another device', async () => {
    const a = tempDir('omc-sync-team-a-');
    const b = tempDir('omc-sync-team-b-');
    writePage(a, page('shared.md', 'shared text\n', '2026-12-01T10:00:00.000Z'));
    const copy = shareEntry(a, 'shared.md');
    const keys = readTeamKeys(a);
    expect(keys).toHaveLength(1);
    expect(await memorySyncCommand({ project: a, dir: shared, push: true })).toBe(0);

    const copied = takeTeamFile(copy.path, b);
    expect(teamCopiesOfEntry(b, 'shared.md')).toEqual([]);
    expect(await memorySyncCommand({ project: b, dir: shared, pull: true })).toBe(0);
    expect(readTeamKeys(b)).toEqual(keys);
    expect(teamCopiesOfEntry(b, 'shared.md').map((ref) => ref.id)).toEqual([basename(copied)]);

    expect(await memoryDeleteCommand('shared.md', { project: b, yes: true })).toBe(0);
    expect(teamCopiesOfEntry(b, 'shared.md')).toEqual([]);
  });

  it('leaves one team copy of an entry that two devices shared, and keeps the first key of each device', async () => {
    const a = tempDir('omc-sync-team-two-a-');
    const b = tempDir('omc-sync-team-two-b-');
    for (const project of [a, b]) writePage(project, page('shared.md', 'shared text\n', '2026-12-01T10:00:00.000Z'));
    shareEntry(a, 'shared.md');
    const copyB = shareEntry(b, 'shared.md');
    expect(readTeamKeys(a)).toHaveLength(1);
    expect(readTeamKeys(b)).toHaveLength(1);
    const firstA = readTeamKeys(a)[0];
    const firstB = readTeamKeys(b)[0];

    await syncAll(a, b, a, b);
    expect(readTeamKeys(a)[0]).toBe(firstA);
    expect(readTeamKeys(b)[0]).toBe(firstB);
    expect(readTeamKeys(a)).toHaveLength(2);

    takeTeamFile(copyB.path, a);
    expect(teamCopiesOfEntry(a, 'shared.md')).toHaveLength(2);
    const again = shareEntry(a, 'shared.md');
    expect(again.removed).toHaveLength(1);

    // The copy kept is the one whose name sorts first, on every device: the same name comes out on both.
    const [first] = [teamTagOf(firstA, 'shared.md'), teamTagOf(firstB, 'shared.md')].map((tag) => tag.slice(0, 8)).sort();
    expect(teamCopiesOfEntry(a, 'shared.md').map((ref) => ref.id)).toEqual([expect.stringMatching(new RegExp(`-${first}\\.md$`))]);
  });

  it('writes no file in a sync of both devices once they hold the same team keys', async () => {
    const a = tempDir('omc-sync-team-same-a-');
    const b = tempDir('omc-sync-team-same-b-');
    writePage(a, page('from-a.md', 'from A\n', '2026-12-01T10:00:00.000Z'));
    shareEntry(a, 'from-a.md');
    writePage(b, page('from-b.md', 'from B\n', '2026-12-01T10:00:00.000Z'));
    shareEntry(b, 'from-b.md');

    await syncAll(a, b, a, b);
    expect(readTeamKeys(a).slice().sort()).toEqual(readTeamKeys(b).slice().sort());
    expect(readTeamKeys(a)).toHaveLength(2);

    // Both files are pinned to a time long past before the second round. A write then leaves the time of the write, which differs from the
    // pinned time whatever the clock resolution of the file system, so a rewrite with the same bytes is seen too.
    const pinned = new Date('2000-01-01T00:00:00.000Z');
    const files = [a, b].flatMap((project) => [join(getWikiDir(project), TEAM_KEYS_FILE), join(getWikiDir(project), 'index.md')]);
    for (const file of files) utimesSync(file, pinned, pinned);
    const before = files.map((file) => readFileSync(file));

    for (const project of [a, b]) {
      logged.length = 0;
      expect(await memorySyncCommand({ project, dir: shared })).toBe(0);
      expect(logged.join('\n')).toContain('changed 0');
    }
    files.forEach((file, index) => {
      expect(readFileSync(file)).toEqual(before[index]);
      expect(statSync(file).mtime.toISOString()).toBe(pinned.toISOString());
    });
  });

  it('exports the memory to a folder and to a JSON file without any team key', async () => {
    const a = tempDir('omc-sync-team-export-a-');
    writePage(a, page('shared.md', 'shared text\n', '2026-12-01T10:00:00.000Z'));
    shareEntry(a, 'shared.md');
    const keys = readTeamKeys(a);
    expect(keys).toHaveLength(1);
    expect(await memorySyncCommand({ project: a, dir: shared, push: true })).toBe(0);
    expect(rootIndexData(readBundleDir(deviceFolderOf(shared)))?.team_keys).toEqual(keys);

    const bundle = join(tempDir('omc-sync-team-export-bundle-'), 'B');
    expect(await memoryExportCommand({ project: a, out: bundle })).toBe(0);
    const file = join(tempDir('omc-sync-team-export-json-'), 'B.json');
    expect(await memoryExportCommand({ project: a, jsonFile: file })).toBe(0);
    const exported = [...readBundleDir(bundle).values(), readFileSync(file, 'utf8')].join('\n');
    expect(exported).toContain('shared text');
    expect(exported).not.toContain('team_keys');
    for (const key of keys) expect(exported).not.toContain(key);
  });

  it('imports a device folder with team keys without taking the keys into the project', async () => {
    const a = tempDir('omc-sync-team-import-a-');
    writePage(a, page('shared.md', 'shared text\n', '2026-12-01T10:00:00.000Z'));
    shareEntry(a, 'shared.md');
    const keys = readTeamKeys(a);
    expect(await memorySyncCommand({ project: a, dir: shared, push: true })).toBe(0);
    expect(rootIndexData(readBundleDir(deviceFolderOf(shared)))?.team_keys).toEqual(keys);

    const c = tempDir('omc-sync-team-import-c-');
    const report = await importMemoryBundle({ projectRoot: c, files: readBundleDir(deviceFolderOf(shared)) });
    expect(report.refused).toBeUndefined();
    expect((await readAllPages(c)).map((entry) => entry.filename)).toEqual(['shared.md']);
    expect(readTeamKeys(c)).toEqual([]);
  });

  it('takes no key from a folder it rejects, and takes only the valid keys of an accepted folder', async () => {
    const a = tempDir('omc-sync-team-reject-a-');
    writePage(a, page('shared.md', 'shared text\n', '2026-12-01T10:00:00.000Z'));
    shareEntry(a, 'shared.md');
    expect(await memorySyncCommand({ project: a, dir: shared, push: true })).toBe(0);
    const valid = '1'.repeat(64);
    const rejectedKey = '2'.repeat(64);

    // A folder of its own, so the keys of device A are not in it.
    const folder = realpathSync.native(tempDir('omc-sync-team-reject-folder-'));
    const good = readBundleDir(deviceFolderOf(shared));
    refreshBundleIndex(good, { teamKeys: ['not-a-key', valid] });
    writeBundleDir(join(folder, 'device-good'), good);

    // No index of the wiki folder: lint refuses the whole folder.
    const broken = readBundleDir(deviceFolderOf(shared));
    refreshBundleIndex(broken, { teamKeys: [rejectedKey] });
    broken.delete('wiki/index.md');
    writeBundleDir(join(folder, '000-broken'), broken);

    const d = tempDir('omc-sync-team-reject-d-');
    expect(await memorySyncCommand({ project: d, dir: folder, pull: true })).toBe(2);
    expect(errored.join('\n')).toContain('000-broken');
    expect(readTeamKeys(d)).toEqual([valid]);
  });

  it('keeps a damaged key file as it is, warns, and still imports the memory of the other devices', async () => {
    const a = tempDir('omc-sync-team-damaged-a-');
    writePage(a, page('shared.md', 'shared text\n', '2026-12-01T10:00:00.000Z'));
    shareEntry(a, 'shared.md');
    expect(await memorySyncCommand({ project: a, dir: shared, push: true })).toBe(0);

    const d = tempDir('omc-sync-team-damaged-d-');
    const keysFile = join(getWikiDir(d), TEAM_KEYS_FILE);
    writeText(keysFile, '{ not json');
    expect(await memorySyncCommand({ project: d, dir: shared, pull: true })).toBe(0);
    expect(readFileSync(keysFile, 'utf8')).toBe('{ not json');
    expect(errored.join('\n')).toContain('team keys cannot be read');
    expect((await readAllPages(d)).map((entry) => entry.filename)).toEqual(['shared.md']);
  });

  it('pulls a device folder that has no team keys as before, and keeps the keys the device has', async () => {
    const a = tempDir('omc-sync-team-old-a-');
    await writeProjectMemory(a, [note('from an earlier device')]);
    const d = tempDir('omc-sync-team-old-d-');
    writePage(d, page('shared.md', 'shared text\n', '2026-12-01T10:00:00.000Z'));
    shareEntry(d, 'shared.md');
    const own = readTeamKeys(d);
    expect(own).toHaveLength(1);
    expect(await memorySyncCommand({ project: a, dir: shared, push: true })).toBe(0);
    expect(rootIndexData(readBundleDir(deviceFolderOf(shared)))).not.toHaveProperty('team_keys');

    expect(await memorySyncCommand({ project: d, dir: shared, pull: true })).toBe(0);
    expect(readTeamKeys(d)).toEqual(own);
    expect((await loadProjectMemory(d))?.customNotes.map((entry) => entry.content)).toEqual(['from an earlier device']);
  });
});

describe('omc memory sync of wiki claims', () => {
  const CLAIM_TEXT = 'The build uses pnpm';
  let shared: string;

  beforeEach(() => {
    shared = tempDir('omc-sync-claims-shared-');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function claimOf(id: string, text: string, extra: Partial<Claim['frontmatter']> = {}): Claim {
    return {
      text,
      frontmatter: {
        format: 1, id, revision: 1, lifecycle: 'active', subject: 'shared.md', claim_kind: 'fact', assertion_origin: 'source',
        evidence: ['ev-1'], recorded_at: '2026-12-01T10:00:00.000Z', updated_at: '2026-12-01T10:00:00.000Z', ...extra,
      },
    };
  }

  function writeClaim(project: string, claim: Claim): void {
    withWikiLock(project, () => writeClaimUnsafe(project, claim));
  }

  /** The folder that a device pushed to the shared folder. */
  function folderOfDevice(project: string): string {
    return join(shared, deviceIdOf(project).id);
  }

  /** The claim files of a device folder, by file name. */
  function claimFilesIn(folder: string): string[] {
    const dir = join(folder, 'wiki');
    return existsSync(dir) ? readdirSync(dir).filter((name) => name.startsWith('claim-')).sort() : [];
  }

  it('keeps claims out of the device folder and out of the other device without the claims consent', async () => {
    const a = tempDir('omc-sync-claims-off-a-');
    const b = tempDir('omc-sync-claims-off-b-');
    writeClaim(a, claimOf('c1', CLAIM_TEXT));

    expect(await memorySyncCommand({ project: a, dir: shared, push: true })).toBe(0);
    expect(claimFilesIn(folderOfDevice(a))).toEqual([]);
    expect(await memorySyncCommand({ project: b, dir: shared, pull: true })).toBe(0);
    expect(readClaim(b, 'c1')).toBeNull();
  });

  it('sends a claim only with the claims consent, and the other device takes it only with its own consent', async () => {
    const a = tempDir('omc-sync-claims-consent-a-');
    const b = tempDir('omc-sync-claims-consent-b-');
    writeClaim(a, claimOf('c1', CLAIM_TEXT));
    setConsent(a, { claims: true });

    expect(await memorySyncCommand({ project: a, dir: shared, push: true })).toBe(0);
    expect(claimFilesIn(folderOfDevice(a))).toEqual(['claim-c1.md']);

    expect(await memorySyncCommand({ project: b, dir: shared, pull: true })).toBe(0);
    expect(readClaim(b, 'c1')).toBeNull();

    setConsent(b, { claims: true });
    expect(await memorySyncCommand({ project: b, dir: shared, pull: true })).toBe(0);
    expect(readClaim(b, 'c1')?.text).toBe(CLAIM_TEXT);
    expect(readClaim(b, 'c1')?.frontmatter).toMatchObject({ subject: 'shared.md', claim_kind: 'fact', lifecycle: 'active' });
  });

  it('masks a secret in a claim before it leaves the device, and sends no recall approval', async () => {
    const a = tempDir('omc-sync-claims-mask-a-');
    const b = tempDir('omc-sync-claims-mask-b-');
    writeClaim(a, claimOf('c2', `The key is ${SECRET}`, { recall_summary: 'approved on A' }));
    setConsent(a, { claims: true });
    setConsent(b, { claims: true });

    expect(await memorySyncCommand({ project: a, dir: shared, push: true })).toBe(0);
    const sent = readFileSync(join(folderOfDevice(a), 'wiki', 'claim-c2.md'), 'utf8');
    expect(sent).not.toContain(SECRET);
    expect(sent).not.toContain('approved on A');

    expect(await memorySyncCommand({ project: b, dir: shared, pull: true })).toBe(0);
    expect(readClaim(b, 'c2')?.text).not.toContain(SECRET);
    expect(readClaim(b, 'c2')?.frontmatter.recall_summary).toBeUndefined();
  });

  it('stops sending claims on the next push after the consent is revoked', async () => {
    const a = tempDir('omc-sync-claims-revoke-a-');
    writeClaim(a, claimOf('c1', CLAIM_TEXT));
    setConsent(a, { claims: true });
    expect(await memorySyncCommand({ project: a, dir: shared, push: true })).toBe(0);
    expect(claimFilesIn(folderOfDevice(a))).toEqual(['claim-c1.md']);

    setConsent(a, { claims: false });
    expect(await memorySyncCommand({ project: a, dir: shared, push: true })).toBe(0);
    expect(claimFilesIn(folderOfDevice(a))).toEqual([]);
  });

  it('does not bring back a claim this device deleted while another device folder still holds it', async () => {
    const a = tempDir('omc-sync-claims-deleted-a-');
    const b = tempDir('omc-sync-claims-deleted-b-');
    writeClaim(a, claimOf('c1', CLAIM_TEXT));
    setConsent(a, { claims: true });
    setConsent(b, { claims: true });
    expect(await memorySyncCommand({ project: a, dir: shared, push: true })).toBe(0);
    expect(await memorySyncCommand({ project: b, dir: shared, pull: true })).toBe(0);
    expect(readClaim(b, 'c1')).not.toBeNull();

    const element = (await collectElements(b, { masked: false, events: false, includeClaims: true })).find((entry) => entry.kind === 'claim');
    if (element === undefined) throw new Error('the claim is not in the bundle of B');
    recordDeletion(b, element, 'project');
    rmSync(join(getWikiDir(b), 'claims', 'c1.md'));

    const report = await syncMemory({ projectRoot: b, dir: shared, pull: true, push: false });
    expect(report.returned).toEqual([{ device: deviceIdOf(a).id, key: 'claim:claim-c1' }]);
    expect(readClaim(b, 'c1')).toBeNull();
  });

  it('loads a bundle written without claims on a device that has the claims consent', async () => {
    const a = tempDir('omc-sync-claims-old-a-');
    const b = tempDir('omc-sync-claims-old-b-');
    await writeProjectMemory(a, [note('note without claims')]);
    expect(await memorySyncCommand({ project: a, dir: shared, push: true })).toBe(0);
    setConsent(b, { claims: true });

    const report = await syncMemory({ projectRoot: b, dir: shared, pull: true, push: false });
    expect(report.rejected).toEqual([]);
    expect((await loadProjectMemory(b))?.customNotes.map((entry) => entry.content)).toEqual(['note without claims']);
  });

  it('has the register list the wiki claims as a store that needs the consent', () => {
    expect(MEMORY_STORES.find((store) => store.id === 'wiki-claims')?.sync.kind).toBe('ask');
  });
});

describe('omc memory purge of a wiki claim, with the sync (OMC_MEMORY=1)', () => {
  const CLAIM_TEXT = 'The build uses pnpm';
  let base: string;
  let shared: string;

  beforeEach(() => {
    base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-sync-purge-claim-')));
    shared = join(base, 'shared');
    mkdirSync(shared);
    vi.stubEnv('HOME', join(base, 'home'));
    vi.stubEnv('USERPROFILE', join(base, 'home'));
    vi.stubEnv('OMC_HOME', join(base, 'omc'));
    vi.stubEnv('OMC_MEMORY', '1');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(base, { recursive: true, force: true });
  });

  function claimOf(id: string, text: string, extra: Partial<Claim['frontmatter']> = {}): Claim {
    return {
      text,
      frontmatter: {
        format: 1, id, revision: 1, lifecycle: 'active', subject: 'topic.md', claim_kind: 'fact', assertion_origin: 'source',
        evidence: ['ev-1'], recorded_at: '2026-12-01T10:00:00.000Z', updated_at: '2026-12-01T10:00:00.000Z', ...extra,
      },
    };
  }

  function writeClaim(project: string, claim: Claim): void {
    withWikiLock(project, () => writeClaimUnsafe(project, claim));
  }

  /** The folder that a device pushed to the shared folder. */
  function folderOfDevice(project: string): string {
    return join(shared, deviceIdOf(project).id);
  }

  /** The deletion markers of a project's sync state. */
  function markersOf(project: string): string {
    return join(memoryOmcRootOf(project), 'state', 'memory-sync', 'deleted.json');
  }

  /** The conflict copies of a project's sync state. */
  function conflictsOf(project: string): string {
    return join(memoryOmcRootOf(project), 'state', 'memory-sync', 'conflicts');
  }

  it('does not bring back a claim purged here, from a device folder that still holds it, nor by a direct import', async () => {
    const a = realpathSync.native(tempDir('omc-sync-purge-claim-a-'));
    const b = realpathSync.native(tempDir('omc-sync-purge-claim-b-'));
    writeClaim(a, claimOf('c1', CLAIM_TEXT));
    setConsent(a, { claims: true });
    setConsent(b, { claims: true });
    expect(await memorySyncCommand({ project: a, dir: shared, push: true })).toBe(0);
    expect(await memorySyncCommand({ project: b, dir: shared, pull: true })).toBe(0);
    expect(readClaim(b, 'c1')).not.toBeNull();

    mkdirSync(conflictsOf(b), { recursive: true });
    writeFileSync(join(conflictsOf(b), copyName('2026-12-03T10-00-00-000Z', 'laptop', 'incoming', 'claim:claim-c1')), `${CLAIM_TEXT} conflict copy\n`);

    const plan = planPurge(b, 'topic.md');
    expect(plan.items.map((item) => item.kind)).toEqual(expect.arrayContaining(['claim', 'conflict']));
    purgeEntry(plan);
    expect(readClaim(b, 'c1')).toBeNull();
    expect(readdirSync(conflictsOf(b))).toEqual([]);
    const markers = readFileSync(markersOf(b), 'utf8');
    expect(markers).toContain('"key": "claim:claim-c1"');
    expect(markers).not.toContain(CLAIM_TEXT);

    // The folder of A still holds the claim: the pull holds it out and reports it.
    const report = await syncMemory({ projectRoot: b, dir: shared, pull: true, push: false });
    expect(report.returned).toEqual([{ device: deviceIdOf(a).id, key: 'claim:claim-c1' }]);
    expect(readClaim(b, 'c1')).toBeNull();

    // A direct import of the same folder does not bring it back either.
    const imported = await importMemoryBundle({ projectRoot: b, files: readBundleDir(folderOfDevice(a)) });
    expect(readClaim(b, 'c1')).toBeNull();
    expect(imported.warnings).toContain('claim c1 was not imported: this device deleted it; run the same command with --accept-returned to take it');
  });

  it('does not replace a claim withdrawn here with an older bundle, and keeps the bundle version as a conflict copy', async () => {
    const a = realpathSync.native(tempDir('omc-sync-older-claim-a-'));
    const b = realpathSync.native(tempDir('omc-sync-older-claim-b-'));
    writeClaim(a, claimOf('c1', CLAIM_TEXT));
    setConsent(a, { claims: true });
    setConsent(b, { claims: true });
    const older = await buildMemoryBundle({ projectRoot: a, bundleId: 'device-a', includeClaims: true });

    writeClaim(b, claimOf('c1', CLAIM_TEXT, { revision: 2, lifecycle: 'withdrawn', updated_at: '2026-12-02T10:00:00.000Z' }));
    const report = await importMemoryBundle({ projectRoot: b, files: older });

    expect(readClaim(b, 'c1')).toMatchObject({ frontmatter: { lifecycle: 'withdrawn', revision: 2 } });
    expect(report.warnings.some((warning) => warning.startsWith('claim c1 was not replaced'))).toBe(true);
    const copies = readdirSync(conflictsOf(b));
    expect(copies).toHaveLength(1);
    expect(readFileSync(join(conflictsOf(b), copies[0]), 'utf8')).toContain(CLAIM_TEXT);
  });

  describe('without the memory switch', () => {
    beforeEach(() => {
      vi.stubEnv('OMC_MEMORY', '');
    });

    /** Every message the command printed to the error output, as one text. */
    const errorText = (): string => vi.mocked(console.error).mock.calls.map((call) => call.map(String).join(' ')).join('\n');

    /** The version base of a project's sync state. */
    const baseOf = (project: string): string => join(memoryOmcRootOf(project), 'state', 'memory-sync', 'base.json');

    it('holds a claim purged here back from the folder of A', async () => {
      const a = realpathSync.native(tempDir('omc-sync-claim-switch-off-a-'));
      const b = realpathSync.native(tempDir('omc-sync-claim-switch-off-b-'));
      writeClaim(a, claimOf('c1', CLAIM_TEXT));
      setConsent(a, { claims: true });
      setConsent(b, { claims: true });
      expect(await memorySyncCommand({ project: a, dir: shared, push: true })).toBe(0);
      expect(await memorySyncCommand({ project: b, dir: shared, pull: true })).toBe(0);
      expect(readClaim(b, 'c1')).not.toBeNull();

      purgeEntry(planPurge(b, 'topic.md'));
      expect(readClaim(b, 'c1')).toBeNull();

      const report = await syncMemory({ projectRoot: b, dir: shared, pull: true, push: false });
      expect(report.returned).toEqual([{ device: deviceIdOf(a).id, key: 'claim:claim-c1' }]);
      expect(readClaim(b, 'c1')).toBeNull();
    });

    it('holds a claim that A withdrew back when B purged it before pulling, and an accepted return restores it', async () => {
      const a = realpathSync.native(tempDir('omc-sync-claim-withdrawn-a-'));
      const b = realpathSync.native(tempDir('omc-sync-claim-withdrawn-b-'));
      writeClaim(a, claimOf('c1', CLAIM_TEXT));
      setConsent(a, { claims: true });
      setConsent(b, { claims: true });
      expect(await memorySyncCommand({ project: a, dir: shared, push: true })).toBe(0);
      expect(await memorySyncCommand({ project: b, dir: shared, pull: true })).toBe(0);

      // A withdraws the claim. B purges its copy before it pulls that change: the text is the same, the state is not.
      writeClaim(a, claimOf('c1', CLAIM_TEXT, { revision: 2, lifecycle: 'withdrawn', updated_at: '2026-12-02T10:00:00.000Z' }));
      expect(await memorySyncCommand({ project: a, dir: shared, push: true })).toBe(0);
      purgeEntry(planPurge(b, 'topic.md'));
      expect(readClaim(b, 'c1')).toBeNull();

      const held = await syncMemory({ projectRoot: b, dir: shared, pull: true, push: false });
      expect(held.returned).toEqual([{ device: deviceIdOf(a).id, key: 'claim:claim-c1' }]);
      expect(readClaim(b, 'c1')).toBeNull();

      const accepted = await syncMemory({ projectRoot: b, dir: shared, pull: true, push: false, acceptReturned: true });
      expect(accepted.restored).toEqual([{ device: deviceIdOf(a).id, key: 'claim:claim-c1' }]);
      expect(readClaim(b, 'c1')).toMatchObject({ text: CLAIM_TEXT, frontmatter: { lifecycle: 'withdrawn', revision: 2 } });
    });

    it('holds a claim purged while the claims consent is off back from the folder of A, once the consent is given again', async () => {
      const a = realpathSync.native(tempDir('omc-sync-claim-consent-off-a-'));
      const b = realpathSync.native(tempDir('omc-sync-claim-consent-off-b-'));
      writeClaim(a, claimOf('c1', CLAIM_TEXT));
      setConsent(a, { claims: true });
      setConsent(b, { claims: true });
      expect(await memorySyncCommand({ project: a, dir: shared, push: true })).toBe(0);
      expect(await memorySyncCommand({ project: b, dir: shared, pull: true })).toBe(0);

      setConsent(b, { claims: false });
      purgeEntry(planPurge(b, 'topic.md'));
      expect(readClaim(b, 'c1')).toBeNull();
      expect(readFileSync(markersOf(b), 'utf8')).toContain('"key": "claim:claim-c1"');

      // A direct import of the folder of A does not bring it back while the consent is off either.
      const imported = await importMemoryBundle({ projectRoot: b, files: readBundleDir(folderOfDevice(a)) });
      expect(readClaim(b, 'c1')).toBeNull();
      expect(imported.warnings).toContain('claim c1 was not imported: this device deleted it; run the same command with --accept-returned to take it');

      setConsent(b, { claims: true });
      const report = await syncMemory({ projectRoot: b, dir: shared, pull: true, push: false });
      expect(report.returned).toEqual([{ device: deviceIdOf(a).id, key: 'claim:claim-c1' }]);
      expect(readClaim(b, 'c1')).toBeNull();
    });

    it('records the deletion of a claim purged while the consent is off, beside an earlier claim marker', () => {
      const dir = realpathSync.native(tempDir('omc-sync-claim-marker-state-'));
      writeClaim(dir, claimOf('c1', CLAIM_TEXT));
      setConsent(dir, { claims: true });
      purgeEntry(planPurge(dir, 'topic.md'));
      expect(readFileSync(markersOf(dir), 'utf8')).toContain('"key": "claim:claim-c1"');

      writeClaim(dir, claimOf('c2', 'The tests use vitest'));
      setConsent(dir, { claims: false });
      purgeEntry(planPurge(dir, 'topic.md'));
      expect(readClaim(dir, 'c2')).toBeNull();
      const markers = readFileSync(markersOf(dir), 'utf8');
      expect(markers).toContain('"key": "claim:claim-c2"');
      expect(markers).not.toContain('The tests use vitest');
    });

    it('removes the conflict copy of a claim purged without the claims consent', () => {
      const dir = realpathSync.native(tempDir('omc-sync-claim-copy-state-'));
      writeClaim(dir, claimOf('c1', CLAIM_TEXT));
      mkdirSync(conflictsOf(dir), { recursive: true });
      const copy = join(conflictsOf(dir), copyName('2026-12-03T10-00-00-000Z', 'laptop', 'incoming', 'claim:claim-c1'));
      writeFileSync(copy, `${CLAIM_TEXT} conflict copy\n`);

      purgeEntry(planPurge(dir, 'topic.md'));
      expect(readClaim(dir, 'c1')).toBeNull();
      expect(existsSync(copy)).toBe(false);
      expect(readFileSync(markersOf(dir), 'utf8')).toContain('"key": "claim:claim-c1"');
    });

    it('records the marker of a claim purged in a project that never synced its claims', () => {
      const dir = realpathSync.native(tempDir('omc-sync-claim-never-synced-'));
      writeClaim(dir, claimOf('c1', CLAIM_TEXT));

      purgeEntry(planPurge(dir, 'topic.md'));
      expect(readClaim(dir, 'c1')).toBeNull();
      const markers = readFileSync(markersOf(dir), 'utf8');
      expect(markers).toContain('"key": "claim:claim-c1"');
      expect(markers).not.toContain(CLAIM_TEXT);
    });

    it('holds a claim purged after omc memory sync --claims off back, once --claims on is given', async () => {
      const a = realpathSync.native(tempDir('omc-sync-claim-off-then-on-a-'));
      const b = realpathSync.native(tempDir('omc-sync-claim-off-then-on-b-'));
      writeClaim(a, claimOf('c1', CLAIM_TEXT));
      setConsent(a, { claims: true });
      setConsent(b, { claims: true });
      expect(await memorySyncCommand({ project: a, dir: shared, push: true })).toBe(0);
      expect(await memorySyncCommand({ project: b, dir: shared, pull: true })).toBe(0);
      expect(readFileSync(baseOf(b), 'utf8')).toContain('claim:claim-c1');

      expect(await memorySyncCommand({ project: b, dir: shared, claims: false })).toBe(0);
      expect(readClaim(b, 'c1')).not.toBeNull();
      expect(readFileSync(baseOf(b), 'utf8')).not.toContain('claim:claim-c1');

      purgeEntry(planPurge(b, 'topic.md'));
      expect(readFileSync(markersOf(b), 'utf8')).toContain('"key": "claim:claim-c1"');

      expect(await memorySyncCommand({ project: b, dir: shared, claims: true })).toBe(3);
      expect(readClaim(b, 'c1')).toBeNull();
      expect(errorText()).toContain(`returned claim:claim-c1 from ${deviceIdOf(a).id}: deleted on this device`);

      expect(await memorySyncCommand({ project: b, dir: shared, acceptReturned: true })).toBe(0);
      expect(readClaim(b, 'c1')?.text).toBe(CLAIM_TEXT);
      expect(readFileSync(markersOf(b), 'utf8')).not.toContain('claim:claim-c1');
    });

    it('holds a claim purged on a device that only pushed its claims', async () => {
      const a = realpathSync.native(tempDir('omc-sync-claim-push-only-a-'));
      const b = realpathSync.native(tempDir('omc-sync-claim-push-only-b-'));
      writeClaim(b, claimOf('c1', CLAIM_TEXT));
      setConsent(a, { claims: true });
      setConsent(b, { claims: true });
      expect(await memorySyncCommand({ project: b, dir: shared, push: true })).toBe(0);
      expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);
      expect(readClaim(a, 'c1')).not.toBeNull();

      expect(await memorySyncCommand({ project: b, dir: shared, push: true, claims: false })).toBe(0);
      expect(existsSync(baseOf(b))).toBe(false);

      purgeEntry(planPurge(b, 'topic.md'));
      expect(await memorySyncCommand({ project: b, dir: shared, claims: true })).toBe(3);
      expect(readClaim(b, 'c1')).toBeNull();
    });

    it('takes a deleted claim back from a bundle only with omc memory import --accept-returned', async () => {
      const b = realpathSync.native(tempDir('omc-sync-claim-import-b-'));
      writeClaim(b, claimOf('c1', CLAIM_TEXT));
      setConsent(b, { claims: true });
      expect(await memorySyncCommand({ project: b, dir: shared, push: true })).toBe(0);

      purgeEntry(planPurge(b, 'topic.md'));
      expect(await memoryImportCommand(folderOfDevice(b), { project: b })).toBe(1);
      expect(readClaim(b, 'c1')).toBeNull();
      expect(errorText()).toContain('run the same command with --accept-returned to take it');

      expect(await memoryImportCommand(folderOfDevice(b), { project: b, acceptReturned: true })).toBe(0);
      expect(readClaim(b, 'c1')?.text).toBe(CLAIM_TEXT);

      purgeEntry(planPurge(b, 'topic.md'));
      expect(await memoryImportCommand(folderOfDevice(b), { project: b })).toBe(1);
      expect(readClaim(b, 'c1')).toBeNull();
    });

    it('keeps a newer local claim on a direct import without the claims consent', async () => {
      const a = realpathSync.native(tempDir('omc-sync-claim-newer-a-'));
      const b = realpathSync.native(tempDir('omc-sync-claim-newer-b-'));
      writeClaim(a, claimOf('c1', CLAIM_TEXT));
      const older = await buildMemoryBundle({ projectRoot: a, bundleId: 'device-a', includeClaims: true });

      writeClaim(b, claimOf('c1', CLAIM_TEXT, { revision: 2, lifecycle: 'withdrawn', updated_at: '2026-12-02T10:00:00.000Z' }));
      const report = await importMemoryBundle({ projectRoot: b, files: older });

      expect(readClaim(b, 'c1')).toMatchObject({ frontmatter: { lifecycle: 'withdrawn', revision: 2 } });
      expect(report.warnings.some((warning) => warning.startsWith('claim c1 was not replaced'))).toBe(true);
      expect(readdirSync(conflictsOf(b))).toHaveLength(1);
    });

    it('refuses a bundle with claims when the deletion markers cannot be read, and imports one without claims', async () => {
      const a = realpathSync.native(tempDir('omc-sync-claim-markers-unreadable-a-'));
      const b = realpathSync.native(tempDir('omc-sync-claim-markers-unreadable-b-'));
      await writeProjectMemory(a, [note('plain note')]);
      writeClaim(a, claimOf('c1', CLAIM_TEXT));
      const withClaims = await buildMemoryBundle({ projectRoot: a, bundleId: 'device-a', includeClaims: true });
      const plain = await buildMemoryBundle({ projectRoot: a, bundleId: 'device-a' });

      setConsent(b, { claims: true });
      writeText(markersOf(b), '{ not json');

      const refused = await importMemoryBundle({ projectRoot: b, files: withClaims });
      expect(refused.code).toBe(2);
      expect(refused.refused).toMatch(/^deletion markers cannot be read: /);
      expect(readClaim(b, 'c1')).toBeNull();
      expect((await loadProjectMemory(b))?.customNotes ?? []).toEqual([]);

      const imported = await importMemoryBundle({ projectRoot: b, files: plain });
      expect(imported.refused).toBeUndefined();
      expect((await loadProjectMemory(b))?.customNotes.map((entry) => entry.content)).toContain('plain note');

      const accepted = await importMemoryBundle({ projectRoot: b, files: withClaims, acceptReturned: true });
      expect(accepted.refused).toBeUndefined();
      expect(readClaim(b, 'c1')).not.toBeNull();
    });

    it('holds a purged claim that two other devices carry, and restores it once', async () => {
      const a = realpathSync.native(tempDir('omc-sync-claim-two-a-'));
      const b = realpathSync.native(tempDir('omc-sync-claim-two-b-'));
      const c = realpathSync.native(tempDir('omc-sync-claim-two-c-'));
      writeClaim(a, claimOf('c1', CLAIM_TEXT));
      setConsent(a, { claims: true });
      setConsent(b, { claims: true });
      setConsent(c, { claims: true });
      expect(await memorySyncCommand({ project: a, dir: shared, push: true })).toBe(0);
      expect(await memorySyncCommand({ project: b, dir: shared, pull: true })).toBe(0);
      expect(await memorySyncCommand({ project: c, dir: shared })).toBe(0);

      purgeEntry(planPurge(b, 'topic.md'));
      const held = await syncMemory({ projectRoot: b, dir: shared, pull: true, push: false });
      expect(held.returned.map((item) => item.key)).toEqual(['claim:claim-c1', 'claim:claim-c1']);
      expect(held.returned.map((item) => item.device).sort()).toEqual([deviceIdOf(a).id, deviceIdOf(c).id].sort());

      const accepted = await syncMemory({ projectRoot: b, dir: shared, pull: true, push: false, acceptReturned: true });
      expect(accepted.restored).toHaveLength(1);
      expect(readClaim(b, 'c1')?.text).toBe(CLAIM_TEXT);
    });

    it('holds a superseded claim purged here, and takes the claim that replaced it', async () => {
      const a = realpathSync.native(tempDir('omc-sync-claim-superseded-a-'));
      const b = realpathSync.native(tempDir('omc-sync-claim-superseded-b-'));
      writeClaim(a, claimOf('c1', CLAIM_TEXT));
      setConsent(a, { claims: true });
      setConsent(b, { claims: true });
      expect(await memorySyncCommand({ project: a, dir: shared, push: true })).toBe(0);
      expect(await memorySyncCommand({ project: b, dir: shared, pull: true })).toBe(0);
      purgeEntry(planPurge(b, 'topic.md'));

      writeClaim(a, claimOf('c1', CLAIM_TEXT, { revision: 2, lifecycle: 'superseded', superseded_by: ['c1b'], updated_at: '2026-12-02T10:00:00.000Z' }));
      writeClaim(a, claimOf('c1b', 'The build uses npm', { supersedes: ['c1'] }));
      expect(await memorySyncCommand({ project: a, dir: shared, push: true })).toBe(0);

      const report = await syncMemory({ projectRoot: b, dir: shared, pull: true, push: false });
      expect(report.returned.map((item) => item.key)).toEqual(['claim:claim-c1']);
      expect(readClaim(b, 'c1')).toBeNull();
      expect(readClaim(b, 'c1b')?.text).toBe('The build uses npm');
    });

    it('keeps and sends a claim written again with the text of a purged one', async () => {
      const a = realpathSync.native(tempDir('omc-sync-claim-again-a-'));
      const b = realpathSync.native(tempDir('omc-sync-claim-again-b-'));
      writeClaim(a, claimOf('c1', CLAIM_TEXT));
      setConsent(a, { claims: true });
      setConsent(b, { claims: true });
      expect(await memorySyncCommand({ project: a, dir: shared, push: true })).toBe(0);
      expect(await memorySyncCommand({ project: b, dir: shared, pull: true })).toBe(0);
      purgeEntry(planPurge(b, 'topic.md'));

      writeClaim(b, claimOf('c2', CLAIM_TEXT));
      expect(await memorySyncCommand({ project: b, dir: shared })).toBe(3);
      expect(readClaim(b, 'c1')).toBeNull();
      expect(readClaim(b, 'c2')?.text).toBe(CLAIM_TEXT);

      expect(await memorySyncCommand({ project: a, dir: shared, pull: true })).toBe(0);
      expect(readClaim(a, 'c2')?.text).toBe(CLAIM_TEXT);
    });
  });
});
