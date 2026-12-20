import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { wikiAddTool, wikiIngestTool } from '../wiki-tools.js';
import { projectMemoryAddDirectiveTool, projectMemoryAddNoteTool } from '../memory-tools.js';
import { notepadWritePriorityTool, notepadWriteWorkingTool } from '../notepad-tools.js';
import { clearWorktreeCache, getWorktreeProjectMemoryPath } from '../../lib/worktree-paths.js';

const DEPLOY_SCHEDULE = 'Deploy runs every week on thursday at noon in production.';
const DEPLOY_PLAN = 'Deploy runs every week on friday at noon in production.';
const GUARD_ENV = ['OMC_MEMORY_GUARD', 'OMC_MEMORY_CONFLICT_POLICY', 'OMC_WIKI_HISTORY'] as const;

/** Writes come a few milliseconds apart, so item ids (timestamps) differ. */
const tick = () => new Promise(resolve => setTimeout(resolve, 5));

describe('memory guard on the write paths', () => {
  let root: string;
  let originalCwd: string;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const name of GUARD_ENV) saved[name] = process.env[name];
    for (const name of GUARD_ENV) delete process.env[name];
    originalCwd = process.cwd();
    root = realpathSync(mkdtempSync(join(tmpdir(), 'memory-guard-write-')));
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

  const wikiPage = (filename: string) => readFileSync(join(root, '.omc', 'wiki', filename), 'utf-8');
  const writeMemory = () => {
    const path = getWorktreeProjectMemoryPath(root);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ version: '1.0.0', lastScanned: Date.now(), projectRoot: root }));
  };
  const savedMemory = () => JSON.parse(readFileSync(getWorktreeProjectMemoryPath(root), 'utf-8'));

  it('writes conflicting pages without flags while the guard is off', async () => {
    await wikiAddTool.handler({ title: 'Deploy schedule', content: DEPLOY_SCHEDULE, workingDirectory: root });
    const second = await wikiAddTool.handler({ title: 'Deploy plan', content: DEPLOY_PLAN, workingDirectory: root });

    expect(second.isError).toBeUndefined();
    expect(wikiPage('deploy-plan.md')).not.toContain('conflicted');
    expect(wikiPage('deploy-schedule.md')).not.toContain('conflicted');
  });

  it('flags both wiki pages of a conflicting pair and names each other', async () => {
    process.env.OMC_MEMORY_GUARD = '1';
    await wikiAddTool.handler({ title: 'Deploy schedule', content: DEPLOY_SCHEDULE, workingDirectory: root });
    const second = await wikiAddTool.handler({ title: 'Deploy plan', content: DEPLOY_PLAN, workingDirectory: root });

    expect(second.isError).toBeUndefined();
    expect(second.content[0].text).toContain('Memory guard: conflict');
    expect(wikiPage('deploy-plan.md')).toContain('conflicted: true');
    expect(wikiPage('deploy-plan.md')).toContain('conflict_with: ["wiki:deploy-schedule"]');
    expect(wikiPage('deploy-schedule.md')).toContain('conflict_with: ["wiki:deploy-plan"]');
  });

  it('keeps both pages unflagged under append_only', async () => {
    process.env.OMC_MEMORY_GUARD = '1';
    process.env.OMC_MEMORY_CONFLICT_POLICY = 'append_only';
    await wikiAddTool.handler({ title: 'Deploy schedule', content: DEPLOY_SCHEDULE, workingDirectory: root });
    await wikiAddTool.handler({ title: 'Deploy plan', content: DEPLOY_PLAN, workingDirectory: root });

    expect(wikiPage('deploy-plan.md')).not.toContain('conflicted');
    expect(wikiPage('deploy-schedule.md')).not.toContain('conflicted');
  });

  it('refuses an unknown conflict policy before writing the page', async () => {
    process.env.OMC_MEMORY_GUARD = '1';
    process.env.OMC_MEMORY_CONFLICT_POLICY = 'sometimes';
    const result = await wikiAddTool.handler({ title: 'Deploy plan', content: DEPLOY_PLAN, workingDirectory: root });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('OMC_MEMORY_CONFLICT_POLICY');
    expect(existsSync(join(root, '.omc', 'wiki', 'deploy-plan.md'))).toBe(false);
  });

  it('flags a conflicting project note and its counterpart in project memory', async () => {
    process.env.OMC_MEMORY_GUARD = '1';
    writeMemory();
    await projectMemoryAddNoteTool.handler({ category: 'deploy', content: DEPLOY_SCHEDULE, workingDirectory: root });
    await tick();
    await projectMemoryAddNoteTool.handler({ category: 'deploy', content: DEPLOY_PLAN, workingDirectory: root });

    const [first, second] = savedMemory().customNotes;
    expect(second.conflicted).toBe(true);
    expect(second.conflict_with).toEqual([`note:${first.timestamp}`]);
    expect(first.conflicted).toBe(true);
    expect(first.conflict_with).toEqual([`note:${second.timestamp}`]);
  });

  it('flags a conflicting project directive and its counterpart', async () => {
    process.env.OMC_MEMORY_GUARD = '1';
    writeMemory();
    await projectMemoryAddDirectiveTool.handler({ directive: 'Use pnpm for installs', workingDirectory: root });
    await tick();
    await projectMemoryAddDirectiveTool.handler({ directive: 'Use npm for installs', workingDirectory: root });

    const [first, second] = savedMemory().userDirectives;
    expect(second.conflicted).toBe(true);
    expect(second.conflict_with).toEqual([`directive:${first.timestamp}`]);
    expect(first.conflict_with).toEqual([`directive:${second.timestamp}`]);
  });

  it('reports the verdict of a priority notepad write against a wiki page', async () => {
    process.env.OMC_MEMORY_GUARD = '1';
    await wikiAddTool.handler({ title: 'Deploy schedule', content: DEPLOY_SCHEDULE, workingDirectory: root });
    const result = await notepadWritePriorityTool.handler({ content: DEPLOY_PLAN, workingDirectory: root });

    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain('Memory guard: conflict with wiki:deploy-schedule');
  });

  it('does not judge a wiki page against its own earlier text when wiki_ingest updates it', async () => {
    process.env.OMC_MEMORY_GUARD = '1';
    await wikiIngestTool.handler({ title: 'Deploy', content: DEPLOY_SCHEDULE, tags: ['deploy'], category: 'reference', workingDirectory: root });
    const update = await wikiIngestTool.handler({ title: 'Deploy', content: DEPLOY_PLAN, tags: ['deploy'], category: 'reference', workingDirectory: root });

    expect(update.isError).toBeUndefined();
    expect(update.content[0].text).not.toContain('Memory guard');
    expect(wikiPage('deploy.md')).not.toContain('conflicted');
  });

  it('still judges a wiki_ingest of a new page against an existing page with another title', async () => {
    process.env.OMC_MEMORY_GUARD = '1';
    await wikiIngestTool.handler({ title: 'Deploy schedule', content: DEPLOY_SCHEDULE, tags: ['deploy'], category: 'reference', workingDirectory: root });
    const plan = await wikiIngestTool.handler({ title: 'Deploy plan', content: DEPLOY_PLAN, tags: ['deploy'], category: 'reference', workingDirectory: root });

    expect(plan.isError).toBeUndefined();
    expect(plan.content[0].text).toContain('Memory guard: conflict with wiki:deploy-schedule');
  });

  it('writes a directive and a note with the guard off, with no guard line', async () => {
    writeMemory();
    const directive = await projectMemoryAddDirectiveTool.handler({ directive: 'Use pnpm for installs', workingDirectory: root });
    await tick();
    const note = await projectMemoryAddNoteTool.handler({ category: 'deploy', content: DEPLOY_PLAN, workingDirectory: root });

    expect(directive.content[0].text).not.toContain('Memory guard');
    expect(note.content[0].text).not.toContain('Memory guard');
    expect(savedMemory().userDirectives).toHaveLength(1);
    expect(savedMemory().customNotes).toHaveLength(1);
    expect(savedMemory().userDirectives[0].conflicted).toBeUndefined();
  });

  it('a notepad write with a blacklisted word only in its synthetic section title is not refused', async () => {
    process.env.OMC_MEMORY_GUARD = '1';
    const blacklist = join(root, '.omc', 'memory', 'blacklist.json');
    mkdirSync(dirname(blacklist), { recursive: true });
    writeFileSync(blacklist, JSON.stringify([{
      id: 'bl-notepad1', pattern: 'memory', kind: 'substring', reason: 'test', createdAt: new Date().toISOString(),
    }]));
    const result = await notepadWriteWorkingTool.handler({ content: 'hello', workingDirectory: root });

    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).not.toContain('BLACKLISTED');
  });
});
