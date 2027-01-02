import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { getWorktreeProjectMemoryPath } from '../../lib/worktree-paths.js';
import {
  projectMemoryAddDirectiveTool,
  projectMemoryReadTool,
  projectMemoryRemoveDirectiveTool,
  projectMemoryWriteTool,
} from '../memory-tools.js';


const TEST_DIR = '/tmp/memory-tools-test';

describe('memory-tools descriptions', () => {
  it('limits the directive tool to rules with an expiry or priority, and routes other facts to memory_save', () => {
    expect(projectMemoryAddDirectiveTool.description).toContain('for a rule that has an expiry or a priority');
    expect(projectMemoryAddDirectiveTool.description).toContain('Other facts go to memory_save, or to Claude Code auto memory when memory_save is not available');
  });

  it('says where a standing team rule goes when auto memory is off', () => {
    expect(projectMemoryAddDirectiveTool.description).toContain('If auto memory is off, use CLAUDE.md when the user agrees');
  });
});

// Mock validateWorkingDirectory to allow test directory
vi.mock('../../lib/worktree-paths.js', async () => {
  const actual = await vi.importActual('../../lib/worktree-paths.js');
  return {
    ...actual,
    validateWorkingDirectory: vi.fn((workingDirectory?: string) => {
      return workingDirectory || process.cwd();
    }),
  };
});

describe('memory-tools payload validation', () => {
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;

  beforeEach(() => {
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    process.env.HOME = TEST_DIR;
    process.env.USERPROFILE = TEST_DIR;
    delete process.env.OMC_STATE_DIR;
    mkdirSync(join(TEST_DIR, '.omc'), { recursive: true });
  });

  afterEach(() => {
    delete process.env.OMC_STATE_DIR;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it('should accept large memory payloads', async () => {
    const result = await projectMemoryWriteTool.handler({
      memory: { huge: 'x'.repeat(2_000_000) },
      workingDirectory: TEST_DIR,
    });

    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain('Successfully');
  });

  it('should accept deeply nested memory payloads', async () => {
    let obj: Record<string, unknown> = { leaf: true };
    for (let i = 0; i < 15; i++) {
      obj = { nested: obj };
    }

    const result = await projectMemoryWriteTool.handler({
      memory: obj,
      workingDirectory: TEST_DIR,
    });

    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain('Successfully');
  });

  it('should accept memory with many top-level keys', async () => {
    const memory: Record<string, string> = {};
    for (let i = 0; i < 150; i++) {
      memory[`key_${i}`] = 'value';
    }

    const result = await projectMemoryWriteTool.handler({
      memory,
      workingDirectory: TEST_DIR,
    });

    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain('Successfully');
  });

  it('should write to centralized project memory without creating a local file when OMC_STATE_DIR is set', async () => {
    const stateDir = '/tmp/memory-tools-centralized-state';
    rmSync(stateDir, { recursive: true, force: true });
    mkdirSync(stateDir, { recursive: true });
    rmSync(join(TEST_DIR, '.omc'), { recursive: true, force: true });

    try {
      process.env.OMC_STATE_DIR = stateDir;

      const result = await projectMemoryWriteTool.handler({
        memory: {
          version: '1.0.0',
          projectRoot: TEST_DIR,
          techStack: { language: 'TypeScript' },
        },
        workingDirectory: TEST_DIR,
      });

      const centralizedPath = getWorktreeProjectMemoryPath(TEST_DIR);
      expect(dirname(centralizedPath)).toBe(join(stateDir, 'non-git', 'project-memory'));

      expect(result.content[0].text).toContain(centralizedPath);
      expect(JSON.parse(readFileSync(centralizedPath, 'utf-8')).projectRoot).toBe(TEST_DIR);
      expect(existsSync(join(TEST_DIR, '.omc', 'project-memory.json'))).toBe(false);
      expect(result.isError).toBeUndefined();
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('should add a directive when existing memory lacks userDirectives', async () => {
    const memoryPath = getWorktreeProjectMemoryPath(TEST_DIR);
    mkdirSync(dirname(memoryPath), { recursive: true });
    writeFileSync(memoryPath, JSON.stringify({
      version: '1.0.0',
      lastScanned: Date.now(),
      projectRoot: TEST_DIR,
    }));

    const result = await projectMemoryAddDirectiveTool.handler({
      directive: 'Prefer focused regression tests',
      workingDirectory: TEST_DIR,
    });

    const saved = JSON.parse(readFileSync(memoryPath, 'utf-8'));
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain('Successfully added directive');
    expect(saved.userDirectives).toEqual([
      expect.objectContaining({
        directive: 'Prefer focused regression tests',
        context: '',
        source: 'explicit',
        priority: 'normal',
      }),
    ]);
  });

  it('keeps customNotes written before project_memory_add_note was removed: they still read and survive a directive write', async () => {
    const memoryPath = getWorktreeProjectMemoryPath(TEST_DIR);
    mkdirSync(dirname(memoryPath), { recursive: true });
    const legacyNote = { timestamp: 1000, source: 'manual', category: 'deploy', content: 'Legacy note kept' };
    writeFileSync(memoryPath, JSON.stringify({
      version: '1.0.0',
      lastScanned: Date.now(),
      projectRoot: TEST_DIR,
      customNotes: [legacyNote],
    }));

    const read = await projectMemoryReadTool.handler({ section: 'notes', workingDirectory: TEST_DIR });
    expect(read.content[0].text).toContain('Legacy note kept');

    const added = await projectMemoryAddDirectiveTool.handler({
      directive: 'Legacy note test directive',
      workingDirectory: TEST_DIR,
    });
    expect(added.isError).toBeUndefined();

    const saved = JSON.parse(readFileSync(memoryPath, 'utf-8'));
    expect(saved.customNotes).toEqual([legacyNote]);
  });

  const writeBaseMemory = (userDirectives: unknown[] = []) => {
    const memoryPath = getWorktreeProjectMemoryPath(TEST_DIR);
    mkdirSync(dirname(memoryPath), { recursive: true });
    writeFileSync(memoryPath, JSON.stringify({
      version: '1.0.0',
      lastScanned: Date.now(),
      projectRoot: TEST_DIR,
      userDirectives,
    }));
    return memoryPath;
  };

  const readDirectiveSection = async () => {
    const result = await projectMemoryReadTool.handler({ section: 'directives', workingDirectory: TEST_DIR });
    const text = result.content[0].text;
    return JSON.parse(text.slice(text.indexOf('```json\n') + 8, text.lastIndexOf('\n```')));
  };

  it('stores a ttl as an expiry about one second from now', async () => {
    const memoryPath = writeBaseMemory();

    const before = Date.now();
    const result = await projectMemoryAddDirectiveTool.handler({
      directive: 'Expire soon',
      ttl: '1s',
      workingDirectory: TEST_DIR,
    });
    const after = Date.now();

    const saved = JSON.parse(readFileSync(memoryPath, 'utf-8'));
    expect(result.isError).toBeUndefined();
    expect(saved.userDirectives[0].expiresAt).toBeGreaterThanOrEqual(before + 1000);
    expect(saved.userDirectives[0].expiresAt).toBeLessThanOrEqual(after + 1000);
  });

  it('rejects an invalid ttl without writing the directive', async () => {
    const memoryPath = writeBaseMemory();

    const result = await projectMemoryAddDirectiveTool.handler({
      directive: 'Bad ttl',
      ttl: '3x',
      workingDirectory: TEST_DIR,
    });

    const saved = JSON.parse(readFileSync(memoryPath, 'utf-8'));
    expect(result.content[0].text).toContain('invalid ttl');
    expect(saved.userDirectives).toHaveLength(0);
  });

  // Before the fix the directive was saved, then formatExpiry threw a RangeError: the reply was not 'invalid ttl'.
  it('rejects a ttl that runs past the last representable date without writing the directive', async () => {
    const memoryPath = writeBaseMemory();

    const result = await projectMemoryAddDirectiveTool.handler({
      directive: 'Too far away',
      ttl: '100000000d',
      workingDirectory: TEST_DIR,
    });

    const saved = JSON.parse(readFileSync(memoryPath, 'utf-8'));
    expect(result.content[0].text).toContain('invalid ttl');
    expect(saved.userDirectives).toHaveLength(0);
  });

  it('reports an existing active duplicate and keeps its expiry instead of a success', async () => {
    const memoryPath = writeBaseMemory();
    const first = await projectMemoryAddDirectiveTool.handler({ directive: 'Use staging DB', ttl: '1h', workingDirectory: TEST_DIR });
    const firstText = first.content[0].text;
    expect(firstText).toContain('Successfully added directive');
    expect(firstText).toMatch(/- \*\*Id:\*\* dir-[0-9a-f]{8}/);
    expect(firstText).toContain('- **Expires:** ');

    const second = await projectMemoryAddDirectiveTool.handler({ directive: 'Use staging DB', ttl: '1d', workingDirectory: TEST_DIR });

    const saved = JSON.parse(readFileSync(memoryPath, 'utf-8'));
    expect(second.content[0].text).toContain('already in project memory');
    expect(second.content[0].text).not.toContain('Successfully added directive');
    expect(second.content[0].text).toContain('was not applied');
    expect(saved.userDirectives).toHaveLength(1);
    expect(saved.userDirectives[0].expiresAt).toBeLessThanOrEqual(Date.now() + 3_600_000);
  });

  it('rejects an expiresAt in the past without writing the directive', async () => {
    const memoryPath = writeBaseMemory();

    // Seconds passed where milliseconds are expected: a date in 1970.
    const result = await projectMemoryAddDirectiveTool.handler({
      directive: 'Seconds, not milliseconds',
      expiresAt: 1_800_000_000,
      workingDirectory: TEST_DIR,
    });

    const saved = JSON.parse(readFileSync(memoryPath, 'utf-8'));
    expect(result.content[0].text).toContain('expiresAt is in the past');
    expect(saved.userDirectives).toHaveLength(0);
  });

  it('lists directives with a stable id and an active flag', async () => {
    writeBaseMemory([
      { timestamp: 1_700_000_000_000, directive: 'Legacy rule', context: '', source: 'explicit', priority: 'normal' },
      { timestamp: 1_700_000_000_001, directive: 'Expired rule', context: '', source: 'explicit', priority: 'normal', expiresAt: Date.now() - 1000 },
    ]);

    const first = await readDirectiveSection();
    const second = await readDirectiveSection();

    expect(first[0]).toMatchObject({ directive: 'Legacy rule', active: true });
    expect(first[0].id).toMatch(/^dir-[0-9a-f]{8}$/);
    expect(first[1]).toMatchObject({ directive: 'Expired rule', active: false });
    expect(second[0].id).toBe(first[0].id);
  });

  it('removes a directive by id and reports an unknown id', async () => {
    writeBaseMemory();
    await projectMemoryAddDirectiveTool.handler({ directive: 'Keep me', workingDirectory: TEST_DIR });
    await projectMemoryAddDirectiveTool.handler({ directive: 'Drop me', workingDirectory: TEST_DIR });
    const [, drop] = await readDirectiveSection();

    const removed = await projectMemoryRemoveDirectiveTool.handler({ id: drop.id, workingDirectory: TEST_DIR });
    expect(removed.isError).toBeUndefined();
    expect(await readDirectiveSection()).toHaveLength(1);

    const again = await projectMemoryRemoveDirectiveTool.handler({ id: drop.id, workingDirectory: TEST_DIR });
    expect(again.content[0].text).toContain('directive not found');
  });

  it('reports a failed save instead of reporting directive removal', async () => {
    const memoryPath = writeBaseMemory();
    await projectMemoryAddDirectiveTool.handler({ directive: 'Keep me', workingDirectory: TEST_DIR });
    await projectMemoryAddDirectiveTool.handler({ directive: 'Drop me', workingDirectory: TEST_DIR });
    const [, drop] = await readDirectiveSection();

    const storage = await import('../../hooks/project-memory/storage.js');
    const saveSpy = vi.spyOn(storage, 'saveProjectMemory').mockRejectedValueOnce(new Error('disk full'));
    try {
      const removed = await projectMemoryRemoveDirectiveTool.handler({ id: drop.id, workingDirectory: TEST_DIR });
      expect(removed.content[0].text).toContain('Error removing directive: disk full');
      expect(removed.content[0].text).not.toContain('Removed directive');
      expect(saveSpy).toHaveBeenCalledWith(expect.any(String), expect.anything(), { throwOnError: true });
      expect(JSON.parse(readFileSync(memoryPath, 'utf-8')).userDirectives).toHaveLength(2);
    } finally {
      saveSpy.mockRestore();
    }
  });

  it('should allow normal-sized memory writes', async () => {
    const result = await projectMemoryWriteTool.handler({
      memory: {
        version: '1.0.0',
        techStack: { language: 'TypeScript', framework: 'Node.js' },
      },
      workingDirectory: TEST_DIR,
    });

    expect(result.content[0].text).toContain('Successfully');
  });
});
