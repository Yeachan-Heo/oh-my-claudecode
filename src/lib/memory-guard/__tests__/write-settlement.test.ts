import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { guardLine, settleChangedMemoryItems } from '../guard.js';
import { judgeWrite } from '../verdict.js';
import { addBlacklistEntry } from '../blacklist.js';
import { markConflict } from '../items.js';
import { wikiAddTool } from '../../../tools/wiki-tools.js';
import { projectMemoryAddDirectiveTool, projectMemoryAddNoteTool } from '../../../tools/memory-tools.js';
import { memoryBlacklistTool, memoryConflictsTool } from '../../../tools/memory-guard-tools.js';
import { resolveProjectMemoryRoot } from '../../../hooks/project-memory/root.js';
import { loadProjectMemory, saveProjectMemory } from '../../../hooks/project-memory/storage.js';
import { deletePage, readPage } from '../../../hooks/wiki/storage.js';
import { runWikiLifecycle } from '../../../hooks/wiki/lifecycle.js';
import { clearWorktreeCache, getWorktreeProjectMemoryPath, validateWorkingDirectory } from '../../worktree-paths.js';
import type { CustomNote, ProjectMemory } from '../../../hooks/project-memory/types.js';

const THURSDAY = 'Deploy runs every week on thursday at noon in production.';
const FRIDAY = 'Deploy runs every week on friday at noon in production.';
const GUARD_ENV = ['OMC_MEMORY_GUARD', 'OMC_MEMORY_CONFLICT_POLICY', 'OMC_WIKI_HISTORY'] as const;

const note = (timestamp: number, content: string): CustomNote =>
  ({ timestamp, category: 'deploy', content }) as unknown as CustomNote;

const memoryOf = (customNotes: CustomNote[]): ProjectMemory =>
  ({ version: '1.0.0', projectRoot: '', lastScanned: 1, customNotes }) as unknown as ProjectMemory;

/** Sets the guard environment in a fresh git root; the returned stop restores everything. */
function startGuard(policy: string | undefined): { root: string; stop: () => void } {
  const saved = GUARD_ENV.map(name => [name, process.env[name]] as const);
  const originalCwd = process.cwd();
  process.env.OMC_MEMORY_GUARD = '1';
  process.env.OMC_WIKI_HISTORY = '1';
  if (policy === undefined) delete process.env.OMC_MEMORY_CONFLICT_POLICY;
  else process.env.OMC_MEMORY_CONFLICT_POLICY = policy;
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'write-settlement-')));
  execFileSync('git', ['init', '-q'], { cwd: root });
  process.chdir(root);
  clearWorktreeCache();
  return {
    root,
    stop: () => {
      process.chdir(originalCwd);
      clearWorktreeCache();
      for (const [name, value] of saved) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      rmSync(root, { recursive: true, force: true });
    },
  };
}

describe('write settlement under newest_wins', () => {
  let root = '';
  let stop = () => {};
  beforeEach(() => {
    ({ root, stop } = startGuard('newest_wins'));
  });
  afterEach(() => stop());

  it('refuses two conflicting new notes of one write and removes neither', async () => {
    const next = memoryOf([note(1, THURSDAY), note(2, FRIDAY)]);

    await expect(settleChangedMemoryItems(root, root, memoryOf([]), next)).rejects.toThrow('newest_wins');
    expect(next.customNotes).toHaveLength(2);
  });

  it('removes the older note and names it in the reply', async () => {
    const previous = memoryOf([note(1, THURSDAY)]);
    const next = memoryOf([note(1, THURSDAY), note(2, FRIDAY)]);

    const decisions = await settleChangedMemoryItems(root, root, previous, next);

    expect(next.customNotes.map(item => item.timestamp)).toEqual([2]);
    expect(decisions.map(guardLine).join('')).toContain(`newest_wins replaced the older side: note:1 ${JSON.stringify(THURSDAY)}`);
  });

  it('refuses a blacklisted text in a field other than notes and directives', async () => {
    addBlacklistEntry(root, { pattern: 'hunter2', kind: 'substring', reason: 'test' });
    const next = { ...memoryOf([]), conventions: 'the password is hunter2' } as unknown as ProjectMemory;

    await expect(settleChangedMemoryItems(root, root, null, next)).rejects.toThrow('BLACKLISTED:');
  });

  it('matches a blacklisted text that JSON would escape', async () => {
    addBlacklistEntry(root, { pattern: 'say "hi"', kind: 'substring', reason: 'test' });
    const next = { ...memoryOf([]), build: 'run: say "hi" now' } as unknown as ProjectMemory;

    await expect(settleChangedMemoryItems(root, root, null, next)).rejects.toThrow('BLACKLISTED:');
  });

  it('names the key that holds a blacklisted text and the way out', async () => {
    addBlacklistEntry(root, { pattern: 'hunter2', kind: 'substring', reason: 'test' });
    const next = { ...memoryOf([]), conventions: { 'hunter2-key': 'value' } } as unknown as ProjectMemory;

    await expect(settleChangedMemoryItems(root, root, null, next)).rejects.toThrow(
      'in project memory key name conventions.hunter2-key',
    );
  });

  it('does not judge a stored note again when only its key order changed', async () => {
    const previous = memoryOf([note(1, THURSDAY)]);
    const reordered = { content: THURSDAY, category: 'deploy', timestamp: 1 } as unknown as CustomNote;

    const decisions = await settleChangedMemoryItems(root, root, previous, memoryOf([reordered]));

    expect(decisions).toEqual([]);
  });

  it('reads the blacklist from the root project memory writes use, also for a linked worktree', async () => {
    execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: root });
    const holder = realpathSync(mkdtempSync(join(tmpdir(), 'write-settlement-linked-')));
    const worktree = join(holder, 'linked');
    try {
      execFileSync('git', ['worktree', 'add', '-q', '--detach', worktree], { cwd: root });
      await memoryBlacklistTool.handler({ action: 'add', pattern: 'hunter2', reason: 'test', workingDirectory: worktree });
      const memoryRoot = resolveProjectMemoryRoot(validateWorkingDirectory(worktree));

      await expect(settleChangedMemoryItems(memoryRoot, memoryRoot, null, memoryOf([note(1, 'the password is hunter2')])))
        .rejects.toThrow('BLACKLISTED:');
    } finally {
      rmSync(holder, { recursive: true, force: true });
    }
  });

  it('contract on a note pair withdraws the note and keeps the other', async () => {
    // The file is loaded only when its projectRoot is this root (storage.ts), so the fixture names it.
    const memory = { ...memoryOf([note(1, THURSDAY), note(2, FRIDAY)]), projectRoot: root };
    markConflict(memory, 'note:1', 'note:2');
    await saveProjectMemory(root, memory);

    await memoryConflictsTool.handler({ action: 'resolve', id: 'note:1', other: 'note:2', resolution: 'contract', workingDirectory: root });

    expect((await loadProjectMemory(root))?.customNotes.map(item => item.timestamp)).toEqual([2]);
  });

  it('a note never removes a stored directive under newest_wins: both sides are flagged', async () => {
    const directive = { timestamp: 1, directive: THURSDAY, context: '', source: 'explicit', priority: 'normal' } as unknown as ProjectMemory['userDirectives'][number];
    const previous = { ...memoryOf([]), projectRoot: root, userDirectives: [directive] };
    const next = { ...memoryOf([note(2, FRIDAY)]), projectRoot: root, userDirectives: [directive] };

    await settleChangedMemoryItems(root, root, previous, next);

    expect(next.userDirectives.map(item => item.timestamp)).toEqual([1]);
    expect(next.userDirectives[0].conflicted).toBe(true);
    expect(next.customNotes[0].conflicted).toBe(true);
  });
});

describe('newest_wins through the write tools', () => {
  let root = '';
  let stop = () => {};
  beforeEach(() => {
    ({ root, stop } = startGuard('newest_wins'));
    const path = getWorktreeProjectMemoryPath(root);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ version: '1.0.0', lastScanned: Date.now(), projectRoot: root, customNotes: [], userDirectives: [] }));
  });
  afterEach(() => stop());

  const saved = () => JSON.parse(readFileSync(getWorktreeProjectMemoryPath(root), 'utf-8'));
  /** Writes come a few milliseconds apart, so item ids (timestamps) differ. */
  const tick = () => new Promise(done => setTimeout(done, 5));

  it('project_memory_add_note removes the older note of a conflicting pair', async () => {
    await projectMemoryAddNoteTool.handler({ category: 'deploy', content: THURSDAY, workingDirectory: root });
    await tick();
    await projectMemoryAddNoteTool.handler({ category: 'deploy', content: FRIDAY, workingDirectory: root });

    expect(saved().customNotes.map((item: { content: string }) => item.content)).toEqual([FRIDAY]);
  });

  it('project_memory_add_directive removes the older directive of a conflicting pair', async () => {
    await projectMemoryAddDirectiveTool.handler({ directive: THURSDAY, workingDirectory: root });
    await tick();
    await projectMemoryAddDirectiveTool.handler({ directive: FRIDAY, workingDirectory: root });

    expect(saved().userDirectives.map((item: { directive: string }) => item.directive)).toEqual([FRIDAY]);
  });

  it('wiki_add removes the conflicting note of project memory and keeps the new page', async () => {
    await projectMemoryAddNoteTool.handler({ category: 'reference', content: THURSDAY, workingDirectory: root });
    const result = await wikiAddTool.handler({ title: 'Deploy plan', content: FRIDAY, workingDirectory: root });

    expect(result.isError).toBeUndefined();
    expect(saved().customNotes).toEqual([]);
    expect(readPage(root, 'deploy-plan.md')?.frontmatter.lifecycle).toBeUndefined();
  });
});

describe('wiki pages in conflict', () => {
  let root = '';
  let stop = () => {};
  beforeEach(async () => {
    ({ root, stop } = startGuard(undefined));
    await wikiAddTool.handler({ title: 'Deploy schedule', content: THURSDAY, workingDirectory: root });
    await wikiAddTool.handler({ title: 'Deploy plan', content: FRIDAY, workingDirectory: root });
  });
  afterEach(() => stop());

  it('correct refuses a blacklisted text and leaves the page active', () => {
    addBlacklistEntry(root, { pattern: 'hunter2', kind: 'substring', reason: 'test' });

    expect(() => runWikiLifecycle(root, {
      action: 'correct',
      page: 'deploy-plan.md',
      title: 'Deploy plan v2',
      content: 'The password is hunter2.',
      expectedRevision: 1,
      requestId: 'test-correct-blacklisted',
      reason: 'test',
    })).toThrow('BLACKLISTED:');
    expect(readPage(root, 'deploy-plan.md')?.frontmatter.lifecycle).not.toBe('superseded');
  });

  it('revise refuses a blacklisted text and changes nothing', async () => {
    addBlacklistEntry(root, { pattern: 'hunter2', kind: 'substring', reason: 'test' });

    const result = await memoryConflictsTool.handler({
      action: 'resolve',
      id: 'wiki:deploy-plan',
      other: 'wiki:deploy-schedule',
      resolution: 'revise',
      title: 'Deploy plan v2',
      content: 'The password is hunter2.',
      workingDirectory: root,
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('BLACKLISTED:');
    expect(readPage(root, 'deploy-plan.md')?.frontmatter.lifecycle).not.toBe('superseded');
  });

  it('confirm with the other page gone is refused and keeps the flags of the kept page', async () => {
    deletePage(root, 'deploy-schedule.md');

    const result = await memoryConflictsTool.handler({
      action: 'resolve',
      id: 'wiki:deploy-plan',
      other: 'wiki:deploy-schedule',
      resolution: 'confirm',
      workingDirectory: root,
    });

    expect(result.isError).toBe(true);
    expect(readPage(root, 'deploy-plan.md')?.frontmatter.lifecycle).not.toBe('superseded');
    expect(readPage(root, 'deploy-plan.md')?.frontmatter.conflicted).toBe(true);
  });
});

describe('verdicts', () => {
  it('reads a negated contraction as a value change', () => {
    const judgement = judgeWrite(
      { kind: 'note', title: 'git', text: "Don't commit the dist directory to git.", tags: ['git'], category: 'git' },
      [{ id: 'note:1', kind: 'note', title: 'git', text: 'Commit the dist directory to git.', tags: ['git'], category: 'git' }],
    );

    expect(judgement).toEqual({ verdict: 'conflict', with: ['note:1'] });
  });

  it('judges a tagged note against a stored directive', () => {
    const judgement = judgeWrite(
      { kind: 'note', title: 'deploy', text: FRIDAY, tags: ['deploy'], category: 'deploy' },
      [{ id: 'directive:1', kind: 'directive', title: THURSDAY, text: THURSDAY, tags: [], category: null }],
    );

    expect(judgement).toEqual({ verdict: 'conflict', with: ['directive:1'] });
  });
});
