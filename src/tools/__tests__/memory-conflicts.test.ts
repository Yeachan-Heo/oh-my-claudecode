import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { wikiAddTool } from '../wiki-tools.js';
import { memoryConflictsTool } from '../memory-guard-tools.js';
import { onSessionStart } from '../../hooks/wiki/session-hooks.js';
import { readPage } from '../../hooks/wiki/storage.js';
import { clearWorktreeCache } from '../../lib/worktree-paths.js';

const DEPLOY_SCHEDULE = 'Deploy runs every week on thursday at noon in production.';
const DEPLOY_PLAN = 'Deploy runs every week on friday at noon in production.';
const GUARD_ENV = ['OMC_MEMORY_GUARD', 'OMC_MEMORY_CONFLICT_POLICY', 'OMC_WIKI_HISTORY'] as const;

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
});
