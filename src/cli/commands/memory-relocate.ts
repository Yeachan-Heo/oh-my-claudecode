/**
 * `omc memory relocate` - copies the memory of this project from the path it had before a rename or move. Nothing is
 * overwritten and nothing is removed from the old place. The old path comes from OMC's record of moves (OMC_PROJECT_MOVE=1)
 * or from --from. Copies, merges and history rows are recorded with OMC_MEMORY_HISTORY=1.
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  constants as fsConstants,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import type { Command } from 'commander';
import { atomicWriteFileSync, atomicWriteJson } from '../../lib/atomic-write.js';
import { terminalText } from '../../lib/terminal-text.js';
import { getProjectIdentifier } from '../../lib/worktree-paths.js';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import { getMemoryPath, withProjectMemoryLock } from '../../hooks/project-memory/storage.js';
import type { ProjectMemory } from '../../hooks/project-memory/types.js';
import { autoMemoryDir, autoMemoryProjectOf, carryConsent, movedProjectName } from '../../../scripts/lib/auto-memory-store.mjs';
import { gitRoot } from '../../../scripts/lib/auto-checkpoint-switch.mjs';
import { encodeProjectPath } from '../../../scripts/lib/encode-project-path.mjs';
import { eventsDbPath, vacuumEventsInto } from '../../../scripts/lib/observation-store.mjs';
import { defaultMemoryDir, locateNativeMemory } from '../../../scripts/lib/native-memory-dir.mjs';
import { checkProjectMove, settleProjectMove, type ProjectPlace } from '../../../scripts/lib/project-move.mjs';
import {
  mergeHistory,
  memoryHistoryOn,
  recordMemoryChanges,
  type MemoryWrittenPair,
} from '../../../scripts/lib/memory-history.mjs';
import { resolveOmcStateRoot } from '../../../scripts/lib/state-root.mjs';

const MEMORY_INDEX = 'MEMORY.md';
const EVENTS_LABEL = 'state/observations/events.db';

const NOT_ON_MESSAGE =
  'Nothing to relocate: OMC finds moved projects only with OMC_PROJECT_MOVE=1. Name the old path with --from <path>, or set OMC_PROJECT_MOVE=1.';
const NOTHING_KNOWN =
  'Nothing to relocate: OMC knows no earlier path of this project. If it moved, name the old path with --from <path>.';
const NOTHING_LEFT = 'Nothing to relocate: the memory under the old path is already here.';
const SETTINGS_NOT_COPIED =
  'The settings of this project choose where Claude Code keeps its memory, so it was not copied.';
const STAYS_ON = 'Automatic memory stays on for this project.';
const WILL_NOT_OFFER = 'OMC will not offer this move again.';
const DONE_TAIL =
  'The old files were not removed. Open sessions read the memory after /clear or a restart. ' +
  'Earlier conversations stay where they are; claude --resume <id> finds them from any folder.';

export interface MemoryRelocateScope {
  /** Project directory; the current directory by default. */
  project?: string;
  /** The old path of the project, named by hand. */
  from?: string;
  dryRun?: boolean;
  dismiss?: boolean;
  /** Environment for the switches; process.env by default. */
  env?: NodeJS.ProcessEnv;
}

interface Context {
  /** Real path of the project root: the git top level, else CLAUDE_PROJECT_DIR or the directory. */
  root: string;
  env: NodeJS.ProcessEnv;
  inGit: boolean;
  /** The OMC state root of the project. */
  omcRoot: string;
  /** The project of the automatic memory, and the state root its store lives under. */
  autoRoot: string;
  autoOmcRoot: string;
}

interface Tally {
  copied: number;
  merged: number;
  kept: number;
  failed: boolean;
}

interface Run {
  dryRun: boolean;
  history: boolean;
  /** The Claude Code memory folder of the project; null when the settings choose another place. */
  memoryDir: string | null;
  tally: Tally;
}

interface CopyItem {
  label: string;
  from: string;
  to: string;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function report(code: number, message: string): number {
  if (code === 0) console.log(message);
  else console.error(message);
  return code;
}

function realOf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

const sameDir = (a: string, b: string): boolean => realOf(a) === realOf(b);
const sha16 = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 16);
const stripCr = (line: string): string => line.replace(/\r$/, '');

function isFileAt(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isDirAt(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

// The regular, visible files of one folder that end with `suffix`, by name.
function listed(dir: string, suffix: string): string[] {
  if (!isDirAt(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(suffix) && !entry.name.startsWith('.'))
    .map((entry) => entry.name)
    .sort();
}

// The copy items of the relative paths that exist as files under `fromDir`.
function relItems(fromDir: string, toDir: string, rels: string[]): CopyItem[] {
  return rels
    .filter((rel) => isFileAt(join(fromDir, rel)))
    .map((rel) => ({ label: rel, from: join(fromDir, rel), to: join(toDir, rel) }));
}

const safeName = (name: string): string => name.replace(/[^A-Za-z0-9_-]/g, '_');

// The name a folder of the project had at `from`: the sanitized basename and the hash of the path text. The hash is kept when the
// current one is not the hash of the root path (a remote or a workspace id names the state then).
function movedIdentifierOf(from: string, ctx: Context): string {
  const current = getProjectIdentifier(ctx.root, ctx.env);
  const hash = current.slice(-16) === sha16(ctx.root) ? sha16(from) : current.slice(-16);
  return `${safeName(basename(from))}-${hash}`;
}

// The place a project had at `from`, built from the path text only: the old folder may be gone.
function placeFromPath(from: string, ctx: Context): ProjectPlace {
  const memoryDir = join(getClaudeConfigDir(), 'projects', encodeProjectPath(from), 'memory');
  if (!ctx.inGit) {
    const name = safeName(basename(from)) || 'root';
    return {
      path: from,
      memoryDir,
      omcRoot: null,
      projectMemory: join(ctx.omcRoot, 'project-memory', `${name}-${sha16(from)}.json`),
    };
  }
  const omcRoot = ctx.env.OMC_STATE_DIR ? join(ctx.env.OMC_STATE_DIR, movedIdentifierOf(from, ctx)) : null;
  return { path: from, memoryDir, omcRoot, projectMemory: null };
}

async function contextOf(directory: string, env: NodeJS.ProcessEnv): Promise<Context> {
  const repo = gitRoot(directory);
  const root = realOf(repo ?? (env.CLAUDE_PROJECT_DIR ? resolve(env.CLAUDE_PROJECT_DIR) : directory));
  const autoRoot = autoMemoryProjectOf(directory);
  return {
    root,
    env,
    inGit: repo !== null,
    omcRoot: await resolveOmcStateRoot(directory),
    autoRoot,
    autoOmcRoot: await resolveOmcStateRoot(autoRoot),
  };
}

function note(run: Run, kind: 'copied' | 'merged', label: string): void {
  run.tally[kind] += 1;
  console.log(`${kind} ${terminalText(label)}`);
}

function keep(run: Run, label: string, oldPath: string): void {
  run.tally.kept += 1;
  console.log(`kept the current ${terminalText(label)}; the old one is at ${terminalText(oldPath)}`);
}

function fail(run: Run, label: string, error: unknown): void {
  run.tally.failed = true;
  console.error(`could not copy ${terminalText(label)}: ${errorMessage(error)}`);
}

// Copies the items whose target is missing; keeps a target that differs and changes nothing that is the same.
function copyMissing(run: Run, items: CopyItem[]): void {
  for (const item of items) {
    try {
      const incoming = readFileSync(item.from);
      if (!existsSync(item.to)) {
        if (!run.dryRun) {
          mkdirSync(dirname(item.to), { recursive: true });
          copyFileSync(item.from, item.to, fsConstants.COPYFILE_EXCL);
        }
        note(run, 'copied', item.label);
        continue;
      }
      if (!readFileSync(item.to).equals(incoming)) keep(run, item.label, item.from);
    } catch (error) {
      fail(run, item.label, error);
    }
  }
}

// Adds the non-empty lines of `incoming` that `current` does not have, at its end. Returns `current` when none is missing.
function appendMissingLines(current: string, incoming: string): string {
  const eol = current.includes('\r\n') ? '\r\n' : '\n';
  const have = new Set(current.split('\n').map(stripCr));
  const missing: string[] = [];
  for (const line of incoming.split('\n').map(stripCr)) {
    if (line.trim() === '' || have.has(line)) continue;
    have.add(line);
    missing.push(line);
  }
  if (missing.length === 0) return current;
  const base = current === '' || current.endsWith('\n') ? current : `${current}${eol}`;
  return `${base}${missing.join(eol)}${eol}`;
}

// Claude Code's memory: the top-level *.md files. MEMORY.md is merged; a different other file is kept. One history row per source.
function copyClaudeMemory(source: ProjectPlace, run: Run): void {
  const target = run.memoryDir;
  const from = source.memoryDir;
  if (target === null || from === null || !isDirAt(from) || sameDir(from, target)) return;
  if (run.history && !run.dryRun) {
    try {
      recordMemoryChanges({ memoryDir: target, sessionId: '', event: 'cli' });
    } catch (error) {
      fail(run, 'the memory history', error);
    }
  }
  const names = listed(from, '.md');
  if (!run.dryRun && names.length > 0) mkdirSync(target, { recursive: true });
  const own: Record<string, MemoryWrittenPair> = {};
  for (const name of names) {
    const fromPath = join(from, name);
    const toPath = join(target, name);
    try {
      const incoming = readFileSync(fromPath, 'utf8');
      if (!existsSync(toPath)) {
        if (!run.dryRun) copyFileSync(fromPath, toPath, fsConstants.COPYFILE_EXCL);
        own[name] = { before: null, after: incoming };
        note(run, 'copied', name);
        continue;
      }
      const current = readFileSync(toPath, 'utf8');
      if (current === incoming) continue;
      if (name !== MEMORY_INDEX) {
        keep(run, name, fromPath);
        continue;
      }
      const merged = appendMissingLines(current, incoming);
      if (merged === current) continue;
      if (!run.dryRun) atomicWriteFileSync(toPath, merged);
      own[name] = { before: current, after: merged };
      note(run, 'merged', name);
    } catch (error) {
      fail(run, name, error);
    }
  }
  if (!run.history || run.dryRun) return;
  try {
    mergeHistory(from, target);
  } catch (error) {
    fail(run, 'the memory history', error);
  }
  if (Object.keys(own).length === 0) return;
  try {
    recordMemoryChanges({ memoryDir: target, sessionId: '', event: 'relocate', own });
  } catch (error) {
    fail(run, 'the memory history', error);
  }
}

function parseMemory(text: string, path: string): ProjectMemory {
  const value = JSON.parse(text) as ProjectMemory;
  if (!value || typeof value !== 'object' || typeof value.projectRoot !== 'string') {
    throw new Error(`${terminalText(path)} is not a project memory file`);
  }
  return value;
}

function readExisting(path: string): ProjectMemory | null {
  return existsSync(path) ? parseMemory(readFileSync(path, 'utf8'), path) : null;
}

// The directives and notes of `incoming` that `existing` lacks; null when it lacks none.
function withMissing(existing: ProjectMemory, incoming: ProjectMemory): ProjectMemory | null {
  const directives = existing.userDirectives ?? [];
  const knownDirectives = new Set(directives.map((item) => item.directive));
  const newDirectives = (incoming.userDirectives ?? []).filter((item) => !knownDirectives.has(item.directive));
  const notes = existing.customNotes ?? [];
  const knownNotes = new Set(notes.map((note) => JSON.stringify(note)));
  const newNotes = (incoming.customNotes ?? []).filter((note) => !knownNotes.has(JSON.stringify(note)));
  if (newDirectives.length === 0 && newNotes.length === 0) return null;
  return { ...existing, userDirectives: [...directives, ...newDirectives], customNotes: [...notes, ...newNotes] };
}

// The project memory file: a copy when the new place has none, else the missing directives and notes are added.
async function mergeProjectMemory(
  from: string,
  to: string,
  root: string,
  dryRun: boolean,
): Promise<'copied' | 'merged' | null> {
  const incoming = parseMemory(readFileSync(from, 'utf8'), from);
  const plan = (existing: ProjectMemory | null): { memory: ProjectMemory; outcome: 'copied' | 'merged' } | null => {
    if (existing === null) return { memory: { ...incoming, projectRoot: root }, outcome: 'copied' };
    const merged = withMissing(existing, incoming);
    return merged === null ? null : { memory: merged, outcome: 'merged' };
  };
  if (dryRun) return plan(readExisting(to))?.outcome ?? null;
  mkdirSync(dirname(to), { recursive: true });
  return withProjectMemoryLock(root, async () => {
    const change = plan(readExisting(to));
    if (change === null) return null;
    await atomicWriteJson(to, change.memory);
    return change.outcome;
  });
}

async function copyProjectMemory(source: ProjectPlace, run: Run, ctx: Context): Promise<void> {
  const from = source.projectMemory ?? (source.omcRoot !== null ? join(source.omcRoot, 'project-memory.json') : null);
  const to = getMemoryPath(ctx.root);
  if (from === null || !isFileAt(from) || sameDir(from, to)) return;
  try {
    const outcome = await mergeProjectMemory(from, to, ctx.root, run.dryRun);
    if (outcome !== null) note(run, outcome === 'copied' ? 'copied' : 'merged', 'project-memory.json');
  } catch (error) {
    fail(run, 'project-memory.json', error);
  }
}

// The state of the source folder: the notes, wiki pages, plans and backups, and the events database when the new place has none.
function copyOmcState(source: ProjectPlace, run: Run, ctx: Context): void {
  const from = source.omcRoot;
  if (from === null || sameDir(from, ctx.omcRoot)) return;
  copyMissing(
    run,
    relItems(from, ctx.omcRoot, [
      'notepad.md',
      ...listed(join(from, 'wiki'), '.md').map((name) => `wiki/${name}`),
      ...listed(join(from, 'plans'), '.md').map((name) => `plans/${name}`),
      ...listed(join(from, 'backups', 'memory'), '.ndjson').map((name) => `backups/memory/${name}`),
    ]),
  );
  copyEvents(from, ctx.omcRoot, run);
}

// The events database is taken whole, with its write-ahead log, through VACUUM INTO; a file with a log is never copied as it is.
function copyEvents(fromRoot: string, toRoot: string, run: Run): void {
  const from = eventsDbPath(fromRoot);
  const to = eventsDbPath(toRoot);
  if (!isFileAt(from) || existsSync(to)) return;
  try {
    if (!run.dryRun) {
      mkdirSync(dirname(to), { recursive: true });
      for (const suffix of ['-wal', '-shm']) rmSync(`${to}${suffix}`, { force: true });
      const temp = join(dirname(to), `.${basename(to)}.tmp-${randomUUID()}`);
      try {
        vacuumEventsInto(from, temp);
        renameSync(temp, to);
      } catch (error) {
        rmSync(temp, { force: true });
        throw error;
      }
    }
    note(run, 'copied', EVENTS_LABEL);
  } catch (error) {
    fail(run, EVENTS_LABEL, error);
  }
}

// The automatic memory store of the source, under the state root it had (or the current one without a state of its own).
function copyAutoMemory(source: ProjectPlace, run: Run, ctx: Context): void {
  const from = join(source.omcRoot ?? ctx.autoOmcRoot, 'auto-memory', movedProjectName(source.path));
  const to = autoMemoryDir(ctx.autoOmcRoot, ctx.autoRoot);
  if (!isDirAt(from) || sameDir(from, to)) return;
  copyMissing(
    run,
    relItems(from, to, [
      ...listed(join(from, 'raw'), '.md').map((name) => `raw/${name}`),
      ...listed(join(from, 'skills'), '.md').map((name) => `skills/${name}`),
      MEMORY_INDEX,
      'memory_summary.md',
    ]),
  );
}

async function copyFromSource(source: ProjectPlace, run: Run, ctx: Context): Promise<void> {
  copyClaudeMemory(source, run);
  await copyProjectMemory(source, run, ctx);
  copyOmcState(source, run, ctx);
  copyAutoMemory(source, run, ctx);
  try {
    if (carryConsent(source.path, ctx.autoRoot, { dryRun: run.dryRun })) console.log(STAYS_ON);
  } catch (error) {
    fail(run, 'the automatic memory consent', error);
  }
}

/** `omc memory relocate`: copies the memory of the project from its old path. Returns the exit code. */
export async function memoryRelocateCommand(scope: MemoryRelocateScope = {}): Promise<number> {
  const env = scope.env ?? process.env;
  const directory = resolve(scope.project ?? process.cwd());
  if (scope.dismiss && scope.dryRun) return report(1, 'Use only one of --dismiss and --dry-run.');
  const ctx = await contextOf(directory, env);
  if (scope.dismiss) {
    try {
      settleProjectMove({ directory, omcRoot: ctx.omcRoot, env, mode: 'dismissed' });
    } catch (error) {
      return report(1, `could not record the dismissal: ${errorMessage(error)}`);
    }
    return report(0, WILL_NOT_OFFER);
  }

  let sources: ProjectPlace[];
  if (scope.from !== undefined) {
    const from = resolve(scope.from);
    if (existsSync(from) && realOf(from) !== ctx.root) {
      return report(1, `${terminalText(from)} still exists, so this is a copy, not a move. Nothing was changed.`);
    }
    sources = [placeFromPath(from, ctx)];
  } else {
    if (env.OMC_PROJECT_MOVE !== '1') return report(0, NOT_ON_MESSAGE);
    const move = checkProjectMove({ directory, omcRoot: ctx.omcRoot, env });
    if (move === null) return report(0, NOTHING_KNOWN);
    sources = move.sources;
  }

  const dryRun = scope.dryRun === true;
  const located = locateNativeMemory(directory, env);
  const blocked = located.reason === 'project-settings';
  if (blocked) console.log(SETTINGS_NOT_COPIED);
  const run: Run = {
    dryRun,
    history: memoryHistoryOn(env),
    memoryDir: blocked ? null : (located.dir ?? defaultMemoryDir(directory, env)),
    tally: { copied: 0, merged: 0, kept: 0, failed: false },
  };

  // The newest source first: nothing is overwritten, so the first one to supply a file wins.
  const newestFirst = [...sources].reverse();
  for (const source of newestFirst) await copyFromSource(source, run, ctx);
  if (run.tally.failed) return report(1, 'Run the command again to finish the rest.');

  if (!dryRun) {
    try {
      settleProjectMove({ directory, omcRoot: ctx.omcRoot, env, mode: 'relocated' });
    } catch (error) {
      return report(1, `could not record the move: ${errorMessage(error)}`);
    }
  }

  const stateLeft = sources
    .filter((source) => source.omcRoot !== null)
    .map((source) => ` Run state, logs and indexes under ${terminalText(source.omcRoot ?? '')} were not copied.`)
    .join('');
  const { copied, merged, kept } = run.tally;
  if (copied + merged + kept === 0) return report(0, `${NOTHING_LEFT}${stateLeft}`);
  if (dryRun) {
    return report(0, `Dry run, nothing was written. Would copy ${copied} files, merge ${merged}, keep ${kept}.${stateLeft}`);
  }
  return report(0, `Copied ${copied} files, merged ${merged}, kept ${kept}. ${DONE_TAIL}${stateLeft}`);
}

interface MemoryRelocateOptions {
  from?: string;
  dryRun?: boolean;
  dismiss?: boolean;
  project?: string;
}

/** Registers `omc memory relocate` with --from, --dry-run, --dismiss and --project. */
export function registerMemoryRelocateCommand(memoryCmd: Command): void {
  memoryCmd
    .command('relocate')
    .description('Copy the memory of this project from the path it had before a rename or move')
    .option('--from <path>', 'The old path of the project, when OMC did not notice the move')
    .option('--dry-run', 'Print what would be copied; write nothing')
    .option('--dismiss', 'Do not offer this move again')
    .option('--project <dir>', 'Project directory; the current directory by default')
    .action(async (options: MemoryRelocateOptions) => {
      process.exitCode = await memoryRelocateCommand({
        from: options.from,
        dryRun: options.dryRun,
        dismiss: options.dismiss,
        project: options.project,
      });
    });
}
