import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  clearWorktreeCache,
  getWorktreeProjectMemoryPath,
} from '../../../lib/worktree-paths.js';
import { contextCollector } from '../../../features/context-injector/collector.js';
import { registerProjectMemoryContext, rescanProjectEnvironment } from '../index.js';
import { addCustomNote } from '../learner.js';
import { loadProjectMemory, saveProjectMemory } from '../storage.js';
import { SCHEMA_VERSION } from '../constants.js';
import type { ProjectMemory } from '../types.js';
import { onSessionStart } from '../../wiki/session-hooks.js';
import { getWikiDir, readPage } from '../../wiki/storage.js';
import { projectMemoryReadTool } from '../../../tools/memory-tools.js';

// The MCP tools normally refuse directories outside the process git repository.
// These tests exercise non-git directories under a temporary HOME, so pass them through.
vi.mock('../../../lib/worktree-paths.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/worktree-paths.js')>()),
  validateWorkingDirectory: (workingDirectory?: string) => workingDirectory ?? process.cwd(),
}));

function createMemory(projectRoot: string, languageName: string): ProjectMemory {
  return {
    version: SCHEMA_VERSION,
    lastScanned: Date.now(),
    projectRoot,
    techStack: {
      languages: [{ name: languageName, version: null, confidence: 'high', markers: ['package.json'] }],
      frameworks: [],
      packageManager: null,
      runtime: null,
    },
    build: { buildCommand: null, testCommand: null, lintCommand: null, devCommand: null, scripts: {} },
    conventions: { namingStyle: null, importStyle: null, testPattern: null, fileOrganization: null },
    structure: { isMonorepo: false, workspaces: [], mainDirectories: [], gitBranches: null },
    customNotes: [],
    directoryMap: {},
    hotPaths: [],
    userDirectives: [],
  };
}

function writeProject(dir: string, name: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name }));
}

describe('project memory for directories without git', () => {
  let tempDir: string;
  let home: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;

  beforeEach(() => {
    delete process.env.OMC_STATE_DIR;
    tempDir = realpathSync(mkdtempSync(join(tmpdir(), 'project-memory-root-')));
    home = join(tempDir, 'home');
    mkdirSync(home, { recursive: true });
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    clearWorktreeCache();
  });

  afterEach(() => {
    delete process.env.OMC_STATE_DIR;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    clearWorktreeCache();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('keeps notes of one project out of the summary of another project', async () => {
    const projectA = join(tempDir, 'a');
    const projectB = join(tempDir, 'b');
    writeProject(projectA, 'a');
    writeProject(projectB, 'b');

    await registerProjectMemoryContext('sess-a', projectA);
    await addCustomNote(projectA, 'note', 'tylko-A');
    await registerProjectMemoryContext('sess-b', projectB);

    const summaryB = contextCollector.getPending('sess-b').merged;
    expect(summaryB).toContain('[Project Environment]');
    expect(summaryB).not.toContain('tylko-A');
    expect(readdirSync(join(home, '.omc', 'project-memory'))).toHaveLength(2);
  });

  it('adopts the legacy shared file only for the project root it names', async () => {
    const projectA = join(tempDir, 'a');
    const projectB = join(tempDir, 'b');
    writeProject(projectA, 'a');
    writeProject(projectB, 'b');
    const legacyPath = join(home, '.omc', 'project-memory.json');
    mkdirSync(join(home, '.omc'), { recursive: true });
    writeFileSync(legacyPath, JSON.stringify({
      ...createMemory(projectA, 'TypeScript'),
      customNotes: [{ timestamp: 1, source: 'manual', category: 'legacy', content: 'legacy-note' }],
    }));

    const memoryA = await loadProjectMemory(projectA);
    expect(memoryA?.customNotes.map((note) => note.content)).toEqual(['legacy-note']);
    expect(await loadProjectMemory(projectB)).toBeNull();
    expect(existsSync(legacyPath)).toBe(true);
  });

  it('keeps the git repository memory path at the repository root', () => {
    const repo = join(tempDir, 'repo');
    mkdirSync(repo, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: repo, stdio: 'ignore' });

    expect(getWorktreeProjectMemoryPath(repo)).toBe(join(repo, '.omc', 'project-memory.json'));
  });

  it('shares one memory file between clones with the same origin when OMC_STATE_DIR is set', async () => {
    process.env.OMC_STATE_DIR = join(tempDir, 'state');
    // The project identifier includes the directory basename, so the clones share a name.
    const cloneA = join(tempDir, 'x', 'repo');
    const cloneB = join(tempDir, 'y', 'repo');
    for (const clone of [cloneA, cloneB]) {
      writeProject(clone, 'shared');
      execFileSync('git', ['init', '-q'], { cwd: clone, stdio: 'ignore' });
      execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/test/shared.git'], { cwd: clone, stdio: 'ignore' });
      clearWorktreeCache();
    }

    await rescanProjectEnvironment(cloneA);
    await addCustomNote(cloneA, 'note', 'clone-note');
    await rescanProjectEnvironment(cloneB);

    const memoryB = await loadProjectMemory(cloneB);
    expect(memoryB?.customNotes.map((note) => note.content)).toContain('clone-note');
  });

  it('resolves one memory file for the hook, the MCP tools and resolveProjectMemoryRoot', async () => {
    const { resolveProjectMemoryRoot } = await import('../root.js');
    const project = join(tempDir, 'project');
    const nested = join(project, 'src');
    writeProject(project, 'project');
    mkdirSync(nested, { recursive: true });

    await registerProjectMemoryContext('sess-hook', project);
    const hookPath = getWorktreeProjectMemoryPath(project);
    expect(existsSync(hookPath)).toBe(true);

    expect(resolveProjectMemoryRoot(nested)).toBe(project);
    expect(getWorktreeProjectMemoryPath(resolveProjectMemoryRoot(nested))).toBe(hookPath);

    const read = await projectMemoryReadTool.handler({ section: 'all', workingDirectory: nested });
    expect(read.content[0].text).toContain(`Path: ${hookPath}`);
  });

  it('feeds the wiki from the per-directory memory file, not the legacy shared file', async () => {
    const projectA = join(tempDir, 'a');
    const projectB = join(tempDir, 'b');
    writeProject(projectA, 'a');
    writeProject(projectB, 'b');
    mkdirSync(join(home, '.omc'), { recursive: true });
    writeFileSync(join(home, '.omc', 'project-memory.json'), JSON.stringify(createMemory(projectA, 'LegacyLang')));
    await saveProjectMemory(projectB, createMemory(projectB, 'NewLang'));

    mkdirSync(getWikiDir(projectB), { recursive: true });
    onSessionStart({ cwd: projectB });

    const environment = readPage(projectB, 'environment.md');
    expect(environment?.content).toContain('NewLang');
    expect(environment?.content).not.toContain('LegacyLang');
  });
});
