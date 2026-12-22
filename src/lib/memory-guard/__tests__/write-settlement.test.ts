import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdtempSync, realpathSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { guardLine, settleChangedMemoryItems } from '../guard.js';
import { judgeWrite } from '../verdict.js';
import { addBlacklistEntry } from '../blacklist.js';
import { wikiAddTool } from '../../../tools/wiki-tools.js';
import { memoryConflictsTool } from '../../../tools/memory-guard-tools.js';
import { deletePage, readPage } from '../../../hooks/wiki/storage.js';
import { runWikiLifecycle } from '../../../hooks/wiki/lifecycle.js';
import { clearWorktreeCache } from '../../worktree-paths.js';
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

    await expect(settleChangedMemoryItems(root, memoryOf([]), next)).rejects.toThrow('newest_wins');
    expect(next.customNotes).toHaveLength(2);
  });

  it('removes the older note and names it in the reply', async () => {
    const previous = memoryOf([note(1, THURSDAY)]);
    const next = memoryOf([note(1, THURSDAY), note(2, FRIDAY)]);

    const decisions = await settleChangedMemoryItems(root, previous, next);

    expect(next.customNotes.map(item => item.timestamp)).toEqual([2]);
    expect(decisions.map(guardLine).join('')).toContain('newest_wins replaced the older side: note:1');
  });

  it('refuses a blacklisted text in a field other than notes and directives', async () => {
    addBlacklistEntry(root, { pattern: 'hunter2', kind: 'substring', reason: 'test' });
    const next = memoryOf([]) as unknown as ProjectMemory & { conventions: string };
    next.conventions = 'the password is hunter2';

    await expect(settleChangedMemoryItems(root, null, next)).rejects.toThrow('BLACKLISTED:');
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
