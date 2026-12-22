/**
 * Sub-step f: synchronisation of the memory bundles of several devices through a shared folder.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryExportCommand, memoryImportCommand, memorySyncCommand } from '../../../cli/commands/memory-bundle.js';
import { loadProjectMemory } from '../../../hooks/project-memory/storage.js';
import { readAllPages, writePage } from '../../../hooks/wiki/storage.js';
import { getOmcRoot, getWorktreeNotepadPath } from '../../../lib/worktree-paths.js';
import { note, tempDir, writeProjectMemory, writeText } from './test-helpers.js';

/** The skill files of a project under its two skill folders, as paths from the project root. */
function skillFiles(project: string): string[] {
  return ['.omc/skills', '.agents/skills']
    .flatMap((folder) => {
      const dir = join(project, folder);
      return existsSync(dir) ? readdirSync(dir, { recursive: true }).filter((name) => name.endsWith('.md')).map((name) => `${folder}/${name}`) : [];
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

  it('keeps the local version when both devices changed a page to the same updated time, and converges on the next sync', async () => {
    const a = tempDir('omc-sync-tie-a-');
    const b = tempDir('omc-sync-tie-b-');
    writePage(a, page('tie.md', 'v0\n', '2026-12-01T10:00:00.000Z'));
    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);
    expect(await memorySyncCommand({ project: b, dir: shared })).toBe(0);

    writePage(a, page('tie.md', 'A tie\n', '2026-12-02T10:00:00.000Z'));
    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);
    writePage(b, page('tie.md', 'B tie\n', '2026-12-02T10:00:00.000Z'));
    expect(await memorySyncCommand({ project: b, dir: shared })).toBe(0);

    expect((await readAllPages(b)).find((entry) => entry.filename === 'tie.md')?.content).toBe('B tie\n');
    const conflicts = join(getOmcRoot(b), 'state', 'memory-sync', 'conflicts');
    expect(readdirSync(conflicts).map((name) => readFileSync(join(conflicts, name), 'utf8')).join('\n')).toContain('A tie');

    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);
    expect((await readAllPages(a)).find((entry) => entry.filename === 'tie.md')?.content).toBe('B tie\n');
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
    expect(await pageText(a, 'priv.md')).toBe('public\nB line\n');
    expect(conflictTexts(a)).toContain('<private>draft</private>');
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
    expect(readFileSync(join(a, ...skill), 'utf8')).toBe('Deploy to the new host\n');
    expect(conflictTexts(a)).toContain('host1');
  });

  it('keeps the private text of the notepad in conflicts when the other device changes the notepad and its version is taken', async () => {
    const a = tempDir('omc-sync-private-notepad-a-');
    const b = tempDir('omc-sync-private-notepad-b-');
    writeText(getWorktreeNotepadPath(a), 'Scratch <private>key ideas</private>\n');
    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);
    expect(await memorySyncCommand({ project: b, dir: shared })).toBe(0);
    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);

    writeText(getWorktreeNotepadPath(b), 'Scratch new\n');
    expect(await memorySyncCommand({ project: b, dir: shared })).toBe(0);
    expect(await memorySyncCommand({ project: a, dir: shared })).toBe(0);
    expect(readFileSync(getWorktreeNotepadPath(a), 'utf8')).toBe('Scratch new\n');
    expect(conflictTexts(a)).toContain('key ideas');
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
    expect((await loadProjectMemory(a))?.userDirectives.map((entry) => entry.context)).toEqual(['Ticket 42']);
    expect(conflictTexts(a)).toContain('internal');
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
});
