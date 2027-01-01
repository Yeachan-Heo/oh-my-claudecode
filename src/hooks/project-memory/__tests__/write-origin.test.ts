/**
 * A project memory write made by a hook takes the session directory as its write origin, not the process directory. The process
 * stands in the main checkout; the session runs in a linked worktree whose .claude/omc.jsonc turns security.disableExternalLLM on.
 * The publish queue then names the worktree and keeps only the local Obsidian sink.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listPublishQueue, publishQueueDir, readPublishEntry, type PublishEntry } from '../../../features/memory-publish/queue.js';
import { SCHEMA_VERSION } from '../constants.js';
import { learnFromToolOutput } from '../learner.js';
import { saveProjectMemory } from '../storage.js';
import type { ProjectMemory } from '../types.js';

vi.mock('../../../features/memory-publish/drainer.js', async importOriginal => ({ ...(await importOriginal<typeof import('../../../features/memory-publish/drainer.js')>()), startPublishDrain: () => {} }));

// Node.js version output: the hook learns it as a custom note, which is one publish entry.
const NODE_OUTPUT = 'Node.js v20.10.0';

let parent: string;
let main: string;
let linked: string;
let savedCwd: string;

function memoryOf(root: string): ProjectMemory {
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
  };
}

const queued = (): PublishEntry[] => listPublishQueue(main).map(name => readPublishEntry(publishQueueDir(main), name)!);

/** Bans the external LLM for the worktree, as a user does by writing the security section of its project file. */
function banExternalLlm(dir: string): void {
  mkdirSync(join(dir, '.claude'), { recursive: true });
  writeFileSync(join(dir, '.claude', 'omc.jsonc'), JSON.stringify({ security: { disableExternalLLM: true } }));
}

beforeEach(async () => {
  savedCwd = process.cwd();
  parent = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-write-origin-')));
  const home = join(parent, 'home');
  main = join(parent, 'main');
  linked = join(parent, 'feature');
  mkdirSync(home);
  mkdirSync(main);
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('XDG_CONFIG_HOME', '');
  vi.stubEnv('GIT_AUTHOR_NAME', 'omc-test');
  vi.stubEnv('GIT_AUTHOR_EMAIL', 'omc-test@example.com');
  vi.stubEnv('GIT_COMMITTER_NAME', 'omc-test');
  vi.stubEnv('GIT_COMMITTER_EMAIL', 'omc-test@example.com');
  execFileSync('git', ['init', '-q'], { cwd: main });
  execFileSync('git', ['commit', '--allow-empty', '-q', '-m', 'init'], { cwd: main });
  execFileSync('git', ['worktree', 'add', '-q', '-b', 'feature', linked], { cwd: main });
  linked = realpathSync.native(linked);

  vi.stubEnv('OMC_MEMORY_PUBLISH', '1');
  vi.stubEnv('OMC_MEMORY_PUBLISH_OBSIDIAN_VAULT', '/unused/vault');
  vi.stubEnv('OMC_MEMORY_PUBLISH_GBRAIN', '1');
  vi.stubEnv('OMC_MEMORY_PUBLISH_NOTION', '');
  vi.stubEnv('OMC_MEMORY_PUBLISH_EXCLUDE', '');
  vi.stubEnv('CLAUDE_CODE_SESSION_ID', '');
  vi.stubEnv('OMC_SECURITY', '');
  vi.stubEnv('OMC_PUBLIC_BOUNDARY', '');

  process.chdir(main);
  await saveProjectMemory(main, memoryOf(main));
});

afterEach(() => {
  process.chdir(savedCwd);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(parent, { recursive: true, force: true });
});

describe('project memory write of a hook', () => {
  it('queues only the Obsidian sink for the session worktree when that worktree bans the external LLM', async () => {
    banExternalLlm(linked);

    await learnFromToolOutput('Bash', { command: 'node --version' }, NODE_OUTPUT, main, undefined, linked);

    expect(queued()).toHaveLength(1);
    expect(queued()[0].sinks).toEqual(['obsidian']);
    expect(queued()[0].cwd).toBe(linked);
  });

  it('queues the Obsidian and gbrain sinks for the session worktree when nothing bans the external LLM', async () => {
    await learnFromToolOutput('Bash', { command: 'node --version' }, NODE_OUTPUT, main, undefined, linked);

    expect(queued()).toHaveLength(1);
    expect(queued()[0].sinks).toEqual(['obsidian', 'gbrain']);
    expect(queued()[0].cwd).toBe(linked);
  });
});
