import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join, parse } from 'path';
import { wikiAddIndexTool, wikiAddTool, wikiIngestTool, wikiLifecycleTool } from '../wiki-tools.js';
import { memoryBlacklistTool } from '../memory-guard-tools.js';
import { projectMemoryWriteTool } from '../memory-tools.js';
import { addProjectNote } from './memory-note-fixture.js';
import { notepadWritePriorityTool } from '../notepad-tools.js';
import { createEntry, listEntries } from '../../features/memory/entries.js';
import { globalWikiOf } from '../../features/memory/global.js';
import { blacklistRootOf } from '../../lib/memory-guard/blacklist.js';
import { clearWorktreeCache, getProjectOmcDir, getWorktreeProjectMemoryPath } from '../../lib/worktree-paths.js';

const GUARD_ENV = ['OMC_MEMORY_GUARD', 'OMC_MEMORY', 'OMC_WIKI_HISTORY', 'OMC_HOME', 'HOME', 'USERPROFILE'] as const;
const SECRET_TEXT = 'Set api_key=abc for the deploy';

describe('memory_blacklist', () => {
  let root: string;
  let originalCwd: string;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const name of GUARD_ENV) saved[name] = process.env[name];
    process.env.OMC_MEMORY_GUARD = '1';
    delete process.env.OMC_WIKI_HISTORY;
    originalCwd = process.cwd();
    root = realpathSync(mkdtempSync(join(tmpdir(), 'memory-blacklist-')));
    execFileSync('git', ['init', '-q'], { cwd: root });
    process.chdir(root);
    clearWorktreeCache();
  });

  afterEach(() => {
    process.chdir(originalCwd);
    clearWorktreeCache();
    for (const name of GUARD_ENV) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    rmSync(root, { recursive: true, force: true });
  });

  const add = (pattern: string, kind: 'substring' | 'regex' = 'substring', extra = {}) =>
    memoryBlacklistTool.handler({ action: 'add', pattern, kind, workingDirectory: root, ...extra });
  const wikiFile = (filename: string) => join(root, '.omc', 'wiki', filename);
  const writeMemory = () => {
    const path = getWorktreeProjectMemoryPath(root);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ version: '1.0.0', lastScanned: Date.now(), projectRoot: root }));
  };
  const savedMemory = () => JSON.parse(readFileSync(getWorktreeProjectMemoryPath(root), 'utf-8'));

  it('refuses a wiki page whose text matches a substring entry and writes no page', async () => {
    const added = await add('api_key=');
    expect(added.isError).toBeUndefined();
    const id = /bl-[0-9a-f]{8}/.exec(added.content[0].text)?.[0];
    expect(id).toBeDefined();

    const result = await wikiAddTool.handler({ title: 'Deploy', content: SECRET_TEXT, workingDirectory: root });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain(`BLACKLISTED:${id}`);
    expect(existsSync(wikiFile('deploy.md'))).toBe(false);
  });

  it('matches a substring entry without regard to case', async () => {
    await add('API_KEY=');

    const result = await wikiAddTool.handler({ title: 'Deploy', content: SECRET_TEXT, workingDirectory: root });

    expect(result.content[0].text).toContain('BLACKLISTED:');
  });

  it('refuses a project note with the blacklisted text and saves nothing', async () => {
    await add('api_key=');
    writeMemory();

    const result = await addProjectNote(root, 'deploy', SECRET_TEXT);

    expect(result.content[0].text).toContain('BLACKLISTED:');
    expect(savedMemory().customNotes ?? []).toEqual([]);
  });

  it('refuses a whole project memory write that carries the blacklisted note', async () => {
    await add('api_key=');
    writeMemory();

    const result = await projectMemoryWriteTool.handler({
      memory: {
        version: '1.0.0',
        projectRoot: root,
        customNotes: [{ timestamp: Date.now(), source: 'manual', category: 'deploy', content: SECRET_TEXT }],
      },
      workingDirectory: root,
    });

    expect(result.content[0].text).toContain('BLACKLISTED:');
    expect(savedMemory().customNotes ?? []).toEqual([]);
  });

  it('refuses a priority notepad write with the blacklisted text', async () => {
    await add('api_key=');

    const result = await notepadWritePriorityTool.handler({ content: SECRET_TEXT, workingDirectory: root });

    expect(result.content[0].text).toContain('BLACKLISTED:');
    expect(result.content[0].text).not.toContain('Successfully wrote');
  });

  it('refuses a restore that would bring the blacklisted text back (lifecycle undo)', async () => {
    process.env.OMC_WIKI_HISTORY = '1';
    await wikiAddTool.handler({ title: 'Plan', content: 'Original token secret-token here', workingDirectory: root });
    await add('secret-token');
    await wikiLifecycleTool.handler({
      action: 'correct',
      page: 'plan',
      title: 'Plan v2',
      content: 'Fresh text',
      expectedRevision: 1,
      requestId: 'fix-1',
      reason: 'rewrite',
      workingDirectory: root,
    });

    const undo = await wikiLifecycleTool.handler({
      action: 'undo',
      target: 'fix-1',
      requestId: 'undo-1',
      reason: 'revert',
      workingDirectory: root,
    });

    expect(undo.isError).toBe(true);
    expect(undo.content[0].text).toContain('BLACKLISTED:');
    expect(readFileSync(wikiFile('plan.md'), 'utf-8')).toContain('secret-token');
  });

  it('refuses a regex that can run in exponential time', async () => {
    const result = await add('(a+)+$', 'regex');

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('unsafe');
  });

  it('refuses a regex longer than 256 characters', async () => {
    const result = await add('a'.repeat(257), 'regex');

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('longer than 256');
  });

  it('sweeps the stored pages that match when sweep is set', async () => {
    await wikiAddTool.handler({ title: 'Deploy', content: SECRET_TEXT, workingDirectory: root });
    expect(existsSync(wikiFile('deploy.md'))).toBe(true);

    const result = await add('api_key=', 'substring', { sweep: true });

    expect(result.content[0].text).toContain('wiki:deploy');
    expect(existsSync(wikiFile('deploy.md'))).toBe(false);
  });

  it('removes an entry by id so the same text is written again', async () => {
    const added = await add('api_key=');
    const id = /bl-[0-9a-f]{8}/.exec(added.content[0].text)?.[0] ?? '';

    const listed = await memoryBlacklistTool.handler({ action: 'list', workingDirectory: root });
    expect(listed.content[0].text).toContain(id);

    const removed = await memoryBlacklistTool.handler({ action: 'remove', id, workingDirectory: root });
    expect(removed.content[0].text).toContain(`Removed ${id}`);

    const result = await wikiAddTool.handler({ title: 'Deploy', content: SECRET_TEXT, workingDirectory: root });
    expect(result.isError).toBeUndefined();
    expect(existsSync(wikiFile('deploy.md'))).toBe(true);
  });

  it('refuses a write with two items that share a timestamp, so each of them is judged', async () => {
    await add('api_key=');
    writeMemory();

    const result = await projectMemoryWriteTool.handler({
      memory: {
        version: '1.0.0',
        projectRoot: root,
        customNotes: [
          { timestamp: 1, source: 'manual', category: 'deploy', content: 'ok' },
          { timestamp: 1, source: 'manual', category: 'deploy', content: SECRET_TEXT },
        ],
      },
      workingDirectory: root,
    });

    // The refusal is the duplicate-id one: the write is stopped before any item is settled, and nothing is saved.
    expect(result.content[0].text).toContain('share the id');
    expect(savedMemory().customNotes ?? []).toEqual([]);
  });

  it('refuses the duplicate-timestamp write in either order, with the secret note first too', async () => {
    await add('api_key=');
    writeMemory();

    const result = await projectMemoryWriteTool.handler({
      memory: {
        version: '1.0.0',
        projectRoot: root,
        customNotes: [
          { timestamp: 2, source: 'manual', category: 'deploy', content: SECRET_TEXT },
          { timestamp: 2, source: 'manual', category: 'deploy', content: 'ok' },
        ],
      },
      workingDirectory: root,
    });

    expect(result.content[0].text).toContain('share the id');
    expect(savedMemory().customNotes ?? []).toEqual([]);
  });

  it('refuses a directory of another repository, and its sweep does not touch this repository', async () => {
    await wikiAddTool.handler({ title: 'Deploy', content: SECRET_TEXT, workingDirectory: root });
    const other = realpathSync(mkdtempSync(join(tmpdir(), 'memory-blacklist-other-')));
    try {
      execFileSync('git', ['init', '-q'], { cwd: other });

      const result = await add('api_key=', 'substring', { sweep: true, workingDirectory: other });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('belongs to a different repository');
      expect(existsSync(wikiFile('deploy.md'))).toBe(true);
      const listed = await memoryBlacklistTool.handler({ action: 'list', workingDirectory: root });
      expect(listed.content[0].text).toBe('No blacklist entries.');
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it('refuses a wiki page whose tags carry the blacklisted text and writes no page', async () => {
    const added = await add('api_key=');
    const id = /bl-[0-9a-f]{8}/.exec(added.content[0].text)?.[0];

    const result = await wikiAddTool.handler({ title: 'Deploy', content: 'Harmless text.', tags: ['api_key=abc'], workingDirectory: root });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain(`BLACKLISTED:${id}`);
    expect(existsSync(wikiFile('deploy.md'))).toBe(false);
  });

  it('refuses a wiki page whose alias or source carries the blacklisted text', async () => {
    await add('api_key=');

    const alias = await wikiAddIndexTool.handler({ title: 'Deploy', content: 'Harmless text.', aliases: ['api_key=abc'], workingDirectory: root });
    const source = await wikiIngestTool.handler({
      title: 'Deploy notes', content: 'Harmless text.', tags: ['deploy'], category: 'reference', sources: ['api_key=abc'], workingDirectory: root,
    });

    expect(alias.isError).toBe(true);
    expect(alias.content[0].text).toContain('BLACKLISTED:');
    expect(source.isError).toBe(true);
    expect(source.content[0].text).toContain('BLACKLISTED:');
    expect(existsSync(wikiFile('deploy.md'))).toBe(false);
    expect(existsSync(wikiFile('deploy-notes.md'))).toBe(false);
  });

  it('refuses a version or a script name that matches an entry, as text the caller wrote', async () => {
    await add('1.0');
    const version = await projectMemoryWriteTool.handler({
      memory: { version: '1.0.0', projectRoot: root, lastScanned: Date.now(), customNotes: [] },
      workingDirectory: root,
    });
    expect(version.content[0].text).toContain('BLACKLISTED:');
    expect(existsSync(getWorktreeProjectMemoryPath(root))).toBe(false);

    await add('test');
    const scripts = await projectMemoryWriteTool.handler({
      memory: {
        version: '2.0.0',
        projectRoot: root,
        lastScanned: Date.now(),
        build: { buildCommand: null, testCommand: null, lintCommand: null, devCommand: null, scripts: { test: 'vitest run' } },
        customNotes: [],
      },
      workingDirectory: root,
    });
    expect(scripts.content[0].text).toContain('BLACKLISTED:');
    expect(scripts.content[0].text).toContain('build.scripts.test');
  });

  it('refuses a regex entry that can take exponential time, and adds no entry', async () => {
    const refused = await add('(a+)+$', 'regex');
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain('regex pattern is unsafe');
    const listed = await memoryBlacklistTool.handler({ action: 'list', workingDirectory: root });
    expect(listed.content[0].text).toBe('No blacklist entries.');
  });

  it('accepts a regex entry that safe-regex passes', async () => {
    const added = await add('api_key=\\d+', 'regex');
    expect(added.isError).toBeUndefined();
  });

  it('the blacklist module does not import safe-regex, so the hook loads it without node_modules; the tool module imports it', () => {
    const source = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf-8');
    expect(source('../../lib/memory-guard/blacklist.ts')).not.toMatch(/['"]safe-regex['"]/);
    expect(source('../memory-guard-tools.ts')).toMatch(/^import safeRegex from ['"]safe-regex['"];$/m);
  });

  it('refuses a note source, text or key that matches an entry', async () => {
    await add('manual');

    const sourceOnly = await projectMemoryWriteTool.handler({
      memory: {
        version: '1.0.0',
        projectRoot: root,
        lastScanned: Date.now(),
        customNotes: [{ timestamp: 1, source: 'manual', category: 'deploy', content: 'ok' }],
      },
      workingDirectory: root,
    });
    expect(sourceOnly.content[0].text).toContain('BLACKLISTED:');

    const keyWritten = await projectMemoryWriteTool.handler({
      memory: {
        version: '1.0.0',
        projectRoot: root,
        lastScanned: Date.now(),
        customNotes: [{ timestamp: 2, source: 'learned', category: 'deploy', content: 'ok', manual_flag: true }],
      },
      workingDirectory: root,
    });
    expect(keyWritten.content[0].text).toContain('BLACKLISTED:');
  });

  it('does not refuse a schema key name that matches an entry', async () => {
    await add('customNotes');
    const result = await projectMemoryWriteTool.handler({
      memory: { version: '1.0.0', projectRoot: root, lastScanned: Date.now(), customNotes: [] },
      workingDirectory: root,
    });
    expect(result.content[0].text).not.toContain('BLACKLISTED');
  });

  it('refuses a directory map and a hot path whose text matches an entry', async () => {
    await add('api_key=');
    const directoryMap = await projectMemoryWriteTool.handler({
      memory: {
        version: '1.0.0',
        projectRoot: root,
        lastScanned: Date.now(),
        directoryMap: { src: { path: 'src', purpose: 'api_key=abc', fileCount: 1, lastAccessed: 1, keyFiles: [] } },
        customNotes: [],
      },
      workingDirectory: root,
    });
    expect(directoryMap.content[0].text).toContain('BLACKLISTED:');
    const hotPaths = await projectMemoryWriteTool.handler({
      memory: {
        version: '1.0.0',
        projectRoot: root,
        lastScanned: Date.now(),
        hotPaths: [{ path: 'api_key=abc', accessCount: 1, lastAccessed: 1, type: 'file' }],
        customNotes: [],
      },
      workingDirectory: root,
    });
    expect(hotPaths.content[0].text).toContain('BLACKLISTED:');
  });

  it('does not refuse a text the stored memory already holds at the same path, but refuses new text there', async () => {
    await add('manual');
    const path = getWorktreeProjectMemoryPath(root);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({
      version: '1.0.0',
      lastScanned: Date.now(),
      projectRoot: root,
      customNotes: [{ timestamp: 1, source: 'manual', category: 'deploy', content: 'Keep this note.' }],
    }));

    const kept = await projectMemoryWriteTool.handler({
      memory: {
        version: '1.0.0',
        projectRoot: root,
        lastScanned: Date.now(),
        customNotes: [
          { timestamp: 1, source: 'manual', category: 'deploy', content: 'Keep this note.' },
          { timestamp: 2, source: 'learned', category: 'deploy', content: 'Another note.' },
        ],
      },
      workingDirectory: root,
    });
    expect(kept.content[0].text).not.toContain('BLACKLISTED');

    const changed = await projectMemoryWriteTool.handler({
      memory: {
        version: '1.0.0',
        projectRoot: root,
        lastScanned: Date.now(),
        customNotes: [{ timestamp: 1, source: 'manual', category: 'deploy', content: 'Changed to manual text.' }],
      },
      workingDirectory: root,
    });
    expect(changed.content[0].text).toContain('BLACKLISTED:');
  });

  it('sweeps the stored notes and directives that match, and keeps the others', async () => {
    const path = getWorktreeProjectMemoryPath(root);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({
      version: '1.0.0',
      lastScanned: Date.now(),
      projectRoot: root,
      customNotes: [
        { timestamp: 1, source: 'manual', category: 'deploy', content: SECRET_TEXT },
        { timestamp: 2, source: 'manual', category: 'deploy', content: 'Keep this note.' },
      ],
      userDirectives: [{ timestamp: 3, directive: SECRET_TEXT, context: '', source: 'explicit', priority: 'normal' }],
    }));

    const result = await add('api_key=', 'substring', { sweep: true });

    expect(result.content[0].text).toContain('Swept 2 stored items: note:1, directive:3');
    expect(savedMemory().customNotes.map((note: { timestamp: number }) => note.timestamp)).toEqual([2]);
    expect(savedMemory().userDirectives).toEqual([]);
  });

  it('remembers the repository of a directory, so a removed linked worktree still maps to it', async () => {
    execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: root });
    const holder = realpathSync(mkdtempSync(join(tmpdir(), 'memory-blacklist-cache-')));
    const worktree = join(holder, 'linked');
    try {
      execFileSync('git', ['worktree', 'add', '-q', '--detach', worktree], { cwd: root });
      expect(blacklistRootOf(worktree)).toBe(root);

      rmSync(worktree, { recursive: true, force: true });
      expect(blacklistRootOf(worktree)).toBe(root);
    } finally {
      rmSync(holder, { recursive: true, force: true });
    }
  });

  it('does not keep a failed git lookup: a directory that becomes a worktree later maps to the repository', () => {
    execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: root });
    const holder = realpathSync(mkdtempSync(join(tmpdir(), 'memory-blacklist-late-')));
    const worktree = join(holder, 'linked');
    try {
      expect(blacklistRootOf(worktree)).toBe(worktree);
      execFileSync('git', ['worktree', 'add', '-q', '--detach', worktree], { cwd: root });
      expect(blacklistRootOf(worktree)).toBe(root);
    } finally {
      rmSync(holder, { recursive: true, force: true });
    }
  });

  it('keeps one blacklist for the worktrees of a repository', async () => {
    execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: root });
    const holder = realpathSync(mkdtempSync(join(tmpdir(), 'memory-blacklist-linked-')));
    const worktree = join(holder, 'linked');
    try {
      execFileSync('git', ['worktree', 'add', '-q', '--detach', worktree], { cwd: root });

      const added = await add('api_key=', 'substring', { workingDirectory: worktree });
      const id = /bl-[0-9a-f]{8}/.exec(added.content[0].text)?.[0] ?? '';
      expect(id).not.toBe('');

      const listed = await memoryBlacklistTool.handler({ action: 'list', workingDirectory: root });
      expect(listed.content[0].text).toContain(id);
      const result = await wikiAddTool.handler({ title: 'Deploy', content: SECRET_TEXT, workingDirectory: root });
      expect(result.content[0].text).toContain(`BLACKLISTED:${id}`);
      const fromLinked = await wikiAddTool.handler({ title: 'Deploy', content: SECRET_TEXT, workingDirectory: worktree });
      expect(fromLinked.isError).toBe(true);
      expect(fromLinked.content[0].text).toContain(`BLACKLISTED:${id}`);
    } finally {
      rmSync(holder, { recursive: true, force: true });
    }
  });

  describe('with scope global', () => {
    let libraryBase: string;
    let omcHome: string;

    beforeEach(() => {
      libraryBase = realpathSync.native(mkdtempSync(join(tmpdir(), 'memory-blacklist-library-')));
      omcHome = join(libraryBase, 'omc-home');
      process.env.OMC_HOME = omcHome;
    });

    afterEach(() => {
      rmSync(libraryBase, { recursive: true, force: true });
    });

    const addTo = (scope: 'project' | 'global', pattern: string, extra: { sweep?: boolean } = {}) =>
      memoryBlacklistTool.handler({ action: 'add', pattern, kind: 'substring', scope, workingDirectory: root, ...extra });
    const listOf = (scope?: 'global') => memoryBlacklistTool.handler({ action: 'list', scope, workingDirectory: root });
    const removeFrom = (scope: 'project' | 'global', id: string) =>
      memoryBlacklistTool.handler({ action: 'remove', id, scope, workingDirectory: root });
    const idOf = (text: string) => /bl-[0-9a-f]{8}/.exec(text)?.[0] ?? '';

    it('adds to the library list with scope global and leaves the project list empty', async () => {
      const added = await addTo('global', 'library-only phrase');

      expect(added.isError).toBeUndefined();
      expect(added.content[0].text).toContain('in the global library');
      const id = idOf(added.content[0].text);
      expect(id).not.toBe('');
      expect((await listOf('global')).content[0].text).toContain(id);
      expect((await listOf()).content[0].text).toBe('No blacklist entries.');
    });

    it('works on the project list without scope, and with scope project, and leaves the library list alone', async () => {
      const projectAdded = await memoryBlacklistTool.handler({ action: 'add', pattern: 'project-only phrase', kind: 'substring', workingDirectory: root });
      const projectId = idOf(projectAdded.content[0].text);
      expect(projectAdded.content[0].text).not.toContain('global library');
      expect((await listOf('global')).content[0].text).toBe('No blacklist entries in the global library.');

      const libraryAdded = await addTo('global', 'library-only phrase');
      const libraryId = idOf(libraryAdded.content[0].text);
      const projectList = (await listOf()).content[0].text;
      expect(projectList).toContain(projectId);
      expect(projectList).not.toContain(libraryId);
      const libraryList = (await listOf('global')).content[0].text;
      expect(libraryList).toContain(libraryId);
      expect(libraryList).not.toContain(projectId);

      expect((await removeFrom('project', libraryId)).isError).toBe(true);
      expect((await removeFrom('global', projectId)).isError).toBe(true);
      const removed = await removeFrom('global', libraryId);
      expect(removed.content[0].text).toBe(`Removed ${libraryId} in the global library.`);
      expect((await listOf('global')).content[0].text).toBe('No blacklist entries in the global library.');
      expect((await listOf()).content[0].text).toContain(projectId);
    });

    it('names the library list file when the library list refuses a library write', async () => {
      const added = await addTo('global', 'library-only phrase');
      const id = idOf(added.content[0].text);

      let message = '';
      try {
        createEntry(globalWikiOf(root), { title: 'Notes', body: 'The library-only phrase holds.' });
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toBe(`BLACKLISTED:${id} in ${join(omcHome, 'global-memory', 'blacklist.json')}`);
    });

    it('sweeps the matching library pages with scope global and keeps the project pages', async () => {
      await wikiAddTool.handler({ title: 'Deploy', content: SECRET_TEXT, workingDirectory: root });
      const libraryPage = createEntry(globalWikiOf(root), { title: 'Library deploy', body: SECRET_TEXT });
      expect(listEntries(globalWikiOf(root)).map(entry => entry.id)).toEqual([libraryPage.id]);

      const result = await addTo('global', 'api_key=', { sweep: true });

      expect(result.isError).toBeUndefined();
      expect(result.content[0].text).toContain('Swept 1 stored items in the global library');
      expect(listEntries(globalWikiOf(root)).map(entry => entry.id)).toEqual([]);
      expect(existsSync(wikiFile('deploy.md'))).toBe(true);
    });

    describe('from the home directory', () => {
      let home: string;
      let project: string;
      let linkBase: string;

      beforeEach(() => {
        home = realpathSync.native(mkdtempSync(join(tmpdir(), 'memory-blacklist-home-')));
        process.env.HOME = home;
        process.env.USERPROFILE = home;
        process.env.OMC_MEMORY = '1';
        project = join(home, 'project');
        mkdirSync(project);
        linkBase = realpathSync.native(mkdtempSync(join(tmpdir(), 'memory-blacklist-link-')));
        process.chdir(home);
      });

      afterEach(() => {
        process.chdir(root);
        rmSync(home, { recursive: true, force: true });
        rmSync(linkBase, { recursive: true, force: true });
      });

      const addFromHome = (pattern: string, extra: { sweep?: boolean } = {}) =>
        memoryBlacklistTool.handler({ action: 'add', pattern, kind: 'substring', scope: 'global', workingDirectory: home, ...extra });
      const listFromHome = () => memoryBlacklistTool.handler({ action: 'list', scope: 'global', workingDirectory: home });
      const listFromFolder = () => memoryBlacklistTool.handler({ action: 'list', scope: 'global', workingDirectory: project });
      const removeFromHome = (id: string) => memoryBlacklistTool.handler({ action: 'remove', id, scope: 'global', workingDirectory: home });

      it('adds an entry from the home directory that blocks a library write from a project', async () => {
        const added = await addFromHome('home-only phrase');
        expect(added.isError).toBeUndefined();
        const id = idOf(added.content[0].text);
        expect(id).not.toBe('');
        expect(existsSync(getProjectOmcDir(home))).toBe(false);

        expect(() => createEntry(globalWikiOf(project), { title: 'Notes', body: 'The home-only phrase holds.' })).toThrow(`BLACKLISTED:${id}`);
      });

      it('lists and removes the library entry from the home directory and from a folder in it alike', async () => {
        const added = await addFromHome('home-only phrase');
        const id = idOf(added.content[0].text);

        expect((await listFromHome()).content[0].text).toContain(id);
        expect((await listFromFolder()).content[0].text).toContain(id);

        const removed = await removeFromHome(id);
        expect(removed.content[0].text).toBe(`Removed ${id} in the global library.`);
        expect((await listFromFolder()).content[0].text).toBe('No blacklist entries in the global library.');
        expect(() => createEntry(globalWikiOf(project), { title: 'Notes', body: 'The home-only phrase holds.' })).not.toThrow();
      });

      it('sweeps only the library pages from the home directory and keeps the project pages', async () => {
        await wikiAddTool.handler({ title: 'Deploy', content: SECRET_TEXT, workingDirectory: project });
        createEntry(globalWikiOf(home), { title: 'Home deploy', body: SECRET_TEXT });
        expect(listEntries(globalWikiOf(home))).toHaveLength(1);

        const result = await addFromHome('api_key=', { sweep: true });

        expect(result.isError).toBeUndefined();
        expect(result.content[0].text).toContain('Swept 1 stored items in the global library');
        expect(listEntries(globalWikiOf(home))).toEqual([]);
        expect(existsSync(join(project, '.omc', 'wiki', 'deploy.md'))).toBe(true);
        expect(existsSync(getProjectOmcDir(home))).toBe(false);
      });

      it('refuses a project-scope entry from the home directory and writes nothing there', async () => {
        const result = await memoryBlacklistTool.handler({
          action: 'add',
          pattern: 'home-project phrase',
          kind: 'substring',
          scope: 'project',
          workingDirectory: home,
        });

        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain('Memory location refused');
        expect(existsSync(getProjectOmcDir(home))).toBe(false);
      });

      it('lists the library entry from the filesystem root', async () => {
        const added = await addFromHome('root phrase');
        const id = idOf(added.content[0].text);

        const listed = await memoryBlacklistTool.handler({ action: 'list', scope: 'global', workingDirectory: parse(home).root });

        expect(listed.isError).toBeUndefined();
        expect(listed.content[0].text).toContain(id);
      });

      it('lists the library entry from a link to the home directory', async () => {
        const added = await addFromHome('link phrase');
        const id = idOf(added.content[0].text);
        const link = join(linkBase, 'home-link');
        symlinkSync(home, link, 'junction');

        const listed = await memoryBlacklistTool.handler({ action: 'list', scope: 'global', workingDirectory: link });

        expect(listed.isError).toBeUndefined();
        expect(listed.content[0].text).toContain(id);
      });

      it('refuses a repository inside the home directory for the library scope too', async () => {
        const foreign = join(home, 'foreign');
        mkdirSync(foreign);
        execFileSync('git', ['init', '-q'], { cwd: foreign });

        const result = await memoryBlacklistTool.handler({
          action: 'add',
          pattern: 'foreign phrase',
          kind: 'substring',
          scope: 'global',
          workingDirectory: foreign,
        });

        expect(result.isError).toBe(true);
        expect((await listFromHome()).content[0].text).toBe('No blacklist entries in the global library.');
      });
    });

    describe('from a project with the home directory as workingDirectory', () => {
      let home: string;
      let outside: string;

      beforeEach(() => {
        home = realpathSync.native(mkdtempSync(join(tmpdir(), 'memory-blacklist-project-home-')));
        outside = realpathSync.native(mkdtempSync(join(tmpdir(), 'memory-blacklist-outside-')));
        process.env.HOME = home;
        process.env.USERPROFILE = home;
        process.env.OMC_MEMORY = '1';
      });

      afterEach(() => {
        rmSync(home, { recursive: true, force: true });
        rmSync(outside, { recursive: true, force: true });
      });

      it('adds a library entry from the home directory while the session runs in a project', async () => {
        const added = await memoryBlacklistTool.handler({
          action: 'add', pattern: 'home-from-project phrase', kind: 'substring', scope: 'global', workingDirectory: home,
        });

        expect(added.isError).toBeUndefined();
        const id = idOf(added.content[0].text);
        expect(id).not.toBe('');
        expect(existsSync(getProjectOmcDir(home))).toBe(false);
        expect((await listOf('global')).content[0].text).toContain(id);
        expect(() => createEntry(globalWikiOf(root), { title: 'Notes', body: 'The home-from-project phrase holds.' })).toThrow(`BLACKLISTED:${id}`);
      });

      it('accepts a home directory that is its own repository for the library scope only', async () => {
        execFileSync('git', ['init', '-q'], { cwd: home });
        const sub = join(home, 'sub');
        mkdirSync(sub);

        const added = await memoryBlacklistTool.handler({
          action: 'add', pattern: 'home-repo phrase', kind: 'substring', scope: 'global', workingDirectory: home,
        });

        expect(added.isError).toBeUndefined();
        const id = idOf(added.content[0].text);
        expect(id).not.toBe('');
        expect(existsSync(getProjectOmcDir(home))).toBe(false);
        expect((await listOf('global')).content[0].text).toContain(id);

        const projectAdd = await memoryBlacklistTool.handler({
          action: 'add', pattern: 'home-repo project phrase', kind: 'substring', scope: 'project', workingDirectory: home,
        });
        expect(projectAdd.isError).toBe(true);
        expect(projectAdd.content[0].text).toContain('belongs to a different repository');

        const subAdd = await memoryBlacklistTool.handler({
          action: 'add', pattern: 'home-sub phrase', kind: 'substring', scope: 'global', workingDirectory: sub,
        });
        expect(subAdd.isError).toBe(true);
        expect(subAdd.content[0].text).toContain('belongs to a different repository');
      });

      it('refuses a project-scope entry with the home directory as workingDirectory and writes nothing', async () => {
        const result = await memoryBlacklistTool.handler({
          action: 'add', pattern: 'home-project phrase', kind: 'substring', scope: 'project', workingDirectory: home,
        });

        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain('is outside the trusted worktree root');
        expect(existsSync(getProjectOmcDir(home))).toBe(false);
        expect((await listOf()).content[0].text).toBe('No blacklist entries.');
      });

      it('refuses another directory outside the trusted root in both scopes', async () => {
        for (const scope of ['project', 'global'] as const) {
          const result = await memoryBlacklistTool.handler({
            action: 'add', pattern: 'outside phrase', kind: 'substring', scope, workingDirectory: outside,
          });
          expect(result.isError).toBe(true);
          expect(result.content[0].text).toContain('is outside the trusted worktree root');
        }
        expect(existsSync(getProjectOmcDir(outside))).toBe(false);
        expect((await listOf('global')).content[0].text).toBe('No blacklist entries in the global library.');
        expect((await listOf()).content[0].text).toBe('No blacklist entries.');
      });

      it('refuses the home directory for the library scope without OMC_MEMORY=1', async () => {
        delete process.env.OMC_MEMORY;

        const result = await memoryBlacklistTool.handler({
          action: 'add', pattern: 'home-project phrase', kind: 'substring', scope: 'global', workingDirectory: home,
        });

        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain('is outside the trusted worktree root');
        expect((await listOf('global')).content[0].text).toBe('No blacklist entries in the global library.');
      });
    });
  });
});
