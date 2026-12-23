import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execSync } from 'child_process';
import { mkdtempSync, realpathSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { wikiAddTool, wikiQueryTool, wikiReadIndexTool } from '../wiki-tools.js';
import { clearWorktreeCache } from '../../lib/worktree-paths.js';
import { saveProjectMemory } from '../../hooks/project-memory/storage.js';

function textOf(result: unknown): string {
  return (result as { content: Array<{ text: string }> }).content.map(item => item.text).join('\n');
}

describe('wiki_query and wiki_read with OMC_MEMORY_INDEX=1', () => {
  let root: string;
  let originalCwd: string;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    originalCwd = process.cwd();
    for (const key of ['OMC_MEMORY_INDEX', 'OMC_MEMORY_SCOPE', 'OMC_STATE_DIR']) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    process.env.OMC_MEMORY_INDEX = '1';
    process.env.OMC_MEMORY_SCOPE = 'project';
    root = realpathSync(mkdtempSync(join(tmpdir(), 'wiki-tools-index-')));
    execSync('git init -q', { cwd: root, stdio: 'pipe' });
    process.chdir(root);
    clearWorktreeCache();
  });

  afterEach(() => {
    process.chdir(originalCwd);
    clearWorktreeCache();
    for (const key of Object.keys(saved)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    rmSync(root, { recursive: true, force: true });
  });

  it('gives each indexed hit an Id line, and wiki_read takes that id', async () => {
    await wikiAddTool.handler({ title: 'deploy', content: 'Deploy with the release script.', workingDirectory: root });

    const query = textOf(await wikiQueryTool.handler({ query: 'deploy', workingDirectory: root }));
    expect(query).toContain('**Id:** wiki:deploy');

    const read = textOf(await wikiReadIndexTool.handler({ id: 'wiki:deploy', workingDirectory: root }));
    expect(read).toContain('Deploy with the release script.');
  });

  it('says how many indexed wiki pages and which scopes it searched when nothing matches', async () => {
    await wikiAddTool.handler({ title: 'deploy', content: 'Deploy with the release script.', workingDirectory: root });

    const text = textOf(await wikiQueryTool.handler({ query: 'zzzqqq', workingDirectory: root }));

    expect(text).toContain('No wiki pages match "zzzqqq".');
    expect(text).toContain('searched 1 indexed wiki page in scopes project');
    expect(text).not.toContain('in .omc/wiki');
  });

  it('counts only the wiki pages it searched when a project note is indexed too', async () => {
    await wikiAddTool.handler({ title: 'deploy', content: 'Deploy with the release script.', workingDirectory: root });
    await saveProjectMemory(root, {
      version: '1.0.0',
      lastScanned: Date.now(),
      projectRoot: root,
      techStack: { languages: [], frameworks: [], packageManager: null, runtime: null },
      build: { buildCommand: null, testCommand: null, lintCommand: null, devCommand: null, scripts: {} },
      conventions: { namingStyle: null, importStyle: null, testPattern: null, fileOrganization: null },
      structure: { isMonorepo: false, workspaces: [], mainDirectories: [], gitBranches: null },
      customNotes: [{ timestamp: 5, source: 'manual', category: 'env', content: 'Use pnpm.' }],
      directoryMap: {},
      hotPaths: [],
      userDirectives: [],
    } as never);

    const text = textOf(await wikiQueryTool.handler({ query: 'zzzqqq', workingDirectory: root }));

    expect(text).toContain('searched 1 indexed wiki page in scopes project');
  });
});
