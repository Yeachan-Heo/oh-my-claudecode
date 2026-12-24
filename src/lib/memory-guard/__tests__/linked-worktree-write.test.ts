import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { wikiAddTool } from '../../../tools/wiki-tools.js';
import { projectMemoryAddNoteTool } from '../../../tools/memory-tools.js';
import { notepadWritePriorityTool } from '../../../tools/notepad-tools.js';
import { readPage } from '../../../hooks/wiki/storage.js';
import { clearWorktreeCache, getWorktreeProjectMemoryPath } from '../../worktree-paths.js';
import { isAllowedPair, openConflicts, resolveConflict } from '../conflicts.js';

const FRIDAY = 'Deploy runs every week on friday at noon in production.';
const THURSDAY = 'Deploy runs every week on thursday at noon in production.';
const GUARD_ENV = ['OMC_MEMORY_GUARD', 'OMC_MEMORY_CONFLICT_POLICY', 'OMC_WIKI_HISTORY'] as const;

interface StoredNote {
  content: string;
  conflicted?: boolean;
}

function textOf(reply: { content: Array<{ type: string; text?: string }> }): string {
  return reply.content.map(part => part.text ?? '').join('\n');
}

// The session runs in the main worktree; the note and the wiki page are written with workingDirectory = the linked worktree.
describe('memory guard writes from a linked worktree', () => {
  let parent: string;
  let main: string;
  let linked: string;
  let savedCwd: string;
  let savedEnv: Array<[string, string | undefined]>;

  beforeEach(() => {
    savedCwd = process.cwd();
    savedEnv = GUARD_ENV.map(name => [name, process.env[name]] as const);
    parent = realpathSync(mkdtempSync(join(tmpdir(), 'memory-guard-linked-')));
    main = join(parent, 'main');
    linked = join(parent, 'feature');
    mkdirSync(main);
    execFileSync('git', ['init', '-q'], { cwd: main });
    execFileSync('git', ['-c', 'user.email=guard@example.com', '-c', 'user.name=guard', 'commit', '--allow-empty', '-q', '-m', 'init'], { cwd: main });
    execFileSync('git', ['worktree', 'add', '-q', '-b', 'feature', linked], { cwd: main });
    const memoryPath = getWorktreeProjectMemoryPath(main);
    mkdirSync(dirname(memoryPath), { recursive: true });
    writeFileSync(memoryPath, JSON.stringify({ version: '1.0.0', lastScanned: Date.now(), projectRoot: main, customNotes: [] }));
    process.chdir(main);
    clearWorktreeCache();
    process.env.OMC_MEMORY_GUARD = '1';
    delete process.env.OMC_WIKI_HISTORY;
  });

  afterEach(() => {
    process.chdir(savedCwd);
    for (const [name, value] of savedEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    clearWorktreeCache();
    rmSync(parent, { recursive: true, force: true });
  });

  const storedNotes = (): StoredNote[] =>
    JSON.parse(readFileSync(getWorktreeProjectMemoryPath(main), 'utf-8')).customNotes ?? [];

  // The category matches the wiki page's default category ('reference'): verdict.ts selectCandidates compares only candidates that share a tag or the category.
  const addNote = () => projectMemoryAddNoteTool.handler({ category: 'reference', content: FRIDAY, workingDirectory: linked });
  const addWikiPage = () => wikiAddTool.handler({
    title: 'Deploy schedule',
    content: THURSDAY,
    tags: [],
    category: 'reference',
    workingDirectory: linked,
  });

  it('flags the note and the wiki page when the wiki write conflicts with the note', async () => {
    process.env.OMC_MEMORY_CONFLICT_POLICY = 'manual_review';
    await addNote();

    const reply = await addWikiPage();

    expect(textOf(reply)).toContain('Memory guard: conflict');
    expect(storedNotes().find(note => note.content === FRIDAY)?.conflicted).toBe(true);
    expect(readPage(linked, 'deploy-schedule.md')?.frontmatter.conflicted).toBe(true);
  });

  it('an allowed pair given from the linked worktree is allowed for the main worktree', async () => {
    process.env.OMC_MEMORY_CONFLICT_POLICY = 'manual_review';
    await addNote();
    await addWikiPage();
    const [conflict] = openConflicts(linked, main);
    expect(conflict).toBeDefined();

    await resolveConflict(linked, { id: conflict.a, other: conflict.b, resolution: 'allow' }, main);

    expect(isAllowedPair(main, FRIDAY, THURSDAY)).toBe(true);
  });

  it('under newest_wins removes the older note when the wiki write is the newer side', async () => {
    process.env.OMC_MEMORY_CONFLICT_POLICY = 'newest_wins';
    await addNote();

    const reply = await addWikiPage();

    expect(textOf(reply)).toContain('newest_wins replaced the older side');
    expect(storedNotes().some(note => note.content === FRIDAY)).toBe(false);
  });

  it('judges a note against the wiki page of the linked worktree and flags that page', async () => {
    process.env.OMC_MEMORY_CONFLICT_POLICY = 'manual_review';
    await addWikiPage();

    const reply = await addNote();

    expect(textOf(reply)).toContain('Memory guard: conflict with wiki:deploy-schedule');
    expect(storedNotes().find(note => note.content === FRIDAY)?.conflicted).toBe(true);
    expect(readPage(linked, 'deploy-schedule.md')?.frontmatter.conflicted).toBe(true);
  });

  it('judges a notepad write against the wiki page of the linked worktree', async () => {
    process.env.OMC_MEMORY_CONFLICT_POLICY = 'manual_review';
    await addWikiPage();

    const reply = await notepadWritePriorityTool.handler({ content: FRIDAY, workingDirectory: linked });

    expect(textOf(reply)).toContain('Memory guard: conflict with wiki:deploy-schedule');
  });

  it('does not warn about another root when the guard is off', async () => {
    delete process.env.OMC_MEMORY_GUARD;
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await addWikiPage();

      const messages = errors.mock.calls.map(args => String(args[0]));
      expect(messages.filter(message => message.includes('different git worktree root'))).toEqual([]);
    } finally {
      errors.mockRestore();
    }
  });
});
