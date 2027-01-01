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
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import type { Command } from 'commander';
import { atomicWriteFileSync, atomicWriteJson } from '../../lib/atomic-write.js';
import { terminalText } from '../../lib/terminal-text.js';
import { getProjectIdentifier } from '../../lib/worktree-paths.js';
import { getMemoryPath, withProjectMemoryLock } from '../../hooks/project-memory/storage.js';
import type { ProjectMemory } from '../../hooks/project-memory/types.js';
import { TEAM_KEYS_FILE } from '../../features/memory/team-link.js';
import { autoMemoryProjectOf, carryConsent, movedProjectName, storeLocationOf } from '../../../scripts/lib/auto-memory-store.mjs';
import { gitRoot } from '../../../scripts/lib/auto-checkpoint-switch.mjs';
import { eventsDbPath, vacuumEventsInto } from '../../../scripts/lib/observation-store.mjs';
import { defaultMemoryDir, locateNativeMemory } from '../../../scripts/lib/native-memory-dir.mjs';
import {
  checkProjectMove,
  placeOf,
  settleProjectMove,
  type ProjectPlace,
} from '../../../scripts/lib/project-move.mjs';
import {
  mergeHistory,
  memoryHistoryOn,
  recordMemoryChanges,
  type MemoryWrittenPair,
} from '../../../scripts/lib/memory-history.mjs';
import { resolveOmcStateRoot } from '../../../scripts/lib/state-root.mjs';

const MEMORY_INDEX = 'MEMORY.md';
const EVENTS_LABEL = 'state/observations/events.db';
// The session the command names when it settles a move: it has no session of its own.
const CLI_SESSION = 'cli';
// Errors of a file system that has no hard links; the copy then goes through an exclusive copy instead. libuv reports FAT and exFAT
// as EISDIR.
const NO_HARD_LINKS = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EISDIR']);

const NOTHING_COPIED = 'Nothing was copied, so nothing was recorded.';
const NOT_ON_MESSAGE =
  'Nothing to relocate: OMC finds moved projects only with OMC_PROJECT_MOVE=1. Name the old path with --from <path>, or set OMC_PROJECT_MOVE=1.';
const NOTHING_KNOWN =
  'Nothing to relocate: OMC knows no earlier path of this project. If it moved, name the old path with --from <path>.';
const NOTHING_LEFT = 'Nothing to relocate: the memory under the old path is already here.';
const NOTHING_ELSE = 'Nothing else to copy.';
const NOTHING_TO_DISMISS = 'Nothing was recorded: OMC has no moved project to dismiss in this folder.';
const NEEDS_SWITCH = 'OMC records moves only with OMC_PROJECT_MOVE=1.';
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
  /** The project of the automatic memory (its consent). */
  autoRoot: string;
  /** The state root and the folder of the automatic memory store of this directory; null when its location is refused. */
  storeOmcRoot: string | null;
  storeDir: string | null;
}

interface Tally {
  copied: number;
  merged: number;
  kept: number;
  /** Files that the old place and the new one share as they are: nothing to copy. */
  same: number;
  /** The automatic memory consent was carried to the new name: the old path held data. */
  consent: boolean;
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

/**
 * A path as one shell word to paste: plain when it needs no quotes, else quoted for the shell of the platform. On Windows a path
 * with `$` or a backtick goes in single quotes, where PowerShell expands neither, with each `'` doubled. Other paths go in double
 * quotes, where a trailing backslash would escape the closing quote, so each trailing backslash is doubled.
 */
export function shellWordOf(path: string, platform: NodeJS.Platform = process.platform): string {
  const text = terminalText(path);
  if (platform === 'win32') {
    if (/[$`]/.test(text)) return `'${text.replace(/'/g, "''")}'`;
    return `"${text.replace(/\\+$/, (run) => run + run)}"`;
  }
  if (/^[A-Za-z0-9_./:@+,=-]+$/.test(text)) return text;
  return `'${text.replace(/'/g, `'\\''`)}'`;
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

function isLinkAt(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

// A symbolic link is never copied: the command names it, and the old file stays where it is.
function skipLink(label: string): void {
  console.log(`skipped ${terminalText(label)}: a symbolic link is not copied`);
}

// The regular, visible files of one folder that end with `suffix`, by name. `labelPrefix` names the folder in the skip message.
function listed(dir: string, suffix: string, labelPrefix = ''): string[] {
  if (!isDirAt(dir)) return [];
  const names: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.name.endsWith(suffix) || entry.name.startsWith('.')) continue;
    if (entry.isSymbolicLink()) skipLink(`${labelPrefix}${entry.name}`);
    else if (entry.isFile()) names.push(entry.name);
  }
  return names.sort();
}

// The copy items of the relative paths that exist as files under `fromDir`.
function relItems(fromDir: string, toDir: string, rels: string[]): CopyItem[] {
  return rels.flatMap((rel) => {
    const from = join(fromDir, rel);
    if (isLinkAt(from)) {
      skipLink(rel);
      return [];
    }
    return isFileAt(from) ? [{ label: rel, from, to: join(toDir, rel) }] : [];
  });
}

const safeName = (name: string): string => name.replace(/[^A-Za-z0-9_-]/g, '_');

// The name a folder of the project had at `from`: the sanitized basename and the hash of the path text. The hash is kept when the
// current one is not the hash of the root path (a remote or a workspace id names the state then).
function movedIdentifierOf(from: string, ctx: Context): string {
  const current = getProjectIdentifier(ctx.root, ctx.env);
  const hash = current.slice(-16) === sha16(ctx.root) ? sha16(from) : current.slice(-16);
  return `${safeName(basename(from))}-${hash}`;
}

// The place a project had at `from`. The old folder may be gone, so the git state is taken from this checkout, not from `from`.
// Under OMC_STATE_DIR a git checkout's state folder is named after the old folder; otherwise the current state root is passed.
function placeOfOld(from: string, ctx: Context): ProjectPlace {
  const omcRoot = ctx.inGit && ctx.env.OMC_STATE_DIR ? join(ctx.env.OMC_STATE_DIR, movedIdentifierOf(from, ctx)) : ctx.omcRoot;
  return placeOf(from, { env: ctx.env, omcRoot, git: ctx.inGit });
}

async function contextOf(directory: string, env: NodeJS.ProcessEnv): Promise<Context> {
  const repo = gitRoot(directory);
  const root = realOf(repo ?? (env.CLAUDE_PROJECT_DIR ? resolve(env.CLAUDE_PROJECT_DIR) : directory));
  const autoRoot = autoMemoryProjectOf(directory);
  const store = await storeLocationOf(directory, env);
  return {
    root,
    env,
    inGit: repo !== null,
    omcRoot: await resolveOmcStateRoot(directory),
    autoRoot,
    storeOmcRoot: store?.omcRoot ?? null,
    storeDir: store?.dir ?? null,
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

// The target is a shorter start of the old file: a copy that was cut short (a crash, or the power lost during the copy). Nothing is
// removed; the message names the file to remove by hand before the next run copies it again.
function cutShort(current: Buffer, incoming: Buffer): boolean {
  return current.length < incoming.length && incoming.subarray(0, current.length).equals(current);
}

function keepCut(run: Run, label: string, to: string): void {
  run.tally.kept += 1;
  console.log(
    `kept the current ${terminalText(label)}: it looks like an interrupted copy; remove ${terminalText(to)} by hand to copy it again`,
  );
}

function fail(run: Run, label: string, error: unknown): void {
  run.tally.failed = true;
  console.error(`could not copy ${terminalText(label)}: ${errorMessage(error)}`);
}

// Runs `action`; an error in it is reported as a failed copy of `label`.
function attempt(run: Run, label: string, action: () => void): void {
  try {
    action();
  } catch (error) {
    fail(run, label, error);
  }
}

// A temporary name next to `to`, so the file is published on the same file system.
const tempNear = (to: string): string => join(dirname(to), `.${basename(to)}.tmp-${randomUUID()}`);

// Publishes the finished file `temp` under `to` without overwriting it. A hard link does that; where the file system has none, an
// exclusive copy does. An existing `to` makes the call throw EEXIST and leaves `to` as it is.
function publishNew(temp: string, to: string): void {
  try {
    linkSync(temp, to);
  } catch (error) {
    if (!NO_HARD_LINKS.has((error as NodeJS.ErrnoException).code ?? '')) throw error;
    copyFileSync(temp, to, fsConstants.COPYFILE_EXCL);
  }
}

// Copies `from` to `to` without overwriting: through a temporary file, so a part-written copy never has the name of `to`.
function copyNew(from: string, to: string): void {
  const temp = tempNear(to);
  try {
    copyFileSync(from, temp);
    publishNew(temp, to);
  } finally {
    rmSync(temp, { force: true });
  }
}

// Copies the items whose target is missing; keeps a target that differs and counts one that is the same.
function copyMissing(run: Run, items: CopyItem[]): void {
  for (const item of items) {
    try {
      const incoming = readFileSync(item.from);
      if (!existsSync(item.to)) {
        if (!run.dryRun) {
          mkdirSync(dirname(item.to), { recursive: true });
          copyNew(item.from, item.to);
        }
        note(run, 'copied', item.label);
        continue;
      }
      const current = readFileSync(item.to);
      if (current.equals(incoming)) run.tally.same += 1;
      else if (cutShort(current, incoming)) keepCut(run, item.label, item.to);
      else keep(run, item.label, item.from);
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

// Whether a source keeps Claude Code memory files that the settings of the project keep out of the copy. Such a source is not
// settled, so the move is offered again until its memory is copied. An unreadable folder counts as having memory.
function hasClaudeMemoryFiles(source: ProjectPlace): boolean {
  const dir = source.memoryDir;
  if (dir === null || !isDirAt(dir)) return false;
  try {
    return readdirSync(dir, { withFileTypes: true }).some(
      (entry) => entry.isFile() && entry.name.endsWith('.md') && !entry.name.startsWith('.'),
    );
  } catch {
    return true;
  }
}

// Claude Code's memory: the top-level *.md files. MEMORY.md is merged, unless the new one is a symbolic link; a different other
// file is kept. One history row per source.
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
  let names: string[] = [];
  attempt(run, from, () => {
    names = listed(from, '.md');
    if (!run.dryRun && names.length > 0) mkdirSync(target, { recursive: true });
  });
  const own: Record<string, MemoryWrittenPair> = {};
  for (const name of names) {
    const fromPath = join(from, name);
    const toPath = join(target, name);
    try {
      const incoming = readFileSync(fromPath, 'utf8');
      if (!existsSync(toPath)) {
        if (!run.dryRun) copyNew(fromPath, toPath);
        own[name] = { before: null, after: incoming };
        note(run, 'copied', name);
        continue;
      }
      const current = readFileSync(toPath, 'utf8');
      if (current === incoming) {
        run.tally.same += 1;
        continue;
      }
      // A symbolic link is shared with another file, so it is never a copy cut short.
      const cut = !isLinkAt(toPath) && cutShort(readFileSync(toPath), readFileSync(fromPath));
      if (name !== MEMORY_INDEX || isLinkAt(toPath)) {
        if (cut) keepCut(run, name, toPath);
        else keep(run, name, fromPath);
        continue;
      }
      // MEMORY.md is merged as it is; a cut-short one gets the notice, and the merge adds the lines the old file has.
      if (cut) {
        console.log(`${terminalText(name)} looks like an interrupted copy: ${terminalText(toPath)} is merged, check it`);
      }
      const merged = appendMissingLines(current, incoming);
      if (merged === current) {
        run.tally.same += 1;
        continue;
      }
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
    if (outcome === null) run.tally.same += 1;
    else note(run, outcome, 'project-memory.json');
  } catch (error) {
    fail(run, 'project-memory.json', error);
  }
}

// The state of the source folder: the notes, wiki pages and their team keys, plans and backups, and the events database when the new
// place has none.
function copyOmcState(source: ProjectPlace, run: Run, ctx: Context): void {
  const from = source.omcRoot;
  if (from === null || sameDir(from, ctx.omcRoot)) return;
  let items: CopyItem[] = [];
  attempt(run, from, () => {
    items = relItems(from, ctx.omcRoot, [
      'notepad.md',
      ...listed(join(from, 'wiki'), '.md', 'wiki/').map((name) => `wiki/${name}`),
      `wiki/${TEAM_KEYS_FILE}`,
      ...listed(join(from, 'plans'), '.md', 'plans/').map((name) => `plans/${name}`),
      ...listed(join(from, 'backups', 'memory'), '.ndjson', 'backups/memory/').map((name) => `backups/memory/${name}`),
    ]);
  });
  copyMissing(run, items);
  copyEvents(from, ctx.omcRoot, run);
}

// The events database is taken whole, through VACUUM INTO, so its write-ahead log is folded in. A database that the new place has
// is kept as it is and named; a file with a log is never copied as it is.
function copyEvents(fromRoot: string, toRoot: string, run: Run): void {
  const from = eventsDbPath(fromRoot);
  const to = eventsDbPath(toRoot);
  if (!isFileAt(from)) return;
  if (existsSync(to)) {
    keep(run, EVENTS_LABEL, from);
    return;
  }
  try {
    if (!run.dryRun) {
      mkdirSync(dirname(to), { recursive: true });
      const temp = tempNear(to);
      try {
        vacuumEventsInto(from, temp);
        // A log left beside no database is an orphan; it is removed only when the database is still missing at the publish.
        if (!existsSync(to)) {
          for (const suffix of ['-wal', '-shm']) rmSync(`${to}${suffix}`, { force: true });
        }
        publishNew(temp, to);
      } finally {
        rmSync(temp, { force: true });
      }
    }
    note(run, 'copied', EVENTS_LABEL);
  } catch (error) {
    fail(run, EVENTS_LABEL, error);
  }
}

// The automatic memory store of the source, under the state root it had, else under the state root of this directory. A refused
// location takes no copy: a store of the source under that root is a failed copy, so the move stays open.
function copyAutoMemory(source: ProjectPlace, run: Run, ctx: Context): void {
  const from = join(source.omcRoot ?? ctx.storeOmcRoot ?? ctx.omcRoot, 'auto-memory', movedProjectName(source.path));
  if (ctx.storeOmcRoot === null || ctx.storeDir === null) {
    if (isDirAt(from)) fail(run, 'the automatic memory', 'its memory location is refused');
    return;
  }
  const to = ctx.storeDir;
  if (!isDirAt(from) || sameDir(from, to)) return;
  let items: CopyItem[] = [];
  attempt(run, from, () => {
    items = relItems(from, to, [
      ...listed(join(from, 'raw'), '.md', 'raw/').map((name) => `raw/${name}`),
      ...listed(join(from, 'skills'), '.md', 'skills/').map((name) => `skills/${name}`),
      MEMORY_INDEX,
      'memory_summary.md',
    ]);
  });
  copyMissing(run, items);
}

async function copyFromSource(source: ProjectPlace, run: Run, ctx: Context): Promise<void> {
  copyClaudeMemory(source, run);
  await copyProjectMemory(source, run, ctx);
  copyOmcState(source, run, ctx);
  copyAutoMemory(source, run, ctx);
  try {
    if (carryConsent(source.path, ctx.autoRoot, { dryRun: run.dryRun })) {
      run.tally.consent = true;
      console.log(STAYS_ON);
    }
  } catch (error) {
    fail(run, 'the automatic memory consent', error);
  }
}

/** `omc memory relocate`: copies the memory of the project from its old path. Returns the exit code. */
export async function memoryRelocateCommand(scope: MemoryRelocateScope = {}): Promise<number> {
  const env = scope.env ?? process.env;
  const directory = resolve(scope.project ?? process.cwd());
  if (scope.dismiss && scope.dryRun) return report(1, 'Use only one of --dismiss and --dry-run.');
  const dryRun = scope.dryRun === true;
  const ctx = await contextOf(directory, env);
  if (scope.dismiss) {
    let recorded: boolean;
    try {
      recorded = settleProjectMove(ctx.root, CLI_SESSION, 'dismissed', { env });
    } catch (error) {
      return report(1, `could not record the dismissal: ${errorMessage(error)}`);
    }
    if (!recorded) {
      return report(1, env.OMC_PROJECT_MOVE === '1' ? NOTHING_TO_DISMISS : `${NOTHING_TO_DISMISS} ${NEEDS_SWITCH}`);
    }
    return report(0, WILL_NOT_OFFER);
  }

  const namedPath = scope.from === undefined ? null : resolve(scope.from);
  let sources: ProjectPlace[];
  if (namedPath !== null) {
    if (existsSync(namedPath) && realOf(namedPath) !== ctx.root) {
      return report(1, `${terminalText(namedPath)} still exists, so this is a copy, not a move. Nothing was changed.`);
    }
    sources = [placeOfOld(namedPath, ctx)];
  } else {
    if (env.OMC_PROJECT_MOVE !== '1') return report(0, NOT_ON_MESSAGE);
    const move = checkProjectMove({ directory, omcRoot: ctx.omcRoot, env, readOnly: dryRun });
    if (move === null) return report(0, NOTHING_KNOWN);
    sources = move.sources;
  }

  const located = locateNativeMemory(directory, env);
  const blocked = located.reason === 'project-settings';
  if (blocked) console.log(SETTINGS_NOT_COPIED);
  const unsettled = blocked ? sources.filter(hasClaudeMemoryFiles) : [];
  const run: Run = {
    dryRun,
    history: memoryHistoryOn(env),
    memoryDir: blocked ? null : (located.dir ?? defaultMemoryDir(directory, env)),
    tally: { copied: 0, merged: 0, kept: 0, same: 0, consent: false, failed: false },
  };

  // The newest source first: nothing is overwritten, so the first one to supply a file wins.
  const newestFirst = [...sources].reverse();
  for (const source of newestFirst) await copyFromSource(source, run, ctx);
  if (run.tally.failed) return report(1, 'Run the command again to finish the rest.');

  // Copied, merged, kept or already the same files, or a carried consent, is data found under the old path.
  const { copied, merged, kept, same, consent } = run.tally;
  const found = copied + merged + kept + same > 0 || consent;
  // Blocked memory is not searched for, so the copy does not say the memory is missing.
  if (!found && blocked) return report(1, NOTHING_COPIED);
  if (namedPath !== null && !found) {
    return report(1, `No memory found under ${terminalText(namedPath)}. Nothing was recorded.`);
  }

  if (!dryRun) {
    // With --from only the named old path is settled; without it, every source of the proposal is, but not an unsettled one.
    try {
      if (unsettled.length === 0) {
        const settled = namedPath === null ? {} : { from: sources[0].path };
        settleProjectMove(ctx.root, CLI_SESSION, 'relocated', { ...settled, env });
      } else {
        for (const source of sources) {
          if (!unsettled.includes(source)) settleProjectMove(ctx.root, CLI_SESSION, 'relocated', { from: source.path, env });
        }
      }
    } catch (error) {
      return report(1, `could not record the move: ${errorMessage(error)}`);
    }
  }
  // With --project the hint names that project too; without it the rerun would copy into the project of the current folder.
  const projectOption = scope.project === undefined ? '' : ` --project ${shellWordOf(directory)}`;
  for (const source of unsettled) {
    console.log(
      `The memory under ${terminalText(source.path)} was not copied, so that move stays open. ` +
        `Run omc memory relocate --from ${shellWordOf(source.path)}${projectOption} once the settings allow the copy.`,
    );
  }

  const stateLeft = sources
    .filter((source) => source.omcRoot !== null && isDirAt(source.omcRoot) && !sameDir(source.omcRoot, ctx.omcRoot))
    .map((source) => ` Run state, logs and indexes under ${terminalText(source.omcRoot ?? '')} were not copied.`)
    .join('');
  // An open move means its memory was not copied, so that memory is not already here.
  const nothingLeft = unsettled.length > 0 ? NOTHING_ELSE : NOTHING_LEFT;
  if (copied + merged + kept === 0 && !consent) return report(0, `${nothingLeft}${stateLeft}`);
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
