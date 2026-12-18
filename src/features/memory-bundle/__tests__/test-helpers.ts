import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe } from 'vitest';
import { SCHEMA_VERSION } from '../../../hooks/project-memory/constants.js';
import { saveProjectMemory } from '../../../hooks/project-memory/storage.js';
import type { ProjectMemory, CustomNote, UserDirective } from '../../../hooks/project-memory/types.js';

/** The suite runs only where the fake child is a POSIX shell script. */
export const describeIfPosix = process.platform === 'win32' ? describe.skip : describe;

/**
 * A fresh directory that is a git repository. OMC keeps the state of a non-git directory in one shared location, so every fixture
 * project must be a repository to have its own memory set.
 */
export function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  execFileSync('git', ['init', '-q', dir], { stdio: 'ignore' });
  return dir;
}

export function writeText(path: string, content: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

/** A project memory with every required field; the lists hold what a test passes. */
export function projectMemoryFor(root: string, overrides: Partial<ProjectMemory> = {}): ProjectMemory {
  return {
    version: SCHEMA_VERSION,
    lastScanned: Date.now(),
    projectRoot: root,
    techStack: { languages: [], frameworks: [], packageManager: null, runtime: null },
    build: { buildCommand: null, testCommand: null, lintCommand: null, devCommand: null, scripts: {} },
    conventions: { namingStyle: null, importStyle: null, testPattern: null, fileOrganization: null },
    structure: { isMonorepo: false, workspaces: [], mainDirectories: [], gitBranches: null },
    customNotes: [],
    directoryMap: {},
    hotPaths: [],
    userDirectives: [],
    ...overrides,
  } as ProjectMemory;
}

export async function writeProjectMemory(root: string, notes: CustomNote[], directives: UserDirective[] = []): Promise<void> {
  await saveProjectMemory(root, projectMemoryFor(root, { customNotes: notes, userDirectives: directives }));
}

export function note(content: string, timestamp = Date.UTC(2026, 11, 1)): CustomNote {
  return { timestamp, source: 'manual', category: 'build', content };
}
