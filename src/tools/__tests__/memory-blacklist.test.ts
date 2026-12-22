import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { wikiAddTool, wikiLifecycleTool } from '../wiki-tools.js';
import { memoryBlacklistTool } from '../memory-guard-tools.js';
import { projectMemoryAddNoteTool, projectMemoryWriteTool } from '../memory-tools.js';
import { notepadWritePriorityTool } from '../notepad-tools.js';
import { clearWorktreeCache, getWorktreeProjectMemoryPath } from '../../lib/worktree-paths.js';

const GUARD_ENV = ['OMC_MEMORY_GUARD', 'OMC_WIKI_HISTORY'] as const;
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

    const result = await projectMemoryAddNoteTool.handler({ category: 'deploy', content: SECRET_TEXT, workingDirectory: root });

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
    } finally {
      rmSync(holder, { recursive: true, force: true });
    }
  });
});
