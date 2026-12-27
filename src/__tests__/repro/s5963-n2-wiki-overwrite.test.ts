import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolvePageFilename } from '../../hooks/wiki/storage.js';
import { clearWorktreeCache } from '../../lib/worktree-paths.js';
import { wikiAddTool, wikiIngestTool } from '../../tools/wiki-tools.js';

const TITLE = 'Retry policy';
const HAND_WRITTEN = 'Hand-written notes without frontmatter, keep me.';

// Repro for wiki_add and wiki_ingest on origin/dev (D01833): an existing page file without valid frontmatter.
describe('wiki page file without valid frontmatter (s5963-n2)', () => {
  let root: string;
  let originalCwd: string;
  let originalOmcStateDir: string | undefined;

  beforeEach(() => {
    originalCwd = process.cwd();
    originalOmcStateDir = process.env.OMC_STATE_DIR;
    delete process.env.OMC_STATE_DIR;
    root = realpathSync(mkdtempSync(join(tmpdir(), 's5963-n2-wiki-')));
    execFileSync('git', ['init', '-q'], { cwd: root });
    process.chdir(root);
    clearWorktreeCache();
  });

  afterEach(() => {
    process.chdir(originalCwd);
    clearWorktreeCache();
    if (originalOmcStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = originalOmcStateDir;
    rmSync(root, { recursive: true, force: true });
  });

  /** A page file the user wrote by hand: it exists, but its first line is not frontmatter. */
  function plantPage(): string {
    const wikiDir = join(root, '.omc', 'wiki');
    mkdirSync(wikiDir, { recursive: true });
    const file = join(wikiDir, resolvePageFilename(root, TITLE));
    writeFileSync(file, `${HAND_WRITTEN}\n`);
    return file;
  }

  it('[D01833] wiki_add refuses and keeps a page file that has no valid frontmatter', async () => {
    const file = plantPage();

    const result = await wikiAddTool.handler({ title: TITLE, content: 'New content.', workingDirectory: root });

    expect(result.isError, 'wiki_add must refuse an existing page').toBe(true);
    expect(readFileSync(file, 'utf-8')).toContain(HAND_WRITTEN);
  });

  it('[D01833] wiki_ingest keeps the text of a page file that has no valid frontmatter', async () => {
    const file = plantPage();

    await wikiIngestTool.handler({
      title: TITLE,
      content: 'New content.',
      tags: ['x'],
      category: 'reference',
      workingDirectory: root,
    });

    expect(readFileSync(file, 'utf-8')).toContain(HAND_WRITTEN);
  });
});
