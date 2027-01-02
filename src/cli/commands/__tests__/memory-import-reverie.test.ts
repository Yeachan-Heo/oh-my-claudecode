import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { globalWikiOf } from '../../../features/memory/global.js';
import { type ReverieFact, type ReverieSnapshot, stableKey } from '../../../features/memory-bundle/reverie-db.js';
import type * as ReverieImport from '../../../features/memory-bundle/reverie-import.js';
import { importReverieDb, type ReverieImportReport } from '../../../features/memory-bundle/reverie-import.js';
import { getWikiDir } from '../../../hooks/wiki/storage.js';
import { memoryImportFromCommand, registerMemoryBundleCommands } from '../memory-bundle.js';

// The reverie module is replaced: these tests cover the command's flags, its output and its exit codes only.
vi.mock('../../../features/memory-bundle/reverie-import.js', () => ({ importReverieDb: vi.fn() }));

function reportOf(overrides: Partial<ReverieImportReport> = {}): ReverieImportReport {
  return {
    applied: false,
    items: [],
    written: 0,
    journalOnly: 0,
    replacements: { applied: 0, alreadyDone: 0, ready: 0, blocked: [] },
    omitted: 0,
    secretIds: [],
    warnings: [],
    indexError: null,
    verifyDiffs: null,
    dropped: [],
    held: [],
    failures: [],
    sums: [],
    approved: 0,
    approvalsKept: 0,
    historyRequired: false,
    links: {
      source: 0,
      linked: 0,
      created: 0,
      removed: 0,
      notLinked: { missingEnd: 0, selfLink: 0, unknownKind: 0, notSynced: 0, duplicate: 0, failed: 0 },
    },
    ...overrides,
  };
}

describe('omc memory import --from reverie (CLI)', () => {
  let dirs: string[];
  let root: string;
  let lines: string[];

  beforeEach(() => {
    dirs = [];
    root = scratch('omc-import-reverie-project-');
    const home = scratch('omc-import-reverie-home-');
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    lines = [];
    process.exitCode = undefined;
    vi.mocked(importReverieDb).mockReset();
    vi.mocked(importReverieDb).mockResolvedValue(reportOf());
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    });
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    process.exitCode = undefined;
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  function scratch(prefix: string): string {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
    dirs.push(dir);
    return dir;
  }

  function dbPath(): string {
    return join(root, 'reverie.db');
  }

  /** Runs `omc memory import <args> --project <root>` and returns its exit code. */
  async function run(...args: string[]): Promise<number> {
    process.exitCode = undefined;
    const program = new Command();
    registerMemoryBundleCommands(program.command('memory'));
    await program.parseAsync(['memory', 'import', ...args, '--project', root], { from: 'user' });
    return Number(process.exitCode ?? 0);
  }

  it('refuses a reverie import without --file or without --global before reading anything', async () => {
    expect(await run('--from', 'reverie', '--global')).toBe(1);
    expect(lines.join('\n')).toContain('--file');
    expect(await run('--from', 'reverie', '--file', dbPath())).toBe(1);
    expect(lines.join('\n')).toContain('add --global');
    expect(importReverieDb).not.toHaveBeenCalled();
  });

  it('refuses --global, --verify and --exclude-tag outside --from reverie, with a bundle path, and reads nothing', async () => {
    const cases: string[][] = [
      ['--from', 'jsonl', join(root, 'memory.jsonl'), '--global'],
      ['--from', 'claude-auto', '--verify'],
      ['--from', 'claude-auto', '--exclude-tag', 'work'],
      ['--from', 'watch', '--global'],
      [join(root, 'bundle'), '--global'],
      [join(root, 'bundle'), '--exclude-tag', 'work'],
    ];
    for (const args of cases) {
      lines = [];
      expect(await run(...args), args.join(' ')).toBe(1);
      expect(lines.join('\n'), args.join(' ')).toContain('only with --from reverie');
    }
    expect(importReverieDb).not.toHaveBeenCalled();
  });

  it('names every reverie-only flag that is given outside --from reverie', async () => {
    expect(await run('--from', 'jsonl', join(root, 'memory.jsonl'), '--global', '--verify', '--exclude-tag', 'work')).toBe(1);
    expect(lines.join('\n')).toContain('--global, --verify, --exclude-tag work only with --from reverie');
  });

  it('refuses two different databases given as the target and with --file, and accepts the same one twice', async () => {
    expect(await run('--from', 'reverie', '--global', join(root, 'a.db'), '--file', join(root, 'b.db'))).toBe(1);
    expect(lines.join('\n')).toContain('two different databases');
    expect(importReverieDb).not.toHaveBeenCalled();

    expect(await run('--from', 'reverie', '--global', dbPath(), '--file', dbPath())).toBe(0);
    expect(importReverieDb).toHaveBeenCalledTimes(1);
  });

  it('prints the preview of a clean run and exits 0', async () => {
    vi.mocked(importReverieDb).mockResolvedValue(reportOf({ items: [{ id: 'f1', action: 'create', reason: 'new entry' }] }));

    expect(await run('--from', 'reverie', '--file', dbPath(), '--global')).toBe(0);
    const out = lines.join('\n');
    expect(out).toContain('create f1: new entry');
    expect(out).toContain('preview: create 1');
    expect(out).toContain('nothing written; add --apply to write');
    expect(importReverieDb).toHaveBeenCalledWith(expect.objectContaining({ dbPath: dbPath(), apply: false, verify: false }));
  });

  it('prints the links of the database, and each link not made with its reason, so that they add up to the source', async () => {
    vi.mocked(importReverieDb).mockResolvedValue(reportOf({
      applied: true,
      links: {
        source: 6,
        linked: 1,
        created: 1,
        removed: 0,
        notLinked: { missingEnd: 2, selfLink: 1, unknownKind: 1, notSynced: 0, duplicate: 1, failed: 0 },
      },
    }));

    expect(await run('--from', 'reverie', '--file', dbPath(), '--global', '--apply')).toBe(0);
    expect(lines.join('\n')).toContain('links: 6 in the database, linked 1 (created 1, removed 0), not linked 5: missing end 2, self link 1, kind not a relation 1, end not in sync 0, duplicate 1, write failed 0');
  });

  it('lists each dropped row, held page and failed write with its id and reason, and exits 1 for dropped rows and failures', async () => {
    vi.mocked(importReverieDb).mockResolvedValue(reportOf({
      applied: true,
      dropped: [
        { table: 'facts', id: 'f9', reason: 'tags is not a JSON list' },
        { table: 'replacements', id: null, reason: 'replacement target is missing' },
      ],
      held: [{ id: 'f3', reason: 'excluded by --exclude-tag' }],
      failures: [{ id: 'f2', action: 'write', reason: 'disk is full' }],
    }));

    expect(await run('--from', 'reverie', '--file', dbPath(), '--global', '--apply')).toBe(1);
    const out = lines.join('\n');
    expect(out).toContain('dropped facts f9: tags is not a JSON list');
    expect(out).toContain('dropped replacements -: replacement target is missing');
    expect(out).toContain('held f3: excluded by --exclude-tag');
    expect(out).toContain('failed write f2: disk is full');
    expect(out).toContain('dropped 2, held 1, failed 1');
  });

  it('exits 1 for a dropped row alone', async () => {
    vi.mocked(importReverieDb).mockResolvedValue(reportOf({ applied: true, dropped: [{ table: 'facts', id: 'f9', reason: 'not carried over' }] }));

    expect(await run('--from', 'reverie', '--file', dbPath(), '--global', '--apply')).toBe(1);
    expect(lines.join('\n')).toContain('dropped facts f9: not carried over');
  });

  it('exits 1 for a failed write alone', async () => {
    vi.mocked(importReverieDb).mockResolvedValue(reportOf({ applied: true, failures: [{ id: 'f2', action: 'write', reason: 'disk is full' }] }));

    expect(await run('--from', 'reverie', '--file', dbPath(), '--global', '--apply')).toBe(1);
    expect(lines.join('\n')).toContain('failed write f2: disk is full');
  });

  it('exits 1 for a refused entry alone', async () => {
    vi.mocked(importReverieDb).mockResolvedValue(reportOf({ applied: true, items: [{ id: 'f1', action: 'refused', reason: 'refused: the page cannot be written' }] }));

    expect(await run('--from', 'reverie', '--file', dbPath(), '--global', '--apply')).toBe(1);
    expect(lines.join('\n')).toContain('refused f1: refused: the page cannot be written');
  });

  it('exits 1 when the index could not be refreshed, and says the import is kept', async () => {
    vi.mocked(importReverieDb).mockResolvedValue(reportOf({ applied: true, written: 1, indexError: 'embedding service unreachable' }));

    expect(await run('--from', 'reverie', '--file', dbPath(), '--global', '--apply')).toBe(1);
    expect(lines.join('\n')).toContain('index and vectors were not refreshed: embedding service unreachable; the import is kept');
  });

  it('keeps exit 0 when pages are only held', async () => {
    vi.mocked(importReverieDb).mockResolvedValue(reportOf({ held: [{ id: 'f3', reason: 'excluded by --exclude-tag' }] }));

    expect(await run('--from', 'reverie', '--file', dbPath(), '--global')).toBe(0);
    expect(lines.join('\n')).toContain('held f3: excluded by --exclude-tag');
  });

  it('lists a held entry once, from the held list, and does not count it among the entries', async () => {
    vi.mocked(importReverieDb).mockResolvedValue(reportOf({
      items: [{ id: 'f3', action: 'held', reason: 'excluded by --exclude-tag' }],
      held: [{ id: 'f3', reason: 'excluded by --exclude-tag' }],
    }));

    expect(await run('--from', 'reverie', '--file', dbPath(), '--global')).toBe(0);
    expect(lines.filter((line) => line.startsWith('held f3'))).toEqual(['held f3: excluded by --exclude-tag']);
    expect(lines.join('\n')).toContain('preview: no entries; written 0, journal only 0, left out by the mapping 0, dropped 0, held 1, failed 0');
  });

  it('counts each dropped row as a difference for --verify', async () => {
    vi.mocked(importReverieDb).mockResolvedValue(reportOf({ verifyDiffs: [], dropped: [{ table: 'facts', id: 'f9', reason: 'not carried over' }] }));

    expect(await run('--from', 'reverie', '--file', dbPath(), '--global', '--verify')).toBe(1);
    expect(lines.join('\n')).toContain('verify: 1 differences');
    expect(importReverieDb).toHaveBeenLastCalledWith(expect.objectContaining({ verify: true }));
  });

  it('prints the differences left in the library and exits 1; no differences exits 0', async () => {
    vi.mocked(importReverieDb).mockResolvedValue(reportOf({ verifyDiffs: ['f4 differs: text'] }));
    expect(await run('--from', 'reverie', '--file', dbPath(), '--global', '--verify')).toBe(1);
    expect(lines.join('\n')).toContain('verify: f4 differs: text');
    expect(lines.join('\n')).toContain('verify: 1 differences');

    vi.mocked(importReverieDb).mockResolvedValue(reportOf({ verifyDiffs: [] }));
    lines = [];
    expect(await run('--from', 'reverie', '--file', dbPath(), '--global', '--verify')).toBe(0);
    expect(lines.join('\n')).toContain('verify: no differences');
  });

  it('says in the preview that --apply needs OMC_WIKI_HISTORY=1', async () => {
    vi.mocked(importReverieDb).mockResolvedValue(reportOf({ historyRequired: true }));

    expect(await run('--from', 'reverie', '--file', dbPath(), '--global')).toBe(0);
    expect(lines.join('\n')).toContain('--apply needs OMC_WIKI_HISTORY=1 for this import: updates, restores, replacements and withdrawals are written only with it');

    vi.mocked(importReverieDb).mockResolvedValue(reportOf({ applied: true, historyRequired: true, written: 1 }));
    lines = [];
    expect(await run('--from', 'reverie', '--file', dbPath(), '--global', '--apply')).toBe(0);
    expect(lines.join('\n')).not.toContain('OMC_WIKI_HISTORY=1');
  });

  it('exits 0 when --apply writes', async () => {
    vi.mocked(importReverieDb).mockResolvedValue(reportOf({ applied: true, written: 1 }));

    expect(await run('--from', 'reverie', '--file', dbPath(), '--global', '--apply')).toBe(0);
    expect(lines.join('\n')).toContain('applied: no entries; written 1');
    expect(importReverieDb).toHaveBeenLastCalledWith(expect.objectContaining({ apply: true }));
  });

  it('exits 1 with the reason when the library refuses the import without OMC_WIKI_HISTORY=1', async () => {
    vi.mocked(importReverieDb).mockRejectedValue(new Error('withdrawals, restores, replacements and updates need OMC_WIKI_HISTORY=1; nothing was written'));

    expect(await run('--from', 'reverie', '--file', dbPath(), '--global', '--apply')).toBe(1);
    expect(lines.join('\n')).toContain('memory import failed: withdrawals, restores, replacements and updates need OMC_WIKI_HISTORY=1; nothing was written');
  });

  it('refuses --as-owner and --approve without --apply before reading the database, and writes nothing', async () => {
    for (const flag of ['--as-owner', '--approve']) {
      lines = [];
      expect(await run('--from', 'reverie', '--file', dbPath(), '--global', flag)).toBe(1);
      expect(lines.join('\n')).toContain('--as-owner and --approve write only with --apply');
    }
    expect(importReverieDb).not.toHaveBeenCalled();
  });

  it('a no answer to --approve writes nothing and exits 1', async () => {
    const sums = [{ filename: 'f1.md', sha256: 'a'.repeat(64) }];
    vi.mocked(importReverieDb).mockResolvedValueOnce(reportOf({ items: [{ id: 'f1', action: 'create', reason: 'new entry' }], sums }));
    const confirm = vi.fn(async () => false);

    expect(await memoryImportFromCommand('reverie', { project: root, file: dbPath(), global: true, apply: true, approve: true, confirm })).toBe(1);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(importReverieDb).toHaveBeenCalledTimes(1);
    expect(importReverieDb).toHaveBeenCalledWith(expect.objectContaining({ apply: false }));
    expect(lines.join('\n')).toContain('not applied: nothing written');
  });

  it('a no answer to --as-owner writes nothing and exits 1', async () => {
    vi.mocked(importReverieDb).mockResolvedValueOnce(reportOf({ items: [{ id: 'f1', action: 'create', reason: 'new entry' }], sums: [{ filename: 'f1.md', sha256: 'a'.repeat(64) }] }));
    const confirm = vi.fn(async () => false);

    expect(await memoryImportFromCommand('reverie', { project: root, file: dbPath(), global: true, apply: true, asOwner: true, confirm })).toBe(1);
    expect(importReverieDb).toHaveBeenCalledTimes(1);
    expect(importReverieDb).toHaveBeenCalledWith(expect.objectContaining({ apply: false }));
  });

  it('a yes answer to --as-owner and --approve writes with the owner origin and the sums the preview showed', async () => {
    const sums = [{ filename: 'f1.md', sha256: 'b'.repeat(64) }];
    vi.mocked(importReverieDb)
      .mockResolvedValueOnce(reportOf({ items: [{ id: 'f1', action: 'create', reason: 'new entry' }], sums }))
      .mockResolvedValueOnce(reportOf({ applied: true, written: 1, approved: 1 }));
    const confirm = vi.fn(async () => true);

    expect(await memoryImportFromCommand('reverie', { project: root, file: dbPath(), global: true, apply: true, asOwner: true, approve: true, confirm })).toBe(0);
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(importReverieDb).toHaveBeenNthCalledWith(1, expect.objectContaining({ apply: false, asOwner: true }));
    expect(importReverieDb).toHaveBeenLastCalledWith(expect.objectContaining({ apply: true, asOwner: true, approve: true, shown: sums }));
    expect(lines.join('\n')).toContain('approved 1 pages, as shown');
  });

  it('asks about --approve only for the pages that are not held, and marks a held page in the list', async () => {
    const sums = [{ filename: 'f1.md', sha256: 'a'.repeat(64) }, { filename: 'f2.md', sha256: 'b'.repeat(64), held: true }];
    vi.mocked(importReverieDb)
      .mockResolvedValueOnce(reportOf({ items: [{ id: 'f1', action: 'create', reason: 'new entry' }], sums }))
      .mockResolvedValueOnce(reportOf({ applied: true, written: 2, approved: 1 }));
    const confirm = vi.fn(async (_question: string) => true);

    expect(await memoryImportFromCommand('reverie', { project: root, file: dbPath(), global: true, apply: true, approve: true, confirm })).toBe(0);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('Approve the 1 pages shown above'));
    expect(lines).toContain(`sum f1.md ${'a'.repeat(64)}`);
    expect(lines).toContain(`sum f2.md ${'b'.repeat(64)} (not approved)`);
    expect(importReverieDb).toHaveBeenLastCalledWith(expect.objectContaining({ apply: true, approve: true, shown: sums }));
  });

  it('asks nothing about --approve when every page in the preview is held, and the write still gets the sums', async () => {
    const sums = [{ filename: 'f2.md', sha256: 'c'.repeat(64), held: true }];
    vi.mocked(importReverieDb)
      .mockResolvedValueOnce(reportOf({ items: [{ id: 'f2', action: 'held', reason: 'excluded by --exclude-tag' }], sums }))
      .mockResolvedValueOnce(reportOf({ applied: true }));
    const confirm = vi.fn(async (_question: string) => false);

    expect(await memoryImportFromCommand('reverie', { project: root, file: dbPath(), global: true, apply: true, approve: true, confirm })).toBe(0);
    expect(confirm).not.toHaveBeenCalled();
    expect(importReverieDb).toHaveBeenLastCalledWith(expect.objectContaining({ apply: true, approve: true, shown: sums }));
  });

  it('the error of the write reaches the caller when the plan cannot be read after it, and nothing is approved', async () => {
    // The import module is loaded unmocked here: the error is raised inside it, after the write and before the plan is read again.
    const real = await vi.importActual<typeof ReverieImport>('../../../features/memory-bundle/reverie-import.js');
    // The library is replaced in the scratch OMC home, so no real library is touched.
    vi.stubEnv('OMC_HOME', scratch('omc-import-reverie-library-'));
    const wikiDir = getWikiDir(globalWikiOf(root));
    const created = '2026-01-02T03:04:05.000Z';
    const fact: ReverieFact = {
      id: 'a1',
      key: stableKey('fact', 'a1', created),
      content: 'Alpha fact text',
      contentHash: 'hash-a1',
      subtype: 'project',
      source: 'test',
      confidence: 0.9,
      validFrom: created,
      createdAt: created,
      accessedAt: null,
      supersededBy: null,
      tags: [],
    };
    const source: ReverieSnapshot = {
      schemaVersion: 5,
      facts: [fact],
      episodes: [],
      entities: [],
      mentions: [],
      edges: [],
      legacyLinks: [],
      supersessions: [],
      chains: { broken: [], cycles: [] },
      omitted: { vectors: 0, groups: 0, counters: 0, clock: 0, sessions: 0 },
      skipped: [],
      notes: [],
      absent: [],
      deletedEntries: 'not-recorded',
    };

    await expect(real.importReverieDb({
      projectRoot: root,
      dbPath: dbPath(),
      apply: true,
      verify: false,
      read: () => source,
      refusal: () => null,
      journalFile: join(root, 'reverie-journal.json'),
      batchItems: 1,
      afterBatch: () => {
        // The library folder becomes a file, so the plan read after the write fails too.
        rmSync(wikiDir, { recursive: true, force: true });
        writeFileSync(wikiDir, 'not a folder');
        throw new Error('interrupted');
      },
    })).rejects.toThrow('interrupted');
  });

  it('--as-owner asks nothing when the preview lists no new page, and the write gets the sums the preview showed', async () => {
    const sums = [{ filename: 'f1.md', sha256: 'c'.repeat(64) }];
    vi.mocked(importReverieDb)
      .mockResolvedValueOnce(reportOf({ items: [{ id: 'f1', action: 'update', reason: 'the source changed since the import' }], sums }))
      .mockResolvedValueOnce(reportOf({ applied: true, written: 1 }));
    const confirm = vi.fn(async () => false);

    expect(await memoryImportFromCommand('reverie', { project: root, file: dbPath(), global: true, apply: true, asOwner: true, confirm })).toBe(0);
    expect(confirm).not.toHaveBeenCalled();
    expect(importReverieDb).toHaveBeenLastCalledWith(expect.objectContaining({ apply: true, asOwner: true, shown: sums }));
  });

  it('refuses --apply together with --dry-run before reading the database', async () => {
    expect(await run('--from', 'reverie', '--file', dbPath(), '--global', '--apply', '--dry-run')).toBe(1);
    expect(lines.join('\n')).toContain('--apply and --dry-run cannot be given together');
    expect(importReverieDb).not.toHaveBeenCalled();
  });

  it('passes every repeated --exclude-tag to the import', async () => {
    expect(await run('--from', 'reverie', '--file', dbPath(), '--global', '--exclude-tag', 'work', '--exclude-tag', 'private')).toBe(0);
    expect(importReverieDb).toHaveBeenCalledWith(expect.objectContaining({ excludeTags: ['work', 'private'] }));
  });
});
