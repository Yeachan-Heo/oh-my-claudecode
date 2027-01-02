/**
 * `omc memory consolidate --undo`, run against a temporary git project: the lines it prints for the notes it unmarks and for the
 * notes it keeps. What the undo does to the notes and pages is tested in features/memory/__tests__/consolidate.test.ts.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { noteId } from '../../../hooks/project-memory/note-id.js';
import { SCHEMA_VERSION } from '../../../hooks/project-memory/constants.js';
import { loadProjectMemory, saveProjectMemory } from '../../../hooks/project-memory/storage.js';
import type { CustomNote, ProjectMemory } from '../../../hooks/project-memory/types.js';
import { runWikiLifecycle } from '../../../hooks/wiki/lifecycle.js';
import { listEntries } from '../../../features/memory/entries.js';
import { clearWorktreeCache } from '../../../lib/worktree-paths.js';
import { memoryConsolidateCommand } from '../memory.js';

const NOTE_TEXT = 'Deploy runs on Thursday.';

const ENV_KEYS = [
  'CLAUDE_CODE_SESSION_ID',
  'HOME',
  'OMC_HOME',
  'OMC_MEMORY',
  'OMC_MEMORY_GUARD',
  'OMC_OFF_RECORD',
  'OMC_STATE_DIR',
  'OMC_WIKI_HISTORY',
  'USERPROFILE',
] as const;

const saved: Record<string, string | undefined> = {};
let base = '';

beforeEach(() => {
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'memory-consolidate-cli-')));
  process.env.HOME = join(base, 'home');
  process.env.USERPROFILE = process.env.HOME;
  process.env.OMC_HOME = join(base, 'omc');
  mkdirSync(process.env.HOME, { recursive: true });
  // The move needs the wiki history, which OMC_MEMORY=1 turns on.
  process.env.OMC_MEMORY = '1';
  process.env.CLAUDE_CODE_SESSION_ID = 'memory-consolidate-cli-session';
  clearWorktreeCache();
});

afterEach(() => {
  clearWorktreeCache();
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(base, { recursive: true, force: true });
});

/** A git repository: the command finds its project memory from the directory it is given. */
function gitProject(): string {
  const dir = join(base, 'repo');
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' });
  clearWorktreeCache();
  return dir;
}

/** The lines the command logs, in order. */
function capture(): { logs: string[]; logger: { log: (message?: unknown) => void; error: (message?: unknown) => void } } {
  const logs: string[] = [];
  return {
    logs,
    logger: {
      log: (message?: unknown) => {
        logs.push(String(message));
      },
      error: (message?: unknown) => {
        logs.push(String(message));
      },
    },
  };
}

function manual(content: string, timestamp: number): CustomNote {
  return { timestamp, source: 'manual', category: 'deploy', content };
}

async function saveNotes(dir: string, customNotes: CustomNote[]): Promise<void> {
  const memory: ProjectMemory = {
    version: SCHEMA_VERSION,
    lastScanned: 1,
    projectRoot: dir,
    techStack: { languages: [], frameworks: [], packageManager: null, runtime: null },
    build: { buildCommand: null, testCommand: null, lintCommand: null, devCommand: null, scripts: {} },
    conventions: { namingStyle: null, importStyle: null, testPattern: null, fileOrganization: null },
    structure: { isMonorepo: false, workspaces: [], mainDirectories: [], gitBranches: null },
    customNotes,
    directoryMap: {},
    hotPaths: [],
    userDirectives: [],
  };
  await saveProjectMemory(dir, memory, { throwOnError: true });
}

/** Runs the preview and returns the run id it prints. */
async function previewRun(dir: string): Promise<string> {
  const out = capture();
  expect(await memoryConsolidateCommand({ project: dir }, out.logger)).toBe(0);
  const runLine = out.logs.find(line => line.startsWith('Run '));
  const match = /^Run (\S+): /.exec(runLine ?? '');
  if (match === null) throw new Error(`the preview printed no run line: ${out.logs.join('\n')}`);
  return match[1];
}

describe('omc memory consolidate --undo prints what it keeps', () => {
  it('names a note it keeps, with its reason, when its page was edited after the move', async () => {
    const dir = gitProject();
    const note = manual(NOTE_TEXT, 1);
    await saveNotes(dir, [note]);
    const runId = await previewRun(dir);
    expect(await memoryConsolidateCommand({ apply: runId, project: dir }, capture().logger)).toBe(0);
    const [page] = listEntries(dir);
    runWikiLifecycle(dir, {
      action: 'edit',
      page: page.id,
      content: 'Deploy runs on Friday.',
      expectedRevision: page.revision,
      requestId: 'test-edit-after-move',
      reason: 'edited by hand in a test',
    });

    const undo = capture();
    expect(await memoryConsolidateCommand({ undo: runId, project: dir }, undo.logger)).toBe(0);

    expect(undo.logs).toHaveLength(2);
    expect(undo.logs[0]).toBe('unmarked 0 notes; withdrew 0 pages: none');
    expect(undo.logs[1].startsWith(`kept ${noteId(note)}: `)).toBe(true);
    expect(undo.logs[1]).toContain(page.id);
    // The note keeps its mark: the command unmarks only what it restores.
    expect((await loadProjectMemory(dir))?.customNotes[0].moved).toEqual({ page: page.id, sha256: expect.any(String) });
  });

  it('prints no kept line when every note is restored', async () => {
    const dir = gitProject();
    await saveNotes(dir, [manual(NOTE_TEXT, 1)]);
    const runId = await previewRun(dir);
    expect(await memoryConsolidateCommand({ apply: runId, project: dir }, capture().logger)).toBe(0);

    const undo = capture();
    expect(await memoryConsolidateCommand({ undo: runId, project: dir }, undo.logger)).toBe(0);

    expect(undo.logs).toHaveLength(1);
    expect(undo.logs[0]).toMatch(/^unmarked 1 notes; withdrew 1 pages: /);
  });
});
