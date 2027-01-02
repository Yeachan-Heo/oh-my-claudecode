/**
 * The memory publish queue. A stored wiki page or a new project note becomes one JSON file under
 * `<memory state root>/state/memory-publish/queue/` (see publishQueueDir), named `<ms>-<random>.json`. The file lists the sinks that still have to receive it.
 * Hook processes are short, so the queue lives on disk: an entry outlives the process that wrote it. Each file is written through a
 * temporary file and a rename, so a drain never reads half an entry. Publishing is off unless `OMC_MEMORY_PUBLISH=1`.
 */
import { createHash, randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, type BigIntStats } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';
import { atomicWriteFileSync, fileIdentityOf, sameFileIdentity } from '../../lib/atomic-write.js';
import { memoryStateRoot } from '../../lib/memory-location.js';
import { safeRealpath } from '../../lib/safe-realpath.js';
import { writeOrigin } from '../../lib/write-origin.js';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import { userSettingsEnv } from '../../utils/user-settings-env.js';
import { repoOf } from '../../../scripts/lib/auto-check-config.mjs';
import { memorySwitch } from '../../../scripts/lib/memory-switch.cjs';
import { startPublishDrain } from './drainer.js';
import { allowedSinks, outwardEntry } from './guard.js';

export const PUBLISH_SINK_NAMES = ['obsidian', 'gbrain', 'notion'] as const;
export type PublishSinkName = (typeof PUBLISH_SINK_NAMES)[number];

/** Entries kept on disk per project. Past this the oldest entry is dropped and the drop is logged. */
export const PUBLISH_QUEUE_MAX = 1000;

/** The sources prefix of a wiki page imported from gbrain: `import:gbrain:<digest>` (src/features/memory-bundle/gbrain-import.ts). */
export const GBRAIN_IMPORT_SOURCE_PREFIX = 'import:gbrain:';

const QUEUE_FILE = /^\d{13}-[0-9a-f]{12}\.json$/;

export interface PublishEntry {
  /** Absolute root of the project the item belongs to. */
  project: string;
  /** Key of the item in its project: a wiki filename such as `auth.md`, or `note-<digest>` for a project note. */
  key: string;
  kind: 'wiki' | 'note';
  title: string;
  /** The Markdown body, without frontmatter. */
  body: string;
  tags: string[];
  sources: string[];
  /** ISO time the item was stored. */
  created: string;
  /**
   * Absolute directory the item was queued from. The external switch of that directory holds its sends (see allowedSinks). Entries queued
   * before this field existed have none: they count from the project root.
   */
  cwd?: string;
  /** Sinks that still have to receive the entry. */
  sinks: PublishSinkName[];
  /** The Notion page this entry is writing: set once its first block batch is due, cleared when every block is in (see notion.ts). */
  notionPage?: string;
}

/** The entries of `OMC_MEMORY_PUBLISH_EXCLUDE`, as the user wrote them. */
function excludeEntries(env: NodeJS.ProcessEnv): string[] {
  return (env.OMC_MEMORY_PUBLISH_EXCLUDE ?? '').split(',').map(part => part.trim()).filter(Boolean);
}

/**
 * The path an exclude entry stands for: absolute for a full path or a leading `~`, else the last parts of a project path, without a
 * leading `./` or `../` and without a trailing separator. A name is the shortest case: `foo`, `foo/` and `./foo` all give `foo`.
 * A full path keeps its `..` parts: after a symlink they lead somewhere else than the text says.
 */
function excludePath(entry: string, env: NodeJS.ProcessEnv): string {
  const home = (process.platform === 'win32' ? env.USERPROFILE : env.HOME) || homedir();
  const path = entry === '~' || entry.startsWith('~/') || entry.startsWith(`~${sep}`) ? `${home}${entry.slice(1)}` : entry;
  if (isAbsolute(path)) return path;
  let tail = normalize(path);
  while (tail.startsWith(`..${sep}`)) tail = tail.slice(`..${sep}`.length);
  return tail.endsWith(sep) ? tail.slice(0, -1) : tail;
}

/** What `stat` tells about a path, or undefined when nothing is there. `throwIfNoEntry: false` throws ENOTDIR below a file on some Node versions. */
function statIfAny(stat: typeof statSync | typeof lstatSync, path: string): BigIntStats | undefined {
  try {
    return stat(path, { bigint: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw error;
  }
}

/** Whether both file numbers are known. A volume without them reports 0 for everything, which says nothing about two entries being one. */
function hasFileNumber(one: BigIntStats, other: BigIntStats): boolean {
  return one.ino !== 0n && other.ino !== 0n;
}

/**
 * Whether two paths lead to the same folder. The volume and the file number decide: one folder can have two real paths, as with a bind mount.
 * Where either is unknown (0, as Windows and some network volumes report) the real paths decide. Of two missing folders the text decides. Throws when a folder that exists
 * cannot be resolved.
 */
function samePlace(a: string, b: string): boolean {
  const [one, other] = [a, b].map(path => statIfAny(statSync, path));
  if (!one || !other) return !one && !other && resolve(a) === resolve(b);
  if (one.dev !== 0n && other.dev !== 0n && hasFileNumber(one, other)) return one.dev === other.dev && one.ino === other.ino;
  const [real, otherReal] = [a, b].map(path => safeRealpath(path, { native: true, strict: true }));
  return real === otherReal;
}

/**
 * Whether two names in one folder name the same entry of it: the file system decides whether another letter case or Unicode form does. The
 * entry itself is compared, not what a symlink leads to, so an unrelated entry beside the project never matches and is never followed.
 * Without file numbers the folder listing decides: two names that it both has are two entries, and a name that exists but is not listed is
 * another form of a listed one.
 */
function sameName(folder: string, a: string, b: string): boolean {
  if (a === b) return true;
  const [one, other] = [a, b].map(name => statIfAny(lstatSync, `${folder}${sep}${name}`));
  if (!one || !other) return false;
  if (hasFileNumber(one, other)) return sameFileIdentity(fileIdentityOf(one), fileIdentityOf(other));
  const [form, otherForm] = [a, b].map(name => name.normalize('NFC').toUpperCase());
  if (form !== otherForm) return false;
  const listed = readdirSync(`${folder}${sep}`);
  return !(listed.includes(a) && listed.includes(b));
}

/**
 * What publishExcludedBy names for a project whose git link cannot be read. The project is held back while the list has an entry; with an
 * empty list nothing is excluded and it is published.
 */
const UNRESOLVED_LINK = 'a git link that cannot be read';

/**
 * The first entry of `OMC_MEMORY_PUBLISH_EXCLUDE` that matches a project, as the user wrote it, or undefined. It does not look at
 * `OMC_MEMORY_PUBLISH`. A full path matches the folder it leads to, so a symlink on either side matches. A name or a relative path is
 * compared with the end of the project path and never with the current directory, which differs between a hook and the drain. An
 * entry that cannot be compared, such as a path without read permission, counts as a match: in doubt nothing is sent. A linked worktree is
 * excluded with the main repository it belongs to, and a subfolder of it with the same folder of the main repository. A project whose
 * git link cannot be read gives UNRESOLVED_LINK when the list has an entry. See sharesExcludedMemory for the memory a linked worktree shares.
 */
export function publishExcludedBy(project: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const entries = excludeEntries(env);
  if (entries.length === 0) return undefined;
  const { root, key, unresolved } = repoOf(project);
  if (unresolved) return UNRESOLVED_LINK;
  const places = key === root ? [project] : [project, key, join(key, relative(root, safeRealpath(project)))];
  return entries.find(entry => places.some(place => excludes(entry, place, env)) || sharesExcludedMemory(entry, key, env));
}

/** Whether one entry of the exclude list stands for this folder. */
function excludes(entry: string, place: string, env: NodeJS.ProcessEnv): boolean {
  if (entry === place || entry === basename(place)) return true;
  try {
    const path = excludePath(entry, env);
    if (isAbsolute(path)) return samePlace(path, place);
    const tail = path.split(sep);
    return [resolve(place), safeRealpath(place, { native: true, strict: true })].some(dir => {
      const parts = dir.split(sep);
      const start = parts.length - tail.length;
      return start > 0 && tail.every((name, i) => sameName(parts.slice(0, start + i).join(sep), name, parts[start + i]));
    });
  } catch {
    return true;
  }
}

/**
 * With OMC_MEMORY=1 a linked worktree keeps its memory in the main worktree of its repository (see memoryStateRoot). So the full path of a
 * linked worktree of `key` excludes that memory for every checkout of the repository. A linked worktree of a bare repository or of a
 * `--separate-git-dir` repository is no linked worktree of a main worktree, so it excludes only its own checkout. A checkout whose link
 * cannot be read has no known main repository, so its full path counts as a match for every project, as an entry that cannot be compared does.
 */
function sharesExcludedMemory(entry: string, key: string, env: NodeJS.ProcessEnv): boolean {
  if (!memorySwitch('memory', env)) return false;
  const path = excludePath(entry, env);
  if (!isAbsolute(path)) return false;
  try {
    const worktree = repoOf(path);
    if (worktree.unresolved) return true;
    return samePlace(worktree.key, key) && !samePlace(worktree.root, key) && excludes(entry, worktree.root, env);
  } catch {
    return true; // In doubt nothing is sent.
  }
}

/** The full-path entries of `OMC_MEMORY_PUBLISH_EXCLUDE` with nothing at their path. A name or a relative entry has no path to look at. */
export function missingExcludedPaths(env: NodeJS.ProcessEnv = process.env): string[] {
  return excludeEntries(env).filter(entry => {
    const path = excludePath(entry, env);
    try {
      return isAbsolute(path) && statIfAny(statSync, path) === undefined;
    } catch {
      return false; // It is there but cannot be read, and publishExcludedBy counts it as a match.
    }
  });
}

/**
 * The value of OMC_MEMORY that a manual drain takes from the `env` of the user's settings.json. It gives nothing when the shell sets the variable
 * (also to an empty value) or when settings.json has no such value. The switch is internal, so it is not loaded at start; without it a drain
 * reads the unswitched queue, not the one the hooks fill.
 */
export function drainMemorySwitch(env: NodeJS.ProcessEnv = process.env, configDir: string = getClaudeConfigDir()): string | undefined {
  if (env.OMC_MEMORY !== undefined) return undefined;
  const value = userSettingsEnv(configDir).env.OMC_MEMORY;
  return typeof value === 'string' ? value : undefined;
}

/** Whether publishing is on for a project: `OMC_MEMORY_PUBLISH=1` and no entry of `OMC_MEMORY_PUBLISH_EXCLUDE` matches it. */
export function publishEnabled(project: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OMC_MEMORY_PUBLISH === '1' && publishExcludedBy(project, env) === undefined;
}

/** The sinks whose own switch is on. */
export function enabledSinks(env: NodeJS.ProcessEnv = process.env): PublishSinkName[] {
  const sinks: PublishSinkName[] = [];
  if ((env.OMC_MEMORY_PUBLISH_OBSIDIAN_VAULT ?? '').trim() !== '') sinks.push('obsidian');
  if (env.OMC_MEMORY_PUBLISH_GBRAIN === '1') sinks.push('gbrain');
  if (env.OMC_MEMORY_PUBLISH_NOTION === '1') sinks.push('notion');
  return sinks;
}

/** The project part of a sink key, folder or slug: the project name plus 8 hex digits of its full path, so two projects with one name stay apart. */
export function projectSegment(project: string): string {
  const name = basename(project).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'project';
  return `${name}-${createHash('sha256').update(project).digest('hex').slice(0, 8)}`;
}

/**
 * The queue of a project. With OMC_MEMORY=1 it is in the memory state root of the project (see memoryStateRoot): getOmcRoot would share one
 * queue between every folder outside git and every bare repository.
 */
export function publishQueueDir(project: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(memoryStateRoot(project, env), 'state', 'memory-publish', 'queue');
}

/** The queue file names of a project, oldest first. */
export function listPublishQueue(project: string, env: NodeJS.ProcessEnv = process.env): string[] {
  let names: string[];
  try {
    names = readdirSync(publishQueueDir(project, env));
  } catch {
    return [];
  }
  return names.filter(name => QUEUE_FILE.test(name)).sort();
}

/** The entry in one queue file, or null when the file is not an entry. */
export function readPublishEntry(dir: string, name: string): PublishEntry | null {
  try {
    const parsed = JSON.parse(readFileSync(join(dir, name), 'utf8')) as Partial<PublishEntry>;
    if (typeof parsed.key !== 'string' || typeof parsed.project !== 'string' || !Array.isArray(parsed.sinks)) return null;
    return parsed as PublishEntry;
  } catch {
    return null;
  }
}

let lastStamp = 0;

/** Strictly increasing millisecond stamp within this process, so names sort in the order of their writes. */
function nextStamp(): string {
  lastStamp = Math.max(Date.now(), lastStamp + 1);
  return String(lastStamp).padStart(13, '0');
}

function trimQueue(dir: string): void {
  const names = readdirSync(dir).filter(name => QUEUE_FILE.test(name)).sort();
  for (const name of names.slice(0, Math.max(0, names.length - PUBLISH_QUEUE_MAX))) {
    rmSync(join(dir, name), { force: true });
    console.error(`[memory-publish] queue full (${PUBLISH_QUEUE_MAX} entries), dropped the oldest entry ${name}`);
  }
}

/**
 * The sinks an entry goes to. A page imported from gbrain is not sent back to gbrain, the brain it came from; the other sinks still
 * receive it.
 */
export function sinksFor(entry: Pick<PublishEntry, 'sources'>, sinks: PublishSinkName[]): PublishSinkName[] {
  const fromGbrain = entry.sources.some(source => source.startsWith(GBRAIN_IMPORT_SOURCE_PREFIX));
  return fromGbrain ? sinks.filter(sink => sink !== 'gbrain') : sinks;
}

/**
 * Queues entries for the sinks that are switched on. Nothing is written when publishing is off, the project is excluded or no sink
 * is on. `cwd` is the directory the items are written from; it is kept on each entry, and its external switch decides which sinks
 * the entry names. Absent: the write origin (see writeOrigin). A failed queue write is logged and never reaches the caller: the page or note
 * is already stored.
 */
export function enqueuePublish(
  project: string,
  entries: Omit<PublishEntry, 'sinks'>[],
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = writeOrigin(),
): void {
  const sinks = enabledSinks(env);
  if (entries.length === 0 || sinks.length === 0 || !publishEnabled(project, env)) return;
  try {
    const dir = publishQueueDir(project, env);
    const allowed = allowedSinks(project, sinks, cwd);
    let queued = 0;
    for (const raw of entries) {
      const targets = sinksFor(raw, allowed);
      if (targets.length === 0) continue;
      const entry = outwardEntry(project, raw, env);
      if (entry === null) {
        console.error(`[memory-publish] held back ${raw.key}: it must not leave this computer`);
        continue;
      }
      mkdirSync(dir, { recursive: true });
      const name = `${nextStamp()}-${randomBytes(6).toString('hex')}.json`;
      atomicWriteFileSync(join(dir, name), `${JSON.stringify({ ...entry, cwd, sinks: targets })}\n`);
      queued += 1;
    }
    if (queued === 0) return;
    trimQueue(dir);
    startPublishDrain(project, env);
  } catch (error) {
    console.error(`[memory-publish] could not queue ${entries.length} entries: ${error instanceof Error ? error.message : 'unknown error'}`);
  }
}

export interface ProjectNote {
  timestamp: number;
  source: string;
  category: string;
  content: string;
}

/** The key of a project note: a digest of the note, so the same note always gets the same key. */
export function projectNoteKey(note: ProjectNote): string {
  return `note-${createHash('sha256').update(`${note.timestamp}\n${note.source}\n${note.category}\n${note.content}`).digest('hex').slice(0, 16)}`;
}

/** A project note as the publish queue sees it. */
export function projectNoteEntry(project: string, note: ProjectNote): Omit<PublishEntry, 'sinks'> {
  return {
    project,
    key: projectNoteKey(note),
    kind: 'note',
    title: note.content.split('\n')[0].slice(0, 120) || note.category,
    body: note.content,
    tags: [note.category],
    sources: [note.source],
    created: Number.isFinite(note.timestamp) ? new Date(note.timestamp).toISOString() : '',
  };
}
