import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolvePageFilename } from '../../hooks/wiki/storage.js';
import { clearWorktreeCache } from '../../lib/worktree-paths.js';
import { wikiAddIndexTool, wikiAddTool, wikiIngestTool, wikiLifecycleTool } from '../../tools/wiki-tools.js';

const TITLE = 'Retry policy';
const HAND_WRITTEN = 'Hand-written notes without frontmatter, keep me.';

// wiki_add and wiki_ingest must not replace an existing page file whose frontmatter does not parse.
describe('wiki page file without valid frontmatter', () => {
  let root: string;
  let originalCwd: string;
  let originalOmcStateDir: string | undefined;

  beforeEach(() => {
    originalCwd = process.cwd();
    originalOmcStateDir = process.env.OMC_STATE_DIR;
    delete process.env.OMC_STATE_DIR;
    root = realpathSync(mkdtempSync(join(tmpdir(), 'omc-wiki-overwrite-')));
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

// Built at run time, so the source holds no token-shaped literal that secret scanning rejects.
const TOKEN = ['ghp', 'a'.repeat(36)].join('_');

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? filesUnder(path) : [path];
  });
}

describe('wiki writes with a credential and the masking switch', () => {
  let root: string;
  let originalCwd: string;
  const saved: Record<string, string | undefined> = {};
  const NAMES = ['OMC_REDACT_TOOL_OUTPUT', 'OMC_WIKI_HISTORY', 'OMC_STATE_DIR'];

  beforeEach(() => {
    originalCwd = process.cwd();
    for (const name of NAMES) saved[name] = process.env[name];
    delete process.env.OMC_STATE_DIR;
    process.env.OMC_REDACT_TOOL_OUTPUT = '1';
    process.env.OMC_WIKI_HISTORY = '1';
    root = realpathSync(mkdtempSync(join(tmpdir(), 'omc-wiki-credential-')));
    execFileSync('git', ['init', '-q'], { cwd: root });
    process.chdir(root);
    clearWorktreeCache();
  });

  afterEach(() => {
    process.chdir(originalCwd);
    clearWorktreeCache();
    for (const name of NAMES) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    rmSync(root, { recursive: true, force: true });
  });

  const QUICK = 'Quick note';
  const quickFile = () => join(root, '.omc', 'wiki', resolvePageFilename(root, QUICK));

  it('wiki_add refuses a credential in a tag and writes no page', async () => {
    const result = await wikiAddTool.handler({ title: QUICK, content: 'Notes.', tags: [TOKEN], workingDirectory: root });

    expect(result.isError).toBe(true);
    expect(existsSync(quickFile())).toBe(false);
  });

  it('wiki_add refuses a credential in an alias and writes no page', async () => {
    const result = await wikiAddIndexTool.handler({ title: QUICK, content: 'Notes.', aliases: [TOKEN], workingDirectory: root });

    expect(result.isError).toBe(true);
    expect(existsSync(quickFile())).toBe(false);
  });

  it('wiki_add keeps a tag with a credential as given when the masking switch is off', async () => {
    delete process.env.OMC_REDACT_TOOL_OUTPUT;

    const result = await wikiAddTool.handler({ title: QUICK, content: 'Notes.', tags: [TOKEN], workingDirectory: root });

    expect(result.isError).toBeUndefined();
    expect(readFileSync(quickFile(), 'utf-8')).toContain(TOKEN);
  });

  it('wiki_lifecycle correct refuses a credential in a tag and writes no replacement', async () => {
    await wikiAddTool.handler({ title: TITLE, content: 'Original text.', workingDirectory: root });

    const result = await wikiLifecycleTool.handler({
      action: 'correct',
      page: resolvePageFilename(root, TITLE),
      title: 'Retry policy v2',
      content: 'Fresh text.',
      tags: [TOKEN],
      expectedRevision: 1,
      requestId: 'fix-credential-tag',
      reason: 'rewrite',
      workingDirectory: root,
    });

    expect(result.isError).toBe(true);
    expect(existsSync(join(root, '.omc', 'wiki', resolvePageFilename(root, 'Retry policy v2')))).toBe(false);
  });

  it('wiki_lifecycle correct keeps no credential from the content or the reason in the files', async () => {
    await wikiAddTool.handler({ title: TITLE, content: 'Original text.', workingDirectory: root });

    const result = await wikiLifecycleTool.handler({
      action: 'correct',
      page: resolvePageFilename(root, TITLE),
      title: 'Retry policy v2',
      content: `Use ${TOKEN} for the deploy.`,
      expectedRevision: 1,
      requestId: 'fix-credential-content',
      reason: `rewrite after ${TOKEN}`,
      workingDirectory: root,
    });

    expect(result.isError).toBeUndefined();
    const stored = filesUnder(join(root, '.omc'));
    expect(stored.length).toBeGreaterThan(0);
    for (const file of stored) expect(readFileSync(file, 'utf-8'), file).not.toContain(TOKEN);
  });
});

// An ingest that replaces an unreadable list of an existing page names that list in a Warning line of its reply.
describe('wiki_ingest reply for an unreadable list it replaces', () => {
  let root: string;
  let originalCwd: string;
  let originalOmcStateDir: string | undefined;

  beforeEach(() => {
    originalCwd = process.cwd();
    originalOmcStateDir = process.env.OMC_STATE_DIR;
    delete process.env.OMC_STATE_DIR;
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-wiki-reply-')));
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

  it('prints the replaced tags list as a Warning line, and no Relations line', async () => {
    const ingest = (content: string) => wikiIngestTool.handler({
      title: TITLE,
      content,
      tags: ['x'],
      category: 'reference',
      workingDirectory: root,
    });
    await ingest('First fact.');
    const file = join(root, '.omc', 'wiki', resolvePageFilename(root, TITLE));
    writeFileSync(file, readFileSync(file, 'utf-8').replace(/^tags: .*$/m, 'tags:\n  key: value'));

    const result = await ingest('Second fact.');

    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain('\n- Warning: unreadable tags replaced by this ingest');
    expect(result.content[0].text).not.toContain('Relations ignored');
  });
});
