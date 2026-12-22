import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdtempSync, realpathSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { memoryForgetCommand } from '../memory.js';
import { readPage, writePage } from '../../../hooks/wiki/storage.js';
import { WIKI_SCHEMA_VERSION, type WikiPage } from '../../../hooks/wiki/types.js';
import { clearWorktreeCache } from '../../../lib/worktree-paths.js';

// Counts the page reads that happen outside the wiki lock: forget must read every page while it holds the lock.
const probe = vi.hoisted(() => ({ depth: 0, readsOutsideLock: 0 }));

vi.mock('../../../hooks/wiki/storage.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../hooks/wiki/storage.js')>();
  return {
    ...actual,
    withWikiLock: (...args: Parameters<typeof actual.withWikiLock>) => {
      probe.depth += 1;
      try {
        return actual.withWikiLock(...args);
      } finally {
        probe.depth -= 1;
      }
    },
    readPage: (root: string, filename: string) => {
      if (probe.depth === 0) probe.readsOutsideLock += 1;
      return actual.readPage(root, filename);
    },
  };
});

const quiet = { log: () => {}, error: () => {} };

describe('omc memory forget reads and deletes under the wiki lock', () => {
  let root: string;
  let originalCwd: string;

  beforeEach(() => {
    originalCwd = process.cwd();
    root = realpathSync(mkdtempSync(join(tmpdir(), 'memory-forget-lock-')));
    execFileSync('git', ['init', '-q'], { cwd: root });
    process.chdir(root);
    clearWorktreeCache();
    probe.depth = 0;
    probe.readsOutsideLock = 0;
  });

  afterEach(() => {
    process.chdir(originalCwd);
    clearWorktreeCache();
    rmSync(root, { recursive: true, force: true });
  });

  it('reads every page while it holds the lock, so no page is judged by a scan that is already stale', async () => {
    const page: WikiPage = {
      filename: 'only-s1.md',
      frontmatter: {
        title: 'only-s1', tags: [], created: new Date().toISOString(), updated: new Date().toISOString(),
        sources: ['s1'], links: [], category: 'reference', confidence: 'medium', schemaVersion: WIKI_SCHEMA_VERSION,
      },
      content: '\nBody of only-s1.\n',
    };
    writePage(root, page);
    probe.readsOutsideLock = 0;

    await memoryForgetCommand(root, { session: 's1' }, quiet);

    expect(probe.readsOutsideLock).toBe(0);
    expect(readPage(root, 'only-s1.md')).toBeNull();
  });
});
