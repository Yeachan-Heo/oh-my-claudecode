import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { importReverieDb, type ReverieImportReport } from '../../../features/memory-bundle/reverie-import.js';
import { memoryImportFromCommand } from '../memory-bundle.js';

// The reverie module is replaced: these tests cover the lines the command prints for the approvals of a run.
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

describe('omc memory import --from reverie: approval lines', () => {
  let dirs: string[];
  let root: string;
  let lines: string[];

  beforeEach(() => {
    dirs = [];
    root = scratch('omc-memory-bundle-project-');
    const home = scratch('omc-memory-bundle-home-');
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    lines = [];
    process.exitCode = undefined;
    vi.mocked(importReverieDb).mockReset();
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

  /** Prints the report of an applied run, as the command does, and returns the output. */
  async function printed(report: ReverieImportReport): Promise<string> {
    vi.mocked(importReverieDb).mockResolvedValue(report);
    expect(await memoryImportFromCommand('reverie', { project: root, file: join(root, 'reverie.db'), global: true, apply: true })).toBe(0);
    return lines.join('\n');
  }

  it('says how many approvals were kept for the pages whose links or state changed, and does not call them approved as shown', async () => {
    const out = await printed(reportOf({ applied: true, written: 0, approvalsKept: 2 }));

    expect(out).toContain('kept the approval of 2 pages whose links or state changed');
    expect(out).not.toContain('as shown');
  });

  it('prints the approved line for the pages approved with --approve, and the kept line apart from it', async () => {
    const out = await printed(reportOf({ applied: true, written: 1, approved: 1, approvalsKept: 3 }));

    expect(out).toContain('approved 1 pages, as shown');
    expect(out).toContain('kept the approval of 3 pages whose links or state changed');
  });

  it('prints neither approval line when the run approved and kept nothing', async () => {
    const out = await printed(reportOf({ applied: true, written: 1 }));

    expect(out).not.toContain('as shown');
    expect(out).not.toContain('kept the approval');
  });
});
