/**
 * Sub-step f: synchronisation of the memory bundles of several devices through a shared folder.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memorySyncCommand } from '../../../cli/commands/memory-bundle.js';
import { loadProjectMemory } from '../../../hooks/project-memory/storage.js';
import { readAllPages, writePage } from '../../../hooks/wiki/storage.js';
import { getOmcRoot } from '../../../lib/worktree-paths.js';
import { note, tempDir, writeProjectMemory } from './test-helpers.js';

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
});
