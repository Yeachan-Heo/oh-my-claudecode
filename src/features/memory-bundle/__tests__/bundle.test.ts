/**
 * Sub-step a of the memory bundle: export, offline lint and import of the project memory set.
 */
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryExportCommand, memoryImportCommand, memoryLintCommand } from '../../../cli/commands/memory-bundle.js';
import { loadProjectMemory } from '../../../hooks/project-memory/storage.js';
import { writePage } from '../../../hooks/wiki/storage.js';
import { getOmcRoot } from '../../../lib/worktree-paths.js';
import { readBundleDir, refreshBundleIndex, writeBundleDir } from '../index.js';
import { note, tempDir, writeProjectMemory, writeText } from './test-helpers.js';

const CONCEPT_DIRS = ['notes', 'directives', 'wiki', 'skills'];

/** Concept files of a bundle directory as paths relative to it, e.g. `notes/note-ab12.md`. */
function conceptFiles(dir: string): string[] {
  return CONCEPT_DIRS.flatMap((name) => {
    const path = join(dir, name);
    if (!existsSync(path)) return [];
    return readdirSync(path)
      .filter((file) => file.endsWith('.md') && file !== 'index.md' && file !== 'log.md')
      .map((file) => `${name}/${file}`);
  });
}

function fixtureProject(root: string): Promise<void> {
  writeText(join(root, '.omc', 'skills', 'review.md'), '# review\n\nCheck the diff first.\n');
  return writeProjectMemory(
    root,
    [note('Run npm test before a commit'), note('Use the staging database for demos')],
    [{ timestamp: Date.UTC(2026, 11, 2), directive: 'Keep answers short', context: 'style', source: 'explicit', priority: 'normal' }],
  ).then(() => {
    writePage(root, {
      filename: 'alpha.md',
      frontmatter: {
        title: 'Alpha', tags: ['t'], created: '2026-12-01T00:00:00.000Z', updated: '2026-12-01T00:00:00.000Z',
        sources: [], links: [], category: 'reference', confidence: 'high', schemaVersion: 1,
      },
      content: 'Alpha body\n',
    });
    writePage(root, {
      filename: 'beta.md',
      frontmatter: {
        title: 'Beta', tags: [], created: '2026-12-01T00:00:00.000Z', updated: '2026-12-01T00:00:00.000Z',
        sources: [], links: [], category: 'decision', confidence: 'medium', schemaVersion: 1,
      },
      content: 'Beta body\n',
    });
  });
}

describe('omc memory export, lint and import', () => {
  let logged: string[];
  let errored: string[];
  let src: string;
  let target: string;

  beforeEach(() => {
    src = tempDir('omc-bundle-src-');
    target = tempDir('omc-bundle-out-');
    rmSync(target, { recursive: true, force: true });
    logged = [];
    errored = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(' ')); });
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errored.push(args.map(String).join(' ')); });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('exports 2 notes, 1 directive, 2 wiki pages and 1 skill as 6 concept files with indexes and a log', async () => {
    await fixtureProject(src);
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);

    expect(conceptFiles(bundle)).toHaveLength(6);
    for (const dir of ['', ...CONCEPT_DIRS]) {
      const index = readFileSync(join(bundle, dir, 'index.md'), 'utf8');
      expect(index).toContain('okf_version: "1"');
    }
    const root = readFileSync(join(bundle, 'index.md'), 'utf8');
    expect(root).toMatch(/corpus_digest: "[0-9a-f]{64}"/);
    expect(root).toContain('complete: true');
    expect(existsSync(join(bundle, 'log.md'))).toBe(true);
  });

  it('lints a fresh export clean, flags an edited body as a warning and fails it under --strict', async () => {
    await fixtureProject(src);
    const bundle = join(target, 'B');
    await memoryExportCommand({ project: src, out: bundle });
    expect(await memoryLintCommand(bundle, {})).toBe(0);

    const file = join(bundle, conceptFiles(bundle).find((f) => f.startsWith('notes/note-'))!);
    writeFileSync(file, `${readFileSync(file, 'utf8')}Edited by hand.\n`);
    expect(await memoryLintCommand(bundle, {})).toBe(1);
    expect(errored.join('\n') + logged.join('\n')).toContain('edited_since_export');
    expect(await memoryLintCommand(bundle, { strict: true })).toBe(2);
  });

  it('lints a bundle without its root index as critical index_missing', async () => {
    await fixtureProject(src);
    const bundle = join(target, 'B');
    await memoryExportCommand({ project: src, out: bundle });
    rmSync(join(bundle, 'index.md'));
    expect(await memoryLintCommand(bundle, {})).toBe(2);
    expect(errored.join('\n') + logged.join('\n')).toContain('index_missing');
  });

  it('dry-run plans 6 writes and touches nothing; the real import writes 6 and a second import writes 0', async () => {
    await fixtureProject(src);
    const bundle = join(target, 'B');
    await memoryExportCommand({ project: src, out: bundle });

    // A repository of its own: a non-git directory would resolve to the state root that every test file of the run shares.
    const empty = tempDir('omc-bundle-empty-');
    expect(await memoryImportCommand(bundle, { project: empty, dryRun: true })).toBe(0);
    expect(logged.join('\n')).toContain('would write 6');
    expect(existsSync(getOmcRoot(empty))).toBe(false);

    logged.length = 0;
    expect(await memoryImportCommand(bundle, { project: empty })).toBe(0);
    expect(logged.join('\n')).toContain('written 6');
    expect((await loadProjectMemory(empty))?.customNotes).toHaveLength(2);

    logged.length = 0;
    expect(await memoryImportCommand(bundle, { project: empty })).toBe(0);
    expect(logged.join('\n')).toContain('written 0, unchanged 6');
  });

  it('prunes an element that left the bundle, refuses when the digest does not match, and never prunes an incomplete bundle', async () => {
    await fixtureProject(src);
    const bundle = join(target, 'B');
    await memoryExportCommand({ project: src, out: bundle });
    const dest = tempDir('omc-bundle-prune-');
    await memoryImportCommand(bundle, { project: dest });

    // Remove one note from the bundle and refresh the digest: the bundle is consistent again.
    const files = readBundleDir(bundle);
    const dropped = [...files.keys()].find((path) => path.startsWith('notes/note-'))!;
    files.delete(dropped);
    refreshBundleIndex(files);
    writeBundleDir(bundle, files);
    logged.length = 0;
    expect(await memoryImportCommand(bundle, { project: dest, prune: true })).toBe(0);
    expect(logged.join('\n')).toContain('removed 1');
    expect((await loadProjectMemory(dest))?.customNotes).toHaveLength(1);

    // A hand-edited concept without a refreshed digest: prune is refused and nothing is removed.
    const other = [...readBundleDir(bundle).keys()].find((path) => path.startsWith('notes/note-'))!;
    writeFileSync(join(bundle, other), `${readFileSync(join(bundle, other), 'utf8')}Edited by hand.\n`);
    logged.length = 0;
    expect(await memoryImportCommand(bundle, { project: dest, prune: true })).toBe(1);
    expect(errored.join('\n')).toContain('prune refused');
    expect(logged.join('\n')).not.toContain('removed');
    expect((await loadProjectMemory(dest))?.customNotes).toHaveLength(1);
  });

  it('keeps a secret out of the bundle and out of the imported memory', async () => {
    const secret = 'sk-ant-api03-AAAAAAAAAAAAAAAAAAAA';
    await writeProjectMemory(src, [note(`Key for the demo: ${secret}`)]);
    const bundle = join(target, 'B');
    await memoryExportCommand({ project: src, out: bundle });
    for (const text of readBundleDir(bundle).values()) expect(text).not.toContain(secret);

    const dest = tempDir('omc-bundle-secret-');
    await memoryImportCommand(bundle, { project: dest });
    expect(JSON.stringify(await loadProjectMemory(dest))).not.toContain(secret);
  });
});
