import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { wikiAddTool } from '../wiki-tools.js';
import { memoryConflictsTool } from '../memory-guard-tools.js';
import { addProjectNote } from './memory-note-fixture.js';
import { addBlacklistEntry } from '../../lib/memory-guard/blacklist.js';
import { onSessionStart } from '../../hooks/wiki/session-hooks.js';
import { readPage } from '../../hooks/wiki/storage.js';
import { clearWorktreeCache, getWorktreeProjectMemoryPath } from '../../lib/worktree-paths.js';

const DEPLOY_SCHEDULE = 'Deploy runs every week on thursday at noon in production.';
const DEPLOY_PLAN = 'Deploy runs every week on friday at noon in production.';
const GUARD_ENV = ['OMC_MEMORY_GUARD', 'OMC_MEMORY_CONFLICT_POLICY', 'OMC_WIKI_HISTORY', 'OMC_REDACT_TOOL_OUTPUT'] as const;

/** Writes come a few milliseconds apart, so item ids (timestamps) differ. */
const tick = () => new Promise(done => setTimeout(done, 5));

describe('memory_conflicts', () => {
  let root: string;
  let originalCwd: string;
  const saved: Record<string, string | undefined> = {};

  beforeEach(async () => {
    for (const name of GUARD_ENV) saved[name] = process.env[name];
    process.env.OMC_MEMORY_GUARD = '1';
    process.env.OMC_WIKI_HISTORY = '1';
    delete process.env.OMC_MEMORY_CONFLICT_POLICY;
    originalCwd = process.cwd();
    root = realpathSync(mkdtempSync(join(tmpdir(), 'memory-conflicts-')));
    execFileSync('git', ['init', '-q'], { cwd: root });
    process.chdir(root);
    clearWorktreeCache();
    await wikiAddTool.handler({ title: 'Deploy schedule', content: DEPLOY_SCHEDULE, workingDirectory: root });
    await wikiAddTool.handler({ title: 'Deploy plan', content: DEPLOY_PLAN, workingDirectory: root });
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

  const list = () => memoryConflictsTool.handler({ action: 'list', workingDirectory: root });
  const resolve = (id: string, resolution: 'revise' | 'contract' | 'allow' | 'confirm', extra: { title?: string; content?: string } = {}) =>
    memoryConflictsTool.handler({ action: 'resolve', id, resolution, workingDirectory: root, ...extra });
  const page = (filename: string) => readPage(root, filename);
  const writeProjectMemory = (extra: Record<string, unknown>) => {
    const path = getWorktreeProjectMemoryPath(root);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ version: '1.0.0', lastScanned: Date.now(), projectRoot: root, ...extra }));
  };
  const savedNotes = () => JSON.parse(readFileSync(getWorktreeProjectMemoryPath(root), 'utf-8')).customNotes;
  /** Two notes that flag each other: a conflict between two project notes. */
  const flaggedNotes = (): Record<string, unknown>[] => [
    { timestamp: 1, source: 'manual', category: 'deploy', content: DEPLOY_SCHEDULE, conflicted: true, conflict_with: ['note:2'] },
    { timestamp: 2, source: 'manual', category: 'deploy', content: DEPLOY_PLAN, conflicted: true, conflict_with: ['note:1'] },
  ];

  it('lists the open conflict of the two pages once', async () => {
    const result = await list();

    expect(result.content[0].text).toContain('Open memory conflicts: 1');
    expect(result.content[0].text).toContain('wiki:deploy-plan <-> wiki:deploy-schedule');
  });

  it('counts the open conflict in the session start summary', () => {
    const summary = onSessionStart({ cwd: root }).additionalContext ?? '';

    expect(summary).toContain('[Memory: 1 conflict waiting for review]');
  });

  it('confirm keeps the given page and supersedes the other one', async () => {
    const result = await resolve('wiki:deploy-plan', 'confirm');

    expect(result.isError).toBeUndefined();
    expect(page('deploy-schedule.md')?.frontmatter.lifecycle).toBe('superseded');
    expect(page('deploy-plan.md')?.frontmatter.conflicted).toBeFalsy();
    expect((await list()).content[0].text).toBe('No open memory conflicts.');
  });

  it('contract withdraws the given page and keeps the other one', async () => {
    const result = await resolve('wiki:deploy-plan', 'contract');

    expect(result.isError).toBeUndefined();
    expect(page('deploy-plan.md')?.frontmatter.lifecycle).toBe('withdrawn');
    expect(page('deploy-schedule.md')?.frontmatter.lifecycle).toBeUndefined();
    expect(page('deploy-schedule.md')?.frontmatter.conflicted).toBeFalsy();
  });

  it('allow clears both flags and a later write of the same texts is not a conflict', async () => {
    const result = await resolve('wiki:deploy-plan', 'allow');

    expect(result.isError).toBeUndefined();
    expect(existsSync(join(root, '.omc', 'memory', 'conflict-allowlist.json'))).toBe(true);
    expect(page('deploy-plan.md')?.frontmatter.conflicted).toBeFalsy();
    expect(page('deploy-schedule.md')?.frontmatter.conflicted).toBeFalsy();

    const again = await wikiAddTool.handler({ title: 'Deploy plan again', content: DEPLOY_PLAN, workingDirectory: root });
    expect(again.content[0].text).not.toContain('Memory guard: conflict');
  });

  it('revise replaces the page with a correction and clears the conflict', async () => {
    const result = await resolve('wiki:deploy-plan', 'revise', {
      title: 'Deploy plan v2',
      content: 'Deploy runs every week on monday at noon in production.',
    });

    expect(result.isError).toBeUndefined();
    expect(page('deploy-plan.md')?.frontmatter.lifecycle).toBe('superseded');
    expect(page('deploy-plan-v2.md')?.content).toContain('monday');
    expect(page('deploy-schedule.md')?.frontmatter.conflicted).toBeFalsy();
    expect((await list()).content[0].text).toBe('No open memory conflicts.');
  });

  it('revise masks a secret in the replacement page and its title when OMC_REDACT_TOOL_OUTPUT is on', async () => {
    process.env.OMC_REDACT_TOOL_OUTPUT = '1';
    const result = await resolve('wiki:deploy-plan', 'revise', {
      title: 'Deploy plan v2 DB_PASSWORD=hunter2!',
      content: 'Deploy runs every week on monday at noon in production.\nDB_PASSWORD=hunter2!',
    });

    expect(result.isError).toBeUndefined();
    // The file is named from the masked title: the slug of 'Deploy plan v2 DB_PASSWORD=***'.
    const replacement = page('deploy-plan-v2-db-password.md');
    expect(replacement?.frontmatter.title).toContain('DB_PASSWORD=***');
    expect(replacement?.content).toContain('DB_PASSWORD=***');
    expect(replacement?.content).not.toContain('hunter2');
  });

  it('refuses a resolution for a pair that is not in conflict', async () => {
    // Both pages exist, so the refusal is the no-conflict one; a missing page gets the "gone or not active" refusal instead.
    await wikiAddTool.handler({ title: 'Office kitchen', content: 'The office kitchen stocks green tea.', workingDirectory: root });
    const result = await memoryConflictsTool.handler({
      action: 'resolve',
      id: 'wiki:office-kitchen',
      other: 'wiki:deploy-schedule',
      resolution: 'contract',
      workingDirectory: root,
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('no open conflict between wiki:office-kitchen and wiki:deploy-schedule');
  });

  it('lists a conflict between two notes when the workingDirectory is a linked worktree', async () => {
    execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: root });
    const holder = realpathSync(mkdtempSync(join(tmpdir(), 'memory-conflicts-linked-')));
    const worktree = join(holder, 'linked');
    try {
      execFileSync('git', ['worktree', 'add', '-q', '--detach', worktree], { cwd: root });
      writeProjectMemory({ customNotes: [] });
      await addProjectNote(worktree, 'deploy', DEPLOY_SCHEDULE);
      await tick();
      await addProjectNote(worktree, 'deploy', DEPLOY_PLAN);

      const listed = await memoryConflictsTool.handler({ action: 'list', workingDirectory: worktree });

      expect(listed.content[0].text).toContain('Open memory conflicts: 1');
      expect(listed.content[0].text).toContain('note:');
    } finally {
      rmSync(holder, { recursive: true, force: true });
    }
  });

  it('confirm on a note pair keeps the given note and removes the other from project memory', async () => {
    writeProjectMemory({ customNotes: flaggedNotes() });

    const result = await memoryConflictsTool.handler({ action: 'resolve', id: 'note:1', other: 'note:2', resolution: 'confirm', workingDirectory: root });

    expect(result.isError).toBeUndefined();
    expect(savedNotes().map((note: { timestamp: number }) => note.timestamp)).toEqual([1]);
    expect(savedNotes()[0].conflicted).toBeUndefined();
  });

  it('revise of a note refuses a blacklisted text and changes no note', async () => {
    writeProjectMemory({ customNotes: flaggedNotes() });
    addBlacklistEntry(root, { pattern: 'hunter2', kind: 'substring', reason: 'test' });

    const result = await memoryConflictsTool.handler({
      action: 'resolve',
      id: 'note:1',
      other: 'note:2',
      resolution: 'revise',
      content: 'The password is hunter2.',
      workingDirectory: root,
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('BLACKLISTED:');
    expect(savedNotes()[0].content).toBe(DEPLOY_SCHEDULE);
  });

  it('revise of a note stores the replacement masked when OMC_REDACT_TOOL_OUTPUT is on', async () => {
    process.env.OMC_REDACT_TOOL_OUTPUT = '1';
    writeProjectMemory({ customNotes: flaggedNotes() });

    const result = await memoryConflictsTool.handler({
      action: 'resolve',
      id: 'note:1',
      other: 'note:2',
      resolution: 'revise',
      content: `${DEPLOY_SCHEDULE}\nDB_PASSWORD=hunter2!`,
      workingDirectory: root,
    });

    expect(result.isError).toBeUndefined();
    expect(savedNotes()[0].content).toContain('DB_PASSWORD=***');
    expect(savedNotes()[0].content).not.toContain('hunter2');
  });

  it('reports an error, and changes nothing, when project memory fails validation', async () => {
    // No lastScanned: the file parses, so the conflict is listed, but loadProjectMemory refuses it.
    const path = getWorktreeProjectMemoryPath(root);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ version: '1.0.0', projectRoot: root, customNotes: flaggedNotes() }));

    const result = await memoryConflictsTool.handler({ action: 'resolve', id: 'note:1', other: 'note:2', resolution: 'confirm', workingDirectory: root });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('could not be loaded');
    expect(JSON.parse(readFileSync(path, 'utf-8')).customNotes).toHaveLength(2);
  });
});
