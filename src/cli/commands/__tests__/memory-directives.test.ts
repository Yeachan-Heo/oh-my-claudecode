import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { clearWorktreeCache } from '../../../lib/worktree-paths.js';
import { getMemoryPath, loadProjectMemory, saveProjectMemory } from '../../../hooks/project-memory/storage.js';
import { SCHEMA_VERSION } from '../../../hooks/project-memory/constants.js';
import type { ProjectMemory, UserDirective } from '../../../hooks/project-memory/types.js';
import { projectMemoryReadTool } from '../../../tools/memory-tools.js';
import { memoryDirectivesListCommand, memoryDirectivesRemoveCommand } from '../memory-directives.js';

// The MCP read tool refuses directories outside the process git repository.
// These tests use a non-git directory under a temporary HOME, so pass it through.
vi.mock('../../../lib/worktree-paths.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/worktree-paths.js')>()),
  validateWorkingDirectory: (workingDirectory?: string) => workingDirectory ?? process.cwd(),
}));

function createMemory(projectRoot: string, userDirectives: UserDirective[]): ProjectMemory {
  return {
    version: SCHEMA_VERSION,
    lastScanned: Date.now(),
    projectRoot,
    techStack: { languages: [], frameworks: [], packageManager: null, runtime: null },
    build: { buildCommand: null, testCommand: null, lintCommand: null, devCommand: null, scripts: {} },
    conventions: { namingStyle: null, importStyle: null, testPattern: null, fileOrganization: null },
    structure: { isMonorepo: false, workspaces: [], mainDirectories: [], gitBranches: null },
    customNotes: [],
    directoryMap: {},
    hotPaths: [],
    userDirectives,
  };
}

function captureLogger() {
  const logs: string[] = [];
  return {
    logs,
    logger: {
      log: (message?: unknown) => { logs.push(String(message)); },
      error: (message?: unknown) => { logs.push(String(message)); },
    },
  };
}

describe('omc memory directives', () => {
  let tempDir: string;
  let project: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;

  beforeEach(async () => {
    delete process.env.OMC_STATE_DIR;
    tempDir = realpathSync(mkdtempSync(join(tmpdir(), 'memory-directives-')));
    project = join(tempDir, 'project');
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'project' }));
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    process.env.HOME = join(tempDir, 'home');
    process.env.USERPROFILE = process.env.HOME;
    mkdirSync(process.env.HOME, { recursive: true });
    clearWorktreeCache();

    await saveProjectMemory(project, createMemory(project, [
      { timestamp: 1_700_000_000_000, directive: 'Keep tests focused', context: '', source: 'explicit', priority: 'normal' },
      { timestamp: 1_700_000_000_001, directive: 'Old rule', context: '', source: 'explicit', priority: 'normal', expiresAt: Date.now() - 1000 },
    ]));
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

  it('list --json prints the same entries as project_memory_read', async () => {
    const { logs, logger } = captureLogger();
    await memoryDirectivesListCommand({ json: true, workingDirectory: project }, logger);

    const read = await projectMemoryReadTool.handler({ section: 'directives', workingDirectory: project });
    const readText = read.content[0].text;
    const readEntries = JSON.parse(readText.slice(readText.indexOf('```json\n') + 8, readText.lastIndexOf('\n```')));

    const listed = JSON.parse(logs[0]);
    expect(listed).toEqual(readEntries);
    expect(listed[0]).toMatchObject({ directive: 'Keep tests focused', active: true });
    expect(listed[0].id).toMatch(/^dir-[0-9a-f]{8}$/);
    expect(listed[1]).toMatchObject({ directive: 'Old rule', active: false });
  });

  it('list without --json prints one line per directive with its id', async () => {
    const { logs, logger } = captureLogger();
    await memoryDirectivesListCommand({ workingDirectory: project }, logger);

    const [, expired] = (await loadProjectMemory(project))!.userDirectives;
    expect(logs.join('\n')).toContain('Keep tests focused');
    expect(logs.join('\n')).toContain('expired');
    expect(logs.join('\n')).toContain(expired.directive);
  });

  it('removes a directive by id and reports an unknown id', async () => {
    const { logs, logger } = captureLogger();
    const listed = JSON.parse((await captureList(project)).logs[0]);
    const target = listed[0].id as string;

    const first = await memoryDirectivesRemoveCommand(target, { workingDirectory: project }, logger);
    expect(first).toBe(0);
    expect(logs.join('\n')).toContain(`Removed directive ${target}`);
    expect((await loadProjectMemory(project))!.userDirectives).toHaveLength(1);

    const second = await memoryDirectivesRemoveCommand(target, { workingDirectory: project }, logger);
    expect(second).toBe(1);
    expect(logs.join('\n')).toContain('directive not found');
  });

  // Before the fix the list printed 'No project memory' with no error, and remove said the memory does not exist.
  it('reports an unreadable memory file instead of an empty or missing memory', async () => {
    const memoryPath = getMemoryPath(project);
    writeFileSync(memoryPath, '{not json');

    const { logs, logger } = captureLogger();
    await expect(memoryDirectivesListCommand({ workingDirectory: project }, logger)).rejects.toThrow(
      `project memory file is unreadable: ${memoryPath}`,
    );
    expect(logs).toEqual([]);

    const code = await memoryDirectivesRemoveCommand('dir-00000000', { workingDirectory: project }, logger);
    expect(code).toBe(1);
    expect(logs.join('\n')).toContain(`project memory file is unreadable: ${memoryPath}`);
    expect(readFileSync(memoryPath, 'utf-8')).toBe('{not json');
  });

  it('reports a failed save and exits 1 instead of reporting removal', async () => {
    const { logs, logger } = captureLogger();
    const listed = JSON.parse((await captureList(project)).logs[0]);
    const target = listed[0].id as string;
    const storage = await import('../../../hooks/project-memory/storage.js');
    const saveSpy = vi.spyOn(storage, 'saveProjectMemory').mockRejectedValueOnce(new Error('disk full'));
    try {
      const code = await memoryDirectivesRemoveCommand(target, { workingDirectory: project }, logger);
      expect(code).toBe(1);
      expect(saveSpy).toHaveBeenCalledWith(expect.any(String), expect.anything(), { throwOnError: true });
      expect(logs.join('\n')).toContain('Error removing directive: disk full');
      expect(logs.join('\n')).not.toContain(`Removed directive ${target}`);
      expect((await loadProjectMemory(project))!.userDirectives).toHaveLength(2);
    } finally {
      saveSpy.mockRestore();
    }
  });
});

async function captureList(workingDirectory: string) {
  const captured = captureLogger();
  await memoryDirectivesListCommand({ json: true, workingDirectory }, captured.logger);
  return captured;
}
