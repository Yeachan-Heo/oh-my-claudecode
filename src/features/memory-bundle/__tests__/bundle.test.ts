/**
 * Sub-step a of the memory bundle: export, offline lint and import of the project memory set.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryExportCommand, memoryImportCommand, memoryLintCommand } from '../../../cli/commands/memory-bundle.js';
import { buildMemoryBundle, skillPathOf } from '../collect.js';
import { getMemoryPath, loadProjectMemory, saveProjectMemory } from '../../../hooks/project-memory/storage.js';
import { runWikiLifecycle } from '../../../hooks/wiki/lifecycle.js';
import { readHistoryRows, readSnapshotBytes, sha256Hex } from '../../../hooks/wiki/history.js';
import { deletePage, getWikiDir, parseFrontmatter, readAllPages, readPage, withWikiLock, writePage } from '../../../hooks/wiki/storage.js';
import { type Claim, readClaim, writeClaimUnsafe } from '../../../hooks/wiki/claims.js';
import { getOmcRoot } from '../../../lib/worktree-paths.js';
import { elementsOf, KIND_DIR, parseDocument, refreshBundleIndex, renderConcept, rootIndexData, sha256, writeBundleDir } from '../bundle.js';
import { importMemoryBundle } from '../import.js';
import { lintBundle } from '../lint.js';
import { readBundleDir } from '../index.js';
import { note, tempDir, writeProjectMemory, writeText } from './test-helpers.js';

// While a suffix is set, unlinking a path that ends with it fails as the system refuses it. Every other call runs as it is.
const refused = vi.hoisted(() => ({ suffix: null as string | null }));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    unlinkSync: (...args: Parameters<typeof actual.unlinkSync>) => {
      if (refused.suffix !== null && String(args[0]).endsWith(refused.suffix)) {
        throw Object.assign(new Error('EPERM: operation not permitted, unlink'), { code: 'EPERM' });
      }
      return actual.unlinkSync(...args);
    },
  };
});

const CONCEPT_DIRS = ['notes', 'directives', 'wiki', 'skills'];

/** Whether the file system of `dir` is case-insensitive: a name in other case finds the file. */
function isCaseInsensitive(dir: string): boolean {
  writeFileSync(join(dir, 'case-probe.md'), '');
  const found = existsSync(join(dir, 'CASE-PROBE.md'));
  rmSync(join(dir, 'case-probe.md'));
  return found;
}

const CASE_INSENSITIVE = isCaseInsensitive(tempDir('omc-bundle-case-probe-'));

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

describe('wiki claims in the memory bundle', () => {
  let src: string;

  beforeEach(() => {
    src = tempDir('omc-bundle-claims-src-');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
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

  it('carries no claim by default, and carries each claim as a claim element when the claims are included', async () => {
    writeClaim(src, claimOf('c1', 'The build uses pnpm'));

    const plain = await buildMemoryBundle({ projectRoot: src, bundleId: 'plain' });
    expect([...plain.keys()].filter((path) => path.startsWith('wiki/claim-'))).toEqual([]);

    const included = await buildMemoryBundle({ projectRoot: src, bundleId: 'claims', includeClaims: true });
    expect(elementsOf(included).filter((element) => element.kind === 'claim').map((element) => element.id)).toEqual(['claim-c1']);
    expect(lintBundle(included).issues.filter((issue) => issue.severity === 'critical')).toEqual([]);
  });

  it('imports a claim as its record, and takes no recall summary from the bundle', async () => {
    writeClaim(src, claimOf('c1', 'The build uses pnpm', { recall_summary: 'approved on the source device' }));
    const files = await buildMemoryBundle({ projectRoot: src, bundleId: 'claims', includeClaims: true });

    const dest = tempDir('omc-bundle-claims-dest-');
    const report = await importMemoryBundle({ projectRoot: dest, files });
    expect(report.refused).toBeUndefined();
    expect(readClaim(dest, 'c1')?.text).toBe('The build uses pnpm');
    expect(readClaim(dest, 'c1')?.frontmatter).toMatchObject({ subject: 'shared.md', claim_kind: 'fact', lifecycle: 'active' });
    expect(readClaim(dest, 'c1')?.frontmatter.recall_summary).toBeUndefined();
  });

  it('keeps the local recall summary of a claim that the bundle changes', async () => {
    writeClaim(src, claimOf('c1', 'old text'));
    const dest = tempDir('omc-bundle-claims-local-');
    writeClaim(dest, claimOf('c1', 'old text', { recall_summary: 'local summary' }));
    writeClaim(src, claimOf('c1', 'new text'));
    const files = await buildMemoryBundle({ projectRoot: src, bundleId: 'claims', includeClaims: true });

    expect((await importMemoryBundle({ projectRoot: dest, files })).refused).toBeUndefined();
    expect(readClaim(dest, 'c1')?.text).toBe('new text');
    expect(readClaim(dest, 'c1')?.frontmatter.recall_summary).toBe('local summary');
  });

  it('refuses a bundle whose claim record does not parse, before it writes anything', async () => {
    await writeProjectMemory(src, [note('written only if the bundle is accepted')]);
    writeClaim(src, claimOf('c1', 'The build uses pnpm'));
    const files = await buildMemoryBundle({ projectRoot: src, bundleId: 'claims', includeClaims: true });
    const broken = new Map(files);
    broken.set('wiki/claim-c1.md', files.get('wiki/claim-c1.md')?.replace('"id":"c1"', '"id":"x y"') ?? '');

    const dest = tempDir('omc-bundle-claims-broken-');
    const report = await importMemoryBundle({ projectRoot: dest, files: broken });
    expect(report.code).toBe(2);
    expect(report.refused).toMatch(/claim/);
    expect(readClaim(dest, 'c1')).toBeNull();
    expect((await loadProjectMemory(dest))?.customNotes ?? []).toEqual([]);
  });

  it('lints an element of a kind this version does not know as critical, which is how an older version refuses a claim', async () => {
    writeClaim(src, claimOf('c1', 'The build uses pnpm'));
    const files = await buildMemoryBundle({ projectRoot: src, bundleId: 'claims', includeClaims: true });
    const future = new Map(files);
    future.set('wiki/claim-c1.md', files.get('wiki/claim-c1.md')?.replace('  kind: "claim"', '  kind: "claim-from-a-later-version"') ?? '');

    const lint = lintBundle(future);
    expect(lint.code).toBe(2);
    expect(lint.issues).toContainEqual(expect.objectContaining({ code: 'frontmatter', severity: 'critical', path: 'wiki/claim-c1.md' }));
  });
});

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
    vi.unstubAllEnvs();
  });

  const wikiPage = (filename: string) => ({
    filename,
    frontmatter: {
      title: filename, tags: [], created: '2026-12-01T10:00:00.000Z', updated: '2026-12-01T10:00:00.000Z', sources: [], links: [],
      category: 'reference' as const, confidence: 'high' as const, schemaVersion: 1,
    },
    content: `\n${filename} text\n`,
  });

  it('keeps the lifecycle state of a page against an older bundle and takes it from a newer one', async () => {
    vi.stubEnv('OMC_WIKI_HISTORY', '1');
    writePage(src, wikiPage('old.md'));
    writePage(src, wikiPage('new.md'));
    const before = join(target, 'before');
    expect(await memoryExportCommand({ project: src, out: before })).toBe(0);
    const other = tempDir('omc-bundle-lifecycle-');
    expect(await memoryImportCommand(before, { project: other })).toBe(0);
    runWikiLifecycle(src, { action: 'supersede', page: 'new.md', replaces: ['old.md'], expectedRevision: 1, requestId: 'sup-1', reason: 'replaced' });
    const superseded = { lifecycle: 'superseded', superseded_by: 'new.md', lifecycle_reason: 'replaced' };

    logged.length = 0;
    expect(await memoryImportCommand(before, { project: src })).toBe(0);
    expect(logged.join('\n')).toContain('written 0, unchanged 2');
    expect(readPage(src, 'old.md')?.frontmatter).toMatchObject(superseded);
    expect(readPage(src, 'new.md')?.frontmatter.supersedes).toEqual(['old.md']);

    const after = join(target, 'after');
    expect(await memoryExportCommand({ project: src, out: after })).toBe(0);
    expect(await memoryImportCommand(after, { project: other })).toBe(0);
    expect(readPage(other, 'old.md')?.frontmatter).toMatchObject(superseded);
    expect(readPage(other, 'new.md')?.frontmatter.supersedes).toEqual(['old.md']);

    // The bundle made before the undo does not bring the superseded state back.
    runWikiLifecycle(src, { action: 'undo', target: 'sup-1', requestId: 'undo-1', reason: 'mistake' });
    expect(await memoryImportCommand(after, { project: src })).toBe(0);
    expect(readPage(src, 'old.md')?.frontmatter.lifecycle).toBeUndefined();
    expect(readPage(src, 'new.md')?.frontmatter.supersedes).toBeUndefined();
  });

  it('writes nothing on a second import with wiki history on', async () => {
    writePage(src, wikiPage('page.md'));
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);

    vi.stubEnv('OMC_WIKI_HISTORY', '1');
    const dest = tempDir('omc-bundle-history-');
    expect(await memoryImportCommand(bundle, { project: dest })).toBe(0);
    logged.length = 0;
    expect(await memoryImportCommand(bundle, { project: dest })).toBe(0);
    expect(logged.join('\n')).toContain('written 0, unchanged 1');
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

  it('prunes after a second JSON export of one bundle, which keeps the bundle id of the file', async () => {
    await fixtureProject(src);
    const file = join(tempDir('omc-bundle-json-'), 'B.json');
    expect(await memoryExportCommand({ project: src, jsonFile: file })).toBe(0);
    const dest = tempDir('omc-bundle-json-prune-');
    expect(await memoryImportCommand(file, { project: dest })).toBe(0);

    const memory = (await loadProjectMemory(src))!;
    await saveProjectMemory(src, { ...memory, customNotes: memory.customNotes.filter((entry) => entry.content !== 'Run npm test before a commit') });
    expect(await memoryExportCommand({ project: src, jsonFile: file })).toBe(0);
    logged.length = 0;
    expect(await memoryImportCommand(file, { project: dest, prune: true })).toBe(0);
    expect(logged.join('\n')).toContain('removed 1');
    expect((await loadProjectMemory(dest))?.customNotes).toHaveLength(1);
  });

  it.skipIf(process.platform === 'win32')('refuses a skill location outside the skill folders or through a symbolic link', () => {
    const outside = tempDir('omc-bundle-outside-');
    writeText(join(src, '.omc', 'skills', 'review.md'), '# review\n');
    symlinkSync(outside, join(src, '.omc', 'skills', 'linked'));
    expect(() => skillPathOf(src, '.omc/skills/../../escape.md')).toThrow('points outside its skill folder');
    expect(() => skillPathOf(src, '.omc/skills/notes.txt')).toThrow('points outside its skill folder');
    expect(() => skillPathOf(src, 'skills/review.md')).toThrow('is not in a skill folder');
    expect(() => skillPathOf(src, '.omc/skills/linked/escape.md')).toThrow('goes through a symbolic link');
    expect(skillPathOf(src, '.omc/skills/review.md')).toBe(join(src, '.omc', 'skills', 'review.md'));
  });

  it('prunes an element that left the source between two exports of one folder, and refuses an incomplete or edited bundle', async () => {
    await fixtureProject(src);
    const bundle = join(target, 'B');
    await memoryExportCommand({ project: src, out: bundle });
    const dest = tempDir('omc-bundle-prune-');
    await memoryImportCommand(bundle, { project: dest });

    // The source drops one note. A second export into the same folder keeps the bundle id, so the journal of the first import applies.
    const bundleIdLine = /bundle_id: "[^"]+"/.exec(readFileSync(join(bundle, 'index.md'), 'utf8'))![0];
    const memory = (await loadProjectMemory(src))!;
    await saveProjectMemory(src, { ...memory, customNotes: memory.customNotes.filter((entry) => entry.content !== 'Run npm test before a commit') });
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    expect(readFileSync(join(bundle, 'index.md'), 'utf8')).toContain(bundleIdLine);
    logged.length = 0;
    expect(await memoryImportCommand(bundle, { project: dest, prune: true })).toBe(0);
    expect(logged.join('\n')).toContain('removed 1');
    expect((await loadProjectMemory(dest))?.customNotes).toHaveLength(1);

    // An incomplete bundle prunes nothing.
    const rootPath = join(bundle, 'index.md');
    const rootText = readFileSync(rootPath, 'utf8');
    writeFileSync(rootPath, rootText.replace('complete: true', 'complete: false'));
    logged.length = 0;
    expect(await memoryImportCommand(bundle, { project: dest, prune: true })).toBe(1);
    expect(errored.join('\n')).toContain('bundle is not complete');
    writeFileSync(rootPath, rootText);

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

  it('keeps a local secret, a private block and a commit SHA when the bundle carries only their masked form', async () => {
    const sha = '0123456789abcdef0123456789abcdef01234567';
    const secret = 'sk-ant-api03-AAAAAAAAAAAAAAAAAAAA';
    const local = `Fixed in ${sha} with ${secret} <private>draft plan</private>`;
    await writeProjectMemory(src, [note(local)]);
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    const exported = [...readBundleDir(bundle).values()].join('\n');
    expect(exported).toContain(sha);
    expect(exported).not.toContain(secret);
    expect(exported).not.toContain('draft plan');

    logged.length = 0;
    expect(await memoryImportCommand(bundle, { project: src })).toBe(0);
    expect(logged.join('\n')).toContain('written 0');
    expect((await loadProjectMemory(src))?.customNotes.map((entry) => entry.content)).toEqual([local]);
  });

  it('keeps local secrets and private text next to a change the bundle brings', async () => {
    const secret = 'sk-ant-api03-AAAAAAAAAAAAAAAAAAAA';
    const skill = join(src, '.omc', 'skills', 'deploy.md');
    writeText(skill, `key ${secret}\nold step\n`);
    const timestamp = Date.UTC(2026, 11, 2);
    const directive = { timestamp, directive: 'Use pnpm', context: 'Ticket <private>internal</private>', source: 'explicit' as const, priority: 'normal' as const };
    await writeProjectMemory(src, [{ ...note('kept'), category: 'ops <private>host</private>' }], [directive]);
    const titled = wikiPage('title.md');
    const title = 'Deploy <private>internal host</private>';
    writePage(src, { ...titled, frontmatter: { ...titled.frontmatter, title } });
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);

    logged.length = 0;
    expect(await memoryImportCommand(bundle, { project: src })).toBe(0);
    expect(logged.join('\n')).toContain('written 0');

    writeText(skill, `key ${secret}\nnew step\n`);
    await writeProjectMemory(src, [{ ...note('kept'), category: 'ops <private>host</private>' }], [{ ...directive, priority: 'high' }]);
    writePage(src, { ...titled, frontmatter: { ...titled.frontmatter, title, tags: ['local'] } });
    errored.length = 0;
    expect(await memoryImportCommand(bundle, { project: src })).toBe(1);
    expect(errored.join('\n')).toContain('warning: skill .omc/skills/deploy.md was not replaced');
    expect(errored.join('\n')).toMatch(/warning: directive dir-\S+ was not replaced/);
    expect(errored.join('\n')).toContain('warning: wiki page title.md was not replaced');

    expect(readFileSync(skill, 'utf8')).toBe(`key ${secret}\nnew step\n`);
    expect((await loadProjectMemory(src))?.userDirectives).toMatchObject([{ ...directive, priority: 'high' }]);
    expect(readPage(src, 'title.md')?.frontmatter).toMatchObject({ title, tags: ['local'] });
  });

  it('keeps a local private block that spans lines when the bundle changes the text around it', async () => {
    const local = 'intro\n<private>\nkeep this plan\n</private>\nold step\n';
    writeText(join(src, '.omc', 'skills', 'deploy.md'), 'intro\n<private>\nkeep this plan\n</private>\nnew step\n');
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    const dest = tempDir('omc-bundle-private-lines-');
    writeText(join(dest, '.omc', 'skills', 'deploy.md'), local);

    const report = await importMemoryBundle({ projectRoot: dest, files: readBundleDir(bundle) });
    expect(readFileSync(join(dest, '.omc', 'skills', 'deploy.md'), 'utf8')).toBe(local);
    expect(report.warnings.join('\n')).toContain('skill .omc/skills/deploy.md was not replaced');
    const conflicts = join(getOmcRoot(dest), 'state', 'memory-sync', 'conflicts');
    expect(readdirSync(conflicts).map((name) => readFileSync(join(conflicts, name), 'utf8')).join('')).toContain('new step');
  });

  it('does not move a secret when the bundle adds a line with the same mask above three secrets', async () => {
    const lines = (...values: string[]) => values.map((value) => `api_key: ${value}\n`).join('');
    const local = lines('sk-ant-api03-AAAAAAAAAAAAAAAAAAAA', 'sk-ant-api03-BBBBBBBBBBBBBBBBBBBB', 'sk-ant-api03-CCCCCCCCCCCCCCCCCCCC');
    writeText(join(src, '.omc', 'skills', 'keys.md'), `${lines('sk-ant-api03-DDDDDDDDDDDDDDDDDDDD')}${local}`);
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    const dest = tempDir('omc-bundle-api-keys-');
    writeText(join(dest, '.omc', 'skills', 'keys.md'), local);

    const report = await importMemoryBundle({ projectRoot: dest, files: readBundleDir(bundle) });
    expect(readFileSync(join(dest, '.omc', 'skills', 'keys.md'), 'utf8')).toBe(local);
    expect(report.warnings.join('\n')).toContain('skill .omc/skills/keys.md was not replaced');
  });

  it('keeps a secret written on the line under its key when the bundle changes the text', async () => {
    const secret = 'sk-ant-api03-AAAAAAAAAAAAAAAAAAAA';
    writeText(join(src, '.omc', 'skills', 'under-key.md'), `api_key:\n  ${secret}\nnew step\n`);
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    const dest = tempDir('omc-bundle-under-key-');
    const local = `api_key:\n  ${secret}\nold step\n`;
    writeText(join(dest, '.omc', 'skills', 'under-key.md'), local);

    const report = await importMemoryBundle({ projectRoot: dest, files: readBundleDir(bundle) });
    expect(readFileSync(join(dest, '.omc', 'skills', 'under-key.md'), 'utf8')).toBe(local);
    expect(report.warnings.join('\n')).toContain('skill .omc/skills/under-key.md was not replaced');
  });

  it('prune spares an imported skill that got a private block after the import', async () => {
    await fixtureProject(src);
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    const dest = tempDir('omc-bundle-prune-private-');
    expect(await memoryImportCommand(bundle, { project: dest })).toBe(0);

    const imported = join(dest, '.omc', 'skills', 'review.md');
    const edited = `${readFileSync(imported, 'utf8')}<private>own notes</private>`;
    writeText(imported, edited);
    rmSync(join(src, '.omc', 'skills', 'review.md'));
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    expect(await memoryImportCommand(bundle, { project: dest, prune: true })).toBe(0);

    expect(readFileSync(imported, 'utf8')).toBe(edited);
  });

  it('refuses to export into a folder that holds files which are not a memory bundle', async () => {
    await fixtureProject(src);
    const folder = join(target, 'other');
    writeText(join(folder, 'notes.txt'), 'not a bundle\n');
    expect(await memoryExportCommand({ project: src, out: folder })).toBe(1);
    expect(errored.join('\n')).toContain('not a memory bundle');
    expect(readFileSync(join(folder, 'notes.txt'), 'utf8')).toBe('not a bundle\n');
  });

  it('lints a concept whose omc.id leaves its folder as critical, and the import refuses it without writing outside the project', async () => {
    await fixtureProject(src);
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    const skill = join(bundle, 'skills', 'omc--skills--review.md');
    writeFileSync(skill, readFileSync(skill, 'utf8').replace('  id: "omc--skills--review"', '  id: "../../escaped"'));

    expect(await memoryLintCommand(bundle, {})).toBe(2);
    expect(logged.join('\n')).toContain('bad_id');

    const dest = tempDir('omc-bundle-escape-');
    expect(await memoryImportCommand(bundle, { project: dest })).toBe(2);
    expect(existsSync(join(dest, 'escaped.md'))).toBe(false);
  });

  it('imports a hand-edited note once: a second import of the same edited bundle adds no copy', async () => {
    await writeProjectMemory(src, [note('Run npm test before a commit')]);
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    const file = join(bundle, conceptFiles(bundle).find((path) => path.startsWith('notes/note-'))!);
    writeFileSync(file, `${readFileSync(file, 'utf8')}Edited by hand.\n`);

    const dest = tempDir('omc-bundle-edited-');
    expect(await memoryImportCommand(bundle, { project: dest })).toBe(0);
    expect(await memoryImportCommand(bundle, { project: dest })).toBe(0);
    const notes = (await loadProjectMemory(dest))?.customNotes ?? [];
    expect(notes).toHaveLength(1);
    expect(notes[0].content).toContain('Edited by hand.');
  });

  it('lints a bundle with the staging marker of an interrupted write as critical and refuses its import', async () => {
    await fixtureProject(src);
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    writeFileSync(join(bundle, 'bundle.staging'), '');
    expect(await memoryLintCommand(bundle, {})).toBe(2);
    expect(logged.join('\n')).toContain('staging');
    expect(await memoryImportCommand(bundle, { project: tempDir('omc-bundle-staging-') })).toBe(2);
  });

  it('lints two concepts of one kind and id as critical', async () => {
    await fixtureProject(src);
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    // The same skill under the wiki folder: its file name matches its id, so only the kind and id pair repeats.
    writeFileSync(join(bundle, 'wiki', 'omc--skills--review.md'), readFileSync(join(bundle, 'skills', 'omc--skills--review.md'), 'utf8'));
    expect(await memoryLintCommand(bundle, {})).toBe(2);
    expect(logged.join('\n')).toContain('duplicate_id');
  });

  const pageOf = (filename: string, content: string) => ({
    filename,
    frontmatter: {
      title: filename, tags: [], created: '2026-12-01T00:00:00.000Z', updated: '2026-12-05T00:00:00.000Z',
      sources: [], links: [], category: 'reference' as const, confidence: 'high' as const, schemaVersion: 1,
    },
    content,
  });

  it('spares a page changed locally when a later prune finds it gone from the bundle', async () => {
    await fixtureProject(src);
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    const dest = tempDir('omc-bundle-spare-');
    expect(await memoryImportCommand(bundle, { project: dest })).toBe(0);
    writePage(dest, pageOf('alpha.md', 'Edited here\n'));
    expect(deletePage(src, 'alpha.md')).toBeTruthy();
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);

    logged.length = 0;
    expect(await memoryImportCommand(bundle, { project: dest, prune: true })).toBe(0);
    expect(logged.join('\n')).toContain('removed 0');
    expect((await readAllPages(dest)).find((entry) => entry.filename === 'alpha.md')?.content).toBe('Edited here\n');
  });

  it('spares elements whose metadata alone changed locally when a later prune finds them gone from the bundle', async () => {
    await fixtureProject(src);
    await writeProjectMemory(src, [note('kept')], [{ timestamp: 5, directive: 'Use tabs', context: '', source: 'explicit', priority: 'normal' }]);
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    const dest = tempDir('omc-bundle-spare-meta-');
    expect(await memoryImportCommand(bundle, { project: dest })).toBe(0);
    const page = (await readAllPages(dest)).find((entry) => entry.filename === 'alpha.md')!;
    writePage(dest, { ...page, frontmatter: { ...page.frontmatter, tags: ['mine'] } });
    const memory = (await loadProjectMemory(dest))!;
    memory.userDirectives[0].priority = 'high';
    await saveProjectMemory(dest, memory);
    expect(deletePage(src, 'alpha.md')).toBeTruthy();
    expect(deletePage(src, 'beta.md')).toBeTruthy();
    await writeProjectMemory(src, [note('kept')], []);
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);

    logged.length = 0;
    expect(await memoryImportCommand(bundle, { project: dest, prune: true })).toBe(0);
    expect(logged.join('\n')).toContain('removed 1');
    expect((await readAllPages(dest)).map((entry) => [entry.filename, entry.frontmatter.tags])).toEqual([['alpha.md', ['mine']]]);
    expect((await loadProjectMemory(dest))?.userDirectives.map((entry) => entry.priority)).toEqual(['high']);
  });

  it('prunes only the pages the import created, and keeps a page the import only overwrote', async () => {
    await fixtureProject(src);
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    const dest = tempDir('omc-bundle-owned-');
    writePage(dest, pageOf('alpha.md', 'Mine\n'));
    expect(await memoryImportCommand(bundle, { project: dest })).toBe(0);
    expect(deletePage(src, 'alpha.md')).toBeTruthy();
    expect(deletePage(src, 'beta.md')).toBeTruthy();
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);

    logged.length = 0;
    expect(await memoryImportCommand(bundle, { project: dest, prune: true })).toBe(0);
    expect(logged.join('\n')).toContain('removed 1');
    const names = (await readAllPages(dest)).map((entry) => entry.filename);
    expect(names).toContain('alpha.md');
    expect(names).not.toContain('beta.md');
  });

  it('keeps a page whose recall changed locally, when a later prune finds it gone from the bundle', async () => {
    await fixtureProject(src);
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    const dest = tempDir('omc-bundle-recall-');
    expect(await memoryImportCommand(bundle, { project: dest })).toBe(0);
    const imported = readPage(dest, 'alpha.md')!;
    writePage(dest, { ...imported, frontmatter: { ...imported.frontmatter, recall: true, recall_summary: 'Alpha for the team' } });
    expect(deletePage(src, 'alpha.md')).toBeTruthy();
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);

    logged.length = 0;
    expect(await memoryImportCommand(bundle, { project: dest, prune: true })).toBe(0);
    expect(logged.join('\n')).toContain('removed 0');
    expect(readPage(dest, 'alpha.md')?.frontmatter).toMatchObject({ recall: true, recall_summary: 'Alpha for the team' });
  });

  it('keeps a directive whose priority changed locally, when a later prune finds it gone from the bundle', async () => {
    await fixtureProject(src);
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    const dest = tempDir('omc-bundle-priority-');
    expect(await memoryImportCommand(bundle, { project: dest })).toBe(0);
    const local = (await loadProjectMemory(dest))!;
    await saveProjectMemory(dest, { ...local, userDirectives: local.userDirectives.map((entry) => ({ ...entry, priority: 'high' as const })) });
    const source = (await loadProjectMemory(src))!;
    await saveProjectMemory(src, { ...source, userDirectives: [] });
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);

    logged.length = 0;
    expect(await memoryImportCommand(bundle, { project: dest, prune: true })).toBe(0);
    expect(logged.join('\n')).toContain('removed 0');
    expect((await loadProjectMemory(dest))?.userDirectives).toMatchObject([{ directive: 'Keep answers short', priority: 'high' }]);
  });

  it('keeps a page a local edit changed when a newer import rewrites it and a later prune finds it gone', async () => {
    await fixtureProject(src);
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    const dest = tempDir('omc-bundle-newer-');
    expect(await memoryImportCommand(bundle, { project: dest })).toBe(0);
    writePage(dest, pageOf('alpha.md', 'Edited here\n'));
    writePage(src, pageOf('alpha.md', 'Newer text\n'));
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    expect(await memoryImportCommand(bundle, { project: dest })).toBe(0);
    expect(readPage(dest, 'alpha.md')?.content).toBe('Newer text\n');

    expect(deletePage(src, 'alpha.md')).toBeTruthy();
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    logged.length = 0;
    expect(await memoryImportCommand(bundle, { project: dest, prune: true })).toBe(0);
    expect(logged.join('\n')).toContain('removed 0');
    expect(readPage(dest, 'alpha.md')?.content).toBe('Newer text\n');
  });

  it('prunes a page and a skill that nobody changed after the import', async () => {
    await fixtureProject(src);
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    const dest = tempDir('omc-bundle-unchanged-');
    expect(await memoryImportCommand(bundle, { project: dest })).toBe(0);
    expect(existsSync(join(dest, '.omc', 'skills', 'review.md'))).toBe(true);

    expect(deletePage(src, 'alpha.md')).toBeTruthy();
    rmSync(join(src, '.omc', 'skills', 'review.md'));
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    logged.length = 0;
    expect(await memoryImportCommand(bundle, { project: dest, prune: true })).toBe(0);
    expect(logged.join('\n')).toContain('removed 2');
    expect(readPage(dest, 'alpha.md')).toBeNull();
    expect(existsSync(join(dest, '.omc', 'skills', 'review.md'))).toBe(false);
  });

  it('does not prune a page for a journal entry that holds only the digest of its body', async () => {
    await fixtureProject(src);
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    const dest = tempDir('omc-bundle-old-journal-');
    expect(await memoryImportCommand(bundle, { project: dest })).toBe(0);
    // An entry an earlier version wrote: the digest of the body alone, which the journal no longer matches.
    const journalFile = join(getOmcRoot(dest), 'state', 'memory-import', 'bundles.json');
    const journal = JSON.parse(readFileSync(journalFile, 'utf8')) as Record<string, Array<{ kind: string; id: string; version?: string; sha?: string }>>;
    const alpha = readPage(dest, 'alpha.md')!;
    for (const entries of Object.values(journal)) {
      for (const entry of entries) {
        if (entry.kind !== 'wiki' || entry.id !== 'alpha') continue;
        delete entry.version;
        entry.sha = sha256(alpha.content);
      }
    }
    writeFileSync(journalFile, JSON.stringify(journal, null, 2));

    expect(deletePage(src, 'alpha.md')).toBeTruthy();
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    logged.length = 0;
    expect(await memoryImportCommand(bundle, { project: dest, prune: true })).toBe(0);
    expect(logged.join('\n')).toContain('removed 0');
    expect(readPage(dest, 'alpha.md')?.content).toBe(alpha.content);
  });

  it('spares both skill files that share one id when one was edited here and both leave the source', async () => {
    writePage(src, pageOf('keep.md', 'stays\n'));
    writeText(join(src, '.omc', 'skills', 'a', 'b.md'), '# same\n');
    writeText(join(src, '.omc', 'skills', 'a--b.md'), '# same\n');
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    const dest = tempDir('omc-bundle-shared-key-');
    expect(await memoryImportCommand(bundle, { project: dest })).toBe(0);
    writeText(join(dest, '.omc', 'skills', 'a', 'b.md'), '# edited here\n');

    rmSync(join(src, '.omc', 'skills', 'a'), { recursive: true });
    rmSync(join(src, '.omc', 'skills', 'a--b.md'));
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    expect(await memoryImportCommand(bundle, { project: dest, prune: true })).toBe(0);
    expect(readFileSync(join(dest, '.omc', 'skills', 'a', 'b.md'), 'utf8')).toBe('# edited here\n');
    expect(readFileSync(join(dest, '.omc', 'skills', 'a--b.md'), 'utf8')).toBe('# same\n');
  });

  it('spares a journaled skill once a second file with the same id appears here', async () => {
    writePage(src, pageOf('keep.md', 'stays\n'));
    writeText(join(src, '.omc', 'skills', 'a', 'b.md'), '# same\n');
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    const dest = tempDir('omc-bundle-second-file-');
    expect(await memoryImportCommand(bundle, { project: dest })).toBe(0);
    writeText(join(dest, '.omc', 'skills', 'a--b.md'), '# same\n');

    rmSync(join(src, '.omc', 'skills', 'a'), { recursive: true });
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    logged.length = 0;
    expect(await memoryImportCommand(bundle, { project: dest, prune: true })).toBe(0);
    expect(logged.join('\n')).toContain('removed 0');
    expect(readFileSync(join(dest, '.omc', 'skills', 'a', 'b.md'), 'utf8')).toBe('# same\n');
    expect(readFileSync(join(dest, '.omc', 'skills', 'a--b.md'), 'utf8')).toBe('# same\n');
  });

  it('keeps a local skill file and an imported one that share an id, when the imported one is edited and the bundle drops it', async () => {
    writePage(src, pageOf('keep.md', 'stays\n'));
    writeText(join(src, '.omc', 'skills', 'a', 'b.md'), '# same\n');
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    const dest = tempDir('omc-bundle-own-dash-');
    writeText(join(dest, '.omc', 'skills', 'a--b.md'), '# same\n');
    expect(await memoryImportCommand(bundle, { project: dest })).toBe(0);
    writeText(join(dest, '.omc', 'skills', 'a', 'b.md'), '# edited here\n');

    rmSync(join(src, '.omc', 'skills', 'a'), { recursive: true });
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    logged.length = 0;
    expect(await memoryImportCommand(bundle, { project: dest, prune: true })).toBe(0);
    expect(logged.join('\n')).toContain('removed 0');
    expect(readFileSync(join(dest, '.omc', 'skills', 'a', 'b.md'), 'utf8')).toBe('# edited here\n');
    expect(readFileSync(join(dest, '.omc', 'skills', 'a--b.md'), 'utf8')).toBe('# same\n');
  });

  it('does not journal an imported skill whose id an own file of the target holds, so a prune spares the file edited here', async () => {
    writeText(join(src, '.omc', 'skills', 'a', 'b.md'), '# ab\n');
    writeText(join(src, '.omc', 'skills', 'a--b.md'), '# dash\n');
    writePage(src, pageOf('keep.md', 'stays\n'));
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    const dest = tempDir('omc-bundle-own-two-');
    writeText(join(dest, '.omc', 'skills', 'a--b-2.md'), '# own\n');
    expect(await memoryImportCommand(bundle, { project: dest })).toBe(0);
    writeText(join(dest, '.omc', 'skills', 'a--b.md'), '# edited here\n');

    rmSync(join(src, '.omc', 'skills', 'a--b.md'));
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    logged.length = 0;
    expect(await memoryImportCommand(bundle, { project: dest, prune: true })).toBe(0);
    expect(logged.join('\n')).toContain('removed 0');
    expect(readFileSync(join(dest, '.omc', 'skills', 'a--b.md'), 'utf8')).toBe('# edited here\n');
    expect(readFileSync(join(dest, '.omc', 'skills', 'a--b-2.md'), 'utf8')).toBe('# own\n');
  });

  it('prunes a skill the import updated, when nobody changed it after the update', async () => {
    writeText(join(src, '.omc', 'skills', 'deploy.md'), '# first\n');
    writePage(src, pageOf('keep.md', 'stays\n'));
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    const dest = tempDir('omc-bundle-updated-skill-');
    expect(await memoryImportCommand(bundle, { project: dest })).toBe(0);
    writeText(join(src, '.omc', 'skills', 'deploy.md'), '# second\n');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    expect(await memoryImportCommand(bundle, { project: dest })).toBe(0);
    expect(readFileSync(join(dest, '.omc', 'skills', 'deploy.md'), 'utf8')).toBe('# second\n');

    rmSync(join(src, '.omc', 'skills', 'deploy.md'));
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    logged.length = 0;
    expect(await memoryImportCommand(bundle, { project: dest, prune: true })).toBe(0);
    expect(logged.join('\n')).toContain('removed 1');
    expect(existsSync(join(dest, '.omc', 'skills', 'deploy.md'))).toBe(false);
  });

  it('prunes the pages of every earlier import of one bundle, not only those of the last import', async () => {
    await fixtureProject(src);
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    const dest = tempDir('omc-bundle-sum-');
    expect(await memoryImportCommand(bundle, { project: dest })).toBe(0);
    expect(deletePage(src, 'beta.md')).toBeTruthy();
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    expect(await memoryImportCommand(bundle, { project: dest })).toBe(0);
    expect(deletePage(src, 'alpha.md')).toBeTruthy();
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);

    logged.length = 0;
    expect(await memoryImportCommand(bundle, { project: dest, prune: true })).toBe(0);
    expect(logged.join('\n')).toContain('removed 2');
    expect(await readAllPages(dest)).toHaveLength(0);
  });

  it('with --prune, skips a notepad that cannot be read, warns about it, leaves it on disk, and still writes the journal', async () => {
    await fixtureProject(src);
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    const dest = tempDir('omc-bundle-unreadable-notepad-');
    expect(await memoryImportCommand(bundle, { project: dest })).toBe(0);
    expect(deletePage(src, 'alpha.md')).toBeTruthy();
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    // A folder where the notepad file is: it exists, and reading it as text fails.
    const notepad = join(getOmcRoot(dest), 'notepad.md');
    mkdirSync(notepad, { recursive: true });

    logged.length = 0;
    expect(await memoryImportCommand(bundle, { project: dest, prune: true })).toBe(1);
    expect(logged.join('\n')).toContain('removed 1');
    expect(errored.join('\n')).toContain('notepad cannot be read');
    expect(existsSync(notepad)).toBe(true);
    expect((await readAllPages(dest)).map((entry) => entry.filename)).not.toContain('alpha.md');
    const journal = JSON.parse(readFileSync(join(getOmcRoot(dest), 'state', 'memory-import', 'bundles.json'), 'utf8')) as Record<string, Array<{ id: string }>>;
    expect(Object.values(journal).flat().map((entry) => entry.id)).not.toContain('alpha');
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('with --prune, keeps a skill file that cannot be read, warns about it, and does not remove it', async () => {
    await fixtureProject(src);
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    const dest = tempDir('omc-bundle-unreadable-skill-');
    expect(await memoryImportCommand(bundle, { project: dest })).toBe(0);
    rmSync(join(src, '.omc', 'skills', 'review.md'));
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    const skill = join(dest, '.omc', 'skills', 'review.md');
    chmodSync(skill, 0o000);
    try {
      logged.length = 0;
      expect(await memoryImportCommand(bundle, { project: dest, prune: true })).toBe(1);
      expect(logged.join('\n')).toContain('removed 0');
      expect(errored.join('\n')).toContain('.omc/skills/review.md cannot be read');
    } finally {
      chmodSync(skill, 0o644);
    }
    expect(readFileSync(skill, 'utf8')).toBe('# review\n\nCheck the diff first.\n');
  });

  it('warns when a skill the earlier import wrote is at another location in the bundle, and keeps its old file', async () => {
    await fixtureProject(src);
    writeText(join(src, '.omc', 'skills', 'a', 'b.md'), '# a b\n');
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    const dest = tempDir('omc-bundle-moved-skill-');
    expect(await memoryImportCommand(bundle, { project: dest })).toBe(0);
    rmSync(join(src, '.omc', 'skills', 'a'), { recursive: true });
    writeText(join(src, '.omc', 'skills', 'a--b.md'), '# a b\n');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);

    errored.length = 0;
    expect(await memoryImportCommand(bundle, { project: dest })).toBe(1);
    expect(errored.join('\n')).toContain('skill .omc/skills/a/b.md moved to .omc/skills/a--b.md');
    expect(readFileSync(join(dest, '.omc', 'skills', 'a', 'b.md'), 'utf8')).toBe('# a b\n');
  });

  it('warns about a skill the source renamed in case only, and a prune keeps its old file on any file system', async () => {
    await fixtureProject(src);
    writeText(join(src, '.omc', 'skills', 'deploy.md'), '# deploy\n');
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    const dest = tempDir('omc-bundle-case-rename-');
    expect(await memoryImportCommand(bundle, { project: dest })).toBe(0);
    rmSync(join(src, '.omc', 'skills', 'deploy.md'));
    writeText(join(src, '.omc', 'skills', 'Deploy.md'), '# deploy\n');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);

    errored.length = 0;
    // On a case-insensitive file system deploy.md and Deploy.md are one file, so the old location is not a moved file.
    expect(await memoryImportCommand(bundle, { project: dest })).toBe(CASE_INSENSITIVE ? 0 : 1);
    if (!CASE_INSENSITIVE) expect(errored.join('\n')).toContain('skill .omc/skills/deploy.md moved to .omc/skills/Deploy.md');

    logged.length = 0;
    errored.length = 0;
    expect(await memoryImportCommand(bundle, { project: dest, prune: true })).toBe(1);
    expect(logged.join('\n')).toContain('removed 0');
    expect(errored.join('\n')).toContain('skill .omc/skills/deploy.md was not removed: the bundle holds its location in another letter case');
    expect(readFileSync(join(dest, '.omc', 'skills', 'deploy.md'), 'utf8')).toBe('# deploy\n');
  });

  it.skipIf(CASE_INSENSITIVE)('keeps a file of the folder that the bundle does not name, when it differs in case only', () => {
    // Only a name the file system reads as the bundle's own is removed; a file that differs in case on a case-sensitive one is kept.
    const dir = tempDir('omc-bundle-foreign-');
    writeFileSync(join(dir, 'Log.md'), 'foreign\n');
    writeBundleDir(dir, new Map([['log.md', '# log\n']]));
    expect(readFileSync(join(dir, 'Log.md'), 'utf8')).toBe('foreign\n');
    expect(readFileSync(join(dir, 'log.md'), 'utf8')).toBe('# log\n');
  });

  it.skipIf(!CASE_INSENSITIVE)('on a case-insensitive file system, keeps the file the bundle names in another case, since both names are one file', async () => {
    await fixtureProject(src);
    writeText(join(src, '.omc', 'skills', 'deploy.md'), '# deploy\n');
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    const dest = tempDir('omc-bundle-case-skill-');
    expect(await memoryImportCommand(bundle, { project: dest })).toBe(0);
    rmSync(join(src, '.omc', 'skills', 'deploy.md'));
    writeText(join(src, '.omc', 'skills', 'Deploy.md'), '# deploy\n');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);

    logged.length = 0;
    expect(await memoryImportCommand(bundle, { project: dest, prune: true })).toBe(1);
    expect(logged.join('\n')).toContain('removed 0');
    expect(errored.join('\n')).toContain('was not removed');
    expect(readFileSync(join(dest, '.omc', 'skills', 'deploy.md'), 'utf8')).toBe('# deploy\n');
  });

  const journalOf = (root: string): Array<{ kind: string; id: string }> =>
    Object.values(JSON.parse(readFileSync(join(getOmcRoot(root), 'state', 'memory-import', 'bundles.json'), 'utf8')) as Record<string, Array<{ kind: string; id: string }>>).flat();

  it('keeps a skill the system refuses to remove on a prune, warns with the reason, and removes it on a later prune', async () => {
    await fixtureProject(src);
    writeText(join(src, '.omc', 'skills', 'deploy.md'), '# deploy\n');
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    const dest = tempDir('omc-bundle-refused-unlink-');
    expect(await memoryImportCommand(bundle, { project: dest })).toBe(0);
    rmSync(join(src, '.omc', 'skills', 'deploy.md'));
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);

    const deploy = join('.omc', 'skills', 'deploy.md');
    refused.suffix = deploy;
    try {
      logged.length = 0;
      errored.length = 0;
      expect(await memoryImportCommand(bundle, { project: dest, prune: true })).toBe(1);
      expect(logged.join('\n')).toContain('removed 0');
      expect(errored.join('\n')).toContain('skill .omc/skills/deploy.md was not removed: EPERM: operation not permitted, unlink');
      expect(readFileSync(join(dest, deploy), 'utf8')).toBe('# deploy\n');
      expect(journalOf(dest).filter((entry) => entry.kind === 'skill')).toHaveLength(2);
    } finally {
      refused.suffix = null;
    }

    logged.length = 0;
    expect(await memoryImportCommand(bundle, { project: dest, prune: true })).toBe(0);
    expect(logged.join('\n')).toContain('removed 1');
    expect(existsSync(join(dest, deploy))).toBe(false);
  });

  it('does not overwrite a wiki page whose frontmatter is broken, warns, and keeps its bytes through a later prune import', async () => {
    await fixtureProject(src);
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    const dest = tempDir('omc-bundle-broken-page-');
    const page = join(getOmcRoot(dest), 'wiki', 'alpha.md');
    const broken = '---\ntitle: Alpha\ntags: [mine]\nText typed by hand, the closing fence is missing\n';
    writeText(page, broken);

    errored.length = 0;
    expect(await memoryImportCommand(bundle, { project: dest })).toBe(1);
    expect(errored.join('\n')).toContain('wiki page alpha.md was not imported');
    expect(readFileSync(page, 'utf8')).toBe(broken);

    expect(deletePage(src, 'alpha.md')).toBeTruthy();
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    expect(await memoryImportCommand(bundle, { project: dest, prune: true })).toBe(0);
    expect(readFileSync(page, 'utf8')).toBe(broken);
    expect(journalOf(dest).map((entry) => entry.id)).not.toContain('alpha');
  });

  it('with --prune, keeps a wiki page that has become unreadable, warns about it, and removes it once it reads again', async () => {
    await fixtureProject(src);
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    const dest = tempDir('omc-bundle-unreadable-wiki-');
    expect(await memoryImportCommand(bundle, { project: dest })).toBe(0);
    const page = join(getOmcRoot(dest), 'wiki', 'alpha.md');
    const original = readFileSync(page, 'utf8');
    writeFileSync(page, 'Broken by hand, no frontmatter\n');
    expect(deletePage(src, 'alpha.md')).toBeTruthy();
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);

    logged.length = 0;
    errored.length = 0;
    expect(await memoryImportCommand(bundle, { project: dest, prune: true })).toBe(1);
    expect(logged.join('\n')).toContain('removed 0');
    expect(errored.join('\n')).toContain('wiki page alpha.md cannot be read');
    expect(readFileSync(page, 'utf8')).toBe('Broken by hand, no frontmatter\n');
    expect(journalOf(dest).map((entry) => entry.id)).toContain('alpha');

    writeFileSync(page, original);
    logged.length = 0;
    expect(await memoryImportCommand(bundle, { project: dest, prune: true })).toBe(0);
    expect(logged.join('\n')).toContain('removed 1');
    expect(existsSync(page)).toBe(false);
  });

  it('with --prune, keeps the notes of an earlier import while the project memory file cannot be read, and warns', async () => {
    await fixtureProject(src);
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    const dest = tempDir('omc-bundle-unreadable-memory-');
    expect(await memoryImportCommand(bundle, { project: dest })).toBe(0);
    const notes = journalOf(dest).filter((entry) => entry.kind === 'note').length;
    expect(notes).toBeGreaterThan(0);
    await writeProjectMemory(src, [], []);
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    const memoryFile = getMemoryPath(dest);
    writeFileSync(memoryFile, '{ not json');

    errored.length = 0;
    expect(await memoryImportCommand(bundle, { project: dest, prune: true })).toBe(1);
    expect(errored.join('\n')).toContain('the project memory file cannot be read');
    expect(readFileSync(memoryFile, 'utf8')).toBe('{ not json');
    expect(journalOf(dest).filter((entry) => entry.kind === 'note')).toHaveLength(notes);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('with --prune, a skill folder that cannot be read keeps the journal entries of its skills, and removes them once it reads again', async () => {
    await fixtureProject(src);
    writeText(join(src, '.omc', 'skills', 'sub', 'x.md'), '# x\n');
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    const dest = tempDir('omc-bundle-unreadable-folder-');
    expect(await memoryImportCommand(bundle, { project: dest })).toBe(0);
    rmSync(join(src, '.omc', 'skills', 'sub'), { recursive: true });
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    const folder = join(dest, '.omc', 'skills', 'sub');
    chmodSync(folder, 0o000);
    try {
      logged.length = 0;
      errored.length = 0;
      expect(await memoryImportCommand(bundle, { project: dest, prune: true })).toBe(1);
      expect(logged.join('\n')).toContain('removed 0');
      expect(errored.join('\n')).toContain('.omc/skills/sub cannot be read');
      expect(journalOf(dest).map((entry) => entry.id)).toContain('omc--skills--sub--x');
    } finally {
      chmodSync(folder, 0o755);
    }

    logged.length = 0;
    expect(await memoryImportCommand(bundle, { project: dest, prune: true })).toBe(0);
    expect(logged.join('\n')).toContain('removed 1');
    expect(existsSync(join(folder, 'x.md'))).toBe(false);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('with --prune, removes a skill it kept while the file could not be read, once the file reads again', async () => {
    await fixtureProject(src);
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    const dest = tempDir('omc-bundle-unreadable-prune-');
    expect(await memoryImportCommand(bundle, { project: dest })).toBe(0);
    rmSync(join(src, '.omc', 'skills', 'review.md'));
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    const skill = join(dest, '.omc', 'skills', 'review.md');
    chmodSync(skill, 0o000);
    try {
      logged.length = 0;
      errored.length = 0;
      expect(await memoryImportCommand(bundle, { project: dest, prune: true })).toBe(1);
      expect(logged.join('\n')).toContain('removed 0');
      expect(errored.join('\n')).toContain('.omc/skills/review.md cannot be read');
    } finally {
      chmodSync(skill, 0o644);
    }

    logged.length = 0;
    expect(await memoryImportCommand(bundle, { project: dest, prune: true })).toBe(0);
    expect(logged.join('\n')).toContain('removed 1');
    expect(existsSync(skill)).toBe(false);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('imports past a skill of the bundle that cannot be read in the project, warns, and keeps the file', async () => {
    await fixtureProject(src);
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    const dest = tempDir('omc-bundle-unreadable-bundle-skill-');
    expect(await memoryImportCommand(bundle, { project: dest })).toBe(0);
    writeText(join(src, '.omc', 'skills', 'review.md'), '# changed in source\n');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    const skill = join(dest, '.omc', 'skills', 'review.md');
    chmodSync(skill, 0o000);
    try {
      errored.length = 0;
      expect(await memoryImportCommand(bundle, { project: dest })).toBe(1);
      expect(errored.join('\n')).toContain('skill .omc/skills/review.md was not imported: it cannot be read');
    } finally {
      chmodSync(skill, 0o644);
    }
    expect(readFileSync(skill, 'utf8')).toBe('# review\n\nCheck the diff first.\n');
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('skips a skill whose folder cannot be written, warns with its name, and still writes the journal', async () => {
    await fixtureProject(src);
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    const dest = tempDir('omc-bundle-unwritable-skill-');
    const folder = join(dest, '.omc', 'skills');
    mkdirSync(folder, { recursive: true });
    chmodSync(folder, 0o500);
    try {
      errored.length = 0;
      expect(await memoryImportCommand(bundle, { project: dest })).toBe(1);
      expect(errored.join('\n')).toContain('skill .omc/skills/review.md was not imported');
    } finally {
      chmodSync(folder, 0o755);
    }
    expect(existsSync(join(folder, 'review.md'))).toBe(false);
    expect(journalOf(dest).map((entry) => entry.kind)).toContain('note');
  });

  it('exports the skills the learner reads, nested and in .agents/skills, and imports them into the skills folder', async () => {
    await fixtureProject(src);
    writeText(join(src, '.omc', 'skills', 'deploy', 'SKILL.md'), '# deploy\n');
    writeText(join(src, '.agents', 'skills', 'lint.md'), '# lint\n');
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    // The index of the skills folder is not a skill.
    const skills = [...readBundleDir(bundle).keys()].filter((path) => path.startsWith('skills/') && path !== 'skills/index.md').sort();
    expect(skills).toEqual(['skills/agents--skills--lint.md', 'skills/omc--skills--deploy--SKILL.md', 'skills/omc--skills--review.md']);

    const dest = tempDir('omc-bundle-skills-');
    expect(await memoryImportCommand(bundle, { project: dest })).toBe(0);
    expect(existsSync(join(dest, '.omc', 'skills', 'deploy', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(dest, '.agents', 'skills', 'lint.md'))).toBe(true);
    expect(existsSync(join(dest, '.omc', 'skills', 'deploy', 'SKILL.md'))).toBe(true);
  });

  it('keeps two skills with one relative path apart, and prunes only the one the source dropped', async () => {
    await fixtureProject(src);
    writeText(join(src, '.omc', 'skills', 'deploy', 'SKILL.md'), '# deploy from omc\n');
    writeText(join(src, '.agents', 'skills', 'deploy', 'SKILL.md'), '# deploy from agents\n');
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    const dest = tempDir('omc-bundle-same-path-');
    expect(await memoryImportCommand(bundle, { project: dest })).toBe(0);
    expect(readFileSync(join(dest, '.omc', 'skills', 'deploy', 'SKILL.md'), 'utf8')).toBe('# deploy from omc\n');
    expect(readFileSync(join(dest, '.agents', 'skills', 'deploy', 'SKILL.md'), 'utf8')).toBe('# deploy from agents\n');

    rmSync(join(src, '.agents', 'skills', 'deploy', 'SKILL.md'));
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    logged.length = 0;
    expect(await memoryImportCommand(bundle, { project: dest, prune: true })).toBe(0);
    expect(logged.join('\n')).toContain('removed 1');
    expect(existsSync(join(dest, '.agents', 'skills', 'deploy', 'SKILL.md'))).toBe(false);
    expect(readFileSync(join(dest, '.omc', 'skills', 'deploy', 'SKILL.md'), 'utf8')).toBe('# deploy from omc\n');
  });

  it('gives two skill folders whose names differ only in non-ASCII characters two ids, each with a digest of its location', async () => {
    await fixtureProject(src);
    writeText(join(src, '.omc', 'skills', '部署', 'SKILL.md'), '# deploy\n');
    writeText(join(src, '.omc', 'skills', '测试', 'SKILL.md'), '# test\n');
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    const skills = [...readBundleDir(bundle).keys()].filter((path) => path.startsWith('skills/omc--skills------SKILL')).sort();
    expect(skills).toHaveLength(2);
    for (const path of skills) expect(path).toMatch(/^skills\/omc--skills------SKILL-[0-9a-f]{12}\.md$/);

    const dest = tempDir('omc-bundle-non-ascii-');
    expect(await memoryImportCommand(bundle, { project: dest })).toBe(0);
    expect(readFileSync(join(dest, '.omc', 'skills', '部署', 'SKILL.md'), 'utf8')).toBe('# deploy\n');
    expect(readFileSync(join(dest, '.omc', 'skills', '测试', 'SKILL.md'), 'utf8')).toBe('# test\n');
  });

  it.skipIf(process.platform === 'win32')('leaves out a skill folder that is a symbolic link, prints it, and imports nothing from outside', async () => {
    await fixtureProject(src);
    const outside = tempDir('omc-bundle-skill-root-link-');
    writeText(join(outside, 'lint.md'), '# lint from outside\n');
    mkdirSync(join(src, '.agents'), { recursive: true });
    symlinkSync(outside, join(src, '.agents', 'skills'));
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    expect(errored.join('\n')).toContain('skills: symbolic link');
    expect([...readBundleDir(bundle).keys()].some((path) => path.startsWith('skills/agents'))).toBe(false);

    const dest = tempDir('omc-bundle-skill-root-link-dest-');
    expect(await memoryImportCommand(bundle, { project: dest })).toBe(0);
    expect(existsSync(join(dest, '.agents', 'skills', 'lint.md'))).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('reports a symbolic link named like a skill as skipped and leaves it out of the bundle', async () => {
    await fixtureProject(src);
    symlinkSync(join(src, '.omc', 'skills', 'review.md'), join(src, '.omc', 'skills', 'linked.md'));
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    expect(errored.join('\n')).toContain('linked.md: symbolic link');
    expect([...readBundleDir(bundle).keys()]).not.toContain('skills/omc--skills--linked.md');
  });

  it.skipIf(process.platform === 'win32')('keeps the skills an earlier export wrote from a skill folder that is now a symbolic link, when the export goes to the same folder', async () => {
    await fixtureProject(src);
    writeText(join(src, '.agents', 'skills', 'lint.md'), '# lint\n');
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    const outside = tempDir('omc-bundle-reexport-link-');
    writeText(join(outside, 'lint.md'), '# lint\n');
    rmSync(join(src, '.agents', 'skills'), { recursive: true });
    symlinkSync(outside, join(src, '.agents', 'skills'));
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    expect(errored.join('\n')).toContain('skills: symbolic link');
    expect(readBundleDir(bundle).get('skills/agents--skills--lint.md')?.endsWith('\n---\n# lint\n')).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('keeps the skills of a folder inside a skill folder that is now a symbolic link, and reports the folder as skipped', async () => {
    await fixtureProject(src);
    writeText(join(src, '.agents', 'skills', 'deploy', 'lint.md'), '# lint\n');
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    const outside = tempDir('omc-bundle-nested-link-');
    writeText(join(outside, 'lint.md'), '# lint\n');
    rmSync(join(src, '.agents', 'skills', 'deploy'), { recursive: true });
    symlinkSync(outside, join(src, '.agents', 'skills', 'deploy'));
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    expect(errored.join('\n')).toContain('deploy: symbolic link');
    expect(readBundleDir(bundle).get('skills/agents--skills--deploy--lint.md')?.endsWith('\n---\n# lint\n')).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('drops a skill whose file is gone from the folder a link points to, and keeps every skill of a broken link', async () => {
    await fixtureProject(src);
    writeText(join(src, '.agents', 'skills', 'lint.md'), '# lint\n');
    writeText(join(src, '.agents', 'skills', 'test.md'), '# test\n');
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    const outside = tempDir('omc-bundle-target-');
    writeText(join(outside, 'lint.md'), '# lint\n');
    rmSync(join(src, '.agents', 'skills'), { recursive: true });
    symlinkSync(outside, join(src, '.agents', 'skills'));
    const linked = () => [...readBundleDir(bundle).keys()].filter((path) => path.startsWith('skills/agents--'));

    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    expect(linked()).toEqual(['skills/agents--skills--lint.md']);

    rmSync(outside, { recursive: true });
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    expect(linked()).toEqual(['skills/agents--skills--lint.md']);
  });

  it.skipIf(process.platform === 'win32')('keeps a skill an earlier export wrote from a skill file that is now a symbolic link, while its target file exists', async () => {
    await fixtureProject(src);
    writeText(join(src, '.agents', 'skills', 'lint.md'), '# lint\n');
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    const outside = tempDir('omc-bundle-file-link-');
    writeText(join(outside, 'lint.md'), '# lint\n');
    rmSync(join(src, '.agents', 'skills', 'lint.md'));
    symlinkSync(join(outside, 'lint.md'), join(src, '.agents', 'skills', 'lint.md'));
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    expect(errored.join('\n')).toContain('lint.md: symbolic link: its content is not read');
    expect(readBundleDir(bundle).get('skills/agents--skills--lint.md')?.endsWith('\n---\n# lint\n')).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('drops a skill whose file is gone from the folder of a skill file link', async () => {
    await fixtureProject(src);
    writeText(join(src, '.agents', 'skills', 'lint.md'), '# lint\n');
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    const outside = tempDir('omc-bundle-file-link-gone-');
    writeText(join(outside, 'lint.md'), '# lint\n');
    rmSync(join(src, '.agents', 'skills', 'lint.md'));
    symlinkSync(join(outside, 'lint.md'), join(src, '.agents', 'skills', 'lint.md'));
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    rmSync(join(outside, 'lint.md'));
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    expect(readBundleDir(bundle).has('skills/agents--skills--lint.md')).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('keeps the skill of a skill file link whose target folder is gone, and the skill of a link that loops', async () => {
    await fixtureProject(src);
    writeText(join(src, '.agents', 'skills', 'lint.md'), '# lint\n');
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    const outside = tempDir('omc-bundle-file-link-broken-');
    writeText(join(outside, 'lint.md'), '# lint\n');
    rmSync(join(src, '.agents', 'skills', 'lint.md'));
    symlinkSync(join(outside, 'lint.md'), join(src, '.agents', 'skills', 'lint.md'));
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    rmSync(outside, { recursive: true });
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    expect(readBundleDir(bundle).get('skills/agents--skills--lint.md')?.endsWith('\n---\n# lint\n')).toBe(true);

    rmSync(join(src, '.agents', 'skills', 'lint.md'));
    symlinkSync('lint.md', join(src, '.agents', 'skills', 'lint.md'));
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    expect(readBundleDir(bundle).get('skills/agents--skills--lint.md')?.endsWith('\n---\n# lint\n')).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('exports past an unreadable skill of the earlier bundle, with or without a linked skill folder, and names its path', async () => {
    await fixtureProject(src);
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    writeText(join(bundle, 'skills', 'omc--skills--stale.md'), 'not a bundle file\n');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    expect(errored.join('\n')).not.toContain('stale');
    expect(readBundleDir(bundle).has('skills/omc--skills--review.md')).toBe(true);

    mkdirSync(join(src, '.agents'), { recursive: true });
    symlinkSync(tempDir('omc-bundle-stale-link-'), join(src, '.agents', 'skills'));
    writeText(join(bundle, 'skills', 'omc--skills--stale.md'), 'not a bundle file\n');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    expect(errored.join('\n')).toContain('skills/omc--skills--stale.md: unreadable skill in the earlier bundle, skipped and removed from the bundle');
    expect(readBundleDir(bundle).has('skills/omc--skills--review.md')).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('exports past a broken symbolic link in the bundle folder, names it and removes it from the folder', async () => {
    await fixtureProject(src);
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    symlinkSync(join(target, 'missing'), join(bundle, 'skills', '.#x.md'));
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    expect(errored.join('\n')).toContain('skipped: skills/.#x.md: unreadable in the earlier bundle, skipped and removed from the bundle');
    expect(readdirSync(join(bundle, 'skills'))).not.toContain('.#x.md');
    expect(readBundleDir(bundle).has('skills/omc--skills--review.md')).toBe(true);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('exports over an unreadable file of the bundle, skips it with a warning and writes it again', async () => {
    await fixtureProject(src);
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    const file = join(bundle, 'skills', 'omc--skills--review.md');
    chmodSync(file, 0o000);
    try {
      expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    } finally {
      chmodSync(file, 0o600);
    }
    expect(errored.join('\n')).toContain('skills/omc--skills--review.md: unreadable in the earlier bundle');
    expect(readBundleDir(bundle).get('skills/omc--skills--review.md')).toContain('Check the diff first.');
  });

  it.skipIf(process.platform === 'win32')('carries a skill of an earlier bundle whose file has CRLF line endings, while its target file exists', async () => {
    await fixtureProject(src);
    writeText(join(src, '.agents', 'skills', 'lint.md'), '# lint\n');
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    const outside = tempDir('omc-bundle-crlf-');
    writeText(join(outside, 'lint.md'), '# lint\n');
    rmSync(join(src, '.agents', 'skills'), { recursive: true });
    symlinkSync(outside, join(src, '.agents', 'skills'));
    const file = join(bundle, 'skills', 'agents--skills--lint.md');
    writeFileSync(file, readFileSync(file, 'utf8').replace(/\n/g, '\r\n'));
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    expect(errored.join('\n')).not.toContain('unreadable');
    const files = readBundleDir(bundle);
    const skillPath = 'skills/agents--skills--lint.md';
    expect([...files.keys()]).toContain(skillPath);
    expect(parseDocument(files.get(skillPath) ?? '').body).toBe('# lint\n');
  });

  it.skipIf(process.platform === 'win32')('carries a skill of an earlier bundle whose file cannot be stat-ed for a reason other than a missing file, and keeps it', async () => {
    await fixtureProject(src);
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    // A name longer than a file system allows: the stat fails with ENAMETOOLONG, which is not the same as a missing file.
    const location = `.omc/skills/linked/${'a'.repeat(300)}.md`;
    writeFileSync(join(bundle, 'skills', 'omc--skills--linked--note.md'), renderConcept({ kind: 'skill', id: 'omc--skills--linked--note', updated: '2026-12-01T10:00:00.000Z', body: '# note\n', meta: { location } }, 'test-bundle', '2026-12-01T10:00:00.000Z'));
    const outside = tempDir('omc-bundle-long-name-');
    symlinkSync(outside, join(src, '.omc', 'skills', 'linked'));
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    expect(readBundleDir(bundle).has('skills/omc--skills--linked--note.md')).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('reports a symbolic link in a skill folder that loops or has no target, and exports the rest', async () => {
    await fixtureProject(src);
    symlinkSync('loop', join(src, '.omc', 'skills', 'loop'));
    symlinkSync(join(src, 'missing'), join(src, '.omc', 'skills', 'gone'));
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    expect(errored.join('\n')).toContain('loop: symbolic link');
    expect(errored.join('\n')).toContain('gone: symbolic link');
    expect(readBundleDir(bundle).has('skills/omc--skills--review.md')).toBe(true);
  });

  it('keeps the CRLF line endings of a skill and a note as they are in their source, through export, lint and import', async () => {
    writeText(join(src, '.omc', 'skills', 'crlf', 'SKILL.md'), '# crlf\r\n\r\nStep one.\r\n');
    await writeProjectMemory(src, [note('Run npm test\r\nbefore a commit')]);
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    expect(readBundleDir(bundle).get('skills/omc--skills--crlf--SKILL.md')?.endsWith('\n---\n# crlf\r\n\r\nStep one.\r\n')).toBe(true);
    expect([...readBundleDir(bundle).values()].some((text) => text.endsWith('\n---\nRun npm test\r\nbefore a commit'))).toBe(true);

    expect(await memoryLintCommand(bundle, { strict: true })).toBe(0);
    expect(await memoryImportCommand(bundle, { project: src })).toBe(0);
    expect(readFileSync(join(src, '.omc', 'skills', 'crlf', 'SKILL.md'), 'utf8')).toBe('# crlf\r\n\r\nStep one.\r\n');
    expect((await loadProjectMemory(src))?.customNotes.map((entry) => entry.content)).toEqual(['Run npm test\r\nbefore a commit']);
  });

  it('reads a bundle checked out with CRLF line endings as the LF text it was written as: lint is clean and an import writes LF', async () => {
    await fixtureProject(src);
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    for (const [path, text] of readBundleDir(bundle)) writeFileSync(join(bundle, ...path.split('/')), text.replace(/\n/g, '\r\n'));
    expect(await memoryLintCommand(bundle, { strict: true })).toBe(0);

    const dest = tempDir('omc-bundle-autocrlf-dest-');
    expect(await memoryImportCommand(bundle, { project: dest })).toBe(0);
    expect(readFileSync(join(dest, '.omc', 'skills', 'review.md'), 'utf8')).toBe('# review\n\nCheck the diff first.\n');
  });

  it.skipIf(process.platform === 'win32')('carries a skill whose link chain ends in a missing folder, and drops one whose chain ends in a file gone from an existing folder', async () => {
    writeText(join(src, '.agents', 'skills', 'lint.md'), '# lint\n');
    const bundle = join(target, 'B');
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);

    // lint.md links to dotfiles/lint.md, which links to a file in a folder that is gone.
    const gone = join(tempDir('omc-bundle-chain-gone-'), 'missing');
    const dotfiles = tempDir('omc-bundle-chain-dotfiles-');
    symlinkSync(join(gone, 'lint.md'), join(dotfiles, 'lint.md'));
    rmSync(join(src, '.agents', 'skills', 'lint.md'));
    symlinkSync(join(dotfiles, 'lint.md'), join(src, '.agents', 'skills', 'lint.md'));
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    expect(readBundleDir(bundle).has('skills/agents--skills--lint.md')).toBe(true);

    // The chain now ends in an existing folder that no longer holds the file: the skill leaves the bundle.
    rmSync(join(dotfiles, 'lint.md'));
    symlinkSync(join(tempDir('omc-bundle-chain-real-'), 'lint.md'), join(dotfiles, 'lint.md'));
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
    expect(readBundleDir(bundle).has('skills/agents--skills--lint.md')).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('prints the unreadable entry of a folder that is not a bundle before the export is refused', async () => {
    const bundle = join(target, 'B');
    mkdirSync(bundle, { recursive: true });
    symlinkSync(join(target, 'missing'), join(bundle, 'index.md'));
    expect(await memoryExportCommand({ project: src, out: bundle })).toBe(1);
    const lines = errored.join('\n');
    expect(lines).toContain('skipped: index.md: unreadable in the earlier bundle, skipped and not carried');
    expect(lines.indexOf('skipped: index.md')).toBeLessThan(lines.indexOf('holds files that are not a memory bundle'));
  });

  it('parses a frontmatter line whose meta holds U+2028 and U+2029, which JSON.stringify writes unescaped', () => {
    const meta = { title: 'first\u2028second\u2029third' };
    const text = renderConcept({ kind: 'wiki', id: 'wiki--separators', updated: '2026-12-01T10:00:00.000Z', body: '# separators\n', meta }, 'test-bundle', '2026-12-01T10:00:00.000Z');
    expect(text).toContain('\u2028');
    const parsed = parseDocument(text);
    expect(parsed.data.omc).toMatchObject({ id: 'wiki--separators', meta });
    expect(parsed.body).toBe('# separators\n');
  });

  it('reads the skills of the project root when OMC_STATE_DIR moves the state', async () => {
    vi.stubEnv('OMC_STATE_DIR', join(target, 'central'));
    try {
      await fixtureProject(src);
      const bundle = join(target, 'B');
      expect(await memoryExportCommand({ project: src, out: bundle })).toBe(0);
      expect(readBundleDir(bundle).has('skills/omc--skills--review.md')).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('omc memory bundle of the notepad under OMC_MEMORY=1', () => {
  let base: string;
  let home: string;

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'omc-bundle-notepad-')));
    home = join(base, 'home');
    mkdirSync(home);
    vi.stubEnv('OMC_MEMORY', '1');
    vi.stubEnv('OMC_STATE_DIR', '');
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(base, { recursive: true, force: true });
  });

  it('exports the notepad of a folder outside git', async () => {
    const project = join(base, 'project');
    writeText(join(project, '.omc', 'notepad.md'), 'notes v1\n');
    writeText(join(project, '.omc', 'skills', 'review.md'), 'skill v1\n');

    const files = await buildMemoryBundle({ projectRoot: project, bundleId: 'bundle-a' });
    expect(files.has(`${KIND_DIR.notepad}/notepad.md`)).toBe(true);
  });

  it('refuses to export a home directory with its reason and writes nothing there', async () => {
    writeText(join(home, '.omc', 'notepad.md'), 'home notes\n');

    await expect(buildMemoryBundle({ projectRoot: home, bundleId: 'bundle-b' })).rejects.toThrow('Memory location refused: ');
    expect(readdirSync(join(home, '.omc'))).toEqual(['notepad.md']);
  });

  it('refuses to import into a home directory with its reason, dry run included, and writes nothing there', async () => {
    const project = join(base, 'project');
    writeText(join(project, '.omc', 'notepad.md'), 'notes v1\n');
    writeText(join(project, '.omc', 'skills', 'review.md'), 'skill v1\n');
    const files = await buildMemoryBundle({ projectRoot: project, bundleId: 'bundle-a' });

    for (const dryRun of [true, false]) {
      const report = await importMemoryBundle({ projectRoot: home, files, dryRun });
      expect(report.code).toBe(2);
      expect(report.refused).toMatch(/^Memory location refused: /);
    }
    expect(existsSync(join(home, '.omc'))).toBe(false);
  });
});

/** A repository with one commit, and a linked worktree of it, both under `base`. */
function linkedWorktreeOf(base: string): { main: string; linked: string } {
  const main = join(base, 'main');
  const linked = join(base, 'linked');
  execFileSync('git', ['init', '-q', main]);
  execFileSync('git', ['-C', main, '-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'init']);
  execFileSync('git', ['-C', main, 'worktree', 'add', '-q', '-b', 'linked', linked]);
  return { main, linked };
}

describe('omc memory bundle of a linked worktree under OMC_MEMORY=1', () => {
  let base: string;

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'omc-bundle-linked-')));
    mkdirSync(join(base, 'home'));
    vi.stubEnv('OMC_MEMORY', '1');
    vi.stubEnv('OMC_STATE_DIR', '');
    vi.stubEnv('HOME', join(base, 'home'));
    vi.stubEnv('USERPROFILE', join(base, 'home'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(base, { recursive: true, force: true });
  });

  it('exports the project memory of the main worktree from a linked worktree', async () => {
    const { main, linked } = linkedWorktreeOf(base);
    await writeProjectMemory(main, [note('main note')]);

    const files = await buildMemoryBundle({ projectRoot: linked, bundleId: 'bundle-a' });

    expect([...files.values()].some((text) => text.includes('main note'))).toBe(true);
  });

  it('imports into the project memory of the main worktree from a linked worktree', async () => {
    const { main, linked } = linkedWorktreeOf(base);
    const source = join(base, 'source');
    execFileSync('git', ['init', '-q', source]);
    await writeProjectMemory(source, [note('imported note')]);
    const files = await buildMemoryBundle({ projectRoot: source, bundleId: 'bundle-s' });

    const report = await importMemoryBundle({ projectRoot: linked, files });

    expect(report.refused).toBeUndefined();
    expect((await loadProjectMemory(main))?.customNotes.map((entry) => entry.content)).toEqual(['imported note']);
    expect(existsSync(join(linked, '.omc', 'project-memory.json'))).toBe(false);
  });

  /** The bundle `bundle-s` of a git source project with a note, and its skill `review.md` at `skill` (null: no skill). Rebuilt under the same id. */
  async function bundleOf(skill: string | null): Promise<Map<string, string>> {
    const source = join(base, 'source');
    if (!existsSync(join(source, '.git'))) {
      execFileSync('git', ['init', '-q', source]);
      await writeProjectMemory(source, [note('kept')]);
    }
    const path = join(source, '.omc', 'skills', 'review.md');
    rmSync(path, { force: true });
    if (skill !== null) writeText(path, skill);
    return buildMemoryBundle({ projectRoot: source, bundleId: 'bundle-s' });
  }

  it('a prune in the main worktree keeps its own skill; only a prune in the linked worktree removes the skill its import created', async () => {
    const { main, linked } = linkedWorktreeOf(base);
    const v1 = await bundleOf('# review v1\n');
    writeText(join(main, '.omc', 'skills', 'review.md'), '# review v1\n');
    expect((await importMemoryBundle({ projectRoot: linked, files: v1 })).code).toBe(0);
    const withoutSkill = await bundleOf(null);

    expect((await importMemoryBundle({ projectRoot: main, files: withoutSkill, prune: true })).removed).toBe(0);
    expect(readFileSync(join(main, '.omc', 'skills', 'review.md'), 'utf8')).toBe('# review v1\n');

    expect((await importMemoryBundle({ projectRoot: linked, files: withoutSkill, prune: true })).removed).toBe(1);
    expect(existsSync(join(linked, '.omc', 'skills', 'review.md'))).toBe(false);
  });

  it('updates a skill from v1 to v2 in both worktrees, and each checkout journals its own skill entry', async () => {
    const { main, linked } = linkedWorktreeOf(base);
    const v1 = await bundleOf('# review v1\n');
    expect((await importMemoryBundle({ projectRoot: main, files: v1 })).code).toBe(0);
    expect((await importMemoryBundle({ projectRoot: linked, files: v1 })).code).toBe(0);
    const v2 = await bundleOf('# review v2\n');

    expect((await importMemoryBundle({ projectRoot: main, files: v2 })).code).toBe(0);
    expect(readFileSync(join(main, '.omc', 'skills', 'review.md'), 'utf8')).toBe('# review v2\n');
    expect(readFileSync(join(linked, '.omc', 'skills', 'review.md'), 'utf8')).toBe('# review v1\n');

    expect((await importMemoryBundle({ projectRoot: linked, files: v2 })).code).toBe(0);
    expect(readFileSync(join(linked, '.omc', 'skills', 'review.md'), 'utf8')).toBe('# review v2\n');

    const journal = JSON.parse(readFileSync(join(getOmcRoot(main), 'state', 'memory-import', 'bundles.json'), 'utf8')) as Record<string, Array<{ kind: string; checkout?: string }>>;
    expect(journal['bundle-s'].filter((entry) => entry.kind === 'skill').map((entry) => entry.checkout).sort()).toEqual(['.', 'worktrees/linked']);
  });

  it('reads a journal without the checkout field as the main worktree\'s entries', async () => {
    const { main, linked } = linkedWorktreeOf(base);
    expect((await importMemoryBundle({ projectRoot: main, files: await bundleOf('# review v1\n') })).code).toBe(0);
    const journalFile = join(getOmcRoot(main), 'state', 'memory-import', 'bundles.json');
    const journal = JSON.parse(readFileSync(journalFile, 'utf8')) as Record<string, Array<Record<string, unknown>>>;
    for (const entries of Object.values(journal)) for (const entry of entries) delete entry.checkout;
    writeFileSync(journalFile, JSON.stringify(journal));
    const withoutSkill = await bundleOf(null);

    expect((await importMemoryBundle({ projectRoot: linked, files: withoutSkill, prune: true })).removed).toBe(0);
    expect(existsSync(join(main, '.omc', 'skills', 'review.md'))).toBe(true);
    expect((await importMemoryBundle({ projectRoot: main, files: withoutSkill, prune: true })).removed).toBe(1);
    expect(existsSync(join(main, '.omc', 'skills', 'review.md'))).toBe(false);
  });
});

describe('omc memory bundle with the stored versions of wiki pages', () => {
  let base: string;
  let home: string;

  const page = (filename: string, content: string) => ({
    filename,
    frontmatter: {
      title: filename, tags: [], created: '2026-12-01T10:00:00.000Z', updated: '2026-12-01T10:00:00.000Z', sources: [], links: [],
      category: 'reference' as const, confidence: 'high' as const, schemaVersion: 1,
    },
    content,
  });

  /** A fresh repository under `base`; the memory of a project is kept per repository. */
  const projectAt = (name: string): string => {
    const path = join(base, name);
    execFileSync('git', ['init', '-q', path]);
    return path;
  };

  /** The stored text of a version of a page, or '' when the version is not stored. */
  const storedText = (root: string, filename: string, revision: number): string =>
    readSnapshotBytes(getWikiDir(root), filename, revision)?.toString('utf-8') ?? '';

  const wikiElementOf = (files: Map<string, string>, id: string) =>
    elementsOf(files).find((element) => element.kind === 'wiki' && element.id === id);

  /** The bundle with the history of the wiki element `id` replaced by `history`; the rest of the bundle is unchanged. */
  function withHistoryOf(files: Map<string, string>, id: string, history: unknown): Map<string, string> {
    const element = wikiElementOf(files, id);
    if (element === undefined) throw new Error(`no wiki element ${id}`);
    const changed = new Map(files);
    changed.set(`wiki/${id}.md`, renderConcept({ ...element, meta: { ...element.meta, history } }, 'test-bundle', '2026-12-01T10:00:00.000Z'));
    return changed;
  }

  beforeEach(() => {
    base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-bundle-history-')));
    home = join(base, 'home');
    mkdirSync(home);
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('OMC_HOME', join(base, 'omc-home'));
    vi.stubEnv('OMC_MEMORY', '');
    vi.stubEnv('OMC_STATE_DIR', '');
    vi.stubEnv('OMC_WIKI_HISTORY', '1');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(base, { recursive: true, force: true });
  });

  it('leaves the history out of a bundle made without the option, and imports its pages as before', async () => {
    const src = projectAt('src');
    writePage(src, page('alpha.md', 'v1\n'));
    writePage(src, page('alpha.md', 'v2\n'));
    const files = await buildMemoryBundle({ projectRoot: src, bundleId: 'bundle-h' });
    expect(wikiElementOf(files, 'alpha')?.meta).not.toHaveProperty('history');

    const dest = projectAt('dest');
    expect((await importMemoryBundle({ projectRoot: dest, files })).code).toBe(0);
    expect(readPage(dest, 'alpha.md')?.content).toBe('v2\n');
    expect(readHistoryRows(getWikiDir(dest), 'alpha.md')).toEqual([]);
  });

  it('gives an empty project the same entries and versions of a page', async () => {
    const src = projectAt('src');
    writePage(src, page('alpha.md', 'v1\n'));
    writePage(src, page('alpha.md', 'v2\n'));
    writePage(src, page('alpha.md', 'v3\n'));
    const files = await buildMemoryBundle({ projectRoot: src, bundleId: 'bundle-h', includeHistory: true });

    const dest = projectAt('dest');
    expect((await importMemoryBundle({ projectRoot: dest, files })).code).toBe(0);
    const rows = readHistoryRows(getWikiDir(src), 'alpha.md');
    expect(rows).toHaveLength(2);
    expect(readHistoryRows(getWikiDir(dest), 'alpha.md')).toEqual(rows);
    expect(storedText(dest, 'alpha.md', 1)).toContain('v1\n');
    for (const row of rows) expect(storedText(dest, 'alpha.md', row.revision)).toBe(storedText(src, 'alpha.md', row.revision));
    expect(readPage(dest, 'alpha.md')?.frontmatter.revision).toBe(readPage(src, 'alpha.md')?.frontmatter.revision);
  });

  it('carries the marker of a history that the store folded out', async () => {
    const src = projectAt('src');
    for (let n = 1; n <= 55; n++) writePage(src, page('alpha.md', `v${n}\n`));
    const files = await buildMemoryBundle({ projectRoot: src, bundleId: 'bundle-h', includeHistory: true });

    const dest = projectAt('dest');
    expect((await importMemoryBundle({ projectRoot: dest, files })).code).toBe(0);
    const rows = readHistoryRows(getWikiDir(src), 'alpha.md');
    expect(rows[0]?.merged).toBeDefined();
    expect(readHistoryRows(getWikiDir(dest), 'alpha.md')).toEqual(rows);
  });

  it('writes no new version on a second import of the same bundle', async () => {
    const src = projectAt('src');
    writePage(src, page('alpha.md', 'v1\n'));
    writePage(src, page('alpha.md', 'v2\n'));
    const files = await buildMemoryBundle({ projectRoot: src, bundleId: 'bundle-h', includeHistory: true });

    const dest = projectAt('dest');
    expect((await importMemoryBundle({ projectRoot: dest, files })).code).toBe(0);
    const once = readHistoryRows(getWikiDir(dest), 'alpha.md');
    expect(once).toHaveLength(1);
    expect((await importMemoryBundle({ projectRoot: dest, files })).code).toBe(0);
    expect(readHistoryRows(getWikiDir(dest), 'alpha.md')).toEqual(once);
  });

  it('masks the secrets of a stored version as it masks the page', async () => {
    const secret = 'sk-ant-api03-AAAAAAAAAAAAAAAAAAAA';
    const src = projectAt('src');
    writePage(src, page('alpha.md', `Key for the demo: ${secret}\n`));
    writePage(src, page('alpha.md', 'Key rotated\n'));
    const files = await buildMemoryBundle({ projectRoot: src, bundleId: 'bundle-h', includeHistory: true });
    for (const text of files.values()) expect(text).not.toContain(secret);

    const dest = projectAt('dest');
    expect((await importMemoryBundle({ projectRoot: dest, files })).code).toBe(0);
    const stored = storedText(dest, 'alpha.md', 1);
    expect(stored).toContain('Key for the demo:');
    expect(stored).not.toContain(secret);
    expect(readHistoryRows(getWikiDir(dest), 'alpha.md')[0]?.sha256).toBe(sha256Hex(stored));
  });

  it('masks a secret right after a line break in a field of a stored version, as it masks the page', async () => {
    const token = `ghp_${'1'.repeat(36)}`;
    const src = projectAt('src');
    const first = page('alpha.md', 'v1\n');
    writePage(src, { ...first, frontmatter: { ...first.frontmatter, evidence: `log:\n${token}` } });
    writePage(src, page('alpha.md', 'v2\n'));
    const files = await buildMemoryBundle({ projectRoot: src, bundleId: 'bundle-h', includeHistory: true });
    for (const text of files.values()) expect(text).not.toContain(token);

    const dest = projectAt('dest');
    expect((await importMemoryBundle({ projectRoot: dest, files })).code).toBe(0);
    expect(parseFrontmatter(storedText(dest, 'alpha.md', 1))?.frontmatter.evidence).toBe('log:\nghp_[REDACTED]');
  });

  it('keeps the bytes of a stored version that holds no secret', async () => {
    const src = projectAt('src');
    const first = page('alpha.md', 'v1\n');
    writePage(src, { ...first, frontmatter: { ...first.frontmatter, evidence: 'log: line one\nline two' } });
    writePage(src, page('alpha.md', 'v2\n'));
    const files = await buildMemoryBundle({ projectRoot: src, bundleId: 'bundle-h', includeHistory: true });
    const history = wikiElementOf(files, 'alpha')?.meta.history;
    expect(history).toContainEqual(expect.objectContaining({ revision: 1, text: storedText(src, 'alpha.md', 1) }));
  });

  it('imports a stored version whose title has an unclosed private tag', async () => {
    const src = projectAt('src');
    const first = page('alpha.md', 'v1\n');
    writePage(src, { ...first, frontmatter: { ...first.frontmatter, title: 'Notes <private>open' } });
    writePage(src, page('alpha.md', 'v2\n'));
    const files = await buildMemoryBundle({ projectRoot: src, bundleId: 'bundle-h', includeHistory: true });

    const dest = projectAt('dest');
    expect((await importMemoryBundle({ projectRoot: dest, files })).code).toBe(0);
    expect(parseFrontmatter(storedText(dest, 'alpha.md', 1))?.content).toBe('v1\n');
  });

  it('takes no recall approval into a stored version', async () => {
    const src = projectAt('src');
    const approved = page('alpha.md', 'v1\n');
    writePage(src, { ...approved, frontmatter: { ...approved.frontmatter, recall: true, recall_summary: 'Alpha for the team' } });
    writePage(src, page('alpha.md', 'v2\n'));
    expect(storedText(src, 'alpha.md', 1)).toContain('recall');
    const files = await buildMemoryBundle({ projectRoot: src, bundleId: 'bundle-h', includeHistory: true });

    const dest = projectAt('dest');
    expect((await importMemoryBundle({ projectRoot: dest, files })).code).toBe(0);
    expect(storedText(dest, 'alpha.md', 1)).not.toBe('');
    expect(storedText(dest, 'alpha.md', 1)).not.toContain('recall');
    expect(parseFrontmatter(storedText(dest, 'alpha.md', 1))?.content).toBe('v1\n');
  });

  it('refuses a bundle whose stored version names a revision outside the history folder, and writes nothing', async () => {
    const src = projectAt('src');
    writePage(src, page('alpha.md', 'v1\n'));
    writePage(src, page('alpha.md', 'v2\n'));
    const files = await buildMemoryBundle({ projectRoot: src, bundleId: 'bundle-h', includeHistory: true });
    const history = wikiElementOf(files, 'alpha')?.meta.history as Array<Record<string, unknown>>;
    const tampered = withHistoryOf(files, 'alpha', history.map((row) => ({ ...row, revision: '../../escape' })));

    const dest = projectAt('dest');
    const report = await importMemoryBundle({ projectRoot: dest, files: tampered });
    expect(report.code).toBe(2);
    expect(report.refused).toContain('invalid revision');
    expect(readPage(dest, 'alpha.md')).toBeNull();
    expect(existsSync(join(getWikiDir(dest), '.history'))).toBe(false);
  });
});

describe('omc memory bundle root index with team keys', () => {
  const KEY = '1'.repeat(64);

  it('writes team_keys to the root index only when the list is not empty, and keeps no key of an earlier index', () => {
    const files = new Map<string, string>();
    refreshBundleIndex(files, { bundleId: 'bundle-keys', teamKeys: [KEY] });
    expect(rootIndexData(files)?.team_keys).toEqual([KEY]);

    refreshBundleIndex(files, { teamKeys: [] });
    expect(rootIndexData(files)).not.toHaveProperty('team_keys');

    refreshBundleIndex(files, { teamKeys: [KEY] });
    refreshBundleIndex(files);
    expect(rootIndexData(files)?.bundle_id).toBe('bundle-keys');
    expect(rootIndexData(files)).not.toHaveProperty('team_keys');
    expect(files.get('index.md')).not.toContain(KEY);
  });
});
