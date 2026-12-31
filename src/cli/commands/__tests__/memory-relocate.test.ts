/**
 * Tests for `omc memory relocate`: the memory of a project is copied from the path it had before a rename or move. Nothing
 * is overwritten and nothing is removed from the old place.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import { dirname, join } from 'node:path';
import { memoryRelocateCommand } from '../memory-relocate.js';
import { memoryChangesListCommand, memoryChangesUndoCommand } from '../memory-changes.js';
import { getMemoryPath } from '../../../hooks/project-memory/storage.js';
import {
  autoMemoryDir,
  autoMemoryEnabled,
  autoMemoryProjectOf,
  movedProjectName,
} from '../../../../scripts/lib/auto-memory-store.mjs';
import { encodeProjectPath } from '../../../../scripts/lib/encode-project-path.mjs';
import {
  closeEvents,
  eventsDbPath,
  insertObservation,
  observationRows,
  openEvents,
} from '../../../../scripts/lib/observation-store.mjs';
import { historyDirOf, readChanges, recordMemoryChanges } from '../../../../scripts/lib/memory-history.mjs';
import { resolveOmcStateRoot } from '../../../../scripts/lib/state-root.mjs';

const REMOTE = 'https://example.com/shop-api.git';
const HISTORY_ON = { OMC_MEMORY_HISTORY: '1' };
// Switches and variables the command reads; each test starts without them.
const CLEARED = [
  'OMC_STATE_DIR',
  'OMC_PROJECT_MOVE',
  'OMC_MEMORY_HISTORY',
  'OMC_AUTO_MEMORY',
  'CLAUDE_CODE_PROJECT_DIR',
  'CLAUDE_CODE_PROJECT_DIR_NAME',
  'CLAUDE_CODE_DISABLE_AUTO_MEMORY',
];

let root: string;
let work: string;
let config: string;
let state: string;
let stdout: string[];
let stderr: string[];
const savedEnv: Record<string, string | undefined> = {};

function setEnv(name: string, value: string | undefined): void {
  if (!(name in savedEnv)) savedEnv[name] = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function stdoutText(): string {
  return stdout.join('\n');
}

function stderrText(): string {
  return stderr.join('\n');
}

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function read(path: string): string {
  return readFileSync(path, 'utf8');
}

// The Claude Code memory folder of a project path, as the command names it when no setting chooses another one.
function ccMemoryOf(path: string): string {
  return join(config, 'projects', encodeProjectPath(path), 'memory');
}

function consentFile(): string {
  return join(config, '.omc', 'auto-memory-consent.json');
}

function sha16(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

// A git checkout in the work folder; `git init` makes the .git folder the command looks for.
function gitProject(name: string): string {
  const dir = join(work, name);
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', dir]);
  return dir;
}

function withOrigin(dir: string): void {
  execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', REMOTE]);
}

function openDb(omcRoot: string, create: boolean) {
  const db = openEvents(omcRoot, { create });
  if (db === null) throw new Error(`no events database under ${omcRoot}`);
  return db;
}

// The files of one folder, by name, with their text.
function snapshot(dir: string): Record<string, string> {
  const files: Record<string, string> = {};
  if (!existsSync(dir)) return files;
  for (const name of readdirSync(dir)) files[name] = read(join(dir, name));
  return files;
}

// Writes memory files the way a session's Write does, and records them with the text before and after.
function sessionWrite(memoryDir: string, session: string, files: Record<string, string>): void {
  const own: Record<string, { before: string | null; after: string }> = {};
  for (const [name, text] of Object.entries(files)) {
    const path = join(memoryDir, name);
    own[name] = { before: existsSync(path) ? read(path) : null, after: text };
    write(path, text);
  }
  recordMemoryChanges({ memoryDir, sessionId: session, event: 'tool', own });
}

function run(scope: { project: string; from?: string; dryRun?: boolean; dismiss?: boolean }): Promise<number> {
  return memoryRelocateCommand(scope);
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(os.tmpdir(), 'memory-relocate-')));
  work = join(root, 'work');
  config = join(root, 'config');
  state = join(root, 'state');
  for (const dir of [work, config, join(root, 'home')]) mkdirSync(dir, { recursive: true });
  setEnv('HOME', join(root, 'home'));
  setEnv('OMC_HOME', join(root, 'omc-home'));
  setEnv('CLAUDE_CONFIG_DIR', config);
  for (const name of CLEARED) setEnv(name, undefined);
  stdout = [];
  stderr = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    stdout.push(args.map(String).join(' '));
  });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    stderr.push(args.map(String).join(' '));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
  for (const [name, value] of Object.entries(savedEnv)) setEnv(name, value);
  for (const name of Object.keys(savedEnv)) delete savedEnv[name];
});

describe('omc memory relocate', () => {
  it('merges MEMORY.md: the new lines stay and the old lines the new file lacks go to its end', async () => {
    const project = gitProject('shop-api');
    const oldPath = join(work, 'shop');
    write(join(ccMemoryOf(oldPath), 'MEMORY.md'), 'A\nB\n');
    write(join(ccMemoryOf(project), 'MEMORY.md'), 'B\nC\n');

    expect(await run({ project, from: oldPath })).toBe(0);
    expect(read(join(ccMemoryOf(project), 'MEMORY.md'))).toBe('B\nC\nA\n');
    expect(read(join(ccMemoryOf(oldPath), 'MEMORY.md'))).toBe('A\nB\n');
  });

  it('keeps the current file when another file differs, and names the old one', async () => {
    const project = gitProject('shop-api');
    const oldPath = join(work, 'shop');
    write(join(ccMemoryOf(oldPath), 'x.md'), 'old\n');
    write(join(ccMemoryOf(project), 'x.md'), 'new\n');

    expect(await run({ project, from: oldPath })).toBe(0);
    expect(read(join(ccMemoryOf(project), 'x.md'))).toBe('new\n');
    expect(stdoutText()).toContain('kept the current x.md');
    expect(stdoutText()).toContain(join(ccMemoryOf(oldPath), 'x.md'));
  });

  it('refuses an old path that still exists as a folder of its own', async () => {
    const project = gitProject('shop-api');
    const other = join(work, 'other');
    mkdirSync(other);
    write(join(ccMemoryOf(other), 'x.md'), 'old\n');
    write(join(ccMemoryOf(project), 'MEMORY.md'), 'N\n');

    expect(await run({ project, from: other })).toBe(1);
    expect(stderrText()).toContain('still exists, so this is a copy, not a move. Nothing was changed.');
    expect(existsSync(join(ccMemoryOf(project), 'x.md'))).toBe(false);
    expect(read(join(ccMemoryOf(project), 'MEMORY.md'))).toBe('N\n');
  });

  it('takes a symbolic link to the new folder as the old path and copies its memory', async () => {
    const project = gitProject('shop-api');
    const oldPath = join(work, 'shop');
    symlinkSync(project, oldPath);
    write(join(ccMemoryOf(oldPath), 'x.md'), 'old\n');

    expect(await run({ project, from: oldPath })).toBe(0);
    expect(read(join(ccMemoryOf(project), 'x.md'))).toBe('old\n');
  });

  it('writes nothing in dry-run: the listed decisions, the target files and the consent file stay the same', async () => {
    setEnv('OMC_MEMORY_HISTORY', '1');
    const project = gitProject('shop-api');
    const oldPath = join(work, 'shop');
    write(join(ccMemoryOf(oldPath), 'MEMORY.md'), 'A\n');
    write(join(ccMemoryOf(oldPath), 'x.md'), 'X\n');
    write(join(ccMemoryOf(project), 'MEMORY.md'), 'B\n');
    write(consentFile(), JSON.stringify({ [movedProjectName(oldPath)]: true }));
    const memoryBefore = snapshot(ccMemoryOf(project));
    const consentBefore = read(consentFile());

    expect(await run({ project, from: oldPath, dryRun: true })).toBe(0);
    expect(snapshot(ccMemoryOf(project))).toEqual(memoryBefore);
    expect(read(consentFile())).toBe(consentBefore);
    expect(existsSync(historyDirOf(ccMemoryOf(project)))).toBe(false);
    expect(stdoutText()).toContain('copied x.md');
    expect(stdoutText()).toContain('merged MEMORY.md');
  });

  it('takes a project memory file of a new state folder with the old directives, and sets the new project root', async () => {
    setEnv('OMC_STATE_DIR', state);
    const project = gitProject('shop-api');
    withOrigin(project);
    const oldPath = join(work, 'shop');
    // The state folder is named by the folder name and the hash of the origin, so only the name part changes.
    const hash = sha16(REMOTE);
    const oldState = join(state, `shop-${hash}`);
    const newState = join(state, `shop-api-${hash}`);
    write(
      join(oldState, 'project-memory.json'),
      JSON.stringify({
        version: '1',
        lastScanned: 1,
        projectRoot: oldPath,
        customNotes: [],
        userDirectives: [{ timestamp: 1, directive: 'Use pnpm', context: '', source: 'explicit', priority: 'normal' }],
      }),
    );
    write(
      join(newState, 'project-memory.json'),
      JSON.stringify({ version: '1', lastScanned: 2, projectRoot: project, customNotes: [], userDirectives: [] }),
    );

    expect(await run({ project, from: oldPath })).toBe(0);
    const memory = JSON.parse(read(join(newState, 'project-memory.json'))) as {
      projectRoot: string;
      userDirectives: { directive: string }[];
    };
    expect(memory.userDirectives.map((item) => item.directive)).toContain('Use pnpm');
    expect(memory.projectRoot).toBe(project);
  });

  it('keeps the events database of the new place byte for byte when it has one, and never copies a log file', async () => {
    setEnv('OMC_STATE_DIR', state);
    const project = gitProject('shop-api');
    withOrigin(project);
    const oldPath = join(work, 'shop');
    const hash = sha16(REMOTE);
    const oldState = join(state, `shop-${hash}`);
    const newState = join(state, `shop-api-${hash}`);
    const target = openDb(newState, true);
    insertObservation(target, 's1', 1, { type: 'note', title: 'target row' });
    closeEvents(target);
    const source = openDb(oldState, true);
    insertObservation(source, 's1', 2, { type: 'note', title: 'source row' });
    expect(existsSync(`${eventsDbPath(oldState)}-wal`)).toBe(true);
    const before = readFileSync(eventsDbPath(newState));

    expect(await run({ project, from: oldPath })).toBe(0);
    expect(readFileSync(eventsDbPath(newState))).toEqual(before);
    expect(existsSync(`${eventsDbPath(newState)}-wal`)).toBe(false);
    closeEvents(source);
  });

  it('copies the rows that exist only in the log of the old events database when the new place has none', async () => {
    setEnv('OMC_STATE_DIR', state);
    const project = gitProject('shop-api');
    withOrigin(project);
    const oldPath = join(work, 'shop');
    const hash = sha16(REMOTE);
    const oldState = join(state, `shop-${hash}`);
    const newState = join(state, `shop-api-${hash}`);
    const source = openDb(oldState, true);
    insertObservation(source, 's1', 2, { type: 'note', title: 'source row' });

    expect(await run({ project, from: oldPath })).toBe(0);
    expect(stdoutText()).toContain('copied state/observations/events.db');
    const copied = openDb(newState, false);
    expect(observationRows(copied).map((row) => row.title)).toEqual(['source row']);
    closeEvents(copied);
    closeEvents(source);
  });

  it('does not copy run state of the old state folder, and says so', async () => {
    setEnv('OMC_STATE_DIR', state);
    const project = gitProject('shop-api');
    withOrigin(project);
    const oldPath = join(work, 'shop');
    const hash = sha16(REMOTE);
    const oldState = join(state, `shop-${hash}`);
    const newState = join(state, `shop-api-${hash}`);
    write(join(oldState, 'notepad.md'), 'N\n');
    write(join(oldState, 'state', 'sessions', 'x', 'ralph-state.json'), '{}');

    expect(await run({ project, from: oldPath })).toBe(0);
    expect(read(join(newState, 'notepad.md'))).toBe('N\n');
    expect(existsSync(join(newState, 'state', 'sessions'))).toBe(false);
    expect(stdoutText()).toContain('were not copied');
    expect(stdoutText()).toContain(oldState);
  });

  it('records the copies and the merge as one change that --undo takes back, and merges the old history in', async () => {
    setEnv('OMC_MEMORY_HISTORY', '1');
    const project = gitProject('shop-api');
    const oldPath = join(work, 'shop');
    const oldMemory = ccMemoryOf(oldPath);
    const newMemory = ccMemoryOf(project);
    write(join(oldMemory, 'MEMORY.md'), 'A\n');
    recordMemoryChanges({ memoryDir: oldMemory, sessionId: '', event: 'start' });
    sessionWrite(oldMemory, 's1', { 'MEMORY.md': 'A\nB\n' });
    write(join(oldMemory, 'x.md'), 'X\n');
    write(join(oldMemory, 'y.md'), 'Y\n');
    write(join(newMemory, 'MEMORY.md'), 'B\nC\n');
    recordMemoryChanges({ memoryDir: newMemory, sessionId: '', event: 'start' });

    expect(await run({ project, from: oldPath })).toBe(0);
    expect(read(join(newMemory, 'MEMORY.md'))).toBe('B\nC\nA\n');
    const relocated = readChanges(newMemory).filter((row) => row.event === 'relocate');
    expect(relocated).toHaveLength(1);
    expect(relocated[0].files.map((file) => file.name).sort()).toEqual(['MEMORY.md', 'x.md', 'y.md']);

    stdout.length = 0;
    expect(await memoryChangesListCommand({ project, env: { ...process.env, ...HISTORY_ON } })).toBe(0);
    expect(stdoutText()).toContain('s1');

    expect(await memoryChangesUndoCommand(relocated[0].id, { project, env: { ...process.env, ...HISTORY_ON } })).toBe(0);
    expect(read(join(newMemory, 'MEMORY.md'))).toBe('B\nC\n');
    expect(existsSync(join(newMemory, 'x.md'))).toBe(false);
    expect(existsSync(join(newMemory, 'y.md'))).toBe(false);
  });

  it('takes the file of the newest old path when two old paths hold different y.md', async () => {
    setEnv('OMC_PROJECT_MOVE', '1');
    const a = gitProject('a');
    expect(await run({ project: a })).toBe(0);
    write(join(ccMemoryOf(a), 'y.md'), 'A-old\n');
    const b = join(work, 'b');
    renameSync(a, b);
    // Noticed at b: the old path a becomes a source. Dry-run leaves the memory as it is.
    expect(await run({ project: b, dryRun: true })).toBe(0);
    write(join(ccMemoryOf(b), 'y.md'), 'B-new\n');
    const c = join(work, 'c');
    renameSync(b, c);

    expect(await run({ project: c })).toBe(0);
    expect(read(join(ccMemoryOf(c), 'y.md'))).toBe('B-new\n');
    expect(stdoutText()).toContain('kept the current y.md');
  });

  it('copies the project memory of a folder outside git, with its old directives', async () => {
    setEnv('OMC_STATE_DIR', state);
    const project = join(work, 'shop-api');
    mkdirSync(project, { recursive: true });
    const oldPath = join(work, 'shop');
    const omcRoot = join(state, 'non-git');
    write(
      join(omcRoot, 'project-memory', `shop-${sha16(oldPath)}.json`),
      JSON.stringify({
        version: '1',
        lastScanned: 1,
        projectRoot: oldPath,
        customNotes: [],
        userDirectives: [{ timestamp: 1, directive: 'Use pnpm', context: '', source: 'explicit', priority: 'normal' }],
      }),
    );

    expect(await run({ project, from: oldPath })).toBe(0);
    const memory = JSON.parse(read(getMemoryPath(project))) as {
      projectRoot: string;
      userDirectives: { directive: string }[];
    };
    expect(memory.userDirectives.map((item) => item.directive)).toContain('Use pnpm');
    expect(memory.projectRoot).toBe(project);
  });

  it('copies only the memory files that are missing, and a second run finds nothing to copy', async () => {
    const project = gitProject('shop-api');
    const oldPath = join(work, 'shop');
    write(join(ccMemoryOf(oldPath), 'MEMORY.md'), 'A\n');
    write(join(ccMemoryOf(oldPath), 'session-1.jsonl'), '{}\n');

    expect(await run({ project, from: oldPath })).toBe(0);
    expect(read(join(ccMemoryOf(project), 'MEMORY.md'))).toBe('A\n');
    expect(existsSync(join(ccMemoryOf(project), 'session-1.jsonl'))).toBe(false);

    stdout.length = 0;
    expect(await run({ project, from: oldPath })).toBe(0);
    expect(stdoutText()).toContain('Nothing to relocate');
  });

  it('copies the auto memory store under the state root of the project, with its consent', async () => {
    const project = gitProject('shop-api');
    const oldPath = join(work, 'shop');
    const oldStore = join(project, '.omc', 'auto-memory', movedProjectName(oldPath));
    write(join(oldStore, 'raw', 's1.md'), 'extract\n');
    write(join(oldStore, 'memory_summary.md'), 'Old summary\n');
    write(consentFile(), JSON.stringify({ [movedProjectName(oldPath)]: true }));

    expect(await run({ project, from: oldPath })).toBe(0);
    const omcRoot = await resolveOmcStateRoot(project);
    const store = autoMemoryDir(omcRoot, autoMemoryProjectOf(project));
    expect(read(join(store, 'memory_summary.md')).trim()).toBe('Old summary');
    expect(read(join(store, 'raw', 's1.md'))).toBe('extract\n');
    expect(autoMemoryEnabled({}, project)).toBe(true);
    expect(stdoutText()).toContain('Automatic memory stays on for this project.');
  });

  it('copies the auto memory store without consent, and automatic memory stays off', async () => {
    const project = gitProject('shop-api');
    const oldPath = join(work, 'shop');
    const oldStore = join(project, '.omc', 'auto-memory', movedProjectName(oldPath));
    write(join(oldStore, 'memory_summary.md'), 'Old summary\n');

    expect(await run({ project, from: oldPath })).toBe(0);
    const omcRoot = await resolveOmcStateRoot(project);
    const store = autoMemoryDir(omcRoot, autoMemoryProjectOf(project));
    expect(read(join(store, 'memory_summary.md')).trim()).toBe('Old summary');
    expect(autoMemoryEnabled({}, project)).toBe(false);
    expect(stdoutText()).not.toContain('Automatic memory stays on for this project.');
  });

  it('writes no history and no change row when OMC_MEMORY_HISTORY is 0, but still copies the memory', async () => {
    setEnv('OMC_MEMORY_HISTORY', '0');
    const project = gitProject('shop-api');
    const oldPath = join(work, 'shop');
    write(join(ccMemoryOf(oldPath), 'x.md'), 'X\n');

    expect(await run({ project, from: oldPath })).toBe(0);
    expect(read(join(ccMemoryOf(project), 'x.md'))).toBe('X\n');
    expect(existsSync(historyDirOf(ccMemoryOf(project)))).toBe(false);
  });

  it('names the --from and OMC_PROJECT_MOVE=1 ways when neither is given', async () => {
    const project = gitProject('shop-api');

    expect(await run({ project })).toBe(0);
    expect(stdoutText()).toContain('--from');
    expect(stdoutText()).toContain('OMC_PROJECT_MOVE=1');
  });
});
