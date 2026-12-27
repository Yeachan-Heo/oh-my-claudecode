import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { wikiAddTool, wikiDeleteTool, wikiReadTool } from '../wiki-tools.js';
import { clearWorktreeCache } from '../../lib/worktree-paths.js';

const EXPIRY = 'JWT 만료 정책';
const ROTATION = 'JWT 서명 키 교체';

describe('wiki tools with titles that mix ASCII and other letters', () => {
  let root: string;
  let originalCwd: string;
  let originalOmcStateDir: string | undefined;

  beforeEach(() => {
    originalCwd = process.cwd();
    originalOmcStateDir = process.env.OMC_STATE_DIR;
    delete process.env.OMC_STATE_DIR;
    root = realpathSync(mkdtempSync(join(tmpdir(), 'wiki-tools-mixed-')));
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

  const wikiPath = (filename: string) => join(root, '.omc', 'wiki', filename);
  const pages = () => readdirSync(join(root, '.omc', 'wiki'))
    .filter(f => f.endsWith('.md') && f !== 'index.md' && f !== 'log.md');
  const add = (title: string, content = 'Content.') =>
    wikiAddTool.handler({ title, content, workingDirectory: root });

  /** Add a page, then give it the name it had when only the ASCII part of the title was used. */
  async function addLegacyPage(): Promise<string> {
    await add(EXPIRY, 'Legacy content.');
    renameSync(wikiPath(pages()[0]), wikiPath('jwt.md'));
    return readFileSync(wikiPath('jwt.md'), 'utf-8');
  }

  it('wiki_add creates a second page with the same ASCII part', async () => {
    expect((await add(EXPIRY)).isError).toBeUndefined();
    expect((await add(ROTATION)).isError).toBeUndefined();
    expect(pages()).toHaveLength(2);
  });

  it('wiki_add still refuses a title saved under its legacy name', async () => {
    const before = await addLegacyPage();

    const result = await add(EXPIRY);

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('"jwt.md" already exists');
    expect(pages()).toEqual(['jwt.md']);
    expect(readFileSync(wikiPath('jwt.md'), 'utf-8')).toBe(before);
  });

  it('wiki_read and wiki_delete still take the legacy name, and delete leaves the other page', async () => {
    await addLegacyPage();
    await add(ROTATION);

    const read = await wikiReadTool.handler({ page: 'jwt', workingDirectory: root });
    expect(read.content[0].text).toContain('Legacy content.');

    const deleted = await wikiDeleteTool.handler({ page: 'jwt', workingDirectory: root });
    expect(deleted.isError).toBeUndefined();
    expect(pages()).toHaveLength(1);
    expect(readFileSync(wikiPath(pages()[0]), 'utf-8')).toContain(ROTATION);
  });

  it('wiki_read and wiki_delete take the slug of a page titled Schema', async () => {
    expect((await add('Schema', 'Schema content.')).isError).toBeUndefined();

    const read = await wikiReadTool.handler({ page: 'schema', workingDirectory: root });
    expect(read.isError).toBeUndefined();
    expect(read.content[0].text).toContain('Schema content.');

    const deleted = await wikiDeleteTool.handler({ page: 'schema', workingDirectory: root });
    expect(deleted.isError).toBeUndefined();
    expect(pages()).toEqual([]);
  });

  it('wiki_read shows the current name of a link stored under its legacy name', async () => {
    await add('Source', `See [[${EXPIRY}]].`);
    const [linked] = readFileSync(wikiPath('source.md'), 'utf-8').match(/jwt-[0-9a-f]+\.md/)!;
    writeFileSync(wikiPath('source.md'), readFileSync(wikiPath('source.md'), 'utf-8').replace(linked, 'jwt.md'));
    const links = async () => {
      const result = await wikiReadTool.handler({ page: 'source', workingDirectory: root });
      return result.content[0].text.match(/\*\*Links:\*\* (.*)/)?.[1];
    };

    expect(await links()).toBe('jwt.md');
    await add(EXPIRY);
    expect(await links()).toBe(linked);
  });
});
