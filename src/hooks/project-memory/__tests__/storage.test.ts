/**
 * Tests for Project Memory Storage
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import {
  loadProjectMemory,
  saveProjectMemory,
  shouldRescan,
  deleteProjectMemory,
  getMemoryPath,
} from '../storage.js';
import { formatContextSummary, formatFullContext } from '../formatter.js';
import { ProjectMemory } from '../types.js';
import { SCHEMA_VERSION } from '../constants.js';


// Helper to create base memory with all required fields
const createBaseMemory = (projectRoot: string, overrides: Partial<ProjectMemory> = {}): ProjectMemory => ({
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
  userDirectives: [],
  ...overrides,
});

describe('Project Memory Storage', () => {
  let tempDir: string;
  let projectRoot: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;

  beforeEach(async () => {
    // Create temporary directory
    delete process.env.OMC_STATE_DIR;
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'project-memory-test-'));
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    process.env.HOME = tempDir;
    process.env.USERPROFILE = tempDir;
    projectRoot = tempDir;
  });

  afterEach(async () => {
    // Clean up temporary directory
    delete process.env.OMC_STATE_DIR;
    await fs.rm(tempDir, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
  });

  describe('getMemoryPath', () => {
    it('should return correct memory file path', () => {
      const memoryPath = getMemoryPath(projectRoot);
      expect(path.dirname(memoryPath)).toBe(path.join(projectRoot, '.omc', 'project-memory'));
      expect(path.basename(memoryPath)).toMatch(/^project-memory-test-\w+-[0-9a-f]{16}\.json$/);
    });

    it('should return centralized memory file path when OMC_STATE_DIR is set', async () => {
      const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'project-memory-state-'));
      try {
        process.env.OMC_STATE_DIR = stateDir;

        const memoryPath = getMemoryPath(projectRoot);
        expect(path.dirname(memoryPath)).toBe(path.join(stateDir, 'non-git', 'project-memory'));
      } finally {
        delete process.env.OMC_STATE_DIR;
        await fs.rm(stateDir, { recursive: true, force: true });
      }
    });
  });

  describe('saveProjectMemory', () => {
    it('should create .omc directory and save memory file', async () => {
      const memory = createBaseMemory(projectRoot, {
        techStack: {
          languages: [{ name: 'TypeScript', version: '5.0.0', confidence: 'high', markers: ['tsconfig.json'] }],
          frameworks: [],
          packageManager: 'pnpm',
          runtime: null,
        },
        build: {
          buildCommand: 'pnpm build',
          testCommand: 'pnpm test',
          lintCommand: null,
          devCommand: null,
          scripts: {},
        },
        conventions: {
          namingStyle: null,
          importStyle: null,
          testPattern: null,
          fileOrganization: null,
        },
        structure: {
          isMonorepo: false,
          workspaces: [],
          mainDirectories: [],
          gitBranches: null,
        },
        customNotes: [],
      });

      await saveProjectMemory(projectRoot, memory);

      // Verify .omc directory exists
      const omcDir = path.join(projectRoot, '.omc');
      const omcStat = await fs.stat(omcDir);
      expect(omcStat.isDirectory()).toBe(true);

      // Verify memory file exists
      const memoryPath = getMemoryPath(projectRoot);
      const memoryStat = await fs.stat(memoryPath);
      expect(memoryStat.isFile()).toBe(true);

      // Verify content
      const content = await fs.readFile(memoryPath, 'utf-8');
      const parsed = JSON.parse(content);
      expect(parsed.version).toBe(SCHEMA_VERSION);
      expect(parsed.projectRoot).toBe(projectRoot);
    });

    it('should save to centralized state dir without creating local .omc when OMC_STATE_DIR is set', async () => {
      const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'project-memory-state-'));
      try {
        process.env.OMC_STATE_DIR = stateDir;

        const memory = createBaseMemory(projectRoot, {
          techStack: { languages: [], frameworks: [], packageManager: null, runtime: null },
          build: { buildCommand: null, testCommand: null, lintCommand: null, devCommand: null, scripts: {} },
          conventions: { namingStyle: null, importStyle: null, testPattern: null, fileOrganization: null },
          structure: { isMonorepo: false, workspaces: [], mainDirectories: [], gitBranches: null },
          customNotes: [],
        });

        await saveProjectMemory(projectRoot, memory);

        const centralizedPath = getMemoryPath(projectRoot);
        expect(path.dirname(centralizedPath)).toBe(path.join(stateDir, 'non-git', 'project-memory'));
        const centralizedContent = await fs.readFile(centralizedPath, 'utf-8');
        expect(JSON.parse(centralizedContent).projectRoot).toBe(projectRoot);
        await expect(fs.access(path.join(projectRoot, '.omc', 'project-memory.json'))).rejects.toThrow();
      } finally {
        delete process.env.OMC_STATE_DIR;
        await fs.rm(stateDir, { recursive: true, force: true });
      }
    });

    it('should overwrite existing memory file', async () => {
      const memory1 = createBaseMemory(projectRoot, {
        techStack: { languages: [], frameworks: [], packageManager: null, runtime: null },
        build: { buildCommand: null, testCommand: null, lintCommand: null, devCommand: null, scripts: {} },
        conventions: { namingStyle: null, importStyle: null, testPattern: null, fileOrganization: null },
        structure: { isMonorepo: false, workspaces: [], mainDirectories: [], gitBranches: null },
        customNotes: [],
      });

      await saveProjectMemory(projectRoot, memory1);

      const memory2 = { ...memory1, techStack: { ...memory1.techStack, packageManager: 'yarn' } };
      await saveProjectMemory(projectRoot, memory2);

      const loaded = await loadProjectMemory(projectRoot);
      expect(loaded?.techStack.packageManager).toBe('yarn');
    });

    it('throws on a write failure when throwOnError is set', async () => {
      const blocked = path.join(tempDir, 'blocked-state');
      await fs.writeFile(blocked, 'not a directory');
      process.env.OMC_STATE_DIR = blocked;
      const memory = createBaseMemory(projectRoot);
      await expect(saveProjectMemory(projectRoot, memory, { throwOnError: true })).rejects.toThrow();
    });
  });

  describe('saveProjectMemory with publishing on', () => {
    it('still writes the memory file when the memory has no customNotes array', async () => {
      process.env.OMC_MEMORY_PUBLISH = '1';
      try {
        const memory = { ...createBaseMemory(projectRoot), customNotes: undefined } as unknown as ProjectMemory;
        await saveProjectMemory(projectRoot, memory);
        expect(await loadProjectMemory(projectRoot)).not.toBeNull();
      } finally {
        delete process.env.OMC_MEMORY_PUBLISH;
      }
    });
  });

  describe('loadProjectMemory', () => {
    it('should return null if memory file does not exist', async () => {
      const memory = await loadProjectMemory(projectRoot);
      expect(memory).toBeNull();
    });

    it('should load existing memory file', async () => {
      const original = createBaseMemory(projectRoot, {
        techStack: {
          languages: [{ name: 'Rust', version: '1.70.0', confidence: 'high', markers: ['Cargo.toml'] }],
          frameworks: [],
          packageManager: 'cargo',
          runtime: null,
        },
        build: {
          buildCommand: 'cargo build',
          testCommand: 'cargo test',
          lintCommand: 'cargo clippy',
          devCommand: null,
          scripts: {},
        },
        conventions: {
          namingStyle: 'snake_case',
          importStyle: null,
          testPattern: null,
          fileOrganization: null,
        },
        structure: {
          isMonorepo: false,
          workspaces: [],
          mainDirectories: ['src'],
          gitBranches: null,
        },
      });

      await saveProjectMemory(projectRoot, original);
      const loaded = await loadProjectMemory(projectRoot);

      expect(loaded).not.toBeNull();
      expect(loaded?.version).toBe(SCHEMA_VERSION);
      expect(loaded?.techStack.languages[0].name).toBe('Rust');
      expect(loaded?.build.buildCommand).toBe('cargo build');
    });

    it('should normalize missing runtime list fields when loading minimal persisted memory', async () => {
      const memoryPath = getMemoryPath(projectRoot);
      await fs.mkdir(path.dirname(memoryPath), { recursive: true });

      const {
        customNotes: _customNotes,
        userDirectives: _userDirectives,
        hotPaths: _hotPaths,
        ...minimalPersistedMemory
      } = createBaseMemory(projectRoot, {
        techStack: {
          languages: [
            {
              name: 'TypeScript',
              version: null,
              confidence: 'high',
              markers: ['tsconfig.json'],
            },
          ],
          frameworks: [],
          packageManager: 'npm',
          runtime: null,
        },
      });

      await fs.writeFile(
        memoryPath,
        JSON.stringify(minimalPersistedMemory),
        'utf-8',
      );

      const loaded = await loadProjectMemory(projectRoot);

      expect(loaded).not.toBeNull();
      expect(loaded?.customNotes).toEqual([]);
      expect(loaded?.userDirectives).toEqual([]);
      expect(loaded?.hotPaths).toEqual([]);
      expect(() => formatContextSummary(loaded!)).not.toThrow();
      expect(() => formatFullContext(loaded!)).not.toThrow();
    });

    it('should return null for invalid JSON', async () => {
      // Create the memory file's directory
      const memoryPath = getMemoryPath(projectRoot);
      await fs.mkdir(path.dirname(memoryPath), { recursive: true });

      // Write invalid JSON
      await fs.writeFile(memoryPath, 'invalid json', 'utf-8');

      const memory = await loadProjectMemory(projectRoot);
      expect(memory).toBeNull();
    });

    it('should return null for memory with missing required fields', async () => {
      // Create the memory file's directory
      const memoryPath = getMemoryPath(projectRoot);
      await fs.mkdir(path.dirname(memoryPath), { recursive: true });

      // Write incomplete memory
      await fs.writeFile(memoryPath, JSON.stringify({ version: SCHEMA_VERSION }), 'utf-8');

      const memory = await loadProjectMemory(projectRoot);
      expect(memory).toBeNull();
    });
  });

  describe('shouldRescan', () => {
    it('should return true if memory is older than 24 hours', () => {
      const oldTimestamp = Date.now() - 25 * 60 * 60 * 1000; // 25 hours ago
      const memory = createBaseMemory(projectRoot, { lastScanned: oldTimestamp,
        techStack: { languages: [], frameworks: [], packageManager: null, runtime: null },
        build: { buildCommand: null, testCommand: null, lintCommand: null, devCommand: null, scripts: {} },
        conventions: { namingStyle: null, importStyle: null, testPattern: null, fileOrganization: null },
        structure: { isMonorepo: false, workspaces: [], mainDirectories: [], gitBranches: null },
        customNotes: [],
      });

      expect(shouldRescan(memory)).toBe(true);
    });

    it('should return false if memory is recent', () => {
      const recentTimestamp = Date.now() - 1 * 60 * 60 * 1000; // 1 hour ago
      const memory = createBaseMemory(projectRoot, { lastScanned: recentTimestamp,
        techStack: { languages: [], frameworks: [], packageManager: null, runtime: null },
        build: { buildCommand: null, testCommand: null, lintCommand: null, devCommand: null, scripts: {} },
        conventions: { namingStyle: null, importStyle: null, testPattern: null, fileOrganization: null },
        structure: { isMonorepo: false, workspaces: [], mainDirectories: [], gitBranches: null },
        customNotes: [],
      });

      expect(shouldRescan(memory)).toBe(false);
    });
  });

  describe('partial and unexpected memory keeps its data', () => {
    it('keeps the fields a partial memory adds to its sections, on load and on the next save', async () => {
      const memoryPath = getMemoryPath(projectRoot);
      await fs.mkdir(path.dirname(memoryPath), { recursive: true });
      const persisted = {
        ...createBaseMemory(projectRoot),
        probe: 'top',
        techStack: {
          languages: [{ name: 'Go', version: null, confidence: 'high', markers: ['go.mod'], probe: 'lang' }],
          frameworks: [{ name: 'gin', version: null, category: 'backend', probe: 'framework' }],
          packageManager: null,
          runtime: null,
          probe: 'tech',
        },
        build: { buildCommand: 'go build', testCommand: null, lintCommand: null, devCommand: null, scripts: {}, probe: 'build' },
      };
      await fs.writeFile(memoryPath, JSON.stringify(persisted), 'utf-8');

      const loaded = await loadProjectMemory(projectRoot);
      await saveProjectMemory(projectRoot, loaded!);

      const saved = JSON.parse(await fs.readFile(memoryPath, 'utf-8'));
      expect(saved.probe).toBe('top');
      expect(saved.techStack.probe).toBe('tech');
      expect(saved.techStack.languages[0].probe).toBe('lang');
      expect(saved.techStack.frameworks[0].probe).toBe('framework');
      expect(saved.build.probe).toBe('build');
      expect(saved.build.buildCommand).toBe('go build');
    });

    it('reads a language and a framework written as a name, and a text section without splitting it into characters', async () => {
      const memoryPath = getMemoryPath(projectRoot);
      await fs.mkdir(path.dirname(memoryPath), { recursive: true });
      await fs.writeFile(memoryPath, JSON.stringify({
        ...createBaseMemory(projectRoot),
        techStack: { languages: 'TypeScript', frameworks: 'react', packageManager: 'pnpm', runtime: null },
        conventions: '2 spaces',
      }), 'utf-8');

      const loaded = await loadProjectMemory(projectRoot);

      expect(loaded?.techStack.languages.map(language => language.name)).toEqual(['TypeScript']);
      expect(loaded?.techStack.frameworks.map(framework => framework.name)).toEqual(['react']);
      expect(Object.keys(loaded!.conventions).sort()).toEqual(['fileOrganization', 'importStyle', 'namingStyle', 'testPattern']);
    });

    it('keeps a value of an unexpected type as it was written, on load and on the next save', async () => {
      const memoryPath = getMemoryPath(projectRoot);
      await fs.mkdir(path.dirname(memoryPath), { recursive: true });
      await fs.writeFile(memoryPath, JSON.stringify({
        ...createBaseMemory(projectRoot),
        techStack: { languages: [], frameworks: [], packageManager: 42, runtime: null },
        build: { ...createBaseMemory(projectRoot).build, buildCommand: ['make'] },
      }), 'utf-8');

      const loaded = await loadProjectMemory(projectRoot);
      expect(loaded?.techStack.packageManager).toBe(42);
      expect(loaded?.build.buildCommand).toEqual(['make']);

      await saveProjectMemory(projectRoot, loaded!);
      const saved = JSON.parse(await fs.readFile(memoryPath, 'utf-8'));
      expect(saved.techStack.packageManager).toBe(42);
      expect(saved.build.buildCommand).toEqual(['make']);
    });
  });

  describe('deleteProjectMemory', () => {
    it('should delete memory file if it exists', async () => {
      const memory = createBaseMemory(projectRoot, {
        techStack: { languages: [], frameworks: [], packageManager: null, runtime: null },
        build: { buildCommand: null, testCommand: null, lintCommand: null, devCommand: null, scripts: {} },
        conventions: { namingStyle: null, importStyle: null, testPattern: null, fileOrganization: null },
        structure: { isMonorepo: false, workspaces: [], mainDirectories: [], gitBranches: null },
        customNotes: [],
      });

      await saveProjectMemory(projectRoot, memory);
      await deleteProjectMemory(projectRoot);

      const loaded = await loadProjectMemory(projectRoot);
      expect(loaded).toBeNull();
    });

    it('should not throw error if memory file does not exist', async () => {
      await expect(deleteProjectMemory(projectRoot)).resolves.not.toThrow();
    });
  });
});
